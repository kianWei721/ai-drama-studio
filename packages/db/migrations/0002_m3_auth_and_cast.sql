CREATE TYPE "public"."membership_role" AS ENUM('owner', 'editor', 'reviewer');--> statement-breakpoint
CREATE TABLE "app_user" (
	"id" text PRIMARY KEY NOT NULL,
	"region" "region_code" NOT NULL,
	"email_normalized" varchar(254) NOT NULL,
	"display_name" varchar(120) NOT NULL,
	"password_hash" text NOT NULL,
	"status" varchar(32) DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "app_user_id_region_key" UNIQUE("id","region"),
	CONSTRAINT "app_user_status_check" CHECK ("app_user"."status" in ('active', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "membership" (
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"user_id" text NOT NULL,
	"role" "membership_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "membership_pk" PRIMARY KEY("tenant_id","region","user_id")
);
--> statement-breakpoint
CREATE TABLE "shot_cast" (
	"shot_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"look_id" text,
	"place_id" text,
	"preset_id" varchar(64),
	"prompt_digest" varchar(64),
	CONSTRAINT "shot_cast_pk" PRIMARY KEY("tenant_id","region","shot_id")
);
--> statement-breakpoint
CREATE TABLE "shot_cast_item" (
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"shot_id" text NOT NULL,
	"asset_kind" varchar(32) NOT NULL,
	"asset_id" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "shot_cast_item_pk" PRIMARY KEY("tenant_id","region","shot_id","asset_kind","asset_id"),
	CONSTRAINT "shot_cast_item_kind_check" CHECK ("shot_cast_item"."asset_kind" in ('character_variant', 'prop')),
	CONSTRAINT "shot_cast_item_position_check" CHECK ("shot_cast_item"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "user_session" (
	"id" text PRIMARY KEY NOT NULL,
	"region" "region_code" NOT NULL,
	"user_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_session_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "membership" ADD CONSTRAINT "membership_tenant_fk" FOREIGN KEY ("tenant_id","region") REFERENCES "public"."tenant"("tenant_id","region") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership" ADD CONSTRAINT "membership_user_fk" FOREIGN KEY ("user_id","region") REFERENCES "public"."app_user"("id","region") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shot_cast" ADD CONSTRAINT "shot_cast_shot_fk" FOREIGN KEY ("tenant_id","region","shot_id") REFERENCES "public"."shot"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shot_cast" ADD CONSTRAINT "shot_cast_look_fk" FOREIGN KEY ("tenant_id","region","look_id") REFERENCES "public"."look"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shot_cast" ADD CONSTRAINT "shot_cast_place_fk" FOREIGN KEY ("tenant_id","region","place_id") REFERENCES "public"."place"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shot_cast_item" ADD CONSTRAINT "shot_cast_item_cast_fk" FOREIGN KEY ("tenant_id","region","shot_id") REFERENCES "public"."shot_cast"("tenant_id","region","shot_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_session" ADD CONSTRAINT "user_session_membership_fk" FOREIGN KEY ("tenant_id","region","user_id") REFERENCES "public"."membership"("tenant_id","region","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_user_region_email_key" ON "app_user" USING btree ("region","email_normalized") WHERE "app_user"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "user_session_user_idx" ON "user_session" USING btree ("region","user_id");--> statement-breakpoint
CREATE INDEX "ledger_scope_idx" ON "ledger" USING btree ("tenant_id","region");