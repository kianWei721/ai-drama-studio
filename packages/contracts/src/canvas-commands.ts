import { z } from 'zod';

const idSchema = z.string().trim().min(1).max(64);
const positiveRevSchema = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const coordSchema = z.number().finite().min(-1_000_000).max(1_000_000);
const sizeSchema = z.number().finite().gt(0).max(1_000_000);
const engineIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/);
const commandEngineRefSchema = z.strictObject({
  engineId: engineIdSchema,
  presetId: idSchema.optional(),
});

const commandParamsSchema = z.strictObject({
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

export const AUTONOMOUS_NODE_KINDS = ['visual', 'prose', 'sound'] as const;
export const autonomousNodeKindSchema = z.enum(AUTONOMOUS_NODE_KINDS);
export type AutonomousNodeKind = z.infer<typeof autonomousNodeKindSchema>;

export const CANVAS_GROUP_COLORS = ['slate', 'sage', 'amber', 'rose', 'indigo'] as const;
export const canvasGroupColorSchema = z.enum(CANVAS_GROUP_COLORS);
export type CanvasGroupColor = z.infer<typeof canvasGroupColorSchema>;

export const WRITABLE_INPUT_SLOTS = ['story', 'prompt', 'reference', 'image', 'audio', 'context'] as const;
export const writableInputSlotSchema = z.enum(WRITABLE_INPUT_SLOTS);
export type WritableInputSlot = z.infer<typeof writableInputSlotSchema>;

export const commandBindingSchema = z.strictObject({
  sourceNodeId: idSchema,
  targetNodeId: idSchema,
  inputSlot: z.string().trim().min(1).max(100),
  position: z.int().nonnegative().default(0),
});
export type CommandBinding = z.infer<typeof commandBindingSchema>;

export const canvasGroupSchema = z.strictObject({
  id: idSchema,
  canvasId: idSchema,
  title: z.string().trim().min(1).max(200),
  color: canvasGroupColorSchema,
  posX: coordSchema,
  posY: coordSchema,
  width: sizeSchema,
  height: sizeSchema,
});
export type CanvasGroup = z.infer<typeof canvasGroupSchema>;

const nodeIntentForCommandSchema = z.enum(['produce', 'import', 'derive', 'compose', 'analyze', 'draft']);

export const createNodeCommandSchema = z.strictObject({
  type: z.literal('create_node'),
  nodeId: idSchema,
  kind: autonomousNodeKindSchema,
  intent: nodeIntentForCommandSchema,
  title: z.string().trim().min(1).max(200),
  text: z.string().max(8_000).default(''),
  sourceShotId: idSchema.nullable().optional(),
  engineRef: commandEngineRefSchema.nullable().optional(),
  params: commandParamsSchema.optional(),
  posX: coordSchema,
  posY: coordSchema,
  groupId: idSchema.nullable().optional(),
});

export const updateNodeCommandSchema = z.strictObject({
  type: z.literal('update_node'),
  nodeId: idSchema,
  title: z.string().trim().min(1).max(200).optional(),
  text: z.string().max(8_000).optional(),
  params: commandParamsSchema.optional(),
  engineRef: commandEngineRefSchema.nullable().optional(),
  sourceShotId: idSchema.nullable().optional(),
});

export const deleteNodesCommandSchema = z.strictObject({
  type: z.literal('delete_nodes'),
  nodeIds: z.array(idSchema).min(1).max(200),
});

export const restoreNodesCommandSchema = z.strictObject({
  type: z.literal('restore_nodes'),
  nodes: z.array(z.strictObject({
    nodeId: idSchema,
    posX: coordSchema.optional(),
    posY: coordSchema.optional(),
    groupId: idSchema.nullable().optional(),
  })).min(1).max(200),
  bindings: z.array(commandBindingSchema).max(400).optional(),
});

export const createBindingCommandSchema = z.strictObject({
  type: z.literal('create_binding'),
  binding: commandBindingSchema,
});

export const deleteBindingCommandSchema = z.strictObject({
  type: z.literal('delete_binding'),
  sourceNodeId: idSchema,
  targetNodeId: idSchema,
  inputSlot: z.string().trim().min(1).max(100),
});

export const moveNodesCommandSchema = z.strictObject({
  type: z.literal('move_nodes'),
  moves: z.array(z.strictObject({
    nodeId: idSchema,
    posX: coordSchema,
    posY: coordSchema,
  })).min(1).max(2_500),
});

export const createGroupCommandSchema = z.strictObject({
  type: z.literal('create_group'),
  groupId: idSchema,
  title: z.string().trim().min(1).max(200),
  color: canvasGroupColorSchema.default('slate'),
  posX: coordSchema,
  posY: coordSchema,
  width: sizeSchema,
  height: sizeSchema,
  nodeIds: z.array(idSchema).max(500).default([]),
});

export const updateGroupCommandSchema = z.strictObject({
  type: z.literal('update_group'),
  groupId: idSchema,
  title: z.string().trim().min(1).max(200).optional(),
  color: canvasGroupColorSchema.optional(),
  posX: coordSchema.optional(),
  posY: coordSchema.optional(),
  width: sizeSchema.optional(),
  height: sizeSchema.optional(),
  delta: z.strictObject({ dx: coordSchema, dy: coordSchema }).optional(),
  addNodeIds: z.array(idSchema).max(500).optional(),
  removeNodeIds: z.array(idSchema).max(500).optional(),
});

export const deleteGroupCommandSchema = z.strictObject({
  type: z.literal('delete_group'),
  groupId: idSchema,
});

export const graphCommandSchema = z.discriminatedUnion('type', [
  createNodeCommandSchema,
  updateNodeCommandSchema,
  deleteNodesCommandSchema,
  restoreNodesCommandSchema,
  createBindingCommandSchema,
  deleteBindingCommandSchema,
  moveNodesCommandSchema,
  createGroupCommandSchema,
  updateGroupCommandSchema,
  deleteGroupCommandSchema,
]);
export type GraphCommand = z.infer<typeof graphCommandSchema>;

export const canvasCommandsRequestSchema = z.strictObject({
  expectedCanvasRev: positiveRevSchema,
  dryRun: z.boolean().default(false),
  clientToken: idSchema.optional(),
  commands: z.array(graphCommandSchema).min(1).max(500),
});
export type CanvasCommandsRequest = z.infer<typeof canvasCommandsRequestSchema>;

export const canvasCommandsPreviewSchema = z.strictObject({
  createdNodeIds: z.array(idSchema),
  updatedNodeIds: z.array(idSchema),
  deletedNodeIds: z.array(idSchema),
  restoredNodeIds: z.array(idSchema),
  createdBindings: z.array(commandBindingSchema),
  removedBindings: z.array(commandBindingSchema),
  movedNodeIds: z.array(idSchema),
  createdGroupIds: z.array(idSchema),
  updatedGroupIds: z.array(idSchema),
  deletedGroupIds: z.array(idSchema),
  affectedDownstreamNodeIds: z.array(idSchema),
  skippedPinnedNodeIds: z.array(idSchema),
});
export type CanvasCommandsPreview = z.infer<typeof canvasCommandsPreviewSchema>;
