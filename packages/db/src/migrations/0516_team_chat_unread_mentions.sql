ALTER TABLE "team_chat_members" ADD COLUMN "last_read_at" timestamp (3) with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "team_chat_members" ADD COLUMN "last_read_message_id" uuid;--> statement-breakpoint
ALTER TABLE "team_chat_messages" ADD COLUMN "mentioned_user_ids" text[] DEFAULT '{}'::text[] NOT NULL;