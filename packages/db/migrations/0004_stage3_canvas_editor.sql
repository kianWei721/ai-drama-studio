CREATE TABLE "canvas_group" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"region" "region_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"canvas_id" text NOT NULL,
	"title" varchar(200) NOT NULL,
	"color" varchar(32) DEFAULT 'slate' NOT NULL,
	"pos_x" double precision NOT NULL,
	"pos_y" double precision NOT NULL,
	"width" double precision NOT NULL,
	"height" double precision NOT NULL,
	CONSTRAINT "canvas_group_canvas_pk" PRIMARY KEY("tenant_id","region","canvas_id","id"),
	CONSTRAINT "canvas_group_color_check" CHECK ("canvas_group"."color" in ('slate', 'sage', 'amber', 'rose', 'indigo')),
	CONSTRAINT "canvas_group_size_check" CHECK ("canvas_group"."width" > 0 and "canvas_group"."width" <= 1000000 and "canvas_group"."height" > 0 and "canvas_group"."height" <= 1000000),
	CONSTRAINT "canvas_group_pos_check" CHECK ("canvas_group"."pos_x" between -1000000 and 1000000 and "canvas_group"."pos_y" between -1000000 and 1000000)
);
--> statement-breakpoint
ALTER TABLE "node" DROP CONSTRAINT "node_managed_slot_check";--> statement-breakpoint
DROP INDEX "node_managed_slot_key";--> statement-breakpoint
ALTER TABLE "canvas" ADD COLUMN "rev" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "node" ADD COLUMN "pos_x" double precision;--> statement-breakpoint
ALTER TABLE "node" ADD COLUMN "pos_y" double precision;--> statement-breakpoint
ALTER TABLE "node" ADD COLUMN "group_id" text;--> statement-breakpoint
ALTER TABLE "canvas_group" ADD CONSTRAINT "canvas_group_canvas_fk" FOREIGN KEY ("tenant_id","region","canvas_id") REFERENCES "public"."canvas"("tenant_id","region","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node" ADD CONSTRAINT "node_group_fk" FOREIGN KEY ("tenant_id","region","canvas_id","group_id") REFERENCES "public"."canvas_group"("tenant_id","region","canvas_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "node_binding_unique_pair_key" ON "node_binding" USING btree ("canvas_id","source_node_id","target_node_id","input_slot") WHERE "node_binding"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "node_managed_slot_key" ON "node" USING btree ("canvas_id","source_shot_id","slot_role") WHERE "node"."deleted_at" is null and "node"."slot_role" is not null;--> statement-breakpoint
ALTER TABLE "canvas" ADD CONSTRAINT "canvas_rev_check" CHECK ("canvas"."rev" between 1 and 9007199254740991);--> statement-breakpoint
ALTER TABLE "node" ADD CONSTRAINT "node_pos_pair_check" CHECK (
    ("node"."pos_x" is null) = ("node"."pos_y" is null)
    and ("node"."pos_x" is null or ("node"."pos_x" between -1000000 and 1000000 and "node"."pos_y" between -1000000 and 1000000))
  );--> statement-breakpoint
ALTER TABLE "node" ADD CONSTRAINT "node_managed_slot_check" CHECK (("node"."slot_role" is null or "node"."source_shot_id" is not null));