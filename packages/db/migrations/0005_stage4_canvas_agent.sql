CREATE TABLE "agent_audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"proposal_id" text,
	"canvas_id" text,
	"actor_user_id" text,
	"actor_role" "membership_role" NOT NULL,
	"event_kind" varchar(48) NOT NULL,
	"tool_id" varchar(100),
	"tool_version" varchar(32),
	"outcome" varchar(24) NOT NULL,
	"client_token_hash" varchar(64),
	"error_code" varchar(64),
	"error_summary" varchar(500),
	"payload_summary_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "agent_audit_log_event_kind_check" CHECK ("agent_audit_log"."event_kind" in ('context_read', 'tool_rejected', 'proposal_created', 'proposal_rejected', 'structure_confirmed', 'structure_conflict', 'execution_confirmed', 'execution_conflict', 'batch_recovered', 'audit_circuit_blocked')),
	CONSTRAINT "agent_audit_log_outcome_check" CHECK ("agent_audit_log"."outcome" in ('allowed', 'succeeded', 'rejected', 'conflict', 'failed', 'replayed', 'blocked_by_audit')),
	CONSTRAINT "agent_audit_log_token_hash_check" CHECK ("agent_audit_log"."client_token_hash" is null or "agent_audit_log"."client_token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "agent_audit_log_append_only_check" CHECK ("agent_audit_log"."deleted_at" is null and "agent_audit_log"."updated_at" = "agent_audit_log"."created_at")
);
--> statement-breakpoint
CREATE TABLE "agent_batch_item" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"proposal_id" text NOT NULL,
	"canvas_id" text NOT NULL,
	"seq" integer NOT NULL,
	"phase" varchar(24) NOT NULL,
	"item_kind" varchar(40) NOT NULL,
	"target_node_id" text,
	"idem_key" varchar(64) NOT NULL,
	"status" varchar(24) DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"linked_run_id" text,
	"linked_task_id" text,
	"last_error_code" varchar(64),
	"last_error_summary" varchar(500),
	"reconciled_at" timestamp with time zone,
	CONSTRAINT "agent_batch_item_proposal_seq_key" UNIQUE("tenant_id","region","proposal_id","seq"),
	CONSTRAINT "agent_batch_item_idem_key" UNIQUE("tenant_id","region","idem_key"),
	CONSTRAINT "agent_batch_item_seq_check" CHECK ("agent_batch_item"."seq" >= 0 and "agent_batch_item"."attempt_count" >= 0),
	CONSTRAINT "agent_batch_item_idem_check" CHECK ("agent_batch_item"."idem_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "agent_batch_item_phase_check" CHECK ("agent_batch_item"."phase" in ('structure', 'execution')),
	CONSTRAINT "agent_batch_item_kind_check" CHECK ("agent_batch_item"."item_kind" in ('canvas_command_batch', 'node_generation')),
	CONSTRAINT "agent_batch_item_status_check" CHECK ("agent_batch_item"."status" in ('pending', 'in_flight', 'completed', 'failed', 'unknown', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "agent_proposal" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"canvas_id" text NOT NULL,
	"created_by" text,
	"created_role" "membership_role" NOT NULL,
	"tool_id" varchar(100) NOT NULL,
	"tool_version" varchar(32) NOT NULL,
	"planner_mode" varchar(32) NOT NULL,
	"user_instruction" text DEFAULT '' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"base_canvas_rev" bigint NOT NULL,
	"base_state_digest" varchar(64) NOT NULL,
	"applied_canvas_rev" bigint,
	"commands_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"preview_json" jsonb NOT NULL,
	"execution_scope_node_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"estimated_points" bigint DEFAULT 0 NOT NULL,
	"estimate_currency" varchar(3) DEFAULT 'CNY' NOT NULL,
	"preview_quote_digest" varchar(64),
	"execution_quote_digest" varchar(64),
	"execution_points" bigint,
	"status" varchar(32) DEFAULT 'pending_structure' NOT NULL,
	"structure_confirm_token" varchar(128),
	"execution_confirm_token" varchar(128),
	"linked_run_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"rejected_at" timestamp with time zone,
	"rejected_by" text,
	"rejection_reason" varchar(300),
	CONSTRAINT "agent_proposal_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "agent_proposal_rev_check" CHECK (
    "agent_proposal"."base_canvas_rev" between 1 and 9007199254740991
    and ("agent_proposal"."applied_canvas_rev" is null or "agent_proposal"."applied_canvas_rev" between 1 and 9007199254740991)
  ),
	CONSTRAINT "agent_proposal_digest_check" CHECK (
    "agent_proposal"."base_state_digest" ~ '^[0-9a-f]{64}$'
    and ("agent_proposal"."preview_quote_digest" is null or "agent_proposal"."preview_quote_digest" ~ '^[0-9a-f]{64}$')
    and ("agent_proposal"."execution_quote_digest" is null or "agent_proposal"."execution_quote_digest" ~ '^[0-9a-f]{64}$')
  ),
	CONSTRAINT "agent_proposal_points_check" CHECK (
    "agent_proposal"."estimate_currency" in ('CNY', 'USD')
    and "agent_proposal"."estimated_points" between 0 and 9007199254740991
    and ("agent_proposal"."execution_points" is null or "agent_proposal"."execution_points" between 0 and 9007199254740991)
  ),
	CONSTRAINT "agent_proposal_status_check" CHECK ("agent_proposal"."status" in ('pending_structure', 'structure_applied', 'executing', 'completed', 'partially_failed', 'failed', 'rejected', 'expired')),
	CONSTRAINT "agent_proposal_planner_mode_check" CHECK ("agent_proposal"."planner_mode" in ('deterministic', 'llm_assisted')),
	CONSTRAINT "agent_proposal_tool_id_check" CHECK ("agent_proposal"."tool_id" in ('canvas.plan_replace_references', 'canvas.plan_update_prompts', 'canvas.plan_graph_patch'))
);
--> statement-breakpoint
ALTER TABLE "agent_audit_log" ADD CONSTRAINT "agent_audit_log_tenant_fk" FOREIGN KEY ("tenant_id","region") REFERENCES "public"."tenant"("tenant_id","region") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_batch_item" ADD CONSTRAINT "agent_batch_item_proposal_fk" FOREIGN KEY ("tenant_id","region","proposal_id") REFERENCES "public"."agent_proposal"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_batch_item" ADD CONSTRAINT "agent_batch_item_canvas_fk" FOREIGN KEY ("tenant_id","region","canvas_id") REFERENCES "public"."canvas"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_batch_item" ADD CONSTRAINT "agent_batch_item_task_fk" FOREIGN KEY ("tenant_id","region","linked_task_id") REFERENCES "public"."node_task"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_batch_item" ADD CONSTRAINT "agent_batch_item_run_fk" FOREIGN KEY ("tenant_id","region","canvas_id","linked_run_id") REFERENCES "public"."run"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proposal" ADD CONSTRAINT "agent_proposal_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proposal" ADD CONSTRAINT "agent_proposal_canvas_fk" FOREIGN KEY ("tenant_id","region","canvas_id") REFERENCES "public"."canvas"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proposal" ADD CONSTRAINT "agent_proposal_run_fk" FOREIGN KEY ("tenant_id","region","canvas_id","linked_run_id") REFERENCES "public"."run"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_audit_log_scope_idx" ON "agent_audit_log" USING btree ("tenant_id","region","created_at");--> statement-breakpoint
CREATE INDEX "agent_audit_log_canvas_idx" ON "agent_audit_log" USING btree ("tenant_id","region","canvas_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_proposal_canvas_idx" ON "agent_proposal" USING btree ("tenant_id","region","canvas_id","created_at");