import { Inject, Injectable, Module } from '@nestjs/common';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { StageRepository, artifact } from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import { runEstimateSchema } from '@ai-drama-studio/contracts';
import { estimateShotCost } from '@ai-drama-studio/domain';
import { MOTION_ENGINE, liveScope } from '@ai-drama-studio/worker';
import { apiError, found, Studio } from '../../studio.module.ts';

@Injectable()
export class Estimates {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  async prepare(db: Db, scope: RepositoryScope, canvasId: string, scopeNodeIds: string[]) {
    const graph = found(await new StageRepository(db, scope).getCanvas(canvasId), '画布');
    const selection = new Set(scopeNodeIds);
    if (selection.size !== scopeNodeIds.length) apiError(400, 'duplicate_scope', '执行范围包含重复节点');
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const capabilities = new Map(this.studio.config.ports.vendorAdapterRegistry.list().map((entry) => [entry.engineId, entry]));
    const selected = scopeNodeIds.map((id) => found(byId.get(id), '范围节点'));
    const references = [...new Set(selected.flatMap(({ params }) => params.referenceArtifactIds ?? []))];
    if (references.length) {
      const rows = await db.select({ id: artifact.id }).from(artifact).where(and(liveScope(artifact, scope),
        or(eq(artifact.canvasId, canvasId), isNull(artifact.canvasId)), eq(artifact.mediaKind, 'image'), inArray(artifact.id, references)));
      if (rows.length !== references.length) apiError(400, 'invalid_reference', '参考图必须属于当前画布或项目资产库');
    }
    const items = selected.map((node) => {
      const capability = node.engineRef && capabilities.get(node.engineRef.engineId);
      if (!capability || node.intent !== 'produce') apiError(422, 'invalid_engine', '节点缺少可执行引擎');
      if (node.state.pinned) apiError(409, 'pinned_node', '执行范围包含已锁定节点');
      const explicit = node.params.referenceArtifactIds ?? [];
      if (new Set(explicit).size !== explicit.length) apiError(400, 'invalid_reference', '参考图不能重复');
      const image = graph.bindings.find(({ targetNodeId, inputSlot }) => targetNodeId === node.id && inputSlot === 'image');
      const source = image && byId.get(image.sourceNodeId);
      const implicit = node.engineRef?.engineId === MOTION_ENGINE && source
        && (source.state.primaryArtifactId || selection.has(source.id));
      const referenceCount = explicit.length || (implicit ? 1 : 0);
      if (referenceCount > capability.maxReferenceCount) apiError(400, 'too_many_references', '参考图数量超出引擎上限');
      const price = estimateShotCost(capability, referenceCount);
      return { nodeId: node.id, engineId: capability.engineId, referenceCount, ...price };
    });
    const estimate = runEstimateSchema.parse({
      currency: items[0]?.currency ?? 'CNY', items,
      totalPoints: items.reduce((total, row) => total + row.computePoints, 0),
      totalCostMicros: items.reduce((total, row) => total + row.costMicros, 0),
    });
    return { estimate, graph, selected };
  }
}

@Module({ providers: [Estimates], exports: [Estimates] })
export class BillingModule {}
