-- Down migration for 0035_integrations_hub.
DROP INDEX IF EXISTS `integration_instances_api_token_id_idx`;
DROP INDEX IF EXISTS `integration_instances_user_id_idx`;
DROP INDEX IF EXISTS `integration_instances_user_provider_instance_idx`;
DROP TABLE IF EXISTS `integration_instances`;
DROP INDEX IF EXISTS `integration_activity_api_token_id_idx`;
DROP INDEX IF EXISTS `integration_activity_user_occurred_idx`;
DROP TABLE IF EXISTS `integration_activity`;
