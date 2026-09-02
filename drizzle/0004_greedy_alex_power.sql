CREATE TABLE `vista_artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text,
	`organization_id` text NOT NULL,
	`artifact_type` text NOT NULL,
	`source_type` text NOT NULL,
	`source_location` text NOT NULL,
	`revision` text,
	`filename` text,
	`content_hash` text NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`object_key` text,
	`status` text DEFAULT 'READY' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vista_artifact_job_idx` ON `vista_artifacts` (`job_id`,`artifact_type`);--> statement-breakpoint
CREATE INDEX `vista_artifact_owner_idx` ON `vista_artifacts` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `vista_artifact_hash_idx` ON `vista_artifacts` (`content_hash`);--> statement-breakpoint
CREATE TABLE `vista_coordinator_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`algorithm` text DEFAULT 'ECDSA_P256_SHA256' NOT NULL,
	`public_jwk_json` text NOT NULL,
	`private_jwk_json` text NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE INDEX `vista_coordinator_key_status_idx` ON `vista_coordinator_keys` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `vista_execution_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`vwu_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`lease_id` text NOT NULL,
	`node_id` text NOT NULL,
	`role` text NOT NULL,
	`manifest_hash` text NOT NULL,
	`input_hash` text NOT NULL,
	`artifact_hashes_json` text NOT NULL,
	`execution_config_hash` text NOT NULL,
	`output_hash` text NOT NULL,
	`output_object_key` text NOT NULL,
	`canonical_json` text NOT NULL,
	`worker_signature_base64` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text NOT NULL,
	`runtime_ms` integer NOT NULL,
	`measurements_json` text NOT NULL,
	`verification_result` text DEFAULT 'PENDING_AUDIT' NOT NULL,
	`rejection_reason` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`vwu_id`) REFERENCES `vista_vwus`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `vista_vwu_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lease_id`) REFERENCES `vista_leases`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vista_receipt_lease_uq` ON `vista_execution_receipts` (`lease_id`);--> statement-breakpoint
CREATE INDEX `vista_receipt_vwu_idx` ON `vista_execution_receipts` (`vwu_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `vista_receipt_node_idx` ON `vista_execution_receipts` (`node_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `vista_job_manifests` (
	`job_id` text PRIMARY KEY NOT NULL,
	`requester_id` text NOT NULL,
	`workload_type` text NOT NULL,
	`adapter_version` text NOT NULL,
	`display_name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`manifest_json` text NOT NULL,
	`manifest_hash` text NOT NULL,
	`status` text DEFAULT 'QUEUED' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`execution_started_at` text,
	`completed_at` text,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`requester_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vista_manifest_hash_uq` ON `vista_job_manifests` (`manifest_hash`);--> statement-breakpoint
CREATE INDEX `vista_manifest_requester_idx` ON `vista_job_manifests` (`requester_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `vista_manifest_status_idx` ON `vista_job_manifests` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `vista_leases` (
	`id` text PRIMARY KEY NOT NULL,
	`vwu_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`node_id` text NOT NULL,
	`manifest_hash` text NOT NULL,
	`attempt_number` integer NOT NULL,
	`role` text DEFAULT 'PRIMARY' NOT NULL,
	`issued_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`last_heartbeat_at` text NOT NULL,
	`execution_token_hash` text NOT NULL,
	`canonical_json` text NOT NULL,
	`coordinator_key_id` text NOT NULL,
	`coordinator_signature_base64` text NOT NULL,
	`predicted_runtime_seconds` integer NOT NULL,
	`predicted_staging_seconds` integer NOT NULL,
	`expected_accepted_cost_micros` integer NOT NULL,
	`status` text DEFAULT 'ACTIVE' NOT NULL,
	`completed_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`vwu_id`) REFERENCES `vista_vwus`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `vista_vwu_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`coordinator_key_id`) REFERENCES `vista_coordinator_keys`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vista_lease_attempt_uq` ON `vista_leases` (`attempt_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `vista_lease_active_node_uq` ON `vista_leases` (`node_id`) WHERE "vista_leases"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX `vista_lease_expiry_idx` ON `vista_leases` (`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `vista_lease_vwu_idx` ON `vista_leases` (`vwu_id`,`status`);--> statement-breakpoint
CREATE TABLE `vista_node_cache_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`content_hash` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`artifact_type` text NOT NULL,
	`source` text NOT NULL,
	`last_access_at` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vista_node_cache_hash_uq` ON `vista_node_cache_entries` (`node_id`,`content_hash`);--> statement-breakpoint
CREATE INDEX `vista_node_cache_lru_idx` ON `vista_node_cache_entries` (`node_id`,`last_access_at`);--> statement-breakpoint
CREATE TABLE `vista_node_preferences` (
	`node_id` text PRIMARY KEY NOT NULL,
	`available` integer DEFAULT false NOT NULL,
	`maximum_vram_mb` integer DEFAULT 0 NOT NULL,
	`schedule_json` text DEFAULT '{}' NOT NULL,
	`minimum_rate_micros_per_hour` integer DEFAULT 0 NOT NULL,
	`maximum_download_bytes` integer DEFAULT 10737418240 NOT NULL,
	`cache_limit_bytes` integer DEFAULT 53687091200 NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "vista_node_rate_nonnegative" CHECK("vista_node_preferences"."minimum_rate_micros_per_hour" >= 0)
);
--> statement-breakpoint
CREATE TABLE `vista_node_profiles` (
	`node_id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text,
	`readiness_status` text DEFAULT 'CHECKING' NOT NULL,
	`availability` text DEFAULT 'UNAVAILABLE' NOT NULL,
	`operating_system` text NOT NULL,
	`architecture` text NOT NULL,
	`cpu_model` text NOT NULL,
	`cpu_cores` integer NOT NULL,
	`system_ram_mb` integer NOT NULL,
	`gpu_vendor` text NOT NULL,
	`gpu_model` text NOT NULL,
	`gpu_uuid` text,
	`gpu_count` integer DEFAULT 0 NOT NULL,
	`vram_total_mb` integer DEFAULT 0 NOT NULL,
	`vram_available_mb` integer DEFAULT 0 NOT NULL,
	`driver_version` text,
	`accelerator_runtime_version` text,
	`compute_capability` text,
	`disk_available_bytes` integer NOT NULL,
	`network_upload_mbps_milli` integer DEFAULT 0 NOT NULL,
	`network_download_mbps_milli` integer DEFAULT 0 NOT NULL,
	`latency_ms` integer DEFAULT 0 NOT NULL,
	`runtime_capabilities_json` text NOT NULL,
	`benchmark_profile_json` text NOT NULL,
	`verification_capabilities_json` text NOT NULL,
	`health_report_json` text NOT NULL,
	`artifact_cache_metadata_json` text DEFAULT '{}' NOT NULL,
	`successful_leases` integer DEFAULT 0 NOT NULL,
	`failed_leases` integer DEFAULT 0 NOT NULL,
	`timed_out_leases` integer DEFAULT 0 NOT NULL,
	`verification_failures` integer DEFAULT 0 NOT NULL,
	`recent_uptime_milli` integer DEFAULT 1000 NOT NULL,
	`last_seen_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vista_node_ready_idx` ON `vista_node_profiles` (`readiness_status`,`availability`,`last_seen_at`);--> statement-breakpoint
CREATE INDEX `vista_node_owner_idx` ON `vista_node_profiles` (`owner_user_id`);--> statement-breakpoint
CREATE TABLE `vista_runtime_observations` (
	`id` text PRIMARY KEY NOT NULL,
	`vwu_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`node_id` text NOT NULL,
	`predicted_runtime_seconds` integer NOT NULL,
	`actual_runtime_ms` integer NOT NULL,
	`hardware_profile_json` text NOT NULL,
	`workload_metadata_json` text NOT NULL,
	`accepted` integer NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`vwu_id`) REFERENCES `vista_vwus`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attempt_id`) REFERENCES `vista_vwu_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vista_runtime_attempt_uq` ON `vista_runtime_observations` (`attempt_id`);--> statement-breakpoint
CREATE INDEX `vista_runtime_node_idx` ON `vista_runtime_observations` (`node_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `vista_runtime_vwu_idx` ON `vista_runtime_observations` (`vwu_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `vista_vwu_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`vwu_id` text NOT NULL,
	`node_id` text NOT NULL,
	`lease_id` text,
	`attempt_number` integer NOT NULL,
	`role` text DEFAULT 'PRIMARY' NOT NULL,
	`status` text DEFAULT 'LEASED' NOT NULL,
	`started_at` text,
	`completed_at` text,
	`receipt_id` text,
	`failure_reason` text,
	`predicted_runtime_seconds` integer NOT NULL,
	`actual_runtime_ms` integer,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`vwu_id`) REFERENCES `vista_vwus`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vista_attempt_vwu_number_role_uq` ON `vista_vwu_attempts` (`vwu_id`,`attempt_number`,`role`);--> statement-breakpoint
CREATE INDEX `vista_attempt_node_idx` ON `vista_vwu_attempts` (`node_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `vista_attempt_vwu_idx` ON `vista_vwu_attempts` (`vwu_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `vista_vwus` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`sequence_index` integer NOT NULL,
	`status` text DEFAULT 'QUEUED' NOT NULL,
	`runtime_reference_json` text NOT NULL,
	`model_references_json` text NOT NULL,
	`input_references_json` text NOT NULL,
	`entrypoint` text NOT NULL,
	`arguments_json` text NOT NULL,
	`seed` integer NOT NULL,
	`required_gpu` integer DEFAULT true NOT NULL,
	`minimum_vram_mb` integer DEFAULT 0 NOT NULL,
	`minimum_system_ram_mb` integer DEFAULT 4096 NOT NULL,
	`required_runtime` text NOT NULL,
	`required_capabilities_json` text NOT NULL,
	`estimated_work_units` integer NOT NULL,
	`estimated_runtime_reference_seconds` integer NOT NULL,
	`estimated_memory_mb` integer NOT NULL,
	`verification_mode` text DEFAULT 'DETERMINISTIC_REPLICATION' NOT NULL,
	`verification_config_json` text NOT NULL,
	`maximum_price_micros` integer NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`active_lease_id` text,
	`audit_status` text DEFAULT 'NONE' NOT NULL,
	`audit_exclude_node_id` text,
	`primary_receipt_id` text,
	`accepted_output_reference` text,
	`accepted_receipt_id` text,
	`failure_reason` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "vista_vwu_attempts_nonnegative" CHECK("vista_vwus"."attempt_count" >= 0),
	CONSTRAINT "vista_vwu_price_nonnegative" CHECK("vista_vwus"."maximum_price_micros" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vista_vwu_job_sequence_uq` ON `vista_vwus` (`job_id`,`sequence_index`);--> statement-breakpoint
CREATE INDEX `vista_vwu_queue_idx` ON `vista_vwus` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `vista_vwu_audit_queue_idx` ON `vista_vwus` (`audit_status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `vista_vwu_job_status_idx` ON `vista_vwus` (`job_id`,`status`);
--> statement-breakpoint
CREATE TRIGGER `vista_manifest_immutable_after_start`
BEFORE UPDATE OF `requester_id`, `workload_type`, `adapter_version`, `display_name`, `description`, `manifest_json`, `manifest_hash`
ON `vista_job_manifests`
WHEN OLD.`execution_started_at` IS NOT NULL OR OLD.`status` <> 'QUEUED'
BEGIN
	SELECT RAISE(ABORT, 'VISTA JobManifest is immutable after execution begins');
END;
--> statement-breakpoint
CREATE TRIGGER `vista_vwu_canonical_result_once`
BEFORE UPDATE OF `accepted_receipt_id`, `accepted_output_reference`
ON `vista_vwus`
WHEN OLD.`accepted_receipt_id` IS NOT NULL
  AND (NEW.`accepted_receipt_id` <> OLD.`accepted_receipt_id` OR NEW.`accepted_output_reference` <> OLD.`accepted_output_reference`)
BEGIN
	SELECT RAISE(ABORT, 'VISTA VWU canonical result is already accepted');
END;
