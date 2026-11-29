CREATE TABLE `vitehub_webhook_deliveries` (
	`id` text PRIMARY KEY,
	`webhook` text NOT NULL,
	`owner` text,
	`key` text,
	`event` text NOT NULL,
	`body` text NOT NULL,
	`revision` integer NOT NULL,
	`count` integer NOT NULL,
	`state` text NOT NULL,
	`attempts` integer NOT NULL,
	`last_status` integer,
	`last_error` text,
	`due_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`sent_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vitehub_webhook_deliveries_pending` ON `vitehub_webhook_deliveries` (`webhook`,`key`) WHERE state = 'pending';--> statement-breakpoint
CREATE INDEX `vitehub_webhook_deliveries_webhook` ON `vitehub_webhook_deliveries` (`webhook`,`created_at`);--> statement-breakpoint
CREATE INDEX `vitehub_webhook_deliveries_state` ON `vitehub_webhook_deliveries` (`state`,`due_at`);--> statement-breakpoint
CREATE INDEX `vitehub_webhook_deliveries_owner` ON `vitehub_webhook_deliveries` (`owner`,`created_at`,`id`) WHERE owner IS NOT NULL;