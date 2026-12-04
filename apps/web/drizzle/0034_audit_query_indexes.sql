DROP INDEX IF EXISTS `share_previews_title_type_idx`;--> statement-breakpoint
CREATE INDEX `share_previews_updated_at_idx` ON `share_previews` (`updated_at`);--> statement-breakpoint
CREATE INDEX `email_change_tokens_expires_at_idx` ON `email_change_tokens` (`expires_at`);--> statement-breakpoint
CREATE INDEX `events_user_origin_sequence_idx` ON `events` (`user_id`,`origin`,`sequence`);--> statement-breakpoint
CREATE INDEX `events_api_token_id_idx` ON `events` (`api_token_id`);--> statement-breakpoint
CREATE INDEX `media_type_refreshed_at_idx` ON `media` (`type`,`refreshed_at`);--> statement-breakpoint
CREATE INDEX `notification_log_sent_at_idx` ON `notification_log` (`sent_at`);--> statement-breakpoint
CREATE INDEX `share_preview_warms_created_at_idx` ON `share_preview_warms` (`created_at`);--> statement-breakpoint
CREATE INDEX `tracking_user_added_at_id_idx` ON `tracking` (`user_id`,`added_at`,`id`);