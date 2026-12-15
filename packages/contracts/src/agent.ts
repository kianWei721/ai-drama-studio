import { z } from 'zod';
import {
  canvasCommandsPreviewSchema, canvasGroupSchema, commandBindingSchema, graphCommandSchema,
} from './canvas-commands.ts';

const idSchema = z.string().trim().min(1).max(64);
const nonNegIntSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveRevSchema = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const currencySchema = z.enum(['CNY', 'USD']);
const roleSchema = z.enum(['owner', 'editor', 'reviewer']);
const nodeKindSchema = z.enum(['visual', 'prose', 'sound', 'frame', 'script', 'stage', 'cut', 'note']);
const nodeIntentSchema = z.enum(['produce', 'import', 'derive', 'compose', 'analyze', 'draft']);
const shotStatusSchema = z.enum(['draft', 'queued', 'rendering', 'ready', 'failed']);
const shotSlotRoleSchema = z.enum(['script', 'keyframe', 'motion', 'voice']);
const engineIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/);
const agentEngineRefSchema = z.strictObject({
  engineId: engineIdSchema,
  presetId: idSchema.optional(),
});
const agentParamsSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(8_000),
  negativePrompt: z.string().max(2_000),
  aspectRatio: z.enum(['1:1', '4:3', '3:4', '16:9', '9:16']),
  resolution: z.enum(['720p', '1080p', '2160p']),
  durationSeconds: z.int().min(1).max(120),
  seed: z.int().nonnegative().max(4_294_967_295),
  referenceArtifactIds: z.array(idSchema).max(16),
  frameRate: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(60)]),
  steps: z.int().min(1).max(200),
}).partial();

export const AGENT_TOOL_CATEGORIES = ['read', 'propose', 'execute_structure', 'execute_paid', 'recover'] as const;
export const agentToolCategorySchema = z.enum(AGENT_TOOL_CATEGORIES);
export type AgentToolCategory = z.infer<typeof agentToolCategorySchema>;

export const AGENT_TOOL_RISKS = ['low', 'medium', 'high', 'critical'] as const;
export const agentToolRiskSchema = z.enum(AGENT_TOOL_RISKS);
export type AgentToolRisk = z.infer<typeof agentToolRiskSchema>;

export const AGENT_PLANNER_MODES = ['deterministic', 'llm_assisted'] as const;
export const agentPlannerModeSchema = z.enum(AGENT_PLANNER_MODES);
export type AgentPlannerMode = z.infer<typeof agentPlannerModeSchema>;

export const AGENT_PROPOSAL_STATUSES = [
  'pending_structure',
  'structure_applied',
  'executing',
  'completed',
  'partially_failed',
  'failed',
  'rejected',
  'expired',
] as const;
export const agentProposalStatusSchema = z.enum(AGENT_PROPOSAL_STATUSES);
export type AgentProposalStatus = z.infer<typeof agentProposalStatusSchema>;

export const AGENT_BATCH_PHASES = ['structure', 'execution'] as const;
export const agentBatchPhaseSchema = z.enum(AGENT_BATCH_PHASES);
export type AgentBatchPhase = z.infer<typeof agentBatchPhaseSchema>;

export const AGENT_BATCH_ITEM_KINDS = ['canvas_command_batch', 'node_generation'] as const;
export const agentBatchItemKindSchema = z.enum(AGENT_BATCH_ITEM_KINDS);
export type AgentBatchItemKind = z.infer<typeof agentBatchItemKindSchema>;

export const AGENT_BATCH_ITEM_STATUSES = ['pending', 'in_flight', 'completed', 'failed', 'unknown', 'skipped'] as const;
export const agentBatchItemStatusSchema = z.enum(AGENT_BATCH_ITEM_STATUSES);
export type AgentBatchItemStatus = z.infer<typeof agentBatchItemStatusSchema>;

export const AGENT_AUDIT_EVENT_KINDS = [
  'context_read',
  'tool_rejected',
  'proposal_created',
  'proposal_rejected',
  'structure_confirmed',
  'structure_conflict',
  'execution_confirmed',
  'execution_conflict',
  'batch_recovered',
  'audit_circuit_blocked',
] as const;
export const agentAuditEventKindSchema = z.enum(AGENT_AUDIT_EVENT_KINDS);
export type AgentAuditEventKind = z.infer<typeof agentAuditEventKindSchema>;

export const AGENT_AUDIT_OUTCOMES = [
  'allowed',
  'succeeded',
  'rejected',
  'conflict',
  'failed',
  'replayed',
  'blocked_by_audit',
] as const;
export const agentAuditOutcomeSchema = z.enum(AGENT_AUDIT_OUTCOMES);
export type AgentAuditOutcome = z.infer<typeof agentAuditOutcomeSchema>;

export const AGENT_TOOL_IDS = [
  'canvas.read_context',
  'canvas.plan_replace_references',
  'canvas.plan_update_prompts',
  'canvas.plan_graph_patch',
  'canvas.apply_structure_proposal',
  'canvas.execute_generation_proposal',
  'canvas.recover_batch',
] as const;
export const agentToolIdSchema = z.enum(AGENT_TOOL_IDS);
export type AgentToolId = z.infer<typeof agentToolIdSchema>;

export const AGENT_PROPOSAL_TOOL_IDS = [
  'canvas.plan_replace_references',
  'canvas.plan_update_prompts',
  'canvas.plan_graph_patch',
] as const;
export const agentProposalToolIdSchema = z.enum(AGENT_PROPOSAL_TOOL_IDS);
export type AgentProposalToolId = z.infer<typeof agentProposalToolIdSchema>;

export const agentToolMetadataSchema = z.strictObject({
  toolId: agentToolIdSchema,
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(500),
  category: agentToolCategorySchema,
  risk: agentToolRiskSchema,
  allowedRoles: z.array(roleSchema).min(1),
  requiresAudit: z.boolean(),
  requiresConfirmation: z.boolean(),
  parameterNames: z.array(z.string().min(1).max(64)),
});
export type AgentToolMetadata = z.infer<typeof agentToolMetadataSchema>;

export const agentContextNodeSchema = z.strictObject({
  id: idSchema,
  kind: nodeKindSchema,
  intent: nodeIntentSchema,
  title: z.string().min(1).max(200),
  sourceShotId: idSchema.nullable(),
  slotRole: shotSlotRoleSchema.nullable(),
  engineRef: agentEngineRefSchema.nullable(),
  params: agentParamsSchema,
  posX: z.number().finite().nullable(),
  posY: z.number().finite().nullable(),
  groupId: idSchema.nullable(),
  state: z.strictObject({
    rev: nonNegIntSchema,
    dirty: z.boolean(),
    pinned: z.boolean(),
    status: shotStatusSchema,
    primaryArtifactId: idSchema.nullable(),
  }),
});
export type AgentContextNode = z.infer<typeof agentContextNodeSchema>;

export const agentReferenceAssetSchema = z.strictObject({
  artifactId: idSchema,
  label: z.string().min(1).max(200),
  sourceKind: z.enum(['character_variant', 'place', 'prop', 'node_artifact', 'uploaded_asset']),
  sourceId: idSchema,
});
export type AgentReferenceAsset = z.infer<typeof agentReferenceAssetSchema>;

export const agentCanvasContextSchema = z.strictObject({
  productionId: idSchema,
  productionTitle: z.string().min(1).max(200),
  canvasId: idSchema,
  canvasRev: positiveRevSchema,
  baseStateDigest: sha256HexSchema,
  hasActiveRun: z.boolean(),
  activeRunId: idSchema.nullable(),
  shots: z.array(z.strictObject({
    id: idSchema,
    position: nonNegIntSchema,
    title: z.string().min(1).max(200),
    status: shotStatusSchema,
  })),
  nodes: z.array(agentContextNodeSchema),
  bindings: z.array(commandBindingSchema),
  groups: z.array(canvasGroupSchema),
  availableReferenceAssets: z.array(agentReferenceAssetSchema),
});
export type AgentCanvasContext = z.infer<typeof agentCanvasContextSchema>;

// F30/F32 工具参数 Schema
export const planReplaceReferencesInputSchema = z.strictObject({
  targetNodeIds: z.array(idSchema).min(1).max(200),
  referenceArtifactIds: z.array(idSchema).max(8).refine(
    (ids) => new Set(ids).size === ids.length,
    { error: '参考图产物列表不能包含重复项' },
  ).optional(),
  replaceBindingSourceNodeId: idSchema.nullable().optional(),
  sourceBindingNodeIdToRemove: idSchema.optional(),
  includeExecution: z.boolean().default(false),
  reason: z.string().trim().max(300).optional(),
}).refine(
  (v) => v.referenceArtifactIds !== undefined || v.replaceBindingSourceNodeId !== undefined,
  { error: '必须指定参考图产物列表或参考连线源节点' },
);
export type PlanReplaceReferencesInput = z.infer<typeof planReplaceReferencesInputSchema>;

export const planUpdatePromptsInputSchema = z.strictObject({
  targetNodeIds: z.array(idSchema).min(1).max(200),
  promptAppend: z.string().trim().min(1).max(2_000).optional(),
  promptReplace: z.string().trim().min(1).max(8_000).optional(),
  negativePrompt: z.string().max(2_000).optional(),
  includeExecution: z.boolean().default(false),
  reason: z.string().trim().max(300).optional(),
}).refine(
  (v) => v.promptAppend !== undefined || v.promptReplace !== undefined || v.negativePrompt !== undefined,
  { error: '至少需要提供一项提示词修改内容' },
);
export type PlanUpdatePromptsInput = z.infer<typeof planUpdatePromptsInputSchema>;

export const planGraphPatchInputSchema = z.strictObject({
  commands: z.array(graphCommandSchema).min(1).max(200),
  skipPinnedTargets: z.boolean().default(true),
  executionScopeNodeIds: z.array(idSchema).max(200).default([]),
  reason: z.string().trim().max(300).optional(),
});
export type PlanGraphPatchInput = z.infer<typeof planGraphPatchInputSchema>;

export const agentPlanRequestSchema = z.strictObject({
  toolId: z.string().trim().min(1).max(100).optional(),
  toolInput: z.record(z.string(), z.unknown()).optional(),
  instruction: z.string().trim().min(1).max(1_000).optional(),
  selectedNodeIds: z.array(idSchema).max(200).optional(),
  includeExecution: z.boolean().optional(),
  expectedCanvasRev: positiveRevSchema.optional(),
}).refine(
  (v) => Boolean(v.toolId) || Boolean(v.instruction),
  { error: '必须指定受控工具或自然语言指令' },
);
export type AgentPlanRequest = z.infer<typeof agentPlanRequestSchema>;

export const agentSkippedPinnedItemSchema = z.strictObject({
  nodeId: idSchema,
  nodeTitle: z.string().min(1).max(200),
  reason: z.enum(['direct_target_pinned', 'downstream_pinned']),
});
export type AgentSkippedPinnedItem = z.infer<typeof agentSkippedPinnedItemSchema>;

export const agentEstimatedNodeCostSchema = z.strictObject({
  nodeId: idSchema,
  nodeTitle: z.string().min(1).max(200),
  engineId: engineIdSchema,
  referenceCount: z.int().min(0).max(16),
  computePoints: nonNegIntSchema,
  currency: currencySchema,
});
export type AgentEstimatedNodeCost = z.infer<typeof agentEstimatedNodeCostSchema>;

export const agentProposalPreviewSchema = z.strictObject({
  commandsPreview: canvasCommandsPreviewSchema,
  skippedPinnedItems: z.array(agentSkippedPinnedItemSchema),
  executionScopeNodeIds: z.array(idSchema),
  estimatedPoints: nonNegIntSchema,
  estimateCurrency: currencySchema,
  estimatedItems: z.array(agentEstimatedNodeCostSchema),
  noOp: z.boolean(),
  summary: z.string().min(1).max(500),
});
export type AgentProposalPreview = z.infer<typeof agentProposalPreviewSchema>;

export const agentBatchItemViewSchema = z.strictObject({
  id: idSchema,
  seq: nonNegIntSchema,
  phase: agentBatchPhaseSchema,
  itemKind: agentBatchItemKindSchema,
  targetNodeId: idSchema.nullable(),
  idemKey: sha256HexSchema,
  status: agentBatchItemStatusSchema,
  attemptCount: nonNegIntSchema,
  linkedRunId: idSchema.nullable(),
  linkedTaskId: idSchema.nullable(),
  lastErrorCode: z.string().max(64).nullable(),
  lastErrorSummary: z.string().max(500).nullable(),
  reconciledAt: z.iso.datetime().nullable(),
  retryEligible: z.boolean().optional(),
  requiresManualCheck: z.boolean().optional(),
});
export type AgentBatchItemView = z.infer<typeof agentBatchItemViewSchema>;

export const agentProposalViewSchema = z.strictObject({
  id: idSchema,
  productionId: idSchema,
  canvasId: idSchema,
  createdBy: idSchema.nullable(),
  createdRole: roleSchema,
  toolId: agentProposalToolIdSchema,
  toolVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  plannerMode: agentPlannerModeSchema,
  userInstruction: z.string().max(500),
  summary: z.string().max(500),
  baseCanvasRev: positiveRevSchema,
  baseStateDigest: sha256HexSchema,
  appliedCanvasRev: positiveRevSchema.nullable(),
  commands: z.array(graphCommandSchema),
  preview: agentProposalPreviewSchema,
  executionScopeNodeIds: z.array(idSchema),
  estimatedPoints: nonNegIntSchema,
  estimateCurrency: currencySchema,
  previewQuoteDigest: sha256HexSchema.nullable(),
  executionQuoteDigest: sha256HexSchema.nullable(),
  executionPoints: nonNegIntSchema.nullable(),
  status: agentProposalStatusSchema,
  linkedRunId: idSchema.nullable(),
  expiresAt: z.iso.datetime(),
  rejectedAt: z.iso.datetime().nullable(),
  rejectedBy: idSchema.nullable(),
  rejectionReason: z.string().max(300).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  batchItems: z.array(agentBatchItemViewSchema),
});
export type AgentProposalView = z.infer<typeof agentProposalViewSchema>;

export const agentPreviewResponseSchema = z.strictObject({
  dryRun: z.literal(true),
  persisted: z.literal(false),
  canvasId: idSchema,
  canvasRev: positiveRevSchema,
  baseStateDigest: sha256HexSchema,
  toolId: agentProposalToolIdSchema,
  toolVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  plannerMode: agentPlannerModeSchema,
  commands: z.array(graphCommandSchema),
  preview: agentProposalPreviewSchema,
  auditAvailable: z.boolean(),
});
export type AgentPreviewResponse = z.infer<typeof agentPreviewResponseSchema>;

export const agentConfirmStructureRequestSchema = z.strictObject({
  confirmToken: z.string().trim().min(8).max(128),
});
export type AgentConfirmStructureRequest = z.infer<typeof agentConfirmStructureRequestSchema>;

export const agentConfirmExecutionRequestSchema = z.strictObject({
  confirmToken: z.string().trim().min(8).max(128),
  expectedQuoteDigest: sha256HexSchema,
  maxAcceptedPoints: nonNegIntSchema,
});
export type AgentConfirmExecutionRequest = z.infer<typeof agentConfirmExecutionRequestSchema>;

export const agentRejectProposalRequestSchema = z.strictObject({
  reason: z.string().trim().max(300).optional(),
});
export type AgentRejectProposalRequest = z.infer<typeof agentRejectProposalRequestSchema>;

export const agentRecoverBatchRequestSchema = z.strictObject({
  mode: z.enum(['reconcile', 'retry_failed']),
  confirmToken: z.string().trim().min(8).max(128).optional(),
  expectedQuoteDigest: sha256HexSchema.optional(),
  maxAcceptedPoints: nonNegIntSchema.optional(),
});
export type AgentRecoverBatchRequest = z.infer<typeof agentRecoverBatchRequestSchema>;

export const agentAuditRecordViewSchema = z.strictObject({
  id: idSchema,
  proposalId: idSchema.nullable(),
  canvasId: idSchema.nullable(),
  actorUserId: idSchema.nullable(),
  actorRole: roleSchema,
  eventKind: agentAuditEventKindSchema,
  toolId: z.string().max(100).nullable(),
  toolVersion: z.string().max(32).nullable(),
  outcome: agentAuditOutcomeSchema,
  errorCode: z.string().max(64).nullable(),
  errorSummary: z.string().max(500).nullable(),
  payloadSummary: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});
export type AgentAuditRecordView = z.infer<typeof agentAuditRecordViewSchema>;

export const agentAuditHealthSchema = z.strictObject({
  available: z.boolean(),
  circuitOpen: z.boolean(),
  faultDrillEnabled: z.boolean(),
  reason: z.string().max(200).nullable(),
  checkedAt: z.iso.datetime(),
});
export type AgentAuditHealth = z.infer<typeof agentAuditHealthSchema>;

export const agentAuditFaultRequestSchema = z.strictObject({
  unavailable: z.boolean(),
  reason: z.string().trim().max(200).optional(),
});
export type AgentAuditFaultRequest = z.infer<typeof agentAuditFaultRequestSchema>;
