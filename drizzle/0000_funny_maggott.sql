CREATE TABLE `app_config` (
	`key` text PRIMARY KEY NOT NULL,
	`value_enc` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `findings` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`pull_request_id` text NOT NULL,
	`review_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`path` text NOT NULL,
	`start_line` integer,
	`line` integer NOT NULL,
	`side` text DEFAULT 'RIGHT' NOT NULL,
	`severity` text NOT NULL,
	`category` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`suggestion` text,
	`rule_id` text,
	`status` text DEFAULT 'open' NOT NULL,
	`resolution` text,
	`resolved_at` integer,
	`resolved_in_review_id` text,
	`github_comment_id` integer,
	`github_thread_id` text,
	`reactions_up` integer DEFAULT 0 NOT NULL,
	`reactions_down` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`pull_request_id`) REFERENCES `pull_requests`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`review_id`) REFERENCES `reviews`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`rule_id`) REFERENCES `rules`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resolved_in_review_id`) REFERENCES `reviews`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `findings_team_id_created_at_idx` ON `findings` (`team_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `findings_team_id_resolved_at_idx` ON `findings` (`team_id`,`resolved_at`);--> statement-breakpoint
CREATE INDEX `findings_pull_request_id_status_idx` ON `findings` (`pull_request_id`,`status`);--> statement-breakpoint
CREATE INDEX `findings_repo_id_idx` ON `findings` (`repo_id`);--> statement-breakpoint
CREATE INDEX `findings_review_id_idx` ON `findings` (`review_id`);--> statement-breakpoint
CREATE INDEX `findings_rule_id_idx` ON `findings` (`rule_id`);--> statement-breakpoint
CREATE INDEX `findings_resolved_in_review_id_idx` ON `findings` (`resolved_in_review_id`);--> statement-breakpoint
CREATE INDEX `findings_github_comment_id_idx` ON `findings` (`github_comment_id`);--> statement-breakpoint
CREATE INDEX `findings_github_thread_id_idx` ON `findings` (`github_thread_id`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`dedupe_key` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 5 NOT NULL,
	`run_at` integer NOT NULL,
	`locked_at` integer,
	`locked_by` text,
	`last_error` text,
	`created_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `jobs_status_run_at_idx` ON `jobs` (`status`,`run_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_queued_dedupe_key_uq` ON `jobs` (`dedupe_key`) WHERE "jobs"."status" = 'queued' AND "jobs"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `orgs` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text,
	`installation_id` integer NOT NULL,
	`account_id` integer NOT NULL,
	`account_login` text NOT NULL,
	`account_type` text NOT NULL,
	`avatar_url` text,
	`repository_selection` text DEFAULT 'all' NOT NULL,
	`suspended_at` integer,
	`removed_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orgs_installation_id_unique` ON `orgs` (`installation_id`);--> statement-breakpoint
CREATE INDEX `orgs_team_id_idx` ON `orgs` (`team_id`);--> statement-breakpoint
CREATE INDEX `orgs_account_login_idx` ON `orgs` (lower("account_login"));--> statement-breakpoint
CREATE INDEX `orgs_account_id_idx` ON `orgs` (`account_id`);--> statement-breakpoint
CREATE TABLE `providers` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`kind` text NOT NULL,
	`label` text NOT NULL,
	`credentials_enc` text NOT NULL,
	`base_url` text,
	`last_tested_at` integer,
	`last_test_ok` integer,
	`last_test_error` text,
	`created_by_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `providers_team_id_idx` ON `providers` (`team_id`);--> statement-breakpoint
CREATE INDEX `providers_created_by_id_idx` ON `providers` (`created_by_id`);--> statement-breakpoint
CREATE TABLE `pull_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`number` integer NOT NULL,
	`github_id` integer NOT NULL,
	`title` text NOT NULL,
	`body` text,
	`author_login` text NOT NULL,
	`author_avatar_url` text,
	`state` text DEFAULT 'open' NOT NULL,
	`draft` integer DEFAULT false NOT NULL,
	`base_ref` text NOT NULL,
	`head_ref` text NOT NULL,
	`head_sha` text NOT NULL,
	`is_fork` integer DEFAULT false NOT NULL,
	`last_reviewed_sha` text,
	`summary_comment_id` integer,
	`risk_score` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`closed_at` integer,
	`merged_at` integer,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pull_requests_repo_number_uq` ON `pull_requests` (`repo_id`,`number`);--> statement-breakpoint
CREATE INDEX `pull_requests_team_id_created_at_idx` ON `pull_requests` (`team_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `pull_requests_team_id_merged_at_idx` ON `pull_requests` (`team_id`,`merged_at`);--> statement-breakpoint
CREATE TABLE `repos` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`github_id` integer NOT NULL,
	`name` text NOT NULL,
	`full_name` text NOT NULL,
	`private` integer DEFAULT false NOT NULL,
	`default_branch` text DEFAULT 'main' NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`watched` integer DEFAULT false NOT NULL,
	`removed_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repos_github_id_unique` ON `repos` (`github_id`);--> statement-breakpoint
CREATE INDEX `repos_org_id_idx` ON `repos` (`org_id`);--> statement-breakpoint
CREATE INDEX `repos_full_name_idx` ON `repos` (lower("full_name"));--> statement-breakpoint
CREATE INDEX `repos_org_id_name_idx` ON `repos` (`org_id`,lower("name"),`id`);--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`pull_request_id` text NOT NULL,
	`trigger` text NOT NULL,
	`requested_by` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`skip_reason` text,
	`mode` text,
	`base_sha` text,
	`head_sha` text NOT NULL,
	`provider_id` text,
	`provider_kind` text,
	`model` text,
	`summary` text,
	`risk_score` integer,
	`risk_rationale` text,
	`findings_count` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer,
	`output_tokens` integer,
	`cost_usd` real,
	`duration_ms` integer,
	`error` text,
	`check_run_id` integer,
	`github_review_id` integer,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`pull_request_id`) REFERENCES `pull_requests`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `reviews_team_id_created_at_idx` ON `reviews` (`team_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `reviews_repo_id_idx` ON `reviews` (`repo_id`);--> statement-breakpoint
CREATE INDEX `reviews_pull_request_id_idx` ON `reviews` (`pull_request_id`);--> statement-breakpoint
CREATE INDEX `reviews_provider_id_idx` ON `reviews` (`provider_id`);--> statement-breakpoint
CREATE TABLE `rules` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`name` text NOT NULL,
	`content` text NOT NULL,
	`path_globs` text NOT NULL,
	`source` text DEFAULT 'manual' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`evidence` text,
	`created_by_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `rules_team_id_status_idx` ON `rules` (`team_id`,`status`);--> statement-breakpoint
CREATE INDEX `rules_scope_idx` ON `rules` (`scope`,`scope_id`);--> statement-breakpoint
CREATE INDEX `rules_created_by_id_idx` ON `rules` (`created_by_id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`gh_access_token_enc` text,
	`gh_refresh_token_enc` text,
	`gh_token_expires_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sessions_user_id_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE INDEX `sessions_expires_at_idx` ON `sessions` (`expires_at`);--> statement-breakpoint
CREATE TABLE `settings` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`trigger_mode` text,
	`review_drafts` integer,
	`pr_summary` integer,
	`risk_score` integer,
	`incremental` integer,
	`learn_rules` integer,
	`provider_id` text,
	`model` text,
	`updated_by_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `settings_scope_uq` ON `settings` (`scope`,`scope_id`);--> statement-breakpoint
CREATE INDEX `settings_team_id_idx` ON `settings` (`team_id`);--> statement-breakpoint
CREATE INDEX `settings_provider_id_idx` ON `settings` (`provider_id`);--> statement-breakpoint
CREATE INDEX `settings_updated_by_id_idx` ON `settings` (`updated_by_id`);--> statement-breakpoint
CREATE TABLE `team_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`github_login` text NOT NULL,
	`role` text NOT NULL,
	`invited_by_id` text,
	`created_at` integer NOT NULL,
	`accepted_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`invited_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_invites_team_login_uq` ON `team_invites` (`team_id`,`github_login`);--> statement-breakpoint
CREATE INDEX `team_invites_github_login_idx` ON `team_invites` (`github_login`);--> statement-breakpoint
CREATE INDEX `team_invites_invited_by_id_idx` ON `team_invites` (`invited_by_id`);--> statement-breakpoint
CREATE TABLE `team_members` (
	`team_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`team_id`, `user_id`),
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `team_members_user_id_idx` ON `team_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `teams` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`created_by_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`created_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `teams_slug_unique` ON `teams` (`slug`);--> statement-breakpoint
CREATE INDEX `teams_created_by_id_idx` ON `teams` (`created_by_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`github_id` integer NOT NULL,
	`login` text NOT NULL,
	`name` text,
	`email` text,
	`avatar_url` text,
	`created_at` integer NOT NULL,
	`last_login_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_github_id_unique` ON `users` (`github_id`);--> statement-breakpoint
CREATE INDEX `users_login_idx` ON `users` (lower("login"));--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`event` text NOT NULL,
	`action` text,
	`installation_id` integer,
	`status` text NOT NULL,
	`error` text,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `webhook_deliveries_received_at_idx` ON `webhook_deliveries` (`received_at`);