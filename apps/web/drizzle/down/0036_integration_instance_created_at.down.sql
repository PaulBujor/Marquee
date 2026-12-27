-- Down migration for 0036_integration_instance_created_at.
ALTER TABLE `integration_instances` DROP COLUMN `created_at`;
