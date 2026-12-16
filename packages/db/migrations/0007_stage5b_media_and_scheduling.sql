CREATE TABLE "media_derivative" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"source_artifact_id" text NOT NULL,
	"derivative_kind" varchar(32) NOT NULL,
	"status" varchar(24) DEFAULT 'pending' NOT NULL,
	"blob_digest" varchar(64),
	"media_type" varchar(200),
	"width" integer,
	"height" integer,
	"bytes" bigint,
	"error_summary" varchar(500),
	"attempt_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "media_derivative_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "media_derivative_kind_check" CHECK ("media_derivative"."derivative_kind" in ('thumbnail_image', 'proxy_video')),
	CONSTRAINT "media_derivative_status_check" CHECK ("media_derivative"."status" in ('pending', 'ready', 'failed')),
	CONSTRAINT "media_derivative_ready_check" CHECK (
    ("media_derivative"."status" = 'ready' and "media_derivative"."blob_digest" is not null and "media_derivative"."media_type" is not null)
    or ("media_derivative"."status" <> 'ready' and "media_derivative"."blob_digest" is null)
  ),
	CONSTRAINT "media_derivative_attempt_check" CHECK ("media_derivative"."attempt_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "production_blob" (
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"blob_digest" varchar(64) NOT NULL,
	"source_kind" varchar(32) NOT NULL,
	CONSTRAINT "production_blob_pk" PRIMARY KEY("tenant_id","region","production_id","blob_digest"),
	CONSTRAINT "production_blob_source_check" CHECK ("production_blob"."source_kind" in ('upload', 'chunked_upload', 'task_output', 'proxy', 'export'))
);
--> statement-breakpoint
CREATE TABLE "upload_session" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"production_id" text NOT NULL,
	"filename" varchar(255) NOT NULL,
	"media_kind" "media_kind" NOT NULL,
	"declared_media_type" varchar(200) NOT NULL,
	"total_bytes" bigint NOT NULL,
	"chunk_size" integer NOT NULL,
	"total_chunks" integer NOT NULL,
	"expected_sha256" varchar(64) NOT NULL,
	"status" varchar(24) DEFAULT 'uploading' NOT NULL,
	"received_chunks_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"artifact_id" text,
	"blob_digest" varchar(64),
	"expires_at" timestamp with time zone NOT NULL,
	"created_by" text,
	CONSTRAINT "upload_session_scope_key" UNIQUE("tenant_id","region","id"),
	CONSTRAINT "upload_session_status_check" CHECK ("upload_session"."status" in ('uploading', 'completed', 'aborted', 'expired')),
	CONSTRAINT "upload_session_size_check" CHECK (
    "upload_session"."total_bytes" between 1 and 536870912
    and "upload_session"."chunk_size" between 1024 and 10485760
    and "upload_session"."total_chunks" between 1 and 10000
  ),
	CONSTRAINT "upload_session_sha256_check" CHECK ("upload_session"."expected_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "upload_session_completed_check" CHECK (
    ("upload_session"."status" = 'completed' and "upload_session"."artifact_id" is not null and "upload_session"."blob_digest" is not null)
    or ("upload_session"."status" <> 'completed' and "upload_session"."artifact_id" is null and "upload_session"."blob_digest" is null)
  )
);
--> statement-breakpoint
ALTER TABLE "artifact" ADD COLUMN "production_id" text;--> statement-breakpoint
ALTER TABLE "media_derivative" ADD CONSTRAINT "media_derivative_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_derivative" ADD CONSTRAINT "media_derivative_artifact_fk" FOREIGN KEY ("tenant_id","region","source_artifact_id") REFERENCES "public"."artifact"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_derivative" ADD CONSTRAINT "media_derivative_blob_fk" FOREIGN KEY ("tenant_id","region","blob_digest") REFERENCES "public"."blob"("tenant_id","region","digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_blob" ADD CONSTRAINT "production_blob_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_blob" ADD CONSTRAINT "production_blob_blob_fk" FOREIGN KEY ("tenant_id","region","blob_digest") REFERENCES "public"."blob"("tenant_id","region","digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_session" ADD CONSTRAINT "upload_session_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_session" ADD CONSTRAINT "upload_session_artifact_fk" FOREIGN KEY ("tenant_id","region","artifact_id") REFERENCES "public"."artifact"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "media_derivative_unique_key" ON "media_derivative" USING btree ("tenant_id","region","source_artifact_id","derivative_kind") WHERE "media_derivative"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "media_derivative_prod_idx" ON "media_derivative" USING btree ("tenant_id","region","production_id","source_artifact_id");--> statement-breakpoint
CREATE INDEX "production_blob_digest_idx" ON "production_blob" USING btree ("tenant_id","region","blob_digest");--> statement-breakpoint
CREATE INDEX "upload_session_prod_idx" ON "upload_session" USING btree ("tenant_id","region","production_id","status","expires_at");--> statement-breakpoint
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_production_fk" FOREIGN KEY ("tenant_id","region","production_id") REFERENCES "public"."production"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "artifact_prod_idx" ON "artifact" USING btree ("tenant_id","region","production_id");