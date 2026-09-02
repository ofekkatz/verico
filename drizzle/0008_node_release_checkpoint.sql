CREATE TABLE `node_release_checkpoints` (
	`repository` text PRIMARY KEY NOT NULL,
	`index_sequence` integer NOT NULL,
	`metadata_digest` text NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	CONSTRAINT `node_release_checkpoint_repository` CHECK (`repository` = 'verico-node'),
	CONSTRAINT `node_release_checkpoint_sequence` CHECK (`index_sequence` >= 1),
	CONSTRAINT `node_release_checkpoint_digest` CHECK (length(`metadata_digest`) = 64 AND `metadata_digest` NOT GLOB '*[^0-9a-f]*')
);
