import { newEntityId } from './entity-id.ts';
import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, doublePrecision, foreignKey, index, integer, jsonb, pgEnum, pgTable,
  primaryKey, text, timestamp, unique, uniqueIndex, varchar,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  AGENT_AUDIT_EVENT_KINDS, AGENT_AUDIT_OUTCOMES, AGENT_BATCH_ITEM_KINDS, AGENT_BATCH_ITEM_STATUSES,
  AGENT_BATCH_PHASES, AGENT_PLANNER_MODES, AGENT_PROPOSAL_STATUSES, AGENT_PROPOSAL_TOOL_IDS,
  ALLOWED_KIND_INTENT, ANALYSIS_STATUSES, ARTIFACT_REVIEW_DECISIONS, CANDIDATE_STATUSES,
  CANVAS_GROUP_COLORS, COST_SOURCES, CURRENCIES, DIFFICULTY_TIERS,
  MAX_CHUNKED_UPLOAD_BYTES, MAX_UPLOAD_CHUNKS, MAX_UPLOAD_CHUNK_SIZE, MEDIA_DERIVATIVE_KINDS,
  MEDIA_DERIVATIVE_STATUSES, MEDIA_KINDS, MEMBERSHIP_ROLES, METRIC_TASK_KINDS,
  MIN_UPLOAD_CHUNK_SIZE, NODE_INTENTS, NODE_KINDS, PRODUCTION_BLOB_SOURCE_KINDS, REGION_CODES,
  REVIEW_DECISION_KINDS, REVIEW_TARGET_KINDS, REWORK_REASONS, RUN_STATUSES,
  SHOT_ANGLES, SHOT_SIZES, SHOT_SLOT_ROLES, SHOT_STATUSES, TASK_STATUSES, UPLOAD_SESSION_STATUSES,
} from '@ai-drama-studio/contracts';
import type {
  AgentAuditEventKind, AgentAuditOutcome, AgentBatchItemKind, AgentBatchItemStatus, AgentBatchPhase,
  AgentPlannerMode, AgentProposalPreview, AgentProposalStatus, AgentProposalToolId,
  AnalysisStatus, AnalysisValidationSummary, ArtifactReviewDecision, CandidateStatus,
  CanonicalParams, CanvasGroupColor, ConsumedRevision, CostSource, Currency, DifficultyTier,
  DirectorPresetId, EngineRef, GraphCommand, MediaDerivativeKind, MediaDerivativeStatus, MediaKind,
  MetricTaskKind, ProductionBlobSourceKind, PromotionMeta, ReviewDecisionKind,
  ReviewDecisionOverride, ReviewTargetKind, ReworkReason, UploadSessionStatus,
  VerifiedAnalysisResult,
} from '@ai-drama-studio/contracts';

export const regionCode = pgEnum('region_code', REGION_CODES);
export const nodeKind = pgEnum('node_kind', NODE_KINDS);
export const nodeIntent = pgEnum('node_intent', NODE_INTENTS);
export const mediaKind = pgEnum('media_kind', MEDIA_KINDS);
export const shotSize = pgEnum('shot_size', SHOT_SIZES);
export const shotAngle = pgEnum('shot_angle', SHOT_ANGLES);
export const shotStatus = pgEnum('shot_status', SHOT_STATUSES);
export const shotSlotRole = pgEnum('shot_slot_role', SHOT_SLOT_ROLES);
export const runStatus = pgEnum('run_status', RUN_STATUSES);
export const taskStatus = pgEnum('task_status', TASK_STATUSES);
export const ledgerKind = pgEnum('ledger_kind', ['reserve', 'settle', 'refund', 'grant', 'expire']);
export const membershipRole = pgEnum('membership_role', MEMBERSHIP_ROLES);

function timestamps() {
  return {
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  };
}

function scopedColumns() {
  return { tenantId: text('tenant_id').notNull(), region: regionCode().notNull(), ...timestamps() };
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
  tenantId: text('tenant_id').$defaultFn(newEntityId).primaryKey(),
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
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  title: varchar('title', { length: 200 }).notNull(),
}, (t) => [
  scopedUnique('production_scope_key', t, t.id),
  tenantForeignKey('production_tenant_fk', t),
]);

export const episode = pgTable('episode', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  position: integer('position').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  targetDurationMs: integer('target_duration_ms').notNull().default(30_000),
  aspectRatio: varchar('aspect_ratio', { length: 16 }).notNull().default('16:9'),
}, (t) => [
  scopedUnique('episode_scope_key', t, t.id),
  scopedForeignKey('episode_production_fk', t, production, t.productionId, production.id),
  uniqueIndex('episode_position_key').on(t.productionId, t.position).where(sql`${t.deletedAt} is null`),
  check('episode_position_check', sql`${t.position} >= 0`),
  check('episode_duration_check', sql`${t.targetDurationMs} > 0`),
  check('episode_aspect_ratio_check', sql`${t.aspectRatio} in ('1:1', '4:3', '3:4', '16:9', '9:16')`),
]);

export const shot = pgTable('shot', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  episodeId: text('episode_id').notNull(),
  position: integer('position').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  script: text('script').notNull().default(''),
  storyboard: text('storyboard').notNull().default(''),
  dialogue: text('dialogue').notNull().default(''),
  shotSize: shotSize('shot_size').notNull(),
  shotAngle: shotAngle('shot_angle').notNull(),
  durationMs: integer('duration_ms').notNull(),
  status: shotStatus().notNull().default('draft'),
  // 镜头和产物经节点互相引用，由数据库附加约束脚本建立外键。
  primaryArtifactId: text('primary_artifact_id'),
}, (t) => [
  scopedUnique('shot_scope_key', t, t.id),
  scopedForeignKey('shot_episode_fk', t, episode, t.episodeId, episode.id),
  uniqueIndex('shot_position_key').on(t.episodeId, t.position).where(sql`${t.deletedAt} is null`),
  check('shot_position_check', sql`${t.position} >= 0`),
  check('shot_duration_check', sql`${t.durationMs} > 0`),
]);

export const character = pgTable('character', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description').notNull().default(''),
}, (t) => [
  scopedUnique('character_scope_key', t, t.id),
  scopedForeignKey('character_production_fk', t, production, t.productionId, production.id),
]);

export const characterVariant = pgTable('character_variant', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  characterId: text('character_id').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description').notNull().default(''),
  referenceArtifactIds: text('reference_artifact_ids').array().notNull().default(sql`'{}'`),
}, (t) => [
  scopedUnique('character_variant_scope_key', t, t.id),
  scopedForeignKey('character_variant_character_fk', t, character, t.characterId, character.id),
]);

export const look = pgTable('look', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description').notNull().default(''),
  palette: varchar('palette', { length: 500 }).notNull().default(''),
  lighting: varchar('lighting', { length: 500 }).notNull().default(''),
}, (t) => [
  scopedUnique('look_scope_key', t, t.id),
  scopedForeignKey('look_production_fk', t, production, t.productionId, production.id),
]);

export const place = pgTable('place', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description').notNull().default(''),
  referenceArtifactIds: text('reference_artifact_ids').array().notNull().default(sql`'{}'`),
}, (t) => [
  scopedUnique('place_scope_key', t, t.id),
  scopedForeignKey('place_production_fk', t, production, t.productionId, production.id),
]);

export const prop = pgTable('prop', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description').notNull().default(''),
  referenceArtifactIds: text('reference_artifact_ids').array().notNull().default(sql`'{}'`),
}, (t) => [
  scopedUnique('prop_scope_key', t, t.id),
  scopedForeignKey('prop_production_fk', t, production, t.productionId, production.id),
]);

export const canvas = pgTable('canvas', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  rev: bigint('rev', { mode: 'number' }).notNull().default(1),
}, (t) => [
  scopedUnique('canvas_scope_key', t, t.id),
  scopedForeignKey('canvas_production_fk', t, production, t.productionId, production.id),
  check('canvas_rev_check', sql`${t.rev} between 1 and 9007199254740991`),
]);

export const canvasGroup = pgTable('canvas_group', {
  id: text('id').$defaultFn(newEntityId).notNull(),
  ...scopedColumns(),
  canvasId: text('canvas_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  color: varchar('color', { length: 32 }).$type<CanvasGroupColor>().notNull().default('slate'),
  posX: doublePrecision('pos_x').notNull(),
  posY: doublePrecision('pos_y').notNull(),
  width: doublePrecision('width').notNull(),
  height: doublePrecision('height').notNull(),
}, (t) => [
  primaryKey({ name: 'canvas_group_canvas_pk', columns: [t.tenantId, t.region, t.canvasId, t.id] }),
  scopedForeignKey('canvas_group_canvas_fk', t, canvas, t.canvasId, canvas.id),
  check('canvas_group_color_check', sql`${t.color} in (${sql.join(
    CANVAS_GROUP_COLORS.map((c) => sql.raw(`'${c}'`)), sql`, `,
  )})`),
  check('canvas_group_size_check', sql`${t.width} > 0 and ${t.width} <= 1000000 and ${t.height} > 0 and ${t.height} <= 1000000`),
  check('canvas_group_pos_check', sql`${t.posX} between -1000000 and 1000000 and ${t.posY} between -1000000 and 1000000`),
]);

export const node = pgTable('node', {
  // 受管节点使用可重放的文本标识，自由节点可以使用自动生成的标识。
  id: text('id').$defaultFn(newEntityId).notNull(),
  ...scopedColumns(),
  canvasId: text('canvas_id').notNull(),
  sourceShotId: text('source_shot_id'),
  slotRole: shotSlotRole('slot_role'),
  kind: nodeKind().notNull(),
  intent: nodeIntent().notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  text: text('text').notNull().default(''),
  engineRef: jsonb('engine_ref').$type<EngineRef>(),
  params: jsonb('params').$type<CanonicalParams>().notNull().default({}),
  posX: doublePrecision('pos_x'),
  posY: doublePrecision('pos_y'),
  groupId: text('group_id'),
}, (t) => [
  primaryKey({ name: 'node_canvas_pk', columns: [t.tenantId, t.region, t.canvasId, t.id] }),
  scopedForeignKey('node_canvas_fk', t, canvas, t.canvasId, canvas.id),
  scopedForeignKey('node_shot_fk', t, shot, t.sourceShotId, shot.id),
  foreignKey({
    name: 'node_group_fk',
    columns: [t.tenantId, t.region, t.canvasId, t.groupId],
    foreignColumns: [canvasGroup.tenantId, canvasGroup.region, canvasGroup.canvasId, canvasGroup.id],
  }),
  uniqueIndex('node_managed_slot_key').on(t.canvasId, t.sourceShotId, t.slotRole)
    .where(sql`${t.deletedAt} is null and ${t.slotRole} is not null`),
  check('node_managed_slot_check', sql`(${t.slotRole} is null or ${t.sourceShotId} is not null)`),
  check('node_pos_pair_check', sql`
    (${t.posX} is null) = (${t.posY} is null)
    and (${t.posX} is null or (${t.posX} between -1000000 and 1000000 and ${t.posY} between -1000000 and 1000000))
  `),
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
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  canvasId: text('canvas_id').notNull(),
  sourceNodeId: text('source_node_id').notNull(),
  targetNodeId: text('target_node_id').notNull(),
  inputSlot: varchar('input_slot', { length: 100 }).notNull(),
  position: integer('position').notNull(),
}, (t) => [
  canvasNodeForeignKey('node_binding_source_fk', t, t.sourceNodeId),
  canvasNodeForeignKey('node_binding_target_fk', t, t.targetNodeId),
  uniqueIndex('node_binding_input_key')
    .on(t.canvasId, t.targetNodeId, t.inputSlot, t.position).where(sql`${t.deletedAt} is null`),
  uniqueIndex('node_binding_unique_pair_key')
    .on(t.canvasId, t.sourceNodeId, t.targetNodeId, t.inputSlot).where(sql`${t.deletedAt} is null`),
  check('node_binding_position_check', sql`${t.position} >= 0`),
  check('node_binding_self_check', sql`${t.sourceNodeId} <> ${t.targetNodeId}`),
]);

export const run = pgTable('run', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  canvasId: text('canvas_id').notNull(),
  status: runStatus().notNull().default('pending'),
  scopeJson: jsonb('scope_json').$type<string[]>().notNull(),
  planJson: jsonb('plan_json').$type<{
    nodeId: string; idemKey: string; rev: number; engineRef: EngineRef | null; params: CanonicalParams;
  }[]>().notNull(),
}, (t) => [
  unique('run_canvas_key').on(t.tenantId, t.region, t.canvasId, t.id),
  scopedForeignKey('run_canvas_fk', t, canvas, t.canvasId, canvas.id),
]);

export const nodeTask = pgTable('node_task', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  canvasId: text('canvas_id').notNull(),
  runId: text('run_id').notNull(),
  nodeId: text('node_id').notNull(),
  idemKey: text('idem_key').notNull(),
  engineId: varchar('engine_id', { length: 128 }),
  mediaKind: mediaKind('media_kind'),
  taskKind: varchar('task_kind', { length: 40 }).$type<MetricTaskKind>(),
  difficultyTier: varchar('difficulty_tier', { length: 32 }).$type<DifficultyTier>(),
  priority: integer('priority').notNull().default(5),
  status: taskStatus().notNull().default('queued'),
  progress: integer('progress').notNull().default(0),
  attemptCount: integer('attempt_count').notNull().default(0),
  vendorJobId: text('vendor_job_id'),
  errorCode: varchar('error_code', { length: 64 }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  endedAt: timestamp('ended_at', { withTimezone: true }),
}, (t) => [
  scopedUnique('node_task_scope_key', t, t.id),
  scopedUnique('node_task_scope_idem_key', t, t.idemKey),
  unique('node_task_artifact_key').on(t.tenantId, t.region, t.canvasId, t.nodeId, t.id),
  index('node_task_metrics_idx').on(t.tenantId, t.region, t.engineId, t.taskKind, t.difficultyTier, t.status),
  check('node_task_progress_check', sql`${t.progress} between 0 and 100`),
  check('node_task_priority_check', sql`${t.priority} between 1 and 20 and ${t.attemptCount} >= 0`),
  check('node_task_kind_check', sql`${t.taskKind} is null or ${t.taskKind} in (${sql.join(
    METRIC_TASK_KINDS.map((k) => sql.raw(`'${k}'`)), sql`, `,
  )})`),
  check('node_task_difficulty_check', sql`${t.difficultyTier} is null or ${t.difficultyTier} in (${sql.join(
    DIFFICULTY_TIERS.map((d) => sql.raw(`'${d}'`)), sql`, `,
  )})`),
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
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  // 阶段 ⑤-B：显式锚定作品归属，防止跨作品参考图绑定或越权访问。
  productionId: text('production_id'),
  taskId: text('task_id'),
  canvasId: text('canvas_id'),
  nodeId: text('node_id'),
  rev: bigint('rev', { mode: 'number' }),
  // 指向同节点前驱版本（F39 返工溯源）；自引用复合外键 artifact_parent_fk 由 apply-invariants.sql 施加。
  parentArtifactId: text('parent_artifact_id'),
  blobDigest: varchar('blob_digest', { length: 64 }).notNull(),
  mediaKind: mediaKind('media_kind').notNull(),
  mediaType: varchar('media_type', { length: 200 }).notNull(),
}, (t) => [
  scopedUnique('artifact_scope_key', t, t.id),
  unique('artifact_node_id_key').on(t.tenantId, t.region, t.canvasId, t.nodeId, t.id),
  index('artifact_prod_idx').on(t.tenantId, t.region, t.productionId),
  scopedForeignKey('artifact_production_fk', t, production, t.productionId, production.id),
  scopedForeignKey('artifact_task_fk', t, nodeTask, t.taskId, nodeTask.id),
  foreignKey({
    name: 'artifact_task_node_fk',
    columns: [t.tenantId, t.region, t.canvasId, t.nodeId, t.taskId],
    foreignColumns: [nodeTask.tenantId, nodeTask.region, nodeTask.canvasId, nodeTask.nodeId, nodeTask.id],
  }),
  unique('artifact_task_key').on(t.taskId),
  unique('artifact_node_rev_key').on(t.tenantId, t.region, t.canvasId, t.nodeId, t.rev),
  check('artifact_node_rev_check', sql`
    (${t.taskId} is null and ${t.canvasId} is null and ${t.nodeId} is null and ${t.rev} is null)
    or (${t.taskId} is not null and ${t.canvasId} is not null and ${t.nodeId} is not null
      and ${t.rev} is not null and ${t.rev} between 1 and 9007199254740991)
  `),
  check('artifact_parent_not_self_check', sql`
    ${t.parentArtifactId} is null
    or (${t.canvasId} is not null and ${t.nodeId} is not null and ${t.parentArtifactId} <> ${t.id})
  `),
  scopedForeignKey('artifact_blob_fk', t, blob, t.blobDigest, blob.digest),
]);

export const nodeState = pgTable('node_state', {
  nodeId: text('node_id').notNull(),
  ...scopedColumns(),
  canvasId: text('canvas_id').notNull(),
  rev: bigint('rev', { mode: 'number' }).notNull().default(0),
  dirty: boolean('dirty').notNull().default(true),
  pinned: boolean('pinned').notNull().default(false),
  consumed: jsonb('consumed').$type<ConsumedRevision>(),
  status: shotStatus().notNull().default('draft'),
  primaryArtifactId: text('primary_artifact_id'),
}, (t) => [
  primaryKey({ name: 'node_state_canvas_pk', columns: [t.tenantId, t.region, t.canvasId, t.nodeId] }),
  canvasNodeForeignKey('node_state_node_fk', t, t.nodeId),
  scopedForeignKey('node_state_artifact_fk', t, artifact, t.primaryArtifactId, artifact.id),
  check('node_state_rev_check', sql`${t.rev} between 0 and 9007199254740991`),
]);

export const ledger = pgTable('ledger', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  taskId: text('task_id'),
  kind: ledgerKind().notNull(),
  idemKey: text('idem_key').notNull(),
  currency: varchar('currency', { length: 3 }).$type<Currency>().notNull(),
  // 存储整数微元，映射到 JSON 时须处于安全整数范围。
  costMicros: bigint('cost_micros', { mode: 'bigint' }).notNull(),
  computePoints: bigint('points', { mode: 'number' }).notNull(),
  settledPoints: bigint('settled_points', { mode: 'number' }),
}, (t) => [
  index('ledger_scope_idx').on(t.tenantId, t.region),
  scopedUnique('ledger_scope_idem_key', t, t.idemKey),
  uniqueIndex('ledger_task_phase_key').on(t.tenantId, t.region, t.taskId, t.kind)
    .where(sql`${t.kind} in ('reserve', 'settle', 'refund')`),
  check('ledger_task_phase_check', sql`(${t.taskId} is not null) = (${t.kind} in ('reserve', 'settle', 'refund'))`),
  scopedForeignKey('ledger_task_fk', t, nodeTask, t.taskId, nodeTask.id),
  check('ledger_amount_check', sql`
    ${t.currency} in (${sql.join(CURRENCIES.map((currency) => sql.raw(`'${currency}'`)), sql`, `)})
    and ${t.costMicros} between 0 and 9007199254740991
    and ${t.computePoints} between -9007199254740991 and 9007199254740991
    and case
      when ${t.kind} in ('reserve', 'expire') then ${t.computePoints} <= 0
      when ${t.kind} = 'settle' then ${t.computePoints} = 0
      else ${t.computePoints} >= 0
    end
    and case
      when ${t.kind} = 'settle' then ${t.settledPoints} is not null and ${t.settledPoints} between 0 and 9007199254740991
      else ${t.settledPoints} is null
    end
  `),
  check('ledger_audit_check', sql`${t.deletedAt} is null and ${t.updatedAt} = ${t.createdAt}`),
]);

export const appUser = pgTable('app_user', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  region: regionCode().notNull(),
  emailNormalized: varchar('email_normalized', { length: 254 }).notNull(),
  displayName: varchar('display_name', { length: 120 }).notNull(),
  passwordHash: text('password_hash').notNull(),
  status: varchar('status', { length: 32 }).notNull().default('active'),
  ...timestamps(),
}, (t) => [
  unique('app_user_id_region_key').on(t.id, t.region),
  uniqueIndex('app_user_region_email_key').on(t.region, t.emailNormalized).where(sql`${t.deletedAt} is null`),
  check('app_user_status_check', sql`${t.status} in ('active', 'disabled')`),
]);

export const membership = pgTable('membership', {
  tenantId: text('tenant_id').notNull(),
  region: regionCode().notNull(),
  userId: text('user_id').notNull(),
  role: membershipRole().notNull(),
  ...timestamps(),
}, (t) => [
  primaryKey({ name: 'membership_pk', columns: [t.tenantId, t.region, t.userId] }),
  tenantForeignKey('membership_tenant_fk', t),
  foreignKey({
    name: 'membership_user_fk',
    columns: [t.userId, t.region],
    foreignColumns: [appUser.id, appUser.region],
  }),
]);

export const userSession = pgTable('user_session', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  region: regionCode().notNull(),
  userId: text('user_id').notNull(),
  tenantId: text('tenant_id').notNull(),
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('user_session_token_hash_key').on(t.tokenHash),
  index('user_session_user_idx').on(t.region, t.userId),
  foreignKey({
    name: 'user_session_membership_fk',
    columns: [t.tenantId, t.region, t.userId],
    foreignColumns: [membership.tenantId, membership.region, membership.userId],
  }),
]);

export const shotCast = pgTable('shot_cast', {
  shotId: text('shot_id').notNull(),
  ...scopedColumns(),
  lookId: text('look_id'),
  placeId: text('place_id'),
  presetId: varchar('preset_id', { length: 64 }).$type<DirectorPresetId>(),
  promptDigest: varchar('prompt_digest', { length: 64 }),
}, (t) => [
  primaryKey({ name: 'shot_cast_pk', columns: [t.tenantId, t.region, t.shotId] }),
  scopedForeignKey('shot_cast_shot_fk', t, shot, t.shotId, shot.id),
  scopedForeignKey('shot_cast_look_fk', t, look, t.lookId, look.id),
  scopedForeignKey('shot_cast_place_fk', t, place, t.placeId, place.id),
]);

export const shotCastItem = pgTable('shot_cast_item', {
  ...scopedColumns(),
  shotId: text('shot_id').notNull(),
  assetKind: varchar('asset_kind', { length: 32 }).notNull(),
  assetId: text('asset_id').notNull(),
  position: integer('position').notNull().default(0),
}, (t) => [
  primaryKey({ name: 'shot_cast_item_pk', columns: [t.tenantId, t.region, t.shotId, t.assetKind, t.assetId] }),
  foreignKey({
    name: 'shot_cast_item_cast_fk',
    columns: [t.tenantId, t.region, t.shotId],
    foreignColumns: [shotCast.tenantId, shotCast.region, shotCast.shotId],
  }),
  check('shot_cast_item_kind_check', sql`${t.assetKind} in ('character_variant', 'prop')`),
  check('shot_cast_item_position_check', sql`${t.position} >= 0`),
]);

export const scriptCandidate = pgTable('script_candidate', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  title: varchar('title', { length: 200 }).notNull(),
  rev: bigint('rev', { mode: 'number' }).notNull().default(1),
  // 指向最近一次成功通过校验的分析记录；循环外键由 apply-invariants.sql 延迟施加。
  activeAnalysisId: text('active_analysis_id'),
  status: varchar('status', { length: 32 }).$type<CandidateStatus>().notNull().default('draft'),
}, (t) => [
  scopedUnique('script_candidate_scope_key', t, t.id),
  tenantForeignKey('script_candidate_tenant_fk', t),
  check('script_candidate_rev_check', sql`${t.rev} between 1 and 9007199254740991`),
  check('script_candidate_status_check', sql`${t.status} in (${sql.join(
    CANDIDATE_STATUSES.map((s) => sql.raw(`'${s}'`)), sql`, `,
  )})`),
]);

export const scriptRevision = pgTable('script_revision', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  candidateId: text('candidate_id').notNull(),
  rev: bigint('rev', { mode: 'number' }).notNull(),
  content: text('content').notNull(),
  contentDigest: varchar('content_digest', { length: 64 }).notNull(),
  targetDurationMs: integer('target_duration_ms').notNull().default(60_000),
  aspectRatio: varchar('aspect_ratio', { length: 16 }).notNull().default('16:9'),
  promotedProductionId: text('promoted_production_id'),
  promotionMetaJson: jsonb('promotion_meta_json').$type<PromotionMeta>(),
  createdBy: text('created_by'),
}, (t) => [
  scopedUnique('script_revision_scope_key', t, t.id),
  unique('script_revision_candidate_rev_key').on(t.tenantId, t.region, t.candidateId, t.rev),
  scopedForeignKey('script_revision_candidate_fk', t, scriptCandidate, t.candidateId, scriptCandidate.id),
  scopedForeignKey('script_revision_production_fk', t, production, t.promotedProductionId, production.id),
  uniqueIndex('script_revision_promoted_production_key')
    .on(t.tenantId, t.region, t.promotedProductionId)
    .where(sql`${t.promotedProductionId} is not null`),
  check('script_revision_rev_check', sql`${t.rev} between 1 and 9007199254740991`),
  check('script_revision_digest_check', sql`${t.contentDigest} ~ '^[0-9a-f]{64}$'`),
  check('script_revision_duration_check', sql`${t.targetDurationMs} > 0`),
  check('script_revision_aspect_ratio_check', sql`${t.aspectRatio} in ('1:1', '4:3', '3:4', '16:9', '9:16')`),
]);

export const scriptAnalysis = pgTable('script_analysis', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  candidateId: text('candidate_id').notNull(),
  sourceRev: bigint('source_rev', { mode: 'number' }).notNull(),
  status: varchar('status', { length: 32 }).$type<AnalysisStatus>().notNull(),
  engineId: varchar('engine_id', { length: 128 }).notNull(),
  templateVersion: varchar('template_version', { length: 64 }).notNull(),
  latencyMs: integer('latency_ms').notNull().default(0),
  promptTokens: integer('prompt_tokens'),
  completionTokens: integer('completion_tokens'),
  totalTokens: integer('total_tokens'),
  currency: varchar('currency', { length: 3 }).$type<Currency>().notNull().default('CNY'),
  points: bigint('points', { mode: 'number' }).notNull().default(0),
  // 内部供应商成本，严禁通过公开接口或日志泄露（G10）。
  costMicros: bigint('cost_micros', { mode: 'bigint' }).notNull().default(sql`0`),
  validationSummaryJson: jsonb('validation_summary_json').$type<AnalysisValidationSummary>().notNull(),
  resultJson: jsonb('result_json').$type<VerifiedAnalysisResult>(),
  errorSummary: varchar('error_summary', { length: 500 }),
}, (t) => [
  scopedUnique('script_analysis_scope_key', t, t.id),
  foreignKey({
    name: 'script_analysis_revision_fk',
    columns: [t.tenantId, t.region, t.candidateId, t.sourceRev],
    foreignColumns: [scriptRevision.tenantId, scriptRevision.region, scriptRevision.candidateId, scriptRevision.rev],
  }),
  index('script_analysis_candidate_idx').on(t.tenantId, t.region, t.candidateId, t.sourceRev, t.createdAt),
  check('script_analysis_status_check', sql`${t.status} in (${sql.join(
    ANALYSIS_STATUSES.map((s) => sql.raw(`'${s}'`)), sql`, `,
  )})`),
  check('script_analysis_latency_check', sql`${t.latencyMs} >= 0`),
  check('script_analysis_tokens_check', sql`
    (${t.promptTokens} is null or ${t.promptTokens} >= 0)
    and (${t.completionTokens} is null or ${t.completionTokens} >= 0)
    and (${t.totalTokens} is null or ${t.totalTokens} >= 0)
  `),
  check('script_analysis_cost_check', sql`
    ${t.currency} in (${sql.join(CURRENCIES.map((c) => sql.raw(`'${c}'`)), sql`, `)})
    and ${t.points} between 0 and 9007199254740991
    and ${t.costMicros} between 0 and 9007199254740991
  `),
]);

export const scriptReviewDecision = pgTable('script_review_decision', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  candidateId: text('candidate_id').notNull(),
  targetKind: varchar('target_kind', { length: 32 }).$type<ReviewTargetKind>().notNull(),
  targetKey: varchar('target_key', { length: 128 }).notNull(),
  decision: varchar('decision', { length: 16 }).$type<ReviewDecisionKind>().notNull(),
  sourceAnalysisId: text('source_analysis_id'),
  sourceRev: bigint('source_rev', { mode: 'number' }).notNull(),
  originalSnapshotJson: jsonb('original_snapshot_json').$type<Record<string, unknown>>(),
  overridePayloadJson: jsonb('override_payload_json').$type<ReviewDecisionOverride>(),
  reason: text('reason').notNull().default(''),
  decidedBy: text('decided_by'),
}, (t) => [
  scopedUnique('script_review_decision_scope_key', t, t.id),
  scopedForeignKey('script_review_decision_candidate_fk', t, scriptCandidate, t.candidateId, scriptCandidate.id),
  scopedForeignKey('script_review_decision_analysis_fk', t, scriptAnalysis, t.sourceAnalysisId, scriptAnalysis.id),
  uniqueIndex('script_review_decision_active_key')
    .on(t.tenantId, t.region, t.candidateId, t.targetKind, t.targetKey)
    .where(sql`${t.deletedAt} is null`),
  check('script_review_decision_target_kind_check', sql`${t.targetKind} in (${sql.join(
    REVIEW_TARGET_KINDS.map((k) => sql.raw(`'${k}'`)), sql`, `,
  )})`),
  check('script_review_decision_kind_check', sql`${t.decision} in (${sql.join(
    REVIEW_DECISION_KINDS.map((d) => sql.raw(`'${d}'`)), sql`, `,
  )})`),
  check('script_review_decision_rev_check', sql`${t.sourceRev} between 1 and 9007199254740991`),
]);

export const agentProposal = pgTable('agent_proposal', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  canvasId: text('canvas_id').notNull(),
  createdBy: text('created_by'),
  createdRole: membershipRole('created_role').notNull(),
  toolId: varchar('tool_id', { length: 100 }).$type<AgentProposalToolId>().notNull(),
  toolVersion: varchar('tool_version', { length: 32 }).notNull(),
  plannerMode: varchar('planner_mode', { length: 32 }).$type<AgentPlannerMode>().notNull(),
  userInstruction: text('user_instruction').notNull().default(''),
  summary: text('summary').notNull().default(''),
  baseCanvasRev: bigint('base_canvas_rev', { mode: 'number' }).notNull(),
  baseStateDigest: varchar('base_state_digest', { length: 64 }).notNull(),
  appliedCanvasRev: bigint('applied_canvas_rev', { mode: 'number' }),
  commandsJson: jsonb('commands_json').$type<GraphCommand[]>().notNull().default(sql`'[]'::jsonb`),
  previewJson: jsonb('preview_json').$type<AgentProposalPreview>().notNull(),
  executionScopeNodeIds: jsonb('execution_scope_node_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  estimatedPoints: bigint('estimated_points', { mode: 'number' }).notNull().default(0),
  estimateCurrency: varchar('estimate_currency', { length: 3 }).$type<Currency>().notNull().default('CNY'),
  previewQuoteDigest: varchar('preview_quote_digest', { length: 64 }),
  executionQuoteDigest: varchar('execution_quote_digest', { length: 64 }),
  executionPoints: bigint('execution_points', { mode: 'number' }),
  status: varchar('status', { length: 32 }).$type<AgentProposalStatus>().notNull().default('pending_structure'),
  structureConfirmToken: varchar('structure_confirm_token', { length: 128 }),
  executionConfirmToken: varchar('execution_confirm_token', { length: 128 }),
  linkedRunId: text('linked_run_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  rejectedAt: timestamp('rejected_at', { withTimezone: true }),
  rejectedBy: text('rejected_by'),
  rejectionReason: varchar('rejection_reason', { length: 300 }),
}, (t) => [
  scopedUnique('agent_proposal_scope_key', t, t.id),
  scopedForeignKey('agent_proposal_production_fk', t, production, t.productionId, production.id),
  scopedForeignKey('agent_proposal_canvas_fk', t, canvas, t.canvasId, canvas.id),
  foreignKey({
    name: 'agent_proposal_run_fk',
    columns: [t.tenantId, t.region, t.canvasId, t.linkedRunId],
    foreignColumns: [run.tenantId, run.region, run.canvasId, run.id],
  }),
  index('agent_proposal_canvas_idx').on(t.tenantId, t.region, t.canvasId, t.createdAt),
  check('agent_proposal_rev_check', sql`
    ${t.baseCanvasRev} between 1 and 9007199254740991
    and (${t.appliedCanvasRev} is null or ${t.appliedCanvasRev} between 1 and 9007199254740991)
  `),
  check('agent_proposal_digest_check', sql`
    ${t.baseStateDigest} ~ '^[0-9a-f]{64}$'
    and (${t.previewQuoteDigest} is null or ${t.previewQuoteDigest} ~ '^[0-9a-f]{64}$')
    and (${t.executionQuoteDigest} is null or ${t.executionQuoteDigest} ~ '^[0-9a-f]{64}$')
  `),
  check('agent_proposal_points_check', sql`
    ${t.estimateCurrency} in (${sql.join(CURRENCIES.map((c) => sql.raw(`'${c}'`)), sql`, `)})
    and ${t.estimatedPoints} between 0 and 9007199254740991
    and (${t.executionPoints} is null or ${t.executionPoints} between 0 and 9007199254740991)
  `),
  check('agent_proposal_status_check', sql`${t.status} in (${sql.join(
    AGENT_PROPOSAL_STATUSES.map((s) => sql.raw(`'${s}'`)), sql`, `,
  )})`),
  check('agent_proposal_planner_mode_check', sql`${t.plannerMode} in (${sql.join(
    AGENT_PLANNER_MODES.map((m) => sql.raw(`'${m}'`)), sql`, `,
  )})`),
  check('agent_proposal_tool_id_check', sql`${t.toolId} in (${sql.join(
    AGENT_PROPOSAL_TOOL_IDS.map((id) => sql.raw(`'${id}'`)), sql`, `,
  )})`),
]);

export const agentBatchItem = pgTable('agent_batch_item', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  proposalId: text('proposal_id').notNull(),
  canvasId: text('canvas_id').notNull(),
  seq: integer('seq').notNull(),
  phase: varchar('phase', { length: 24 }).$type<AgentBatchPhase>().notNull(),
  itemKind: varchar('item_kind', { length: 40 }).$type<AgentBatchItemKind>().notNull(),
  targetNodeId: text('target_node_id'),
  idemKey: varchar('idem_key', { length: 64 }).notNull(),
  status: varchar('status', { length: 24 }).$type<AgentBatchItemStatus>().notNull().default('pending'),
  attemptCount: integer('attempt_count').notNull().default(0),
  linkedRunId: text('linked_run_id'),
  linkedTaskId: text('linked_task_id'),
  lastErrorCode: varchar('last_error_code', { length: 64 }),
  lastErrorSummary: varchar('last_error_summary', { length: 500 }),
  reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
}, (t) => [
  unique('agent_batch_item_proposal_seq_key').on(t.tenantId, t.region, t.proposalId, t.seq),
  scopedUnique('agent_batch_item_idem_key', t, t.idemKey),
  scopedForeignKey('agent_batch_item_proposal_fk', t, agentProposal, t.proposalId, agentProposal.id),
  scopedForeignKey('agent_batch_item_canvas_fk', t, canvas, t.canvasId, canvas.id),
  scopedForeignKey('agent_batch_item_task_fk', t, nodeTask, t.linkedTaskId, nodeTask.id),
  foreignKey({
    name: 'agent_batch_item_run_fk',
    columns: [t.tenantId, t.region, t.canvasId, t.linkedRunId],
    foreignColumns: [run.tenantId, run.region, run.canvasId, run.id],
  }),
  check('agent_batch_item_seq_check', sql`${t.seq} >= 0 and ${t.attemptCount} >= 0`),
  check('agent_batch_item_idem_check', sql`${t.idemKey} ~ '^[0-9a-f]{64}$'`),
  check('agent_batch_item_phase_check', sql`${t.phase} in (${sql.join(
    AGENT_BATCH_PHASES.map((p) => sql.raw(`'${p}'`)), sql`, `,
  )})`),
  check('agent_batch_item_kind_check', sql`${t.itemKind} in (${sql.join(
    AGENT_BATCH_ITEM_KINDS.map((k) => sql.raw(`'${k}'`)), sql`, `,
  )})`),
  check('agent_batch_item_status_check', sql`${t.status} in (${sql.join(
    AGENT_BATCH_ITEM_STATUSES.map((s) => sql.raw(`'${s}'`)), sql`, `,
  )})`),
]);

// 受控 Agent 调用只追加审计表：仅绑 tenant 外键以确保越权/跨项目拒绝亦可落库；由 apply-invariants.sql 施加只追加触发器。
export const agentAuditLog = pgTable('agent_audit_log', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  proposalId: text('proposal_id'),
  canvasId: text('canvas_id'),
  actorUserId: text('actor_user_id'),
  actorRole: membershipRole('actor_role').notNull(),
  eventKind: varchar('event_kind', { length: 48 }).$type<AgentAuditEventKind>().notNull(),
  toolId: varchar('tool_id', { length: 100 }),
  toolVersion: varchar('tool_version', { length: 32 }),
  outcome: varchar('outcome', { length: 24 }).$type<AgentAuditOutcome>().notNull(),
  clientTokenHash: varchar('client_token_hash', { length: 64 }),
  errorCode: varchar('error_code', { length: 64 }),
  errorSummary: varchar('error_summary', { length: 500 }),
  payloadSummaryJson: jsonb('payload_summary_json').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
}, (t) => [
  tenantForeignKey('agent_audit_log_tenant_fk', t),
  index('agent_audit_log_scope_idx').on(t.tenantId, t.region, t.createdAt),
  index('agent_audit_log_canvas_idx').on(t.tenantId, t.region, t.canvasId, t.createdAt),
  check('agent_audit_log_event_kind_check', sql`${t.eventKind} in (${sql.join(
    AGENT_AUDIT_EVENT_KINDS.map((e) => sql.raw(`'${e}'`)), sql`, `,
  )})`),
  check('agent_audit_log_outcome_check', sql`${t.outcome} in (${sql.join(
    AGENT_AUDIT_OUTCOMES.map((o) => sql.raw(`'${o}'`)), sql`, `,
  )})`),
  check('agent_audit_log_token_hash_check', sql`${t.clientTokenHash} is null or ${t.clientTokenHash} ~ '^[0-9a-f]{64}$'`),
  check('agent_audit_log_append_only_check', sql`${t.deletedAt} is null and ${t.updatedAt} = ${t.createdAt}`),
]);

// 阶段 ⑤-A：产物版本评审与返工链（F38/F39），追加新评审行并将旧行置 is_current=false，不篡改历史产物与历史决策。
export const artifactReview = pgTable('artifact_review', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  artifactId: text('artifact_id').notNull(),
  decision: varchar('decision', { length: 24 }).$type<ArtifactReviewDecision>().notNull(),
  reworkReason: varchar('rework_reason', { length: 32 }).$type<ReworkReason>(),
  reworkNote: varchar('rework_note', { length: 500 }).notNull().default(''),
  supersededByArtifactId: text('superseded_by_artifact_id'),
  isCurrent: boolean('is_current').notNull().default(true),
  reviewedBy: text('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  scopedForeignKey('artifact_review_production_fk', t, production, t.productionId, production.id),
  scopedForeignKey('artifact_review_artifact_fk', t, artifact, t.artifactId, artifact.id),
  scopedForeignKey('artifact_review_superseded_fk', t, artifact, t.supersededByArtifactId, artifact.id),
  uniqueIndex('artifact_review_current_key')
    .on(t.tenantId, t.region, t.artifactId)
    .where(sql`${t.isCurrent} = true and ${t.deletedAt} is null`),
  index('artifact_review_prod_idx').on(t.tenantId, t.region, t.productionId, t.artifactId),
  check('artifact_review_decision_check', sql`${t.decision} in (${sql.join(
    ARTIFACT_REVIEW_DECISIONS.map((d) => sql.raw(`'${d}'`)), sql`, `,
  )})`),
  check('artifact_review_rework_reason_check', sql`
    (${t.decision} = 'rework') = (${t.reworkReason} is not null)
    and (${t.reworkReason} is null or ${t.reworkReason} in (${sql.join(
      REWORK_REASONS.map((r) => sql.raw(`'${r}'`)), sql`, `,
    )}))
  `),
  check('artifact_review_superseded_check', sql`${t.supersededByArtifactId} is null or ${t.supersededByArtifactId} <> ${t.artifactId}`),
]);

// 阶段 ⑤-A：内部供应商成本对账表（F40），严禁走公开 API（G10），数据库层硬约束未对账费用不得标实付。
export const costReconciliation = pgTable('cost_reconciliation', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  taskId: text('task_id'),
  analysisId: text('analysis_id'),
  vendorJobId: text('vendor_job_id'),
  currency: varchar('currency', { length: 3 }).$type<Currency>().notNull(),
  costSource: varchar('cost_source', { length: 32 }).$type<CostSource>().notNull().default('estimated'),
  estimatedCostMicros: bigint('estimated_cost_micros', { mode: 'bigint' }).notNull().default(sql`0`),
  actualCostMicros: bigint('actual_cost_micros', { mode: 'bigint' }),
  vendorBillRef: varchar('vendor_bill_ref', { length: 128 }),
  reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
  reconciledBy: text('reconciled_by'),
}, (t) => [
  scopedForeignKey('cost_reconciliation_task_fk', t, nodeTask, t.taskId, nodeTask.id),
  scopedForeignKey('cost_reconciliation_analysis_fk', t, scriptAnalysis, t.analysisId, scriptAnalysis.id),
  uniqueIndex('cost_reconciliation_task_key')
    .on(t.tenantId, t.region, t.taskId)
    .where(sql`${t.taskId} is not null and ${t.deletedAt} is null`),
  uniqueIndex('cost_reconciliation_analysis_key')
    .on(t.tenantId, t.region, t.analysisId)
    .where(sql`${t.analysisId} is not null and ${t.deletedAt} is null`),
  index('cost_reconciliation_scope_idx').on(t.tenantId, t.region, t.currency, t.costSource),
  check('cost_reconciliation_subject_xor_check', sql`(${t.taskId} is not null) <> (${t.analysisId} is not null)`),
  check('cost_reconciliation_source_check', sql`${t.costSource} in (${sql.join(
    COST_SOURCES.map((s) => sql.raw(`'${s}'`)), sql`, `,
  )})`),
  check('cost_reconciliation_actual_invariant_check', sql`
    ${t.currency} in (${sql.join(CURRENCIES.map((c) => sql.raw(`'${c}'`)), sql`, `)})
    and ${t.estimatedCostMicros} between 0 and 9007199254740991
    and (${t.actualCostMicros} is null or ${t.actualCostMicros} between 0 and 9007199254740991)
    and (
      (${t.costSource} = 'actual_reconciled' and ${t.actualCostMicros} is not null and ${t.reconciledAt} is not null)
      or (${t.costSource} <> 'actual_reconciled' and ${t.actualCostMicros} is null and ${t.reconciledAt} is null)
    )
  `),
]);

// 阶段 ⑤-B：作品级 Blob 资源归属表（F42 独立资源鉴权，跨作品访问统一返回 404 not_found）。
export const productionBlob = pgTable('production_blob', {
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  blobDigest: varchar('blob_digest', { length: 64 }).notNull(),
  sourceKind: varchar('source_kind', { length: 32 }).$type<ProductionBlobSourceKind>().notNull(),
}, (t) => [
  primaryKey({ name: 'production_blob_pk', columns: [t.tenantId, t.region, t.productionId, t.blobDigest] }),
  scopedForeignKey('production_blob_production_fk', t, production, t.productionId, production.id),
  scopedForeignKey('production_blob_blob_fk', t, blob, t.blobDigest, blob.digest),
  index('production_blob_digest_idx').on(t.tenantId, t.region, t.blobDigest),
  check('production_blob_source_check', sql`${t.sourceKind} in (${sql.join(
    PRODUCTION_BLOB_SOURCE_KINDS.map((k) => sql.raw(`'${k}'`)), sql`, `,
  )})`),
]);

// 阶段 ⑤-B：可续传分片上传会话表（F42：断点续传、重复片幂等、整文件校验与过期清理）。
export const uploadSession = pgTable('upload_session', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  filename: varchar('filename', { length: 255 }).notNull(),
  mediaKind: mediaKind('media_kind').notNull(),
  declaredMediaType: varchar('declared_media_type', { length: 200 }).notNull(),
  totalBytes: bigint('total_bytes', { mode: 'number' }).notNull(),
  chunkSize: integer('chunk_size').notNull(),
  totalChunks: integer('total_chunks').notNull(),
  expectedSha256: varchar('expected_sha256', { length: 64 }).notNull(),
  status: varchar('status', { length: 24 }).$type<UploadSessionStatus>().notNull().default('uploading'),
  receivedChunksJson: jsonb('received_chunks_json').$type<number[]>().notNull().default([]),
  artifactId: text('artifact_id'),
  blobDigest: varchar('blob_digest', { length: 64 }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdBy: text('created_by'),
}, (t) => [
  scopedUnique('upload_session_scope_key', t, t.id),
  scopedForeignKey('upload_session_production_fk', t, production, t.productionId, production.id),
  scopedForeignKey('upload_session_artifact_fk', t, artifact, t.artifactId, artifact.id),
  index('upload_session_prod_idx').on(t.tenantId, t.region, t.productionId, t.status, t.expiresAt),
  check('upload_session_status_check', sql`${t.status} in (${sql.join(
    UPLOAD_SESSION_STATUSES.map((s) => sql.raw(`'${s}'`)), sql`, `,
  )})`),
  check('upload_session_size_check', sql`
    ${t.totalBytes} between 1 and ${sql.raw(String(MAX_CHUNKED_UPLOAD_BYTES))}
    and ${t.chunkSize} between ${sql.raw(String(MIN_UPLOAD_CHUNK_SIZE))} and ${sql.raw(String(MAX_UPLOAD_CHUNK_SIZE))}
    and ${t.totalChunks} between 1 and ${sql.raw(String(MAX_UPLOAD_CHUNKS))}
  `),
  check('upload_session_sha256_check', sql`${t.expectedSha256} ~ '^[0-9a-f]{64}$'`),
  check('upload_session_completed_check', sql`
    (${t.status} = 'completed' and ${t.artifactId} is not null and ${t.blobDigest} is not null)
    or (${t.status} <> 'completed' and ${t.artifactId} is null and ${t.blobDigest} is null)
  `),
]);

// 阶段 ⑤-B：缩略图与代理媒体派生表（F43：编辑预览用代理，导出永远只读原件 artifact.blob_digest）。
export const mediaDerivative = pgTable('media_derivative', {
  id: text('id').$defaultFn(newEntityId).primaryKey(),
  ...scopedColumns(),
  productionId: text('production_id').notNull(),
  sourceArtifactId: text('source_artifact_id').notNull(),
  derivativeKind: varchar('derivative_kind', { length: 32 }).$type<MediaDerivativeKind>().notNull(),
  status: varchar('status', { length: 24 }).$type<MediaDerivativeStatus>().notNull().default('pending'),
  blobDigest: varchar('blob_digest', { length: 64 }),
  mediaType: varchar('media_type', { length: 200 }),
  width: integer('width'),
  height: integer('height'),
  bytes: bigint('bytes', { mode: 'number' }),
  errorSummary: varchar('error_summary', { length: 500 }),
  attemptCount: integer('attempt_count').notNull().default(0),
}, (t) => [
  scopedUnique('media_derivative_scope_key', t, t.id),
  uniqueIndex('media_derivative_unique_key')
    .on(t.tenantId, t.region, t.sourceArtifactId, t.derivativeKind)
    .where(sql`${t.deletedAt} is null`),
  scopedForeignKey('media_derivative_production_fk', t, production, t.productionId, production.id),
  scopedForeignKey('media_derivative_artifact_fk', t, artifact, t.sourceArtifactId, artifact.id),
  scopedForeignKey('media_derivative_blob_fk', t, blob, t.blobDigest, blob.digest),
  index('media_derivative_prod_idx').on(t.tenantId, t.region, t.productionId, t.sourceArtifactId),
  check('media_derivative_kind_check', sql`${t.derivativeKind} in (${sql.join(
    MEDIA_DERIVATIVE_KINDS.map((k) => sql.raw(`'${k}'`)), sql`, `,
  )})`),
  check('media_derivative_status_check', sql`${t.status} in (${sql.join(
    MEDIA_DERIVATIVE_STATUSES.map((s) => sql.raw(`'${s}'`)), sql`, `,
  )})`),
  check('media_derivative_ready_check', sql`
    (${t.status} = 'ready' and ${t.blobDigest} is not null and ${t.mediaType} is not null)
    or (${t.status} <> 'ready' and ${t.blobDigest} is null)
  `),
  check('media_derivative_attempt_check', sql`${t.attemptCount} >= 0`),
]);
