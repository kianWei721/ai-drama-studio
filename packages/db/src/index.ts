import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, foreignKey, integer, jsonb, pgEnum, pgTable,
  primaryKey, text, timestamp, unique, uniqueIndex, uuid, varchar,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  ALLOWED_KIND_INTENT, CURRENCIES, MEDIA_KINDS, NODE_INTENTS, NODE_KINDS, REGION_CODES, RUN_STATUSES,
  SHOT_ANGLES, SHOT_SIZES, SHOT_SLOT_ROLES, SHOT_STATUSES, TASK_STATUSES,
} from '@ai-drama-studio/contracts';
import type { CanonicalParams, ConsumedRevision, Currency, EngineRef } from '@ai-drama-studio/contracts';

const regionCode = pgEnum('region_code', REGION_CODES);
const nodeKind = pgEnum('node_kind', NODE_KINDS);
const nodeIntent = pgEnum('node_intent', NODE_INTENTS);
const mediaKind = pgEnum('media_kind', MEDIA_KINDS);
const shotSize = pgEnum('shot_size', SHOT_SIZES);
const shotAngle = pgEnum('shot_angle', SHOT_ANGLES);
const shotStatus = pgEnum('shot_status', SHOT_STATUSES);
const shotSlotRole = pgEnum('shot_slot_role', SHOT_SLOT_ROLES);
const runStatus = pgEnum('run_status', RUN_STATUSES);
const taskStatus = pgEnum('task_status', TASK_STATUSES);

function timestamps() {
  return {
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  };
}

function scopedColumns() {
  return { tenantId: uuid('tenant_id').notNull(), region: regionCode().notNull(), ...timestamps() };
}

type ScopeColumns = { tenantId: AnyPgColumn; region: AnyPgColumn };

function scopedUnique(name: string, table: ScopeColumns, id: AnyPgColumn) {
  return unique(name).on(table.tenantId, table.region, id);
}

function scopedForeignKey(
  name: string, child: ScopeColumns, parent: ScopeColumns, local: AnyPgColumn, remote: AnyPgColumn,
) {
  return foreignKey({
    name,
    columns: [child.tenantId, child.region, local],
    foreignColumns: [parent.tenantId, parent.region, remote],
  });
}

export const tenant = pgTable('tenant', {
  tenantId: uuid('tenant_id').defaultRandom().primaryKey(),
  region: regionCode().notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  ...timestamps(),
}, (t) => [unique('tenant_region_key').on(t.tenantId, t.region)]);

function tenantForeignKey(name: string, table: ScopeColumns) {
  return foreignKey({
    name,
    columns: [table.tenantId, table.region],
    foreignColumns: [tenant.tenantId, tenant.region],
  });
}

export const production = pgTable('production', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  title: varchar('title', { length: 200 }).notNull(),
}, (t) => [
  scopedUnique('production_scope_key', t, t.id),
  tenantForeignKey('production_tenant_fk', t),
]);

export const episode = pgTable('episode', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  productionId: uuid('production_id').notNull(),
  position: integer('position').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
}, (t) => [
  scopedUnique('episode_scope_key', t, t.id),
  scopedForeignKey('episode_production_fk', t, production, t.productionId, production.id),
  uniqueIndex('episode_position_key').on(t.productionId, t.position).where(sql`${t.deletedAt} is null`),
  check('episode_position_check', sql`${t.position} >= 0`),
]);

export const shot = pgTable('shot', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  episodeId: uuid('episode_id').notNull(),
  position: integer('position').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  script: text('script').notNull().default(''),
  storyboard: text('storyboard').notNull().default(''),
  dialogue: text('dialogue').notNull().default(''),
  shotSize: shotSize('shot_size').notNull(),
  shotAngle: shotAngle('shot_angle').notNull(),
  durationSeconds: integer('duration_seconds').notNull(),
  status: shotStatus().notNull().default('draft'),
  // 镜头和产物经节点互相引用，由数据库附加约束脚本建立外键。
  primaryArtifactId: uuid('primary_artifact_id'),
}, (t) => [
  scopedUnique('shot_scope_key', t, t.id),
  scopedForeignKey('shot_episode_fk', t, episode, t.episodeId, episode.id),
  uniqueIndex('shot_position_key').on(t.episodeId, t.position).where(sql`${t.deletedAt} is null`),
  check('shot_position_check', sql`${t.position} >= 0`),
  check('shot_duration_check', sql`${t.durationSeconds} between 1 and 120`),
]);

export const character = pgTable('character', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  productionId: uuid('production_id').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description').notNull().default(''),
}, (t) => [
  scopedUnique('character_scope_key', t, t.id),
  scopedForeignKey('character_production_fk', t, production, t.productionId, production.id),
]);

export const characterVariant = pgTable('character_variant', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  characterId: uuid('character_id').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description').notNull().default(''),
  referenceArtifactIds: uuid('reference_artifact_ids').array().notNull().default(sql`'{}'`),
}, (t) => [
  scopedForeignKey('character_variant_character_fk', t, character, t.characterId, character.id),
]);

export const canvas = pgTable('canvas', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  productionId: uuid('production_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
}, (t) => [
  scopedUnique('canvas_scope_key', t, t.id),
  scopedForeignKey('canvas_production_fk', t, production, t.productionId, production.id),
]);

export const node = pgTable('node', {
  // 受管节点使用可重放的文本标识，自由节点可以使用自动生成的标识。
  id: text('id').default(sql`gen_random_uuid()::text`).notNull(),
  ...scopedColumns(),
  canvasId: uuid('canvas_id').notNull(),
  sourceShotId: uuid('source_shot_id'),
  slotRole: shotSlotRole('slot_role'),
  kind: nodeKind().notNull(),
  intent: nodeIntent().notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  text: text('text').notNull().default(''),
  engineRef: jsonb('engine_ref').$type<EngineRef>(),
  params: jsonb('params').$type<CanonicalParams>().notNull().default({}),
}, (t) => [
  primaryKey({ name: 'node_canvas_pk', columns: [t.tenantId, t.region, t.canvasId, t.id] }),
  scopedForeignKey('node_canvas_fk', t, canvas, t.canvasId, canvas.id),
  scopedForeignKey('node_shot_fk', t, shot, t.sourceShotId, shot.id),
  uniqueIndex('node_managed_slot_key').on(t.canvasId, t.sourceShotId, t.slotRole).where(sql`${t.deletedAt} is null`),
  check('node_managed_slot_check', sql`(${t.sourceShotId} is null) = (${t.slotRole} is null)`),
  check('node_kind_intent_check', sql.join(NODE_KINDS.map((kind) =>
    sql`(${t.kind} = ${sql.raw(`'${kind}'`)} and ${t.intent} in (${sql.join(
      ALLOWED_KIND_INTENT[kind].map((intent) => sql.raw(`'${intent}'`)), sql`, `,
    )}))`), sql` or `)),
  check('node_engine_intent_check', sql`
    (${t.intent} <> 'produce' or coalesce(jsonb_typeof(${t.engineRef}) = 'object', false))
    and (${t.intent} <> 'import' or ${t.engineRef} is null)
  `),
]);

function canvasNodeForeignKey(
  name: string, child: ScopeColumns & { canvasId: AnyPgColumn }, nodeId: AnyPgColumn,
) {
  return foreignKey({
    name,
    columns: [child.tenantId, child.region, child.canvasId, nodeId],
    foreignColumns: [node.tenantId, node.region, node.canvasId, node.id],
  });
}

// 画布连接由绑定推导，库中只保存输入绑定。
export const nodeBinding = pgTable('node_binding', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  canvasId: uuid('canvas_id').notNull(),
  sourceNodeId: text('source_node_id').notNull(),
  targetNodeId: text('target_node_id').notNull(),
  inputSlot: varchar('input_slot', { length: 100 }).notNull(),
  position: integer('position').notNull(),
}, (t) => [
  canvasNodeForeignKey('node_binding_source_fk', t, t.sourceNodeId),
  canvasNodeForeignKey('node_binding_target_fk', t, t.targetNodeId),
  uniqueIndex('node_binding_input_key')
    .on(t.canvasId, t.targetNodeId, t.inputSlot, t.position).where(sql`${t.deletedAt} is null`),
  check('node_binding_position_check', sql`${t.position} >= 0`),
  check('node_binding_self_check', sql`${t.sourceNodeId} <> ${t.targetNodeId}`),
]);

export const run = pgTable('run', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  canvasId: uuid('canvas_id').notNull(),
  status: runStatus().notNull().default('pending'),
}, (t) => [
  unique('run_canvas_key').on(t.tenantId, t.region, t.canvasId, t.id),
  scopedForeignKey('run_canvas_fk', t, canvas, t.canvasId, canvas.id),
]);

export const nodeTask = pgTable('node_task', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  canvasId: uuid('canvas_id').notNull(),
  runId: uuid('run_id').notNull(),
  nodeId: text('node_id').notNull(),
  idemKey: text('idem_key').notNull(),
  status: taskStatus().notNull().default('queued'),
}, (t) => [
  scopedUnique('node_task_scope_key', t, t.id),
  scopedUnique('node_task_scope_idem_key', t, t.idemKey),
  canvasNodeForeignKey('node_task_node_fk', t, t.nodeId),
  foreignKey({
    name: 'node_task_run_fk',
    columns: [t.tenantId, t.region, t.canvasId, t.runId],
    foreignColumns: [run.tenantId, run.region, run.canvasId, run.id],
  }),
]);

export const blob = pgTable('blob', {
  digest: varchar('digest', { length: 64 }).notNull(),
  ...scopedColumns(),
  storageKey: text('storage_key').notNull(),
  refCount: integer('ref_count').notNull().default(0),
}, (t) => [
  primaryKey({ name: 'blob_scope_pk', columns: [t.tenantId, t.region, t.digest] }),
  tenantForeignKey('blob_tenant_fk', t),
  check('blob_digest_check', sql`${t.digest} ~ '^[0-9a-f]{64}$'`),
  check('blob_ref_count_check', sql`${t.refCount} >= 0`),
]);

export const artifact = pgTable('artifact', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  taskId: uuid('task_id'),
  blobDigest: varchar('blob_digest', { length: 64 }).notNull(),
  mediaKind: mediaKind('media_kind').notNull(),
  mediaType: varchar('media_type', { length: 200 }).notNull(),
}, (t) => [
  scopedUnique('artifact_scope_key', t, t.id),
  scopedForeignKey('artifact_task_fk', t, nodeTask, t.taskId, nodeTask.id),
  scopedForeignKey('artifact_blob_fk', t, blob, t.blobDigest, blob.digest),
]);

export const nodeState = pgTable('node_state', {
  nodeId: text('node_id').notNull(),
  ...scopedColumns(),
  canvasId: uuid('canvas_id').notNull(),
  rev: bigint('rev', { mode: 'number' }).notNull().default(0),
  dirty: boolean('dirty').notNull().default(true),
  pinned: boolean('pinned').notNull().default(false),
  consumed: jsonb('consumed').$type<ConsumedRevision>(),
  status: shotStatus().notNull().default('draft'),
  primaryArtifactId: uuid('primary_artifact_id'),
}, (t) => [
  primaryKey({ name: 'node_state_canvas_pk', columns: [t.tenantId, t.region, t.canvasId, t.nodeId] }),
  canvasNodeForeignKey('node_state_node_fk', t, t.nodeId),
  scopedForeignKey('node_state_artifact_fk', t, artifact, t.primaryArtifactId, artifact.id),
  check('node_state_rev_check', sql`${t.rev} between 0 and 9007199254740991`),
]);

export const ledger = pgTable('ledger', {
  id: uuid('id').defaultRandom().primaryKey(),
  ...scopedColumns(),
  taskId: uuid('task_id').notNull(),
  idemKey: text('idem_key').notNull(),
  currency: varchar('currency', { length: 3 }).$type<Currency>().notNull(),
  // 存储整数微元，映射到 JSON 时须处于安全整数范围。
  costMicros: bigint('cost_micros', { mode: 'bigint' }).notNull(),
  computePoints: bigint('compute_points', { mode: 'number' }).notNull(),
}, (t) => [
  scopedUnique('ledger_scope_idem_key', t, t.idemKey),
  scopedForeignKey('ledger_task_fk', t, nodeTask, t.taskId, nodeTask.id),
  check('ledger_amount_check', sql`
    ${t.currency} in (${sql.join(CURRENCIES.map((currency) => sql.raw(`'${currency}'`)), sql`, `)})
    and ${t.costMicros} between 0 and 9007199254740991
    and ${t.computePoints} between 0 and 9007199254740991
  `),
  check('ledger_audit_check', sql`${t.deletedAt} is null and ${t.updatedAt} = ${t.createdAt}`),
]);
