import type {
  AutonomousNodeKind, Binding, CanvasGroup, GraphCommand, MediaKind, Shot, ShotSlotRole,
  WritableInputSlot,
} from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';
import { getWritableInputSlotRule, outputMediaKindOfNode } from '@ai-drama-studio/domain';

export const MAX_UNDO_STEPS = 50;
export const NODE_CARD_WIDTH = 224;
export const NODE_CARD_HEIGHT = 152;

export type ZoomLodTier = 'micro' | 'compact' | 'detail';

export function zoomToLodTier(zoom: number): ZoomLodTier {
  if (zoom < 0.4) return 'micro';
  if (zoom < 0.7) return 'compact';
  return 'detail';
}

export interface CanvasHistoryEntry {
  id: string;
  label: string;
  forward: GraphCommand[];
  inverse: GraphCommand[];
}

export interface CanvasHistoryState {
  undoStack: CanvasHistoryEntry[];
  redoStack: CanvasHistoryEntry[];
}

export function pushCanvasHistory(
  state: CanvasHistoryState,
  entry: CanvasHistoryEntry,
  limit = MAX_UNDO_STEPS,
): CanvasHistoryState {
  const nextUndo = [...state.undoStack, entry];
  const trimmed = nextUndo.length > limit ? nextUndo.slice(nextUndo.length - limit) : nextUndo;
  return { undoStack: trimmed, redoStack: [] };
}

export function popCanvasUndo(
  state: CanvasHistoryState,
): { entry: CanvasHistoryEntry | null; next: CanvasHistoryState } {
  if (!state.undoStack.length) return { entry: null, next: state };
  const entry = state.undoStack[state.undoStack.length - 1]!;
  return {
    entry,
    next: {
      undoStack: state.undoStack.slice(0, -1),
      redoStack: [...state.redoStack, entry].slice(-MAX_UNDO_STEPS),
    },
  };
}

export function popCanvasRedo(
  state: CanvasHistoryState,
): { entry: CanvasHistoryEntry | null; next: CanvasHistoryState } {
  if (!state.redoStack.length) return { entry: null, next: state };
  const entry = state.redoStack[state.redoStack.length - 1]!;
  return {
    entry,
    next: {
      undoStack: [...state.undoStack, entry].slice(-MAX_UNDO_STEPS),
      redoStack: state.redoStack.slice(0, -1),
    },
  };
}

/**
 * 适配历史条目以满足数据库软删 ID 不复用约束（P0-1 / P1-3）：
 * - 撤销曾删除的分组（执行 create_group）时分配新 groupId，并同步改写配对的 delete_group；
 * - 重做曾新建并撤销软删的节点（create_node）时自动转换为 restore_nodes 恢复原节点。
 */
export function adaptHistoryEntryForDirection(
  entry: CanvasHistoryEntry,
  direction: 'undo' | 'redo',
  nextId: () => string,
): { commandsToRun: GraphCommand[]; updatedEntry: CanvasHistoryEntry } {
  const sourceCommands = direction === 'undo' ? entry.inverse : entry.forward;
  const oppositeCommands = direction === 'undo' ? entry.forward : entry.inverse;
  const groupIdRemap = new Map<string, string>();
  const restoreNodes: { nodeId: string; posX?: number; posY?: number; groupId?: string | null }[] = [];
  const restoreBindings: Binding[] = [];
  const commandsToRun: GraphCommand[] = [];

  for (const cmd of sourceCommands) {
    if (direction === 'redo' && cmd.type === 'create_node') {
      restoreNodes.push({
        nodeId: cmd.nodeId,
        posX: cmd.posX,
        posY: cmd.posY,
        groupId: cmd.groupId ?? null,
      });
      continue;
    }
    if (direction === 'redo' && restoreNodes.length > 0 && cmd.type === 'create_binding') {
      restoreBindings.push(cmd.binding);
      continue;
    }
    if (cmd.type === 'create_group') {
      const freshId = nextId();
      groupIdRemap.set(cmd.groupId, freshId);
      commandsToRun.push({ ...cmd, groupId: freshId });
      continue;
    }
    commandsToRun.push(cmd);
  }

  if (restoreNodes.length > 0) {
    commandsToRun.unshift({
      type: 'restore_nodes',
      nodes: restoreNodes,
      ...(restoreBindings.length ? { bindings: restoreBindings } : {}),
    });
  }

  const nextOpposite = groupIdRemap.size
    ? oppositeCommands.map((cmd) => (
      cmd.type === 'delete_group' && groupIdRemap.has(cmd.groupId)
        ? { ...cmd, groupId: groupIdRemap.get(cmd.groupId)! }
        : cmd
    ))
    : oppositeCommands;

  const nextSource = groupIdRemap.size
    ? sourceCommands.map((cmd) => (
      cmd.type === 'create_group' && groupIdRemap.has(cmd.groupId)
        ? { ...cmd, groupId: groupIdRemap.get(cmd.groupId)! }
        : cmd
    ))
    : sourceCommands;

  const updatedEntry: CanvasHistoryEntry = direction === 'undo'
    ? { ...entry, inverse: nextSource, forward: nextOpposite }
    : { ...entry, forward: nextSource, inverse: nextOpposite };

  return { commandsToRun, updatedEntry };
}

export interface CanvasConflictState {
  serverRev: number;
  pendingCommands: GraphCommand[];
  label: string;
  inverseCommands?: GraphCommand[];
  recordHistory: boolean;
  isLayoutSave: boolean;
}

const SLOT_LOCAL_POSITIONS: Record<ShotSlotRole, { x: number; y: number }> = {
  script: { x: 0, y: 0 },
  keyframe: { x: 265, y: 0 },
  motion: { x: 530, y: 85 },
  voice: { x: 265, y: 185 },
};

export function defaultNodePosition(
  node: CanvasNode,
  options: {
    mode: 'shot' | 'episode';
    shotIndexById: ReadonlyMap<string, number>;
    autonomousIndexById: ReadonlyMap<string, number>;
    shotCount: number;
  },
): { x: number; y: number } {
  if (node.posX != null && node.posY != null) {
    return { x: node.posX, y: node.posY };
  }
  if (options.mode === 'shot') {
    if (node.slotRole) return SLOT_LOCAL_POSITIONS[node.slotRole];
    const autoIdx = options.autonomousIndexById.get(node.id) ?? 0;
    return { x: (autoIdx % 3) * 265, y: 370 + Math.floor(autoIdx / 3) * 185 };
  }
  const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(Math.max(1, options.shotCount)))));
  if (node.sourceShotId && options.shotIndexById.has(node.sourceShotId)) {
    const shotIdx = options.shotIndexById.get(node.sourceShotId)!;
    const laneX = (shotIdx % cols) * 840;
    const laneY = Math.floor(shotIdx / cols) * 390;
    if (node.slotRole) {
      const offset = SLOT_LOCAL_POSITIONS[node.slotRole];
      return { x: laneX + offset.x, y: laneY + offset.y };
    }
    const autoIdx = options.autonomousIndexById.get(node.id) ?? 0;
    return { x: laneX + (autoIdx % 3) * 265, y: laneY + 260 };
  }
  const rows = Math.ceil(Math.max(1, options.shotCount) / cols);
  const autoIdx = options.autonomousIndexById.get(node.id) ?? 0;
  return { x: (autoIdx % 4) * 265, y: rows * 390 + 40 + Math.floor(autoIdx / 4) * 185 };
}

export function buildShotIndexMap(shots: readonly Shot[]): Map<string, number> {
  return new Map(shots.map((shot, idx) => [shot.id, idx]));
}

export function buildAutonomousIndexMap(nodes: readonly CanvasNode[]): Map<string, number> {
  const map = new Map<string, number>();
  let idx = 0;
  for (const node of nodes) {
    if (!node.slotRole) {
      map.set(node.id, idx);
      idx += 1;
    }
  }
  return map;
}

function toAutonomousKind(kind: CanvasNode['kind']): AutonomousNodeKind | null {
  if (kind === 'visual' || kind === 'prose' || kind === 'sound') return kind;
  if (kind === 'script' || kind === 'note') return 'prose';
  return null;
}

/**
 * F22 复制/粘贴：为选中节点生成新 ULID 副本，只复制选中集合内部连线，
 * 绝不复制指向外部节点的绑定，同时返回可精确撤销的逆向命令。
 */
export function buildPasteCommands(input: {
  selectedIds: readonly string[];
  nodes: readonly CanvasNode[];
  bindings: readonly Binding[];
  positionsById: ReadonlyMap<string, { x: number; y: number }>;
  nextId: () => string;
  offset?: { dx: number; dy: number };
  engineMediaKindById?: ReadonlyMap<string, MediaKind>;
}): { forward: GraphCommand[]; inverse: GraphCommand[]; createdNodeIds: string[] } {
  const dx = input.offset?.dx ?? 48;
  const dy = input.offset?.dy ?? 48;
  const selectedSet = new Set(input.selectedIds);
  const nodeById = new Map(input.nodes.map((n) => [n.id, n]));
  const idMap = new Map<string, string>();
  const clonedMeta = new Map<string, Pick<CanvasNode, 'kind' | 'slotRole' | 'engineRef'>>();
  const forward: GraphCommand[] = [];
  const createdNodeIds: string[] = [];

  for (const oldId of selectedSet) {
    const orig = nodeById.get(oldId);
    if (!orig) continue;
    const autoKind = toAutonomousKind(orig.kind);
    if (!autoKind) continue;
    const newId = input.nextId();
    idMap.set(oldId, newId);
    createdNodeIds.push(newId);
    const pos = input.positionsById.get(oldId) ?? { x: orig.posX ?? 40, y: orig.posY ?? 40 };
    const intent = orig.intent === 'draft' || orig.intent === 'compose'
      ? 'import'
      : orig.intent;
    const engineRef = intent === 'import' ? null : (orig.engineRef ?? null);
    clonedMeta.set(newId, { kind: autoKind, ...(engineRef ? { engineRef } : {}) });
    forward.push({
      type: 'create_node',
      nodeId: newId,
      kind: autoKind,
      intent: intent === 'produce' && !engineRef ? 'import' : intent,
      title: `${orig.title}（副本）`.slice(0, 200),
      text: orig.text,
      ...(orig.sourceShotId && !orig.slotRole ? { sourceShotId: orig.sourceShotId } : {}),
      ...(engineRef && intent !== 'import' ? { engineRef } : {}),
      params: orig.params,
      posX: Math.max(-999_000, Math.min(999_000, pos.x + dx)),
      posY: Math.max(-999_000, Math.min(999_000, pos.y + dy)),
      groupId: null,
    });
  }

  // 仅复制内部连线（source 与 target 均在复制集合内），过滤掉不兼容的目标端口
  for (const b of input.bindings) {
    const newSource = idMap.get(b.sourceNodeId);
    const newTarget = idMap.get(b.targetNodeId);
    if (!newSource || !newTarget) continue;
    const sourceMeta = clonedMeta.get(newSource);
    const targetMeta = clonedMeta.get(newTarget);
    if (!sourceMeta || !targetMeta) continue;
    const rule = getWritableInputSlotRule(targetMeta, b.inputSlot, input.engineMediaKindById);
    const sourceMedia = outputMediaKindOfNode(sourceMeta, input.engineMediaKindById);
    if (!rule || !rule.allowedSourceMedia.includes(sourceMedia)) continue;
    forward.push({
      type: 'create_binding',
      binding: {
        sourceNodeId: newSource,
        targetNodeId: newTarget,
        inputSlot: b.inputSlot,
        position: b.position,
      },
    });
  }

  const inverse: GraphCommand[] = createdNodeIds.length
    ? [{ type: 'delete_nodes', nodeIds: createdNodeIds }]
    : [];

  return { forward, inverse, createdNodeIds };
}

/**
 * 自动为拖拽连线推断最合适的可写输入端口（F18/F19）：
 * 若 targetHandle 已指定具体 slot，则直接校验该 slot；否则按目标节点可写端口顺序选择第一个兼容且未满的端口。
 */
export function resolveCompatibleInputSlot(
  source: CanvasNode,
  target: CanvasNode,
  existingBindings: readonly Binding[],
  preferredSlot?: string | null,
  engineMediaKindById?: ReadonlyMap<string, MediaKind>,
): { slot: WritableInputSlot | null; reason?: string } {
  const sourceMedia = outputMediaKindOfNode(source, engineMediaKindById);
  const candidates: readonly WritableInputSlot[] = preferredSlot
    ? [preferredSlot as WritableInputSlot]
    : ['prompt', 'reference', 'context', 'story', 'image', 'audio'];

  for (const slot of candidates) {
    const rule = getWritableInputSlotRule(target, slot, engineMediaKindById);
    if (!rule) continue;
    if (!rule.allowedSourceMedia.includes(sourceMedia)) continue;
    const duplicate = existingBindings.some(
      (b) => b.sourceNodeId === source.id && b.targetNodeId === target.id && b.inputSlot === slot,
    );
    if (duplicate) {
      if (preferredSlot) return { slot: null, reason: `端口 ${slot} 已存在相同连线` };
      continue;
    }
    const count = existingBindings.filter((b) => b.targetNodeId === target.id && b.inputSlot === slot).length;
    if (count >= rule.maxConnections) {
      if (preferredSlot) return { slot: null, reason: `端口 ${slot} 已达到最大连线数（${rule.maxConnections}）` };
      continue;
    }
    return { slot };
  }

  if (preferredSlot) {
    const rule = getWritableInputSlotRule(target, preferredSlot, engineMediaKindById);
    if (!rule) return { slot: null, reason: `目标节点不支持 ${preferredSlot} 端口` };
    return {
      slot: null,
      reason: `端口 ${preferredSlot} 仅接受 ${rule.allowedSourceMedia.join('/')}，当前源输出为 ${sourceMedia}`,
    };
  }
  return { slot: null, reason: `源节点（${sourceMedia}）与目标节点无兼容且未满的输入端口` };
}

export function computeGroupBounds(
  memberPositions: readonly { x: number; y: number }[],
  padding = 36,
): Pick<CanvasGroup, 'posX' | 'posY' | 'width' | 'height'> {
  if (!memberPositions.length) {
    return { posX: 0, posY: 0, width: 320, height: 220 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of memberPositions) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x + NODE_CARD_WIDTH > maxX) maxX = p.x + NODE_CARD_WIDTH;
    if (p.y + NODE_CARD_HEIGHT > maxY) maxY = p.y + NODE_CARD_HEIGHT;
  }
  return {
    posX: Math.round(minX - padding),
    posY: Math.round(minY - padding - 24),
    width: Math.max(260, Math.round(maxX - minX + padding * 2)),
    height: Math.max(180, Math.round(maxY - minY + padding * 2 + 24)),
  };
}
