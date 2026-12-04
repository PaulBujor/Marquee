-- Down migration for 0026_admin_role_and_audit_log.
-- Drops the admin audit table and removes the admin role column from users.
ALTER TABLE `users` DROP COLUMN `role`;
DROP INDEX IF EXISTS `admin_audit_target_idx`;
DROP INDEX IF EXISTS `admin_audit_created_at_idx`;
DROP TABLE IF EXISTS `admin_audit`;
