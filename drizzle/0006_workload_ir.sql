CREATE TABLE `workloads` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`created_by` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`workload_type` text NOT NULL,
	`workload_version` text NOT NULL,
	`ir_json` text NOT NULL,
	`ir_hash` text NOT NULL,
	`status` text DEFAULT 'CREATED' NOT NULL,
	`job_id` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workloads_org_idempotency_uq` ON `workloads` (`organization_id`,`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `workloads_job_uq` ON `workloads` (`job_id`);--> statement-breakpoint
CREATE INDEX `workloads_org_created_idx` ON `workloads` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `workloads_status_idx` ON `workloads` (`status`,`updated_at`);--> statement-breakpoint
CREATE TABLE `vista_execution_plans` (
	`job_id` text PRIMARY KEY NOT NULL,
	`workload_id` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`objective` text NOT NULL,
	`logical_input_count` integer NOT NULL,
	`target_vwu_seconds` integer NOT NULL,
	`physical_vwu_count` integer NOT NULL,
	`supply_snapshot_json` text NOT NULL,
	`partition_sizes_json` text NOT NULL,
	`estimate_json` text NOT NULL,
	`status` text DEFAULT 'PLANNED' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`workload_id`) REFERENCES `workloads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vista_plan_workload_idx` ON `vista_execution_plans` (`workload_id`);--> statement-breakpoint
CREATE INDEX `vista_plan_status_idx` ON `vista_execution_plans` (`status`,`updated_at`);--> statement-breakpoint
CREATE TRIGGER `workload_ir_immutable_after_queue`
BEFORE UPDATE OF `organization_id`, `created_by`, `workload_type`, `workload_version`, `ir_json`, `ir_hash`
ON `workloads`
WHEN OLD.`status` NOT IN ('CREATED', 'VALIDATING', 'PLANNING')
BEGIN
	SELECT RAISE(ABORT, 'Workload IR is immutable after planning');
END;
