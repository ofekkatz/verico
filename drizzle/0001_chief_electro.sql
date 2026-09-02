CREATE TABLE `certificates` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`manifest_hash` text NOT NULL,
	`demand_status` text NOT NULL,
	`execution_status` text NOT NULL,
	`device_status` text NOT NULL,
	`quality_status` text NOT NULL,
	`evidence_json` text NOT NULL,
	`error_bound_json` text DEFAULT '{}' NOT NULL,
	`certificate_hash` text NOT NULL,
	`status` text DEFAULT 'provisional' NOT NULL,
	`finalized_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `certificates_job_uq` ON `certificates` (`job_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `certificates_hash_uq` ON `certificates` (`certificate_hash`);--> statement-breakpoint
CREATE INDEX `certificates_org_idx` ON `certificates` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `node_reputation_events` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`job_id` text,
	`delta_milli` integer NOT NULL,
	`reason` text NOT NULL,
	`evidence_json` text DEFAULT '{}' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `node_reputation_node_idx` ON `node_reputation_events` (`node_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `proof_commitments` (
	`id` text PRIMARY KEY NOT NULL,
	`lease_id` text NOT NULL,
	`job_id` text NOT NULL,
	`node_id` text NOT NULL,
	`receipt_canonical_json` text NOT NULL,
	`receipt_signature_base64` text NOT NULL,
	`receipt_hash` text NOT NULL,
	`trace_root` text NOT NULL,
	`result_root` text NOT NULL,
	`leaf_count` integer NOT NULL,
	`total_compute_weight` integer NOT NULL,
	`challenge_seed` text NOT NULL,
	`challenge_reveal` text NOT NULL,
	`challenge_indices_json` text NOT NULL,
	`audit_samples` integer NOT NULL,
	`status` text DEFAULT 'challenged' NOT NULL,
	`opened_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`lease_id`) REFERENCES `leases`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "proof_commitment_leaf_count_positive" CHECK("proof_commitments"."leaf_count" > 0),
	CONSTRAINT "proof_commitment_weight_positive" CHECK("proof_commitments"."total_compute_weight" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `proof_commitments_lease_uq` ON `proof_commitments` (`lease_id`);--> statement-breakpoint
CREATE INDEX `proof_commitments_job_idx` ON `proof_commitments` (`job_id`);--> statement-breakpoint
CREATE TABLE `proof_openings` (
	`id` text PRIMARY KEY NOT NULL,
	`commitment_id` text NOT NULL,
	`leaf_index` integer NOT NULL,
	`opening_json` text NOT NULL,
	`opening_hash` text NOT NULL,
	`verdict` text NOT NULL,
	`failure_code` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`commitment_id`) REFERENCES `proof_commitments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `proof_openings_commitment_leaf_uq` ON `proof_openings` (`commitment_id`,`leaf_index`);--> statement-breakpoint
CREATE TABLE `provider_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`created_by` text NOT NULL,
	`token_prefix` text NOT NULL,
	`token_hash` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`expires_at` text NOT NULL,
	`used_by_node_id` text,
	`used_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_invites_hash_uq` ON `provider_invites` (`token_hash`);--> statement-breakpoint
CREATE INDEX `provider_invites_org_status_idx` ON `provider_invites` (`organization_id`,`status`);--> statement-breakpoint
CREATE TABLE `risk_cases` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text,
	`node_id` text,
	`severity` text NOT NULL,
	`category` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`summary` text NOT NULL,
	`evidence_json` text DEFAULT '{}' NOT NULL,
	`assigned_to` text,
	`resolved_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `risk_cases_status_idx` ON `risk_cases` (`status`,`severity`);--> statement-breakpoint
ALTER TABLE `jobs` ADD `manifest_json` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `manifest_hash` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `challenge_commitment` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `challenge_secret` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `requested_assurance` text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `verification_mode` text DEFAULT 'trace-economic' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `execution_assurance` text DEFAULT 'unverified' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `device_assurance` text DEFAULT 'unattributed' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `quality_assurance` text DEFAULT 'not-claimed' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `miss_probability_ppm` integer;--> statement-breakpoint
ALTER TABLE `jobs` ADD `certificate_id` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `output_root` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `challenge_window_ends_at` text;--> statement-breakpoint
ALTER TABLE `leases` ADD `accepted_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL;--> statement-breakpoint
ALTER TABLE `leases` ADD `commitment_deadline_at` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text,
	`name` text NOT NULL,
	`token_prefix` text NOT NULL,
	`token_hash` text NOT NULL,
	`public_key_jwk` text NOT NULL,
	`status` text DEFAULT 'probation' NOT NULL,
	`audit_rate_bps` integer DEFAULT 2000 NOT NULL,
	`gpu_model` text NOT NULL,
	`vram_mb` integer NOT NULL,
	`region` text NOT NULL,
	`capabilities_json` text NOT NULL,
	`trust_tier` text DEFAULT 'commodity' NOT NULL,
	`attestation_status` text DEFAULT 'unverified' NOT NULL,
	`attestation_provider` text,
	`attestation_evidence_hash` text,
	`beneficial_owner_hash` text,
	`reputation_milli` integer DEFAULT 500 NOT NULL,
	`bond_micros` integer DEFAULT 0 NOT NULL,
	`unsettled_exposure_micros` integer DEFAULT 0 NOT NULL,
	`max_unsettled_exposure_micros` integer DEFAULT 5000000 NOT NULL,
	`proof_successes` integer DEFAULT 0 NOT NULL,
	`proof_failures` integer DEFAULT 0 NOT NULL,
	`benchmark_tokens_per_second_milli` integer DEFAULT 0 NOT NULL,
	`accepted_tasks` integer DEFAULT 0 NOT NULL,
	`failed_tasks` integer DEFAULT 0 NOT NULL,
	`last_seen_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "nodes_bond_nonnegative" CHECK("__new_nodes"."bond_micros" >= 0),
	CONSTRAINT "nodes_exposure_nonnegative" CHECK("__new_nodes"."unsettled_exposure_micros" >= 0)
);
--> statement-breakpoint
-- Drizzle's generated rebuild originally attempted to select newly added columns
-- from the legacy table. Copy only legacy columns so the new security/risk
-- fields receive the reviewed defaults declared above.
INSERT INTO `__new_nodes`(
	"id", "name", "token_prefix", "token_hash", "public_key_jwk", "status",
	"audit_rate_bps", "gpu_model", "vram_mb", "region", "capabilities_json",
	"benchmark_tokens_per_second_milli", "accepted_tasks", "failed_tasks",
	"last_seen_at", "created_at"
) SELECT
	"id", "name", "token_prefix", "token_hash", "public_key_jwk", "status",
	"audit_rate_bps", "gpu_model", "vram_mb", "region", "capabilities_json",
	"benchmark_tokens_per_second_milli", "accepted_tasks", "failed_tasks",
	"last_seen_at", "created_at"
FROM `nodes`;--> statement-breakpoint
DROP TABLE `nodes`;--> statement-breakpoint
ALTER TABLE `__new_nodes` RENAME TO `nodes`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `nodes_token_hash_uq` ON `nodes` (`token_hash`);--> statement-breakpoint
CREATE INDEX `nodes_status_idx` ON `nodes` (`status`);--> statement-breakpoint
CREATE INDEX `nodes_org_idx` ON `nodes` (`organization_id`);--> statement-breakpoint
ALTER TABLE `receipts` ADD `manifest_hash` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `receipts` ADD `result_root` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `receipts` ADD `trace_root` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `receipts` ADD `trace_leaf_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `receipts` ADD `total_compute_weight` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `receipts` ADD `commitment_hash` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `receipts` ADD `challenge_seed` text;--> statement-breakpoint
ALTER TABLE `receipts` ADD `verification_mode` text DEFAULT 'trace-economic' NOT NULL;--> statement-breakpoint
ALTER TABLE `receipts` ADD `attestation_evidence_hash` text;
