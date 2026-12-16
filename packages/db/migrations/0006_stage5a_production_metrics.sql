CREATE TABLE "artifact_review" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"artifact_id" text NOT NULL,
	"decision" varchar(24) NOT NULL,
	"rework_reason" varchar(32),
	"rework_note" varchar(500) DEFAULT '' NOT NULL,
	"superseded_by_artifact_id" text,
	"is_current" boolean DEFAULT true NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_review_decision_check" CHECK ("artifact_review"."decision" in ('candidate', 'adopted', 'discarded', 'rework')),
	CONSTRAINT "artifact_review_rework_reason_check" CHECK (
    ("artifact_review"."decision" = 'rework') = ("artifact_review"."rework_reason" is not null)
    and ("artifact_review"."rework_reason" is null or "artifact_review"."rework_reason" in ('model_defect', 'requirement_change', 'manual_choice', 'technical_failure'))
  ),
	CONSTRAINT "artifact_review_superseded_check" CHECK ("artifact_review"."superseded_by_artifact_id" is null or "artifact_review"."superseded_by_artifact_id" <> "artifact_review"."artifact_id")
);
--> statement-breakpoint
CREATE TABLE "cost_reconciliation" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"task_id" text,
	"analysis_id" text,
	"vendor_job_id" text,
	"currency" varchar(3) NOT NULL,
	"cost_source" varchar(32) DEFAULT 'estimated' NOT NULL,
	"estimated_cost_micros" bigint DEFAULT 0 NOT NULL,
	"actual_cost_micros" bigint,
	"vendor_bill_ref" varchar(128),
	"reconciled_at" timestamp with time zone,
	"reconciled_by" text,
	CONSTRAINT "cost_reconciliation_subject_xor_check" CHECK (("cost_reconciliation"."task_id" is not null) <> ("cost_reconciliation"."analysis_id" is not null)),
	CONSTRAINT "cost_reconciliation_source_check" CHECK ("cost_reconciliation"."cost_source" in ('estimated', 'actual_reconciled', 'unknown')),
	CONSTRAINT "cost_reconciliation_actual_invariant_check" CHECK (
    "cost_reconciliation"."currency" in ('CNY', 'USD')
    and "cost_reconciliation"."estimated_cost_micros" between 0 and 9007199254740991
    and ("cost_reconciliation"."actual_cost_micros" is null or "cost_reconciliation"."actual_cost_micros" between 0 and 9007199254740991)
    and (
      ("cost_reconciliation"."cost_source" = 'actual_reconciled' and "cost_reconciliation"."actual_cost_micros" is not null and "cost_reconciliation"."reconciled_at" is not null)
      or ("cost_reconciliation"."cost_source" <> 'actual_reconciled' and "cost_reconciliation"."actual_cost_micros" is null and "cost_reconciliation"."reconciled_at" is null)
    )
  )
);
--> statement-breakpoint
ALTER TABLE "artifact" ADD COLUMN "parent_artifact_id" text;--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "engine_id" varchar(128);--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "media_kind" "media_kind";--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "task_kind" varchar(40);--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "difficulty_tier" varchar(32);--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "priority" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "error_code" varchar(64);--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "node_task" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifact_review" ADD CONSTRAINT "artifact_review_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_review" ADD CONSTRAINT "artifact_review_artifact_fk" FOREIGN KEY ("tenant_id","region","artifact_id") REFERENCES "public"."artifact"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_review" ADD CONSTRAINT "artifact_review_superseded_fk" FOREIGN KEY ("tenant_id","region","superseded_by_artifact_id") REFERENCES "public"."artifact"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reconciliation" ADD CONSTRAINT "cost_reconciliation_task_fk" FOREIGN KEY ("tenant_id","region","task_id") REFERENCES "public"."node_task"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reconciliation" ADD CONSTRAINT "cost_reconciliation_analysis_fk" FOREIGN KEY ("tenant_id","region","analysis_id") REFERENCES "public"."script_analysis"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "artifact_review_current_key" ON "artifact_review" USING btree ("tenant_id","region","artifact_id") WHERE "artifact_review"."is_current" = true and "artifact_review"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "artifact_review_prod_idx" ON "artifact_review" USING btree ("tenant_id","region","production_id","artifact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cost_reconciliation_task_key" ON "cost_reconciliation" USING btree ("tenant_id","region","task_id") WHERE "cost_reconciliation"."task_id" is not null and "cost_reconciliation"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "cost_reconciliation_analysis_key" ON "cost_reconciliation" USING btree ("tenant_id","region","analysis_id") WHERE "cost_reconciliation"."analysis_id" is not null and "cost_reconciliation"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "cost_reconciliation_scope_idx" ON "cost_reconciliation" USING btree ("tenant_id","region","currency","cost_source");--> statement-breakpoint
CREATE INDEX "node_task_metrics_idx" ON "node_task" USING btree ("tenant_id","region","engine_id","task_kind","difficulty_tier","status");--> statement-breakpoint
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_node_id_key" UNIQUE("tenant_id","region","canvas_id","node_id","id");--> statement-breakpoint
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_parent_not_self_check" CHECK (
    "artifact"."parent_artifact_id" is null
    or ("artifact"."canvas_id" is not null and "artifact"."node_id" is not null and "artifact"."parent_artifact_id" <> "artifact"."id")
  );--> statement-breakpoint
ALTER TABLE "node_task" ADD CONSTRAINT "node_task_priority_check" CHECK ("node_task"."priority" between 1 and 20 and "node_task"."attempt_count" >= 0);--> statement-breakpoint
ALTER TABLE "node_task" ADD CONSTRAINT "node_task_kind_check" CHECK ("node_task"."task_kind" is null or "node_task"."task_kind" in ('keyframe_image', 'motion_video', 'voice_audio', 'script_split', 'script_analysis', 'autonomous_visual', 'autonomous_prose', 'autonomous_sound'));--> statement-breakpoint
ALTER TABLE "node_task" ADD CONSTRAINT "node_task_difficulty_check" CHECK ("node_task"."difficulty_tier" is null or "node_task"."difficulty_tier" in ('ref_0_1', 'ref_2_4', 'ref_5_plus', 'short_script', 'long_script'));