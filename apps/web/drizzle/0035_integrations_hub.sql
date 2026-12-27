CREATE TABLE `integration_activity` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`api_token_id` text,
	`provider` text NOT NULL,
	`instance_id` text NOT NULL,
	`direction` text NOT NULL,
	`action` text NOT NULL,
	`media_id` text,
	`external_id` text,
	`title` text,
	`detail` text,
	`occurred_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`api_token_id`) REFERENCES `api_tokens`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `integration_activity_user_occurred_idx` ON `integration_activity` (`user_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `integration_activity_api_token_id_idx` ON `integration_activity` (`api_token_id`);--> statement-breakpoint
CREATE TABLE `integration_instances` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`api_token_id` text,
	`provider` text NOT NULL,
	`instance_id` text NOT NULL,
	`status` text DEFAULT 'ok' NOT NULL,
	`last_probe_at` integer,
	`last_run_at` integer,
	`last_applied_at` integer,
	`last_counts` text,
	`last_error` text,
	`conflicts` text,
	`sync_requested_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`api_token_id`) REFERENCES `api_tokens`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `integration_instances_user_provider_instance_idx` ON `integration_instances` (`user_id`,`provider`,`instance_id`);--> statement-breakpoint
CREATE INDEX `integration_instances_user_id_idx` ON `integration_instances` (`user_id`);--> statement-breakpoint
CREATE INDEX `integration_instances_api_token_id_idx` ON `integration_instances` (`api_token_id`);