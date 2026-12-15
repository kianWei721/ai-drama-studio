import { and, asc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import {
  TERMINAL_RUN_STATUSES, bindingSchema, canonicalParamsSchema, engineRefSchema,
} from '@ai-drama-studio/contracts';
import type {
  Binding, CanonicalParams, CanvasCommandsPreview, CanvasGroup, EngineRef, GraphCommand, MediaKind,
} from '@ai-drama-studio/contracts';
import {
  GraphCommandValidationError, computeDirty, detectCycle, hasTopologyOrContentMutation,
  simulateCanvasCommands, validateKindIntent,
} from '@ai-drama-studio/domain';
import type { CanvasNode } from '@ai-drama-studio/domain';
import type { Db, DbTransaction } from './database.ts';
import { lockCanvas, required, scoped, ScopedRepository } from './repository-scope.ts';
import type { RepositoryScope } from './repository-scope.ts';
import { canvas, canvasGroup, episode, node, nodeBinding, nodeState, run, shot } from './schema.ts';

type NewNode = Pick<typeof node.$inferInsert, 'id' | 'kind' | 'intent' | 'title' | 'text' | 'engineRef'
  | 'params' | 'sourceShotId' | 'slotRole' | 'posX' | 'posY' | 'groupId'>;

export class CanvasRevConflictError extends Error {
  readonly serverRev: number;

  constructor(serverRev: number) {
    super('画布版本已变化，请核对最新画布后再保存');
    this.name = 'CanvasRevConflictError';
    this.serverRev = serverRev;
  }
}

export class CanvasRunActiveError extends Error {
  constructor() {
    super('画布存在运行中的任务，请等待完成后再修改画布拓扑或节点内容');
    this.name = 'CanvasRunActiveError';
  }
}

function graphRows(db: Db | DbTransaction, scope: RepositoryScope, canvasId: string) {
  return db.select({ node, state: nodeState }).from(node).innerJoin(nodeState, and(
    scoped(nodeState, scope), eq(nodeState.canvasId, node.canvasId), eq(nodeState.nodeId, node.id),
  )).where(and(scoped(node, scope), eq(node.canvasId, canvasId)));
}

function bindingsFor(db: Db | DbTransaction, scope: RepositoryScope, canvasId: string) {
  return db.select().from(nodeBinding).where(and(scoped(nodeBinding, scope), eq(nodeBinding.canvasId, canvasId)));
}

function groupsFor(db: Db | DbTransaction, scope: RepositoryScope, canvasId: string) {
  return db.select().from(canvasGroup)
    .where(and(scoped(canvasGroup, scope), eq(canvasGroup.canvasId, canvasId)))
    .orderBy(asc(canvasGroup.createdAt));
}

function toDomainNode(row: { node: typeof node.$inferSelect; state: typeof nodeState.$inferSelect }): CanvasNode {
  const { node: n, state: s } = row;
  return {
    id: n.id,
    kind: n.kind,
    intent: n.intent,
    ...(n.sourceShotId ? { sourceShotId: n.sourceShotId } : {}),
    ...(n.slotRole ? { slotRole: n.slotRole } : {}),
    title: n.title,
    text: n.text,
    params: n.params,
    ...(n.engineRef ? { engineRef: n.engineRef } : {}),
    posX: n.posX ?? null,
    posY: n.posY ?? null,
    groupId: n.groupId ?? null,
    state: {
      rev: Number(s.rev),
      dirty: s.dirty,
      pinned: s.pinned,
      consumed: s.consumed ?? null,
      status: s.status,
      primaryArtifactId: s.primaryArtifactId ?? null,
    },
  };
}

function toDomainGroup(row: typeof canvasGroup.$inferSelect): CanvasGroup {
  return {
    id: row.id,
    canvasId: row.canvasId,
    title: row.title,
    color: row.color,
    posX: row.posX,
    posY: row.posY,
    width: row.width,
    height: row.height,
  };
}

export class StageRepository extends ScopedRepository {
  async createCanvas(input: Pick<typeof canvas.$inferInsert, 'productionId' | 'title'>) {
    const [row] = await this.db.insert(canvas).values({ ...input, ...this.scope }).returning();
    return required(row, '画布');
  }

  async getCanvas(id: string) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(canvas).where(and(scoped(canvas, this.scope), eq(canvas.id, id)));
      if (!row) return undefined;
      const [nodes, bindings, groups] = await Promise.all([
        graphRows(tx, this.scope, id),
        bindingsFor(tx, this.scope, id),
        groupsFor(tx, this.scope, id),
      ]);
      const revs = new Map(nodes.map(({ node, state }) => [node.id, state.rev]));
      const upstreamByNode = new Map<string, Map<string, number | null>>();
      for (const binding of bindings) {
        const upstream = upstreamByNode.get(binding.targetNodeId) ?? new Map();
        upstream.set(binding.sourceNodeId, revs.get(binding.sourceNodeId) ?? null);
        upstreamByNode.set(binding.targetNodeId, upstream);
      }
      return {
        canvas: row,
        nodes: nodes.map(({ node, state }) => ({
          ...node, state: { ...state, dirty: state.dirty || computeDirty(state, Object.fromEntries(upstreamByNode.get(node.id) ?? [])) },
        })),
        bindings,
        groups: groups.map(toDomainGroup),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async saveNodesAndBindings(canvasId: string, nodes: readonly NewNode[], bindings: readonly Binding[]) {
    return this.db.transaction(async (tx) => {
      const locked = await lockCanvas(tx, this.scope, canvasId);
      const inserted = [];
      for (const input of nodes) {
        const engineRef = input.engineRef == null ? null : engineRefSchema.parse(input.engineRef);
        const validation = validateKindIntent(input.kind, input.intent, engineRef);
        if (!validation.valid) throw new Error(`节点类型或执行方式非法：${validation.reason}`);
        if (input.sourceShotId) {
          const [source] = await tx.select({ id: shot.id }).from(shot)
            .innerJoin(episode, and(eq(shot.episodeId, episode.id), scoped(episode, this.scope)))
            .where(and(scoped(shot, this.scope), eq(shot.id, input.sourceShotId), eq(episode.productionId, locked.productionId)));
          required(source, '画布所属作品的镜头');
        }
        const [row] = await tx.insert(node).values({
          ...input, ...this.scope, canvasId, engineRef, params: canonicalParamsSchema.parse(input.params ?? {}),
        }).returning();
        inserted.push(required(row, '节点'));
      }
      if (inserted.length) {
        await tx.insert(nodeState).values(inserted.map(({ id }) => ({ ...this.scope, canvasId, nodeId: id })));
      }
      const supplied = bindings.map((binding) => bindingSchema.parse(binding));
      const existing = await bindingsFor(tx, this.scope, canvasId);
      if (detectCycle([...existing, ...supplied])) throw new Error('绑定不能形成环');
      const activeIds = new Set((await graphRows(tx, this.scope, canvasId)).map(({ node }) => node.id));
      if (supplied.some(({ sourceNodeId, targetNodeId }) => !activeIds.has(sourceNodeId) || !activeIds.has(targetNodeId))) {
        throw new Error('绑定两端必须是同一画布内的活动节点');
      }
      const saved = supplied.length
        ? await tx.insert(nodeBinding).values(supplied.map((binding) => ({ ...binding, ...this.scope, canvasId }))).returning()
        : [];
      await tx.update(canvas).set({ rev: sql`${canvas.rev} + 1` })
        .where(and(scoped(canvas, this.scope), eq(canvas.id, canvasId)));
      return { nodes: inserted, bindings: saved };
    });
  }

  async updateNodeParams(
    canvasId: string,
    nodeId: string,
    changes: { params?: CanonicalParams; engineRef?: EngineRef | null; pinned?: boolean },
  ) {
    return this.db.transaction(async (tx) => {
      await lockCanvas(tx, this.scope, canvasId);
      const nodeFilter = and(scoped(node, this.scope), eq(node.canvasId, canvasId), eq(node.id, nodeId));
      const stateFilter = and(scoped(nodeState, this.scope), eq(nodeState.canvasId, canvasId), eq(nodeState.nodeId, nodeId));
      const [storedNode] = await tx.select().from(node).where(nodeFilter);
      const [storedState] = await tx.select().from(nodeState).where(stateFilter);
      const current = required(storedNode, '节点');
      const state = required(storedState, '节点状态');
      const changesContent = changes.params !== undefined || changes.engineRef !== undefined;
      if (state.pinned && changesContent) throw new Error('已锁定节点禁止覆盖内容');
      const engineRef = changes.engineRef === undefined ? current.engineRef
        : changes.engineRef === null ? null : engineRefSchema.parse(changes.engineRef);
      if (!validateKindIntent(current.kind, current.intent, engineRef).valid) throw new Error('引擎与节点执行方式不匹配');
      const [updatedNode] = changesContent ? await tx.update(node).set({
        engineRef, params: changes.params === undefined ? current.params : canonicalParamsSchema.parse(changes.params),
      }).where(nodeFilter).returning() : [current];
      const [updatedState] = await tx.update(nodeState).set({
        pinned: changes.pinned ?? state.pinned,
        ...(changesContent && { rev: sql`${nodeState.rev} + 1`, dirty: true }),
      }).where(stateFilter).returning();
      if (changesContent || changes.pinned !== undefined) {
        await tx.update(canvas).set({ rev: sql`${canvas.rev} + 1` })
          .where(and(scoped(canvas, this.scope), eq(canvas.id, canvasId)));
      }
      return { ...required(updatedNode, '节点'), state: required(updatedState, '节点状态') };
    });
  }

  async applyCanvasCommands(
    canvasId: string,
    input: {
      expectedCanvasRev: number;
      dryRun?: boolean;
      commands: readonly GraphCommand[];
      engineMediaKindById?: ReadonlyMap<string, MediaKind>;
    },
  ): Promise<{ dryRun: boolean; canvasRev: number; preview: CanvasCommandsPreview }> {
    return this.db.transaction(async (tx) => {
      const locked = await lockCanvas(tx, this.scope, canvasId);
      const serverRev = Number(locked.rev);
      if (serverRev !== input.expectedCanvasRev) {
        throw new CanvasRevConflictError(serverRev);
      }

      if (hasTopologyOrContentMutation(input.commands)) {
        const [activeRun] = await tx.select({ id: run.id }).from(run).where(and(
          scoped(run, this.scope),
          eq(run.canvasId, canvasId),
          notInArray(run.status, [...TERMINAL_RUN_STATUSES]),
        )).limit(1);
        if (activeRun) throw new CanvasRunActiveError();
      }

      const [activeRows, activeBindings, activeGroups] = await Promise.all([
        graphRows(tx, this.scope, canvasId),
        bindingsFor(tx, this.scope, canvasId),
        groupsFor(tx, this.scope, canvasId),
      ]);

      const needsShotCheck = input.commands.some((cmd) => (
        ((cmd.type === 'create_node' || cmd.type === 'update_node') && !!cmd.sourceShotId)
        || cmd.type === 'restore_nodes'
      ));
      const validShotIds = needsShotCheck
        ? new Set((await tx.select({ id: shot.id }).from(shot)
          .innerJoin(episode, and(eq(shot.episodeId, episode.id), scoped(episode, this.scope)))
          .where(and(scoped(shot, this.scope), eq(episode.productionId, locked.productionId))))
          .map((row) => row.id))
        : undefined;

      const createNodeIds = [...new Set(
        input.commands.flatMap((cmd) => (cmd.type === 'create_node' ? [cmd.nodeId] : [])),
      )];
      const existingNodeIdsIncludingDeleted = createNodeIds.length
        ? new Set((await tx.select({ id: node.id }).from(node).where(and(
          eq(node.tenantId, this.scope.tenantId),
          eq(node.region, this.scope.region),
          eq(node.canvasId, canvasId),
          inArray(node.id, createNodeIds),
        ))).map((r) => r.id))
        : undefined;

      const createGroupIds = [...new Set(
        input.commands.flatMap((cmd) => (cmd.type === 'create_group' ? [cmd.groupId] : [])),
      )];
      const existingGroupIdsIncludingDeleted = createGroupIds.length
        ? new Set((await tx.select({ id: canvasGroup.id }).from(canvasGroup).where(and(
          eq(canvasGroup.tenantId, this.scope.tenantId),
          eq(canvasGroup.region, this.scope.region),
          eq(canvasGroup.canvasId, canvasId),
          inArray(canvasGroup.id, createGroupIds),
        ))).map((r) => r.id))
        : undefined;

      const restoreIds = [...new Set(
        input.commands.flatMap((cmd) => (cmd.type === 'restore_nodes' ? cmd.nodes.map((n) => n.nodeId) : [])),
      )];
      const deletedAutonomousRows = restoreIds.length
        ? await tx.select({ node, state: nodeState }).from(node).innerJoin(nodeState, and(
          eq(nodeState.tenantId, this.scope.tenantId),
          eq(nodeState.region, this.scope.region),
          eq(nodeState.canvasId, node.canvasId),
          eq(nodeState.nodeId, node.id),
        )).where(and(
          eq(node.tenantId, this.scope.tenantId),
          eq(node.region, this.scope.region),
          eq(node.canvasId, canvasId),
          isNotNull(node.deletedAt),
          isNull(node.slotRole),
          inArray(node.id, restoreIds),
        ))
        : [];

      const sim = simulateCanvasCommands({
        canvasId,
        nodes: activeRows.map(toDomainNode),
        deletedAutonomousNodes: deletedAutonomousRows.map(toDomainNode),
        ...(existingNodeIdsIncludingDeleted ? { existingNodeIdsIncludingDeleted } : {}),
        ...(existingGroupIdsIncludingDeleted ? { existingGroupIdsIncludingDeleted } : {}),
        bindings: activeBindings.map(({ sourceNodeId, targetNodeId, inputSlot, position }) => ({
          sourceNodeId, targetNodeId, inputSlot, position,
        })),
        groups: activeGroups.map(toDomainGroup),
        ...(input.engineMediaKindById ? { engineMediaKindById: input.engineMediaKindById } : {}),
        ...(validShotIds ? { validShotIds } : {}),
      }, input.commands);

      const preview: CanvasCommandsPreview = {
        createdNodeIds: sim.createdNodeIds,
        updatedNodeIds: sim.updatedNodeIds,
        deletedNodeIds: sim.deletedNodeIds,
        restoredNodeIds: sim.restoredNodeIds,
        createdBindings: sim.createdBindings,
        removedBindings: sim.removedBindings,
        movedNodeIds: sim.movedNodeIds,
        createdGroupIds: sim.createdGroupIds,
        updatedGroupIds: sim.updatedGroupIds,
        deletedGroupIds: sim.deletedGroupIds,
        affectedDownstreamNodeIds: sim.affectedDownstreamNodeIds,
        skippedPinnedNodeIds: sim.skippedPinnedNodeIds,
      };

      if (input.dryRun) {
        return { dryRun: true, canvasRev: serverRev, preview };
      }

      const now = new Date();
      const activeNodeMap = new Map(activeRows.map((r) => [r.node.id, r.node]));

      // 1) 新建分组（先建组，供后续新建/恢复/更新节点外键引用）
      for (const gid of sim.createdGroupIds) {
        const g = sim.nextGroups.get(gid);
        if (!g) continue;
        await tx.insert(canvasGroup).values({
          ...this.scope,
          id: g.id,
          canvasId,
          title: g.title,
          color: g.color,
          posX: g.posX,
          posY: g.posY,
          width: g.width,
          height: g.height,
        });
      }

      // 2) 更新已有分组
      for (const gid of sim.updatedGroupIds) {
        const g = sim.nextGroups.get(gid);
        if (!g) continue;
        await tx.update(canvasGroup).set({
          title: g.title,
          color: g.color,
          posX: g.posX,
          posY: g.posY,
          width: g.width,
          height: g.height,
        }).where(and(scoped(canvasGroup, this.scope), eq(canvasGroup.canvasId, canvasId), eq(canvasGroup.id, gid)));
      }

      // 3) 恢复软删的自主节点（按初态/终态差量一次写齐全部最终字段；不动 node_state.rev / primaryArtifactId / pinned，严守 G09）
      for (const nid of sim.restoredNodeIds) {
        const restored = sim.nextNodes.get(nid);
        if (!restored) continue;
        await tx.update(node).set({
          deletedAt: null,
          title: restored.title,
          text: restored.text,
          params: canonicalParamsSchema.parse(restored.params ?? {}),
          engineRef: restored.engineRef ?? null,
          sourceShotId: restored.sourceShotId ?? null,
          posX: restored.posX ?? null,
          posY: restored.posY ?? null,
          groupId: restored.groupId ?? null,
        }).where(and(
          eq(node.tenantId, this.scope.tenantId),
          eq(node.region, this.scope.region),
          eq(node.canvasId, canvasId),
          eq(node.id, nid),
          isNull(node.slotRole),
        ));
        await tx.update(nodeState).set({ deletedAt: null }).where(and(
          eq(nodeState.tenantId, this.scope.tenantId),
          eq(nodeState.region, this.scope.region),
          eq(nodeState.canvasId, canvasId),
          eq(nodeState.nodeId, nid),
        ));
      }

      // 4) 新建自主节点
      for (const nid of sim.createdNodeIds) {
        const created = sim.nextNodes.get(nid);
        if (!created) continue;
        await tx.insert(node).values({
          ...this.scope,
          id: created.id,
          canvasId,
          sourceShotId: created.sourceShotId ?? null,
          slotRole: null,
          kind: created.kind,
          intent: created.intent,
          title: created.title,
          text: created.text,
          engineRef: created.engineRef ?? null,
          params: canonicalParamsSchema.parse(created.params ?? {}),
          posX: created.posX ?? null,
          posY: created.posY ?? null,
          groupId: created.groupId ?? null,
        });
        await tx.insert(nodeState).values({
          ...this.scope,
          canvasId,
          nodeId: created.id,
        });
      }

      // 5) 软删初态有但终态已移除或 position 变更的绑定（先删后插，杜绝 23505 与外键冲突）
      for (const removed of sim.removedBindings) {
        await tx.update(nodeBinding).set({ deletedAt: now }).where(and(
          scoped(nodeBinding, this.scope),
          eq(nodeBinding.canvasId, canvasId),
          eq(nodeBinding.sourceNodeId, removed.sourceNodeId),
          eq(nodeBinding.targetNodeId, removed.targetNodeId),
          eq(nodeBinding.inputSlot, removed.inputSlot),
          eq(nodeBinding.position, removed.position),
        ));
      }

      // 6) 软删初态活跃但终态已删除的自主节点及其 node_state（绝不删除历史 artifact / blob / ledger · G09）
      if (sim.deletedNodeIds.length) {
        await tx.update(nodeBinding).set({ deletedAt: now }).where(and(
          scoped(nodeBinding, this.scope),
          eq(nodeBinding.canvasId, canvasId),
          or(
            inArray(nodeBinding.sourceNodeId, sim.deletedNodeIds),
            inArray(nodeBinding.targetNodeId, sim.deletedNodeIds),
          ),
        ));
        await tx.update(nodeState).set({ deletedAt: now }).where(and(
          scoped(nodeState, this.scope),
          eq(nodeState.canvasId, canvasId),
          inArray(nodeState.nodeId, sim.deletedNodeIds),
        ));
        await tx.update(node).set({ deletedAt: now, groupId: null }).where(and(
          scoped(node, this.scope),
          eq(node.canvasId, canvasId),
          isNull(node.slotRole),
          inArray(node.id, sim.deletedNodeIds),
        ));
      }

      // 7) 同步初态仍活跃节点的更新、移动与 groupId 变更（先清空将要删除分组的成员引用）
      const updatedSet = new Set(sim.updatedNodeIds);
      const movedSet = new Set(sim.movedNodeIds);
      for (const [nid, nextNode] of sim.nextNodes.entries()) {
        const orig = activeNodeMap.get(nid);
        if (!orig) continue;
        const updated = updatedSet.has(nid);
        const moved = movedSet.has(nid);
        const groupChanged = (orig.groupId ?? null) !== (nextNode.groupId ?? null);
        if (!updated && !moved && !groupChanged) continue;
        await tx.update(node).set({
          ...(updated ? {
            title: nextNode.title,
            text: nextNode.text,
            params: canonicalParamsSchema.parse(nextNode.params ?? {}),
            engineRef: nextNode.engineRef ?? null,
            sourceShotId: nextNode.sourceShotId ?? null,
          } : {}),
          ...(moved ? { posX: nextNode.posX ?? null, posY: nextNode.posY ?? null } : {}),
          ...(groupChanged ? { groupId: nextNode.groupId ?? null } : {}),
        }).where(and(scoped(node, this.scope), eq(node.canvasId, canvasId), eq(node.id, nid)));
      }

      // 8) 软删分组（所有节点 groupId 已在步骤 7 清空）
      if (sim.deletedGroupIds.length) {
        await tx.update(canvasGroup).set({ deletedAt: now }).where(and(
          scoped(canvasGroup, this.scope),
          eq(canvasGroup.canvasId, canvasId),
          inArray(canvasGroup.id, sim.deletedGroupIds),
        ));
      }

      // 9) 插入终态新增（或 position 变更后重建）的绑定
      if (sim.createdBindings.length) {
        await tx.insert(nodeBinding).values(sim.createdBindings.map((b) => ({
          ...this.scope,
          canvasId,
          sourceNodeId: b.sourceNodeId,
          targetNodeId: b.targetNodeId,
          inputSlot: b.inputSlot,
          position: b.position,
        })));
      }

      // 10) 推进内容变更节点 rev 并传播下游 dirty（纯移动/分组/单纯 restore_nodes 均不改 rev）
      const revBumpIds = [...sim.revBumpNodeIds].filter((nid) => sim.nextNodes.has(nid));
      if (revBumpIds.length) {
        await tx.update(nodeState)
          .set({ rev: sql`${nodeState.rev} + 1`, dirty: true })
          .where(and(
            scoped(nodeState, this.scope),
            eq(nodeState.canvasId, canvasId),
            eq(nodeState.pinned, false),
            inArray(nodeState.nodeId, revBumpIds),
          ));
      }
      const dirtyTargetIds = [...new Set([...sim.contentDirtyNodeIds, ...sim.affectedDownstreamNodeIds])]
        .filter((nid) => sim.nextNodes.has(nid));
      if (dirtyTargetIds.length) {
        await tx.update(nodeState)
          .set({ dirty: true })
          .where(and(
            scoped(nodeState, this.scope),
            eq(nodeState.canvasId, canvasId),
            inArray(nodeState.nodeId, dirtyTargetIds),
          ));
      }

      // 11) 递增画布乐观锁 rev
      const [bumpedCanvas] = await tx.update(canvas)
        .set({ rev: sql`${canvas.rev} + 1` })
        .where(and(scoped(canvas, this.scope), eq(canvas.id, canvasId)))
        .returning({ rev: canvas.rev });

      return {
        dryRun: false,
        canvasRev: Number(required(bumpedCanvas, '画布').rev),
        preview,
      };
    });
  }
}

export { GraphCommandValidationError };
