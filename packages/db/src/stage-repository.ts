import { and, eq, sql } from 'drizzle-orm';
import { bindingSchema, canonicalParamsSchema, engineRefSchema } from '@ai-drama-studio/contracts';
import type { Binding, CanonicalParams, EngineRef } from '@ai-drama-studio/contracts';
import { computeDirty, detectCycle, validateKindIntent } from '@ai-drama-studio/domain';
import type { Db, DbTransaction } from './database.ts';
import { lockCanvas, required, scoped, ScopedRepository } from './repository-scope.ts';
import type { RepositoryScope } from './repository-scope.ts';
import { canvas, episode, node, nodeBinding, nodeState, shot } from './schema.ts';

type NewNode = Pick<typeof node.$inferInsert, 'id' | 'kind' | 'intent' | 'title' | 'text' | 'engineRef'
  | 'params' | 'sourceShotId' | 'slotRole'>;

function graphRows(db: Db | DbTransaction, scope: RepositoryScope, canvasId: string) {
  return db.select({ node, state: nodeState }).from(node).innerJoin(nodeState, and(
    scoped(nodeState, scope), eq(nodeState.canvasId, node.canvasId), eq(nodeState.nodeId, node.id),
  )).where(and(scoped(node, scope), eq(node.canvasId, canvasId)));
}

function bindingsFor(db: Db | DbTransaction, scope: RepositoryScope, canvasId: string) {
  return db.select().from(nodeBinding).where(and(scoped(nodeBinding, scope), eq(nodeBinding.canvasId, canvasId)));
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
      const nodes = await graphRows(tx, this.scope, id);
      const bindings = await bindingsFor(tx, this.scope, id);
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
      return { ...required(updatedNode, '节点'), state: required(updatedState, '节点状态') };
    });
  }
}
