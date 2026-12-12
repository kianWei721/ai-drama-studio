CREATE TABLE "look" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"name" varchar(200) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"palette" varchar(500) DEFAULT '' NOT NULL,
	"lighting" varchar(500) DEFAULT '' NOT NULL,
	CONSTRAINT "look_scope_key" UNIQUE("tenant_id","region","id")
);
--> statement-breakpoint
CREATE TABLE "place" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"name" varchar(200) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"reference_artifact_ids" text[] DEFAULT '{}' NOT NULL,
	CONSTRAINT "place_scope_key" UNIQUE("tenant_id","region","id")
);
--> statement-breakpoint
CREATE TABLE "prop" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"name" varchar(200) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"reference_artifact_ids" text[] DEFAULT '{}' NOT NULL,
	CONSTRAINT "prop_scope_key" UNIQUE("tenant_id","region","id")
);
--> statement-breakpoint
ALTER TABLE "episode" ADD COLUMN "aspect_ratio" varchar(16) DEFAULT '16:9' NOT NULL;--> statement-breakpoint
ALTER TABLE "look" ADD CONSTRAINT "look_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "place" ADD CONSTRAINT "place_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prop" ADD CONSTRAINT "prop_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character_variant" ADD CONSTRAINT "character_variant_scope_key" UNIQUE("tenant_id","region","id");--> statement-breakpoint
ALTER TABLE "episode" ADD CONSTRAINT "episode_aspect_ratio_check" CHECK ("episode"."aspect_ratio" in ('1:1', '4:3', '3:4', '16:9', '9:16'));