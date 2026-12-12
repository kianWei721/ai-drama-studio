CREATE TYPE "public"."ledger_kind" AS ENUM('reserve', 'settle', 'refund', 'grant', 'expire');--> statement-breakpoint
CREATE TYPE "public"."media_kind" AS ENUM('image', 'video', 'audio', 'text');--> statement-breakpoint
CREATE TYPE "public"."node_intent" AS ENUM('produce', 'import', 'derive', 'compose', 'analyze', 'draft');--> statement-breakpoint
CREATE TYPE "public"."node_kind" AS ENUM('visual', 'prose', 'sound', 'frame', 'script', 'stage', 'cut', 'note');--> statement-breakpoint
CREATE TYPE "public"."region_code" AS ENUM('cn', 'global');--> statement-breakpoint
CREATE TYPE "public"."run_status" AS ENUM('pending', 'planning', 'running', 'paused', 'succeeded', 'partially_failed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."shot_angle" AS ENUM('eye_level', 'high', 'low', 'birds_eye', 'dutch', 'over_shoulder', 'pov', 'profile');--> statement-breakpoint
CREATE TYPE "public"."shot_size" AS ENUM('extreme_wide', 'wide', 'full', 'medium_full', 'medium', 'medium_close', 'close', 'extreme_close', 'insert');--> statement-breakpoint
CREATE TYPE "public"."shot_slot_role" AS ENUM('script', 'keyframe', 'motion', 'voice');--> statement-breakpoint
CREATE TYPE "public"."shot_status" AS ENUM('draft', 'queued', 'rendering', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."task_status" AS ENUM('queued', 'submitted', 'running', 'retrying', 'succeeded', 'failed', 'canceled', 'skipped');--> statement-breakpoint
CREATE TABLE "artifact" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"task_id" text,
	"canvas_id" text,
	"node_id" text,
	"rev" bigint,
	"blob_digest" varchar(64) NOT NULL,
	"media_kind" "media_kind" NOT NULL,
	"media_type" varchar(200) NOT NULL,
	CONSTRAINT "artifact_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "artifact_task_key" UNIQUE("task_id"),
	CONSTRAINT "artifact_node_rev_key" UNIQUE("tenant_id","region","canvas_id","node_id","rev"),
	CONSTRAINT "artifact_node_rev_check" CHECK (
    ("artifact"."task_id" is null and "artifact"."canvas_id" is null and "artifact"."node_id" is null and "artifact"."rev" is null)
    or ("artifact"."task_id" is not null and "artifact"."canvas_id" is not null and "artifact"."node_id" is not null
      and "artifact"."rev" is not null and "artifact"."rev" between 1 and 9007199254740991)
  )
);
--> statement-breakpoint
CREATE TABLE "blob" (
	"digest" varchar(64) NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"storage_key" text NOT NULL,
	"ref_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "blob_scope_pk" PRIMARY KEY("tenant_id","region","digest"),
	CONSTRAINT "blob_digest_check" CHECK ("blob"."digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "blob_ref_count_check" CHECK ("blob"."ref_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "canvas" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"title" varchar(200) NOT NULL,
	CONSTRAINT "canvas_scope_key" UNIQUE("tenant_id","region","id")
);
--> statement-breakpoint
CREATE TABLE "character" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"name" varchar(200) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	CONSTRAINT "character_scope_key" UNIQUE("tenant_id","region","id")
);
--> statement-breakpoint
CREATE TABLE "character_variant" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"character_id" text NOT NULL,
	"name" varchar(200) NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"reference_artifact_ids" text[] DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "episode" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"position" integer NOT NULL,
	"title" varchar(200) NOT NULL,
	"target_duration_ms" integer DEFAULT 30000 NOT NULL,
	CONSTRAINT "episode_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "episode_position_check" CHECK ("episode"."position" >= 0),
	CONSTRAINT "episode_duration_check" CHECK ("episode"."target_duration_ms" > 0)
);
--> statement-breakpoint
CREATE TABLE "ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"task_id" text,
	"kind" "ledger_kind" NOT NULL,
	"idem_key" text NOT NULL,
	"currency" varchar(3) NOT NULL,
	"cost_micros" bigint NOT NULL,
	"points" bigint NOT NULL,
	"settled_points" bigint,
	CONSTRAINT "ledger_scope_idem_key" UNIQUE("tenant_id","region","idem_key"),
	CONSTRAINT "ledger_task_phase_check" CHECK (("ledger"."task_id" is not null) = ("ledger"."kind" in ('reserve', 'settle', 'refund'))),
	CONSTRAINT "ledger_amount_check" CHECK (
    "ledger"."currency" in ('CNY', 'USD')
    and "ledger"."cost_micros" between 0 and 9007199254740991
    and "ledger"."points" between -9007199254740991 and 9007199254740991
    and case
      when "ledger"."kind" in ('reserve', 'expire') then "ledger"."points" <= 0
      when "ledger"."kind" = 'settle' then "ledger"."points" = 0
      else "ledger"."points" >= 0
    end
    and case
      when "ledger"."kind" = 'settle' then "ledger"."settled_points" is not null and "ledger"."settled_points" between 0 and 9007199254740991
      else "ledger"."settled_points" is null
    end
  ),
	CONSTRAINT "ledger_audit_check" CHECK ("ledger"."deleted_at" is null and "ledger"."updated_at" = "ledger"."created_at")
);
--> statement-breakpoint
CREATE TABLE "node" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"canvas_id" text NOT NULL,
	"source_shot_id" text,
	"slot_role" "shot_slot_role",
	"kind" "node_kind" NOT NULL,
	"intent" "node_intent" NOT NULL,
	"title" varchar(200) NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"engine_ref" jsonb,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "node_canvas_pk" PRIMARY KEY("tenant_id","region","canvas_id","id"),
	CONSTRAINT "node_managed_slot_check" CHECK (("node"."source_shot_id" is null) = ("node"."slot_role" is null)),
	CONSTRAINT "node_kind_intent_check" CHECK (("node"."kind" = 'visual' and "node"."intent" in ('produce', 'import', 'derive')) or ("node"."kind" = 'prose' and "node"."intent" in ('produce', 'import', 'analyze')) or ("node"."kind" = 'sound' and "node"."intent" in ('produce', 'import', 'derive')) or ("node"."kind" = 'frame' and "node"."intent" in ('draft')) or ("node"."kind" = 'script' and "node"."intent" in ('produce', 'import', 'draft')) or ("node"."kind" = 'stage' and "node"."intent" in ('produce')) or ("node"."kind" = 'cut' and "node"."intent" in ('compose')) or ("node"."kind" = 'note' and "node"."intent" in ('draft'))),
	CONSTRAINT "node_engine_intent_check" CHECK (
    ("node"."intent" <> 'produce' or coalesce(jsonb_typeof("node"."engine_ref") = 'object', false))
    and ("node"."intent" <> 'import' or "node"."engine_ref" is null)
  )
);
--> statement-breakpoint
CREATE TABLE "node_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"canvas_id" text NOT NULL,
	"source_node_id" text NOT NULL,
	"target_node_id" text NOT NULL,
	"input_slot" varchar(100) NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "node_binding_position_check" CHECK ("node_binding"."position" >= 0),
	CONSTRAINT "node_binding_self_check" CHECK ("node_binding"."source_node_id" <> "node_binding"."target_node_id")
);
--> statement-breakpoint
CREATE TABLE "node_state" (
	"node_id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"canvas_id" text NOT NULL,
	"rev" bigint DEFAULT 0 NOT NULL,
	"dirty" boolean DEFAULT true NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"consumed" jsonb,
	"status" "shot_status" DEFAULT 'draft' NOT NULL,
	"primary_artifact_id" text,
	CONSTRAINT "node_state_canvas_pk" PRIMARY KEY("tenant_id","region","canvas_id","node_id"),
	CONSTRAINT "node_state_rev_check" CHECK ("node_state"."rev" between 0 and 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "node_task" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"canvas_id" text NOT NULL,
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"idem_key" text NOT NULL,
	"status" "task_status" DEFAULT 'queued' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"vendor_job_id" text,
	CONSTRAINT "node_task_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "node_task_scope_idem_key" UNIQUE("tenant_id","region","idem_key"),
	CONSTRAINT "node_task_artifact_key" UNIQUE("tenant_id","region","canvas_id","node_id","id"),
	CONSTRAINT "node_task_progress_check" CHECK ("node_task"."progress" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "production" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"title" varchar(200) NOT NULL,
	CONSTRAINT "production_scope_key" UNIQUE("tenant_id","region","id")
);
--> statement-breakpoint
CREATE TABLE "run" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"canvas_id" text NOT NULL,
	"status" "run_status" DEFAULT 'pending' NOT NULL,
	"scope_json" jsonb NOT NULL,
	"plan_json" jsonb NOT NULL,
	CONSTRAINT "run_canvas_key" UNIQUE("tenant_id","region","canvas_id","id")
);
--> statement-breakpoint
CREATE TABLE "shot" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"episode_id" text NOT NULL,
	"position" integer NOT NULL,
	"title" varchar(200) NOT NULL,
	"script" text DEFAULT '' NOT NULL,
	"storyboard" text DEFAULT '' NOT NULL,
	"dialogue" text DEFAULT '' NOT NULL,
	"shot_size" "shot_size" NOT NULL,
	"shot_angle" "shot_angle" NOT NULL,
	"duration_ms" integer NOT NULL,
	"status" "shot_status" DEFAULT 'draft' NOT NULL,
	"primary_artifact_id" text,
	CONSTRAINT "shot_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "shot_position_check" CHECK ("shot"."position" >= 0),
	CONSTRAINT "shot_duration_check" CHECK ("shot"."duration_ms" > 0)
);
--> statement-breakpoint
CREATE TABLE "tenant" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"region" "region_code" NOT NULL,
	"name" varchar(200) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tenant_region_key" UNIQUE("tenant_id","region")
);
--> statement-breakpoint
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_task_fk" FOREIGN KEY ("tenant_id","region","task_id") REFERENCES "public"."node_task"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_task_node_fk" FOREIGN KEY ("tenant_id","region","canvas_id","node_id","task_id") REFERENCES "public"."node_task"("tenant_id","region","canvas_id","node_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_blob_fk" FOREIGN KEY ("tenant_id","region","blob_digest") REFERENCES "public"."blob"("tenant_id","region","digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob" ADD CONSTRAINT "blob_tenant_fk" FOREIGN KEY ("tenant_id","region") REFERENCES "public"."tenant"("tenant_id","region") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "canvas" ADD CONSTRAINT "canvas_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character" ADD CONSTRAINT "character_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character_variant" ADD CONSTRAINT "character_variant_character_fk" FOREIGN KEY ("tenant_id","region","character_id") REFERENCES "public"."character"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "episode" ADD CONSTRAINT "episode_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger" ADD CONSTRAINT "ledger_task_fk" FOREIGN KEY ("tenant_id","region","task_id") REFERENCES "public"."node_task"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node" ADD CONSTRAINT "node_canvas_fk" FOREIGN KEY ("tenant_id","region","canvas_id") REFERENCES "public"."canvas"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node" ADD CONSTRAINT "node_shot_fk" FOREIGN KEY ("tenant_id","region","source_shot_id") REFERENCES "public"."shot"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_binding" ADD CONSTRAINT "node_binding_source_fk" FOREIGN KEY ("tenant_id","region","canvas_id","source_node_id") REFERENCES "public"."node"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_binding" ADD CONSTRAINT "node_binding_target_fk" FOREIGN KEY ("tenant_id","region","canvas_id","target_node_id") REFERENCES "public"."node"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_state" ADD CONSTRAINT "node_state_node_fk" FOREIGN KEY ("tenant_id","region","canvas_id","node_id") REFERENCES "public"."node"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_state" ADD CONSTRAINT "node_state_artifact_fk" FOREIGN KEY ("tenant_id","region","primary_artifact_id") REFERENCES "public"."artifact"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_task" ADD CONSTRAINT "node_task_node_fk" FOREIGN KEY ("tenant_id","region","canvas_id","node_id") REFERENCES "public"."node"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_task" ADD CONSTRAINT "node_task_run_fk" FOREIGN KEY ("tenant_id","region","canvas_id","run_id") REFERENCES "public"."run"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production" ADD CONSTRAINT "production_tenant_fk" FOREIGN KEY ("tenant_id","region") REFERENCES "public"."tenant"("tenant_id","region") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run" ADD CONSTRAINT "run_canvas_fk" FOREIGN KEY ("tenant_id","region","canvas_id") REFERENCES "public"."canvas"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shot" ADD CONSTRAINT "shot_episode_fk" FOREIGN KEY ("tenant_id","region","episode_id") REFERENCES "public"."episode"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "episode_position_key" ON "episode" USING btree ("production_id","position") WHERE "episode"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_task_phase_key" ON "ledger" USING btree ("tenant_id","region","task_id","kind") WHERE "ledger"."kind" in ('reserve', 'settle', 'refund');--> statement-breakpoint
CREATE UNIQUE INDEX "node_managed_slot_key" ON "node" USING btree ("canvas_id","source_shot_id","slot_role") WHERE "node"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "node_binding_input_key" ON "node_binding" USING btree ("canvas_id","target_node_id","input_slot","position") WHERE "node_binding"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "shot_position_key" ON "shot" USING btree ("episode_id","position") WHERE "shot"."deleted_at" is null;
