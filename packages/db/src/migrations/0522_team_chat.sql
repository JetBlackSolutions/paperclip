-- The fork's Team Chat migration, first numbered 0515. Renumbered to 0522 when
-- the fork merged upstream's 0514-0520 (v2026.1214.0). Databases that already
-- applied it as 0515 see this file as pending, so every statement is idempotent.
CREATE TABLE IF NOT EXISTS "team_chat_members" (
	"company_id" uuid NOT NULL,
	"room_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "team_chat_members_company_id_room_id_user_id_pk" PRIMARY KEY("company_id","room_id","user_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "team_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"room_id" uuid NOT NULL,
	"author_user_id" text NOT NULL,
	"body" text NOT NULL,
	"client_id" uuid NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_chat_messages_retry_unique" UNIQUE("company_id","room_id","author_user_id","client_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "team_chat_rooms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"dm_key" text,
	"channel_key" text,
	"name" text,
	"visibility" text,
	"created_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_chat_rooms_company_id_unique" UNIQUE("company_id","id"),
	CONSTRAINT "team_chat_rooms_dm_unique" UNIQUE("company_id","dm_key"),
	CONSTRAINT "team_chat_rooms_channel_unique" UNIQUE("company_id","channel_key")
);
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'team_chat_members_room_fk') THEN
		ALTER TABLE "team_chat_members" ADD CONSTRAINT "team_chat_members_room_fk" FOREIGN KEY ("company_id","room_id") REFERENCES "public"."team_chat_rooms"("company_id","id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'team_chat_messages_room_fk') THEN
		ALTER TABLE "team_chat_messages" ADD CONSTRAINT "team_chat_messages_room_fk" FOREIGN KEY ("company_id","room_id") REFERENCES "public"."team_chat_rooms"("company_id","id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'team_chat_rooms_company_id_companies_id_fk') THEN
		ALTER TABLE "team_chat_rooms" ADD CONSTRAINT "team_chat_rooms_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_chat_members_lookup_idx" ON "team_chat_members" USING btree ("company_id","user_id","room_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_chat_messages_history_idx" ON "team_chat_messages" USING btree ("company_id","room_id","created_at","id");