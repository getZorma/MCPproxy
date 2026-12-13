ALTER TABLE `instances` ADD `owner_user_id` binary(16);--> statement-breakpoint
CREATE INDEX `ix_instances_owner` ON `instances` (`owner_user_id`,`deleted_at`);--> statement-breakpoint
ALTER TABLE `instances` ADD CONSTRAINT `instances_owner_user_id_users_id_fkey` FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE;