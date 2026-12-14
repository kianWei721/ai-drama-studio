CREATE TABLE "script_analysis" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"candidate_id" text NOT NULL,
	"source_rev" bigint NOT NULL,
	"status" varchar(32) NOT NULL,
	"engine_id" varchar(128) NOT NULL,
	"template_version" varchar(64) NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"total_tokens" integer,
	"currency" varchar(3) DEFAULT 'CNY' NOT NULL,
	"points" bigint DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"validation_summary_json" jsonb NOT NULL,
	"result_json" jsonb,
	"error_summary" varchar(500),
	CONSTRAINT "script_analysis_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "script_analysis_status_check" CHECK ("script_analysis"."status" in ('succeeded', 'failed', 'rejected_schema', 'rejected_citation')),
	CONSTRAINT "script_analysis_latency_check" CHECK ("script_analysis"."latency_ms" >= 0),
	CONSTRAINT "script_analysis_tokens_check" CHECK (
    ("script_analysis"."prompt_tokens" is null or "script_analysis"."prompt_tokens" >= 0)
    and ("script_analysis"."completion_tokens" is null or "script_analysis"."completion_tokens" >= 0)
    and ("script_analysis"."total_tokens" is null or "script_analysis"."total_tokens" >= 0)
  ),
	CONSTRAINT "script_analysis_cost_check" CHECK (
    "script_analysis"."currency" in ('CNY', 'USD')
    and "script_analysis"."points" between 0 and 9007199254740991
    and "script_analysis"."cost_micros" between 0 and 9007199254740991
  )
);
--> statement-breakpoint
CREATE TABLE "script_candidate" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"title" varchar(200) NOT NULL,
	"rev" bigint DEFAULT 1 NOT NULL,
	"active_analysis_id" text,
	"status" varchar(32) DEFAULT 'draft' NOT NULL,
	CONSTRAINT "script_candidate_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "script_candidate_rev_check" CHECK ("script_candidate"."rev" between 1 and 9007199254740991),
	CONSTRAINT "script_candidate_status_check" CHECK ("script_candidate"."status" in ('draft', 'analyzed', 'promoted', 'archived'))
);
--> statement-breakpoint
CREATE TABLE "script_review_decision" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"candidate_id" text NOT NULL,
	"target_kind" varchar(32) NOT NULL,
	"target_key" varchar(128) NOT NULL,
	"decision" varchar(16) NOT NULL,
	"source_analysis_id" text,
	"source_rev" bigint NOT NULL,
	"original_snapshot_json" jsonb,
	"override_payload_json" jsonb,
	"reason" text DEFAULT '' NOT NULL,
	"decided_by" text,
	CONSTRAINT "script_review_decision_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "script_review_decision_target_kind_check" CHECK ("script_review_decision"."target_kind" in ('structure_item', 'character', 'place', 'rubric_dimension')),
	CONSTRAINT "script_review_decision_kind_check" CHECK ("script_review_decision"."decision" in ('accept', 'edit', 'reject')),
	CONSTRAINT "script_review_decision_rev_check" CHECK ("script_review_decision"."source_rev" between 1 and 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "script_revision" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"candidate_id" text NOT NULL,
	"rev" bigint NOT NULL,
	"content" text NOT NULL,
	"content_digest" varchar(64) NOT NULL,
	"target_duration_ms" integer DEFAULT 60000 NOT NULL,
	"aspect_ratio" varchar(16) DEFAULT '16:9' NOT NULL,
	"promoted_production_id" text,
	"promotion_meta_json" jsonb,
	"created_by" text,
	CONSTRAINT "script_revision_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "script_revision_candidate_rev_key" UNIQUE("tenant_id","region","candidate_id","rev"),
	CONSTRAINT "script_revision_rev_check" CHECK ("script_revision"."rev" between 1 and 9007199254740991),
	CONSTRAINT "script_revision_digest_check" CHECK ("script_revision"."content_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "script_revision_duration_check" CHECK ("script_revision"."target_duration_ms" > 0),
	CONSTRAINT "script_revision_aspect_ratio_check" CHECK ("script_revision"."aspect_ratio" in ('1:1', '4:3', '3:4', '16:9', '9:16'))
);
--> statement-breakpoint
ALTER TABLE "script_analysis" ADD CONSTRAINT "script_analysis_revision_fk" FOREIGN KEY ("tenant_id","region","candidate_id","source_rev") REFERENCES "public"."script_revision"("tenant_id","region","candidate_id","rev") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "script_candidate" ADD CONSTRAINT "script_candidate_tenant_fk" FOREIGN KEY ("tenant_id","region") REFERENCES "public"."tenant"("tenant_id","region") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "script_review_decision" ADD CONSTRAINT "script_review_decision_candidate_fk" FOREIGN KEY ("tenant_id","region","candidate_id") REFERENCES "public"."script_candidate"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "script_review_decision" ADD CONSTRAINT "script_review_decision_analysis_fk" FOREIGN KEY ("tenant_id","region","source_analysis_id") REFERENCES "public"."script_analysis"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "script_revision" ADD CONSTRAINT "script_revision_candidate_fk" FOREIGN KEY ("tenant_id","region","candidate_id") REFERENCES "public"."script_candidate"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "script_revision" ADD CONSTRAINT "script_revision_production_fk" FOREIGN KEY ("tenant_id","region","promoted_production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "script_analysis_candidate_idx" ON "script_analysis" USING btree ("tenant_id","region","candidate_id","source_rev","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "script_review_decision_active_key" ON "script_review_decision" USING btree ("tenant_id","region","candidate_id","target_kind","target_key") WHERE "script_review_decision"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "script_revision_promoted_production_key" ON "script_revision" USING btree ("tenant_id","region","promoted_production_id") WHERE "script_revision"."promoted_production_id" is not null;