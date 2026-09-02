ALTER TABLE `nodes` ADD COLUMN `desired_state` text DEFAULT 'RUNNING' NOT NULL CHECK (`desired_state` IN ('RUNNING', 'PAUSED', 'STOPPED'));
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `observed_state` text DEFAULT 'OFFLINE' NOT NULL CHECK (`observed_state` IN ('REGISTERING', 'READY', 'BUSY', 'PAUSED', 'DRAINING', 'STOPPED', 'OFFLINE'));
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `credential_state` text DEFAULT 'ACTIVE' NOT NULL CHECK (`credential_state` IN ('ACTIVE', 'CONTROL_ONLY', 'REVOKED'));
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `work_state` text DEFAULT 'IDLE' NOT NULL CHECK (`work_state` IN ('IDLE', 'LEASED', 'DRAINING', 'STOPPED'));
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `revocation_command_id` text;
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `revocation_reason` text;
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `revocation_requested_at` text;
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `revocation_acknowledged_at` text;
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `revoked_at` text;
--> statement-breakpoint
ALTER TABLE `nodes` ADD COLUMN `control_credential_expires_at` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `nodes_revocation_command_uq` ON `nodes` (`revocation_command_id`) WHERE `revocation_command_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `nodes_lifecycle_idx` ON `nodes` (`credential_state`, `desired_state`, `status`);
--> statement-breakpoint
CREATE TRIGGER `vista_active_lease_node_lifecycle_insert`
BEFORE INSERT ON `vista_leases`
WHEN NEW.`status` = 'ACTIVE' AND NOT EXISTS (
  SELECT 1 FROM `nodes` WHERE `id` = NEW.`node_id` AND `status` = 'active'
    AND `credential_state` = 'ACTIVE' AND `desired_state` = 'RUNNING'
)
BEGIN
  SELECT RAISE(ABORT, 'active VISTA lease requires a running active node');
END;
--> statement-breakpoint
CREATE TRIGGER `vista_active_lease_node_lifecycle_update`
BEFORE UPDATE OF `status`, `node_id` ON `vista_leases`
WHEN NEW.`status` = 'ACTIVE' AND NOT EXISTS (
  SELECT 1 FROM `nodes` WHERE `id` = NEW.`node_id` AND `status` = 'active'
    AND `credential_state` = 'ACTIVE' AND `desired_state` = 'RUNNING'
)
BEGIN
  SELECT RAISE(ABORT, 'active VISTA lease requires a running active node');
END;
--> statement-breakpoint
CREATE TRIGGER `legacy_active_lease_node_lifecycle_insert`
BEFORE INSERT ON `leases`
WHEN NEW.`status` = 'active' AND NOT EXISTS (
  SELECT 1 FROM `nodes` WHERE `id` = NEW.`node_id` AND `status` IN ('probation', 'active')
    AND `credential_state` = 'ACTIVE' AND `desired_state` = 'RUNNING'
)
BEGIN
  SELECT RAISE(ABORT, 'active lease requires a running active node');
END;
--> statement-breakpoint
CREATE TRIGGER `legacy_active_lease_node_lifecycle_update`
BEFORE UPDATE OF `status`, `node_id` ON `leases`
WHEN NEW.`status` = 'active' AND NOT EXISTS (
  SELECT 1 FROM `nodes` WHERE `id` = NEW.`node_id` AND `status` IN ('probation', 'active')
    AND `credential_state` = 'ACTIVE' AND `desired_state` = 'RUNNING'
)
BEGIN
  SELECT RAISE(ABORT, 'active lease requires a running active node');
END;
--> statement-breakpoint
INSERT OR IGNORE INTO `audit_events`
  (`id`, `actor_type`, `actor_id`, `action`, `object_type`, `object_id`, `request_id`, `metadata_json`)
SELECT 'audit_legacy_node_retired_' || `nodes`.`id`, 'system', 'migration_0007',
  'node.legacy_registration.retired', 'node', `nodes`.`id`, 'migration_0007',
  '{"reason":"legacy_registration_missing_vista_profile"}'
FROM `nodes` WHERE `organization_id` IS NOT NULL AND `status` <> 'disabled'
  AND NOT EXISTS (SELECT 1 FROM `vista_node_profiles` WHERE `vista_node_profiles`.`node_id` = `nodes`.`id`);
--> statement-breakpoint
UPDATE `nodes` SET `status` = 'disabled',
  `revocation_reason` = 'Legacy account-linked registration retired; reconnect through VISTA pairing'
WHERE `organization_id` IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM `vista_node_profiles` WHERE `vista_node_profiles`.`node_id` = `nodes`.`id`);
--> statement-breakpoint
UPDATE `vista_vwu_attempts` SET `status` = 'CANCELLED', `completed_at` = CURRENT_TIMESTAMP,
  `failure_reason` = 'Disabled node migrated to terminal lifecycle'
WHERE `status` IN ('LEASED', 'RUNNING') AND `lease_id` IN (
  SELECT `vista_leases`.`id` FROM `vista_leases` JOIN `nodes` ON `nodes`.`id` = `vista_leases`.`node_id`
  WHERE `vista_leases`.`status` = 'ACTIVE' AND `nodes`.`status` = 'disabled'
);
--> statement-breakpoint
UPDATE `vista_vwus` SET `status` = 'RETRYING', `active_lease_id` = NULL,
  `max_attempts` = MAX(`max_attempts`, `attempt_count` + 1),
  `failure_reason` = 'Disabled node migrated; work safely requeued', `updated_at` = CURRENT_TIMESTAMP
WHERE `accepted_receipt_id` IS NULL AND `active_lease_id` IN (
  SELECT `vista_leases`.`id` FROM `vista_leases` JOIN `nodes` ON `nodes`.`id` = `vista_leases`.`node_id`
  WHERE `vista_leases`.`status` = 'ACTIVE' AND `vista_leases`.`role` = 'PRIMARY' AND `nodes`.`status` = 'disabled'
);
--> statement-breakpoint
UPDATE `vista_vwus` SET `audit_status` = 'QUEUED', `active_lease_id` = NULL,
  `failure_reason` = 'Disabled audit node migrated; audit safely requeued', `updated_at` = CURRENT_TIMESTAMP
WHERE `accepted_receipt_id` IS NULL AND `active_lease_id` IN (
  SELECT `vista_leases`.`id` FROM `vista_leases` JOIN `nodes` ON `nodes`.`id` = `vista_leases`.`node_id`
  WHERE `vista_leases`.`status` = 'ACTIVE' AND `vista_leases`.`role` = 'AUDIT' AND `nodes`.`status` = 'disabled'
);
--> statement-breakpoint
UPDATE `vista_leases` SET `status` = 'REVOKED', `completed_at` = CURRENT_TIMESTAMP
WHERE `status` = 'ACTIVE' AND `node_id` IN (SELECT `id` FROM `nodes` WHERE `status` = 'disabled');
--> statement-breakpoint
UPDATE `nodes` SET `unsettled_exposure_micros` = MAX(0,
  `unsettled_exposure_micros` - COALESCE((SELECT SUM(CASE `tasks`.`role`
    WHEN 'primary' THEN `jobs`.`estimated_cost_micros`
    ELSE CAST((`jobs`.`estimated_cost_micros` + 9) / 10 AS INTEGER) END)
    FROM `leases` JOIN `tasks` ON `tasks`.`id` = `leases`.`task_id`
    JOIN `jobs` ON `jobs`.`id` = `leases`.`job_id`
    JOIN `proof_commitments` ON `proof_commitments`.`lease_id` = `leases`.`id`
    WHERE `leases`.`node_id` = `nodes`.`id` AND `leases`.`status` = 'active'
      AND `proof_commitments`.`status` = 'challenged'), 0))
WHERE `status` = 'disabled';
--> statement-breakpoint
UPDATE `proof_commitments` SET `status` = 'rejected', `opened_at` = CURRENT_TIMESTAMP
WHERE `status` = 'challenged' AND `lease_id` IN (
  SELECT `leases`.`id` FROM `leases` JOIN `nodes` ON `nodes`.`id` = `leases`.`node_id`
  WHERE `leases`.`status` = 'active' AND `nodes`.`status` = 'disabled'
);
--> statement-breakpoint
UPDATE `tasks` SET `status` = 'queued', `active_lease_id` = NULL,
  `attempt` = MAX(0, `attempt` - 1), `updated_at` = CURRENT_TIMESTAMP
WHERE `status` = 'leased' AND `active_lease_id` IN (
  SELECT `leases`.`id` FROM `leases` JOIN `nodes` ON `nodes`.`id` = `leases`.`node_id`
  WHERE `leases`.`status` = 'active' AND `nodes`.`status` = 'disabled'
);
--> statement-breakpoint
UPDATE `leases` SET `status` = 'revoked', `completed_at` = CURRENT_TIMESTAMP
WHERE `status` = 'active' AND `node_id` IN (SELECT `id` FROM `nodes` WHERE `status` = 'disabled');
--> statement-breakpoint
UPDATE `nodes` SET
  `desired_state` = CASE WHEN `status` = 'disabled' THEN 'STOPPED' WHEN `status` = 'quarantined' THEN 'PAUSED' ELSE 'RUNNING' END,
  `observed_state` = CASE WHEN `status` = 'disabled' THEN 'STOPPED' ELSE 'OFFLINE' END,
  `credential_state` = CASE WHEN `status` = 'disabled' THEN 'REVOKED' ELSE 'ACTIVE' END,
  `revocation_command_id` = CASE WHEN `status` = 'disabled' THEN 'legacy_revocation_' || `id` ELSE NULL END,
  `revocation_reason` = CASE WHEN `status` = 'disabled' THEN COALESCE(`revocation_reason`, 'Disabled before lifecycle migration') ELSE NULL END,
  `revocation_requested_at` = CASE WHEN `status` = 'disabled' THEN CURRENT_TIMESTAMP ELSE NULL END,
  `revocation_acknowledged_at` = CASE WHEN `status` = 'disabled' THEN CURRENT_TIMESTAMP ELSE NULL END,
  `revoked_at` = CASE WHEN `status` = 'disabled' THEN CURRENT_TIMESTAMP ELSE NULL END,
  `work_state` = CASE WHEN `status` = 'disabled' THEN 'STOPPED' WHEN EXISTS (
    SELECT 1 FROM `vista_leases` WHERE `vista_leases`.`node_id` = `nodes`.`id` AND `vista_leases`.`status` = 'ACTIVE'
  ) THEN 'LEASED' ELSE 'IDLE' END;
--> statement-breakpoint
CREATE TRIGGER `nodes_no_active_lease_when_stopped`
BEFORE UPDATE OF `status`, `desired_state`, `credential_state` ON `nodes`
WHEN (NEW.`status` = 'disabled' OR NEW.`desired_state` = 'STOPPED' OR NEW.`credential_state` <> 'ACTIVE')
  AND (EXISTS (SELECT 1 FROM `vista_leases` WHERE `node_id` = NEW.`id` AND `status` = 'ACTIVE')
    OR EXISTS (SELECT 1 FROM `leases` WHERE `node_id` = NEW.`id` AND `status` = 'active'))
BEGIN
  SELECT RAISE(ABORT, 'node lifecycle transition must revoke active lease first');
END;
--> statement-breakpoint
CREATE TRIGGER `nodes_lifecycle_consistency_insert`
BEFORE INSERT ON `nodes`
WHEN (`NEW`.`status` = 'disabled' AND (`NEW`.`desired_state` <> 'STOPPED' OR `NEW`.`credential_state` = 'ACTIVE'))
  OR (`NEW`.`desired_state` = 'STOPPED' AND (`NEW`.`status` <> 'disabled' OR `NEW`.`credential_state` = 'ACTIVE'))
  OR (`NEW`.`credential_state` <> 'ACTIVE' AND `NEW`.`desired_state` <> 'STOPPED')
  OR (`NEW`.`credential_state` = 'REVOKED' AND (`NEW`.`observed_state` <> 'STOPPED' OR `NEW`.`work_state` <> 'STOPPED'))
BEGIN
  SELECT RAISE(ABORT, 'invalid node lifecycle state combination');
END;
--> statement-breakpoint
CREATE TRIGGER `nodes_lifecycle_consistency_update`
BEFORE UPDATE OF `status`, `desired_state`, `observed_state`, `credential_state`, `work_state` ON `nodes`
WHEN (`NEW`.`status` = 'disabled' AND (`NEW`.`desired_state` <> 'STOPPED' OR `NEW`.`credential_state` = 'ACTIVE'))
  OR (`NEW`.`desired_state` = 'STOPPED' AND (`NEW`.`status` <> 'disabled' OR `NEW`.`credential_state` = 'ACTIVE'))
  OR (`NEW`.`credential_state` <> 'ACTIVE' AND `NEW`.`desired_state` <> 'STOPPED')
  OR (`NEW`.`credential_state` = 'REVOKED' AND (`NEW`.`observed_state` <> 'STOPPED' OR `NEW`.`work_state` <> 'STOPPED'))
BEGIN
  SELECT RAISE(ABORT, 'invalid node lifecycle state combination');
END;
