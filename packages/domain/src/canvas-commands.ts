import type {
  Binding, CanvasGroup, GraphCommand, MediaKind, NodeIntent, NodeKind,
  ShotSlotRole, WritableInputSlot,
} from '@ai-drama-studio/contracts';
import type { CanvasNode } from './index.ts';
import { detectCycle, validateKindIntent } from './index.ts';

export type NodePortMeta = Pick<CanvasNode, 'id' | 'kind' | 'intent' | 'sourceShotId' | 'slotRole' | 'engineRef'>;

export interface InputSlotRule {
  allowedSourceMedia: readonly MediaKind[];
  maxConnections: number;
}

export function outputMediaKindOfNode(
  node: Pick<CanvasNode, 'kind' | 'slotRole' | 'engineRef'>,
  engineMediaKindById?: ReadonlyMap<string, MediaKind>,
): MediaKind {
  if (node.kind === 'prose' || node.kind === 'script' || node.kind === 'note') return 'text';
  if (node.kind === 'sound') return 'audio';
  if (node.slotRole === 'motion') return 'video';
  if (node.slotRole === 'keyframe') return 'image';
  const engineMedia = node.engineRef ? engineMediaKindById?.get(node.engineRef.engineId) : undefined;
  if (engineMedia) return engineMedia;
  return 'image';
}

export function getWritableInputSlotRule(
  target: Pick<CanvasNode, 'kind' | 'slotRole' | 'engineRef'>,
  inputSlot: string,
  engineMediaKindById?: ReadonlyMap<string, MediaKind>,
): InputSlotRule | null {
  const targetMedia = outputMediaKindOfNode(target, engineMediaKindById);
  const slot = inputSlot as WritableInputSlot;

  if (target.kind === 'visual') {
    if (targetMedia === 'video') {
      if (slot === 'image') return { allowedSourceMedia: ['image'], maxConnections: 1 };
      if (slot === 'audio') return { allowedSourceMedia: ['audio'], maxConnections: 1 };
      if (slot === 'prompt') return { allowedSourceMedia: ['text'], maxConnections: 1 };
      if (slot === 'reference') return { allowedSourceMedia: ['image'], maxConnections: 4 };
      return null;
    }
    // 图像 visual 节点（含 keyframe）
    if (slot === 'story') return { allowedSourceMedia: ['text'], maxConnections: 1 };
    if (slot === 'prompt') return { allowedSourceMedia: ['text'], maxConnections: 1 };
    if (slot === 'reference') return { allowedSourceMedia: ['image'], maxConnections: 8 };
    return null;
  }

  if (target.kind === 'sound') {
    if (slot === 'prompt') return { allowedSourceMedia: ['text'], maxConnections: 1 };
    if (slot === 'reference') return { allowedSourceMedia: ['audio'], maxConnections: 1 };
    return null;
  }

  if (target.kind === 'prose') {
    if (slot === 'context') return { allowedSourceMedia: ['text'], maxConnections: 4 };
    return null;
  }

  return null;
}

/**
 * 判断一条绑定是否属于镜头受管必选主干依赖（决策 2A：3 条主干连线均不可删除/覆盖）：
 * 1) 同镜 script -> keyframe (story)
 * 2) 同镜 keyframe -> motion (image)
 * 3) 同镜 voice -> motion (audio)
 */
export function isProtectedManagedBinding(
  source: Pick<CanvasNode, 'sourceShotId' | 'slotRole'> | undefined,
  target: Pick<CanvasNode, 'sourceShotId' | 'slotRole'> | undefined,
  inputSlot: string,
): boolean {
  if (!source || !target) return false;
  if (!source.sourceShotId || source.sourceShotId !== target.sourceShotId) return false;
  if (!source.slotRole || !target.slotRole) return false;
  return (
    (source.slotRole === 'script' && target.slotRole === 'keyframe' && inputSlot === 'story')
    || (source.slotRole === 'keyframe' && target.slotRole === 'motion' && inputSlot === 'image')
    || (source.slotRole === 'voice' && target.slotRole === 'motion' && inputSlot === 'audio')
  );
}

/**
 * 判断批次中是否包含会改变画布拓扑或节点生成内容的命令（此类命令在画布存在活跃 Run 时必须拦截；
 * 纯布局移动 move_nodes 与分组 create/update/delete_group 允许在 Run 期间执行）。
 */
export function hasTopologyOrContentMutation(commands: readonly GraphCommand[]): boolean {
  return commands.some((cmd) => (
    cmd.type !== 'move_nodes'
    && cmd.type !== 'create_group'
    && cmd.type !== 'update_group'
    && cmd.type !== 'delete_group'
  ));
}

export class GraphCommandValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'GraphCommandValidationError';
    this.status = status;
    this.code = code;
  }
}

export interface SimulatedGraphState {
  canvasId: string;
  nodes: readonly CanvasNode[];
  deletedAutonomousNodes?: readonly CanvasNode[];
  existingNodeIdsIncludingDeleted?: ReadonlySet<string>;
  existingGroupIdsIncludingDeleted?: ReadonlySet<string>;
  bindings: readonly Binding[];
  groups: readonly CanvasGroup[];
  engineMediaKindById?: ReadonlyMap<string, MediaKind>;
  validShotIds?: ReadonlySet<string>;
}

export interface GraphCommandSimulationResult {
  createdNodeIds: string[];
  updatedNodeIds: string[];
  deletedNodeIds: string[];
  restoredNodeIds: string[];
  createdBindings: Binding[];
  removedBindings: Binding[];
  movedNodeIds: string[];
  createdGroupIds: string[];
  updatedGroupIds: string[];
  deletedGroupIds: string[];
  affectedDownstreamNodeIds: string[];
  skippedPinnedNodeIds: string[];
  nextNodes: Map<string, CanvasNode>;
  nextBindings: Binding[];
  nextGroups: Map<string, CanvasGroup>;
  contentDirtyNodeIds: Set<string>;
  revBumpNodeIds: Set<string>;
}

function collectDownstream(startIds: ReadonlySet<string>, bindings: readonly Binding[]): string[] {
  const outgoing = new Map<string, string[]>();
  for (const b of bindings) {
    const list = outgoing.get(b.sourceNodeId) ?? [];
    list.push(b.targetNodeId);
    outgoing.set(b.sourceNodeId, list);
  }
  const visited = new Set<string>();
  const queue = [...startIds];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const next of outgoing.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return [...visited].sort();
}

function bindingKey(b: Pick<Binding, 'sourceNodeId' | 'targetNodeId' | 'inputSlot'>): string {
  return `${b.sourceNodeId}\0${b.targetNodeId}\0${b.inputSlot}`;
}

function bindingExactKey(b: Binding): string {
  return `${b.sourceNodeId}\0${b.targetNodeId}\0${b.inputSlot}\0${b.position}`;
}

function validateEngineMediaCompatibility(
  node: Pick<CanvasNode, 'kind' | 'slotRole'>,
  engineId: string,
  mediaByEngine?: ReadonlyMap<string, MediaKind>,
): void {
  if (!mediaByEngine) return;
  const media = mediaByEngine.get(engineId);
  if (!media) {
    throw new GraphCommandValidationError(400, 'invalid_engine', `当前区域未注册引擎：${engineId}`);
  }
  if (node.slotRole === 'keyframe' && media !== 'image') {
    throw new GraphCommandValidationError(400, 'invalid_engine', `关键帧受管槽位仅允许绑定图像引擎，当前引擎媒体类型为 ${media}`);
  }
  if (node.slotRole === 'motion' && media !== 'video') {
    throw new GraphCommandValidationError(400, 'invalid_engine', `镜头动态受管槽位仅允许绑定视频引擎，当前引擎媒体类型为 ${media}`);
  }
  if (node.slotRole === 'voice' && media !== 'audio') {
    throw new GraphCommandValidationError(400, 'invalid_engine', `人声受管槽位仅允许绑定音频引擎，当前引擎媒体类型为 ${media}`);
  }
  if (node.slotRole === 'script' && media !== 'text') {
    throw new GraphCommandValidationError(400, 'invalid_engine', `剧本受管槽位仅允许绑定文本引擎，当前引擎媒体类型为 ${media}`);
  }
  if ((node.kind === 'prose' || node.kind === 'script' || node.kind === 'note') && media !== 'text') {
    throw new GraphCommandValidationError(400, 'invalid_engine', `文本类节点仅允许绑定 text 引擎，当前引擎媒体类型为 ${media}`);
  }
  if (node.kind === 'sound' && media !== 'audio') {
    throw new GraphCommandValidationError(400, 'invalid_engine', `音频类节点仅允许绑定 audio 引擎，当前引擎媒体类型为 ${media}`);
  }
  if (node.kind === 'visual' && media !== 'image' && media !== 'video') {
    throw new GraphCommandValidationError(400, 'invalid_engine', `视觉类节点仅允许绑定 image/video 引擎，当前引擎媒体类型为 ${media}`);
  }
}

export function simulateCanvasCommands(
  initial: SimulatedGraphState,
  commands: readonly GraphCommand[],
): GraphCommandSimulationResult {
  const initialActiveNodes = new Map<string, CanvasNode>(initial.nodes.map((n) => [n.id, n]));
  const initialDeletedNodes = new Map<string, CanvasNode>(
    (initial.deletedAutonomousNodes ?? []).map((n) => [n.id, n]),
  );
  const initialActiveGroups = new Map<string, CanvasGroup>(initial.groups.map((g) => [g.id, g]));
  const initialBindingsByExact = new Map<string, Binding>(initial.bindings.map((b) => [bindingExactKey(b), b]));

  const nodes = new Map<string, CanvasNode>(initial.nodes.map((n) => [n.id, structuredClone(n)]));
  const deletedPool = new Map<string, CanvasNode>(
    (initial.deletedAutonomousNodes ?? []).map((n) => [n.id, structuredClone(n)]),
  );
  let bindings: Binding[] = initial.bindings.map((b) => ({ ...b }));
  const groups = new Map<string, CanvasGroup>(initial.groups.map((g) => [g.id, { ...g }]));
  const mediaByEngine = initial.engineMediaKindById;

  const touchedUpdatedNodes = new Set<string>();
  const touchedMovedNodes = new Set<string>();
  const touchedUpdatedGroups = new Set<string>();
  const contentDirtyNodeIds = new Set<string>();
  const revBumpNodeIds = new Set<string>();

  const checkCoordRange = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000) {
      throw new GraphCommandValidationError(400, 'invalid_coordinates', '节点或分组坐标超出合法范围');
    }
  };

  const revalidateIncidentBindings = (changedNodeId: string) => {
    const changed = nodes.get(changedNodeId);
    if (!changed) return;
    const slotCounts = new Map<string, number>();
    for (const b of bindings) {
      if (b.targetNodeId === changedNodeId) {
        const source = nodes.get(b.sourceNodeId);
        if (!source) continue;
        const rule = getWritableInputSlotRule(changed, b.inputSlot, mediaByEngine);
        if (!rule) {
          throw new GraphCommandValidationError(400, 'port_type_mismatch', `切换引擎后现有输入端口 ${b.inputSlot} 不再受支持`);
        }
        const sourceMedia = outputMediaKindOfNode(source, mediaByEngine);
        if (!rule.allowedSourceMedia.includes(sourceMedia)) {
          throw new GraphCommandValidationError(400, 'port_type_mismatch', `切换引擎后输入端口 ${b.inputSlot} 与现有源节点类型不兼容`);
        }
        const nextCount = (slotCounts.get(b.inputSlot) ?? 0) + 1;
        if (nextCount > rule.maxConnections) {
          throw new GraphCommandValidationError(409, 'port_capacity_exceeded', `切换引擎后端口 ${b.inputSlot} 超过最大连线数上限`);
        }
        slotCounts.set(b.inputSlot, nextCount);
      } else if (b.sourceNodeId === changedNodeId) {
        const target = nodes.get(b.targetNodeId);
        if (!target) continue;
        const rule = getWritableInputSlotRule(target, b.inputSlot, mediaByEngine);
        const sourceMedia = outputMediaKindOfNode(changed, mediaByEngine);
        if (!rule || !rule.allowedSourceMedia.includes(sourceMedia)) {
          throw new GraphCommandValidationError(400, 'port_type_mismatch', `切换引擎后输出媒体类型（${sourceMedia}）与下游端口 ${b.inputSlot} 不兼容`);
        }
      }
    }
  };

  for (const cmd of commands) {
    switch (cmd.type) {
      case 'create_node': {
        if (
          nodes.has(cmd.nodeId)
          || deletedPool.has(cmd.nodeId)
          || initial.existingNodeIdsIncludingDeleted?.has(cmd.nodeId)
        ) {
          throw new GraphCommandValidationError(409, 'node_already_exists', `节点标识已存在：${cmd.nodeId}`);
        }
        const validation = validateKindIntent(cmd.kind as NodeKind, cmd.intent as NodeIntent, cmd.engineRef ?? null);
        if (!validation.valid) {
          throw new GraphCommandValidationError(400, 'invalid_kind_intent', `节点类型与执行方式不合法：${validation.reason}`);
        }
        if (cmd.engineRef) {
          validateEngineMediaCompatibility({ kind: cmd.kind }, cmd.engineRef.engineId, mediaByEngine);
        }
        if (cmd.sourceShotId && initial.validShotIds && !initial.validShotIds.has(cmd.sourceShotId)) {
          throw new GraphCommandValidationError(400, 'invalid_shot', '自主节点归属的镜头不属于当前作品');
        }
        if (cmd.groupId && !groups.has(cmd.groupId)) {
          throw new GraphCommandValidationError(400, 'invalid_group', '节点所属分组不存在');
        }
        checkCoordRange(cmd.posX, cmd.posY);

        const created: CanvasNode = {
          id: cmd.nodeId,
          kind: cmd.kind,
          intent: cmd.intent,
          ...(cmd.sourceShotId ? { sourceShotId: cmd.sourceShotId } : {}),
          title: cmd.title,
          text: cmd.text ?? '',
          params: cmd.params ?? {},
          ...(cmd.engineRef ? { engineRef: cmd.engineRef } : {}),
          posX: cmd.posX,
          posY: cmd.posY,
          groupId: cmd.groupId ?? null,
          state: {
            rev: 0,
            pinned: false,
            dirty: true,
            consumed: null,
            status: 'draft',
            primaryArtifactId: null,
          },
        };
        nodes.set(created.id, created);
        break;
      }

      case 'update_node': {
        const existing = nodes.get(cmd.nodeId);
        if (!existing) {
          throw new GraphCommandValidationError(404, 'not_found', `节点不存在：${cmd.nodeId}`);
        }
        const contentMutated = cmd.title !== undefined || cmd.text !== undefined
          || cmd.params !== undefined || cmd.engineRef !== undefined;
        if (existing.state.pinned && contentMutated) {
          throw new GraphCommandValidationError(409, 'pinned_node', `已锁定节点禁止覆盖内容：${existing.title}`);
        }
        if (cmd.sourceShotId !== undefined && existing.slotRole) {
          throw new GraphCommandValidationError(409, 'managed_node_protected', '受管投影节点禁止修改镜头归属');
        }
        if (cmd.sourceShotId && initial.validShotIds && !initial.validShotIds.has(cmd.sourceShotId)) {
          throw new GraphCommandValidationError(400, 'invalid_shot', '自主节点归属的镜头不属于当前作品');
        }
        const nextEngineRef = cmd.engineRef === undefined
          ? existing.engineRef
          : (cmd.engineRef === null ? undefined : cmd.engineRef);
        const validation = validateKindIntent(existing.kind, existing.intent, nextEngineRef ?? null);
        if (!validation.valid) {
          throw new GraphCommandValidationError(400, 'invalid_engine', `引擎与节点执行方式不匹配：${validation.reason}`);
        }
        if (nextEngineRef) {
          validateEngineMediaCompatibility(existing, nextEngineRef.engineId, mediaByEngine);
        }

        const prevMedia = outputMediaKindOfNode(existing, mediaByEngine);
        const updated: CanvasNode = {
          ...existing,
          ...(cmd.title !== undefined ? { title: cmd.title } : {}),
          ...(cmd.text !== undefined ? { text: cmd.text } : {}),
          ...(cmd.params !== undefined ? { params: cmd.params } : {}),
          ...(cmd.engineRef === null ? {} : nextEngineRef ? { engineRef: nextEngineRef } : {}),
          ...(cmd.sourceShotId !== undefined ? (cmd.sourceShotId ? { sourceShotId: cmd.sourceShotId } : {}) : {}),
        };
        if (cmd.engineRef === null) delete updated.engineRef;
        if (cmd.sourceShotId === null) delete updated.sourceShotId;
        nodes.set(updated.id, updated);

        const nextMedia = outputMediaKindOfNode(updated, mediaByEngine);
        if (prevMedia !== nextMedia) {
          revalidateIncidentBindings(updated.id);
        }

        touchedUpdatedNodes.add(updated.id);
        if (contentMutated) {
          contentDirtyNodeIds.add(updated.id);
          revBumpNodeIds.add(updated.id);
        }
        break;
      }

      case 'delete_nodes': {
        const uniqueIds = [...new Set(cmd.nodeIds)];
        for (const id of uniqueIds) {
          const target = nodes.get(id);
          if (!target) {
            throw new GraphCommandValidationError(404, 'not_found', `待删除节点不存在：${id}`);
          }
          if (target.slotRole) {
            throw new GraphCommandValidationError(409, 'managed_node_protected', `受管投影节点禁止删除：${target.title}`);
          }
          if (target.state.pinned) {
            throw new GraphCommandValidationError(409, 'pinned_node', `已锁定节点禁止删除：${target.title}`);
          }
        }
        const removingSet = new Set(uniqueIds);
        const nextBindings: Binding[] = [];
        for (const b of bindings) {
          if (removingSet.has(b.sourceNodeId) || removingSet.has(b.targetNodeId)) {
            const target = nodes.get(b.targetNodeId);
            if (!removingSet.has(b.targetNodeId) && target?.state.pinned) {
              throw new GraphCommandValidationError(409, 'pinned_node', `目标节点「${target.title}」已锁定，禁止移除其输入依赖`);
            }
            if (!removingSet.has(b.targetNodeId)) contentDirtyNodeIds.add(b.targetNodeId);
          } else {
            nextBindings.push(b);
          }
        }
        bindings = nextBindings;
        for (const id of uniqueIds) {
          const removed = nodes.get(id)!;
          nodes.delete(id);
          deletedPool.set(id, { ...removed, groupId: null });
        }
        break;
      }

      case 'restore_nodes': {
        for (const item of cmd.nodes) {
          if (nodes.has(item.nodeId)) {
            throw new GraphCommandValidationError(409, 'node_already_exists', `节点已处于活动状态：${item.nodeId}`);
          }
          const archived = deletedPool.get(item.nodeId);
          if (!archived) {
            throw new GraphCommandValidationError(404, 'not_found', `未找到可恢复的已删除自主节点：${item.nodeId}`);
          }
          if (archived.slotRole) {
            throw new GraphCommandValidationError(409, 'managed_node_protected', '不允许通过恢复命令操作受管节点');
          }
          if (item.groupId && !groups.has(item.groupId)) {
            throw new GraphCommandValidationError(400, 'invalid_group', '恢复目标分组不存在');
          }
          const posX = item.posX ?? archived.posX ?? 0;
          const posY = item.posY ?? archived.posY ?? 0;
          checkCoordRange(posX, posY);
          const restored: CanvasNode = {
            ...archived,
            posX,
            posY,
            groupId: item.groupId !== undefined
              ? item.groupId
              : (archived.groupId && groups.has(archived.groupId) ? archived.groupId : null),
          };
          // 若原归属镜头在重拆镜后已失效，按决策 2A 自动转为画布级自主节点
          if (restored.sourceShotId && initial.validShotIds && !initial.validShotIds.has(restored.sourceShotId)) {
            delete restored.sourceShotId;
          }
          deletedPool.delete(item.nodeId);
          nodes.set(restored.id, restored);
        }
        for (const b of cmd.bindings ?? []) {
          validateAndInsertBinding(b);
        }
        break;
      }

      case 'create_binding': {
        validateAndInsertBinding(cmd.binding);
        break;
      }

      case 'delete_binding': {
        const key = bindingKey(cmd);
        const idx = bindings.findIndex((b) => bindingKey(b) === key);
        if (idx === -1) {
          throw new GraphCommandValidationError(404, 'binding_not_found', '待删除连线绑定不存在');
        }
        const source = nodes.get(cmd.sourceNodeId);
        const target = nodes.get(cmd.targetNodeId);
        if (isProtectedManagedBinding(source, target, cmd.inputSlot)) {
          throw new GraphCommandValidationError(409, 'managed_binding_protected', '受管主干依赖连线禁止删除');
        }
        if (target?.state.pinned) {
          throw new GraphCommandValidationError(409, 'pinned_node', `目标节点「${target.title}」已锁定，禁止修改输入连线`);
        }
        bindings.splice(idx, 1);
        contentDirtyNodeIds.add(cmd.targetNodeId);
        break;
      }

      case 'move_nodes': {
        for (const mv of cmd.moves) {
          const target = nodes.get(mv.nodeId);
          if (!target) {
            throw new GraphCommandValidationError(404, 'not_found', `待移动节点不存在：${mv.nodeId}`);
          }
          checkCoordRange(mv.posX, mv.posY);
          target.posX = mv.posX;
          target.posY = mv.posY;
          touchedMovedNodes.add(mv.nodeId);
        }
        break;
      }

      case 'create_group': {
        if (groups.has(cmd.groupId) || initial.existingGroupIdsIncludingDeleted?.has(cmd.groupId)) {
          throw new GraphCommandValidationError(409, 'group_already_exists', `分组标识已存在：${cmd.groupId}`);
        }
        checkCoordRange(cmd.posX, cmd.posY);
        const uniqueMemberIds = [...new Set(cmd.nodeIds)];
        for (const nid of uniqueMemberIds) {
          const member = nodes.get(nid);
          if (!member) {
            throw new GraphCommandValidationError(404, 'not_found', `分组包含不存在的节点：${nid}`);
          }
          if (member.groupId && member.groupId !== cmd.groupId) {
            throw new GraphCommandValidationError(409, 'node_already_grouped', `节点「${member.title}」已属于其他分组`);
          }
        }
        groups.set(cmd.groupId, {
          id: cmd.groupId,
          canvasId: initial.canvasId,
          title: cmd.title,
          color: cmd.color,
          posX: cmd.posX,
          posY: cmd.posY,
          width: cmd.width,
          height: cmd.height,
        });
        for (const nid of uniqueMemberIds) {
          nodes.get(nid)!.groupId = cmd.groupId;
        }
        break;
      }

      case 'update_group': {
        const group = groups.get(cmd.groupId);
        if (!group) {
          throw new GraphCommandValidationError(404, 'not_found', `分组不存在：${cmd.groupId}`);
        }
        if (cmd.title !== undefined) group.title = cmd.title;
        if (cmd.color !== undefined) group.color = cmd.color;
        if (cmd.width !== undefined) group.width = cmd.width;
        if (cmd.height !== undefined) group.height = cmd.height;
        if (cmd.posX !== undefined) group.posX = cmd.posX;
        if (cmd.posY !== undefined) group.posY = cmd.posY;
        if (cmd.delta) {
          const nextGX = group.posX + cmd.delta.dx;
          const nextGY = group.posY + cmd.delta.dy;
          checkCoordRange(nextGX, nextGY);
          group.posX = nextGX;
          group.posY = nextGY;
          for (const member of nodes.values()) {
            if (member.groupId === cmd.groupId && member.posX != null && member.posY != null) {
              const nx = member.posX + cmd.delta.dx;
              const ny = member.posY + cmd.delta.dy;
              checkCoordRange(nx, ny);
              member.posX = nx;
              member.posY = ny;
              touchedMovedNodes.add(member.id);
            }
          }
        }
        checkCoordRange(group.posX, group.posY);
        for (const nid of new Set(cmd.removeNodeIds ?? [])) {
          const member = nodes.get(nid);
          if (member && member.groupId === cmd.groupId) member.groupId = null;
        }
        for (const nid of new Set(cmd.addNodeIds ?? [])) {
          const member = nodes.get(nid);
          if (!member) throw new GraphCommandValidationError(404, 'not_found', `待加入分组的节点不存在：${nid}`);
          if (member.groupId && member.groupId !== cmd.groupId) {
            throw new GraphCommandValidationError(409, 'node_already_grouped', `节点「${member.title}」已属于其他分组`);
          }
          member.groupId = cmd.groupId;
        }
        touchedUpdatedGroups.add(cmd.groupId);
        break;
      }

      case 'delete_group': {
        if (!groups.has(cmd.groupId)) {
          throw new GraphCommandValidationError(404, 'not_found', `分组不存在：${cmd.groupId}`);
        }
        groups.delete(cmd.groupId);
        for (const member of nodes.values()) {
          if (member.groupId === cmd.groupId) member.groupId = null;
        }
        break;
      }
    }
  }

  function validateAndInsertBinding(raw: Binding) {
    if (raw.sourceNodeId === raw.targetNodeId) {
      throw new GraphCommandValidationError(400, 'self_binding', '节点不能连接到自身');
    }
    const source = nodes.get(raw.sourceNodeId);
    const target = nodes.get(raw.targetNodeId);
    if (!source || !target) {
      throw new GraphCommandValidationError(404, 'not_found', '连线两端必须是当前画布内的活动节点');
    }
    if (target.state.pinned) {
      throw new GraphCommandValidationError(409, 'pinned_node', `目标节点「${target.title}」已锁定，禁止修改输入连线`);
    }
    const slotRule = getWritableInputSlotRule(target, raw.inputSlot, mediaByEngine);
    if (!slotRule) {
      throw new GraphCommandValidationError(400, 'invalid_port', `目标节点不支持可写输入端口：${raw.inputSlot}`);
    }
    const sourceMedia = outputMediaKindOfNode(source, mediaByEngine);
    if (!slotRule.allowedSourceMedia.includes(sourceMedia)) {
      throw new GraphCommandValidationError(
        400,
        'port_type_mismatch',
        `端口 ${raw.inputSlot} 仅接受 ${slotRule.allowedSourceMedia.join('/')}，当前源节点输出为 ${sourceMedia}`,
      );
    }
    const key = bindingKey(raw);
    if (bindings.some((b) => bindingKey(b) === key)) {
      throw new GraphCommandValidationError(409, 'duplicate_binding', '相同的节点端口连线已存在');
    }
    const existingOnSlot = bindings.filter((b) => b.targetNodeId === raw.targetNodeId && b.inputSlot === raw.inputSlot);
    if (existingOnSlot.length >= slotRule.maxConnections) {
      throw new GraphCommandValidationError(
        409,
        'port_capacity_exceeded',
        `端口 ${raw.inputSlot} 最多允许 ${slotRule.maxConnections} 条输入连线`,
      );
    }
    // 分配不冲突的 position（保留请求 position，若冲突则顺延至最大 position + 1）
    const usedPos = new Set(existingOnSlot.map((b) => b.position));
    const position = usedPos.has(raw.position)
      ? Math.max(-1, ...existingOnSlot.map((b) => b.position)) + 1
      : raw.position;
    bindings.push({ ...raw, position });
    contentDirtyNodeIds.add(raw.targetNodeId);
  }

  // 全图最终环检测（单次或批量成环均原子拒绝，G05）
  if (detectCycle(bindings)) {
    throw new GraphCommandValidationError(409, 'cycle_detected', '连线绑定不能形成循环依赖');
  }

  // 验证不存在任何悬空绑定（G04）
  for (const b of bindings) {
    if (!nodes.has(b.sourceNodeId) || !nodes.has(b.targetNodeId)) {
      throw new GraphCommandValidationError(500, 'dangling_binding', '模拟结果出现悬空绑定');
    }
  }

  // 以初态 vs 终态净差量构建 preview 与落库集合，彻底消除同批次抵消/乱序矛盾
  const createdNodeIds: string[] = [];
  const restoredNodeIds: string[] = [];
  const deletedNodeIds: string[] = [];
  const updatedNodeIds: string[] = [];
  const movedNodeIds: string[] = [];

  for (const [id, nextNode] of nodes.entries()) {
    if (!initialActiveNodes.has(id)) {
      if (initialDeletedNodes.has(id)) restoredNodeIds.push(id);
      else createdNodeIds.push(id);
    } else {
      const orig = initialActiveNodes.get(id)!;
      if (touchedUpdatedNodes.has(id)) updatedNodeIds.push(id);
      if (touchedMovedNodes.has(id) || orig.posX !== nextNode.posX || orig.posY !== nextNode.posY) {
        movedNodeIds.push(id);
      }
    }
  }
  for (const id of initialActiveNodes.keys()) {
    if (!nodes.has(id)) deletedNodeIds.push(id);
  }

  const finalBindingsByExact = new Map<string, Binding>(bindings.map((b) => [bindingExactKey(b), b]));
  const removedBindings: Binding[] = [];
  const createdBindings: Binding[] = [];
  for (const [exactKey, b] of initialBindingsByExact.entries()) {
    if (!finalBindingsByExact.has(exactKey)) removedBindings.push(b);
  }
  for (const [exactKey, b] of finalBindingsByExact.entries()) {
    if (!initialBindingsByExact.has(exactKey)) createdBindings.push(b);
  }

  const createdGroupIds: string[] = [];
  const updatedGroupIds: string[] = [];
  const deletedGroupIds: string[] = [];
  for (const id of groups.keys()) {
    if (!initialActiveGroups.has(id)) createdGroupIds.push(id);
    else if (touchedUpdatedGroups.has(id)) updatedGroupIds.push(id);
  }
  for (const id of initialActiveGroups.keys()) {
    if (!groups.has(id)) deletedGroupIds.push(id);
  }

  // 下游影响分析：区分普通受影响下游与已锁定保护的下游节点
  const activeContentDirty = new Set<string>([...contentDirtyNodeIds].filter((id) => nodes.has(id)));
  const allDownstream = collectDownstream(activeContentDirty, bindings).filter((id) => nodes.has(id));
  const skippedPinnedNodeIds = allDownstream.filter((id) => nodes.get(id)?.state.pinned === true);
  const affectedDownstreamNodeIds = allDownstream;

  // 新建节点初始 rev=0/dirty=true，仅对初始活跃或本次恢复后又被 update_node 改内容的节点推进 rev + 1
  const createdSet = new Set(createdNodeIds);
  const effectiveRevBump = new Set<string>(
    [...revBumpNodeIds].filter((id) => nodes.has(id) && !createdSet.has(id)),
  );

  return {
    createdNodeIds,
    updatedNodeIds,
    deletedNodeIds,
    restoredNodeIds,
    createdBindings,
    removedBindings,
    movedNodeIds,
    createdGroupIds,
    updatedGroupIds,
    deletedGroupIds,
    affectedDownstreamNodeIds,
    skippedPinnedNodeIds,
    nextNodes: nodes,
    nextBindings: bindings,
    nextGroups: groups,
    contentDirtyNodeIds: activeContentDirty,
    revBumpNodeIds: effectiveRevBump,
  };
}

export type { NodeKind, NodeIntent, ShotSlotRole };
