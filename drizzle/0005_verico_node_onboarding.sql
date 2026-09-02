CREATE TABLE `node_pairing_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`device_code_hash` text NOT NULL,
	`user_code` text NOT NULL,
	`public_key_jwk_json` text NOT NULL,
	`protocol_version` integer NOT NULL,
	`agent_version` text NOT NULL,
	`platform` text NOT NULL,
	`architecture` text NOT NULL,
	`status` text DEFAULT 'PENDING' NOT NULL,
	`onboarding_state` text DEFAULT 'PAIRING' NOT NULL,
	`error_code` text,
	`organization_id` text,
	`approved_by` text,
	`provider_invite_id` text,
	`node_id` text,
	`expires_at` text NOT NULL,
	`approved_at` text,
	`exchanged_at` text,
	`registered_at` text,
	`compute_consent_at` text,
	`last_report_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`provider_invite_id`) REFERENCES `provider_invites`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `node_pairing_device_hash_uq` ON `node_pairing_sessions` (`device_code_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `node_pairing_user_code_uq` ON `node_pairing_sessions` (`user_code`);--> statement-breakpoint
CREATE UNIQUE INDEX `node_pairing_invite_uq` ON `node_pairing_sessions` (`provider_invite_id`);--> statement-breakpoint
CREATE INDEX `node_pairing_org_status_idx` ON `node_pairing_sessions` (`organization_id`,`status`);--> statement-breakpoint
CREATE INDEX `node_pairing_expiry_idx` ON `node_pairing_sessions` (`status`,`expires_at`);
