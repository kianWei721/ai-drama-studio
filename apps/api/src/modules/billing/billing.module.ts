import { Body, Controller, Get, Post, Req, Inject, Injectable, Module } from '@nestjs/common';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { FastifyRequest } from "fastify";
import { LedgerRepository, StageRepository, artifact } from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import { agentEstimatedNodeCostSchema, devTopupRequestSchema, runEstimateSchema } from '@ai-drama-studio/contracts';
import type { AgentEstimatedNodeCost, Binding, Currency } from '@ai-drama-studio/contracts';
import { estimateShotCost } from '@ai-drama-studio/domain';
import type { CanvasNode } from '@ai-drama-studio/domain';
import { MOTION_ENGINE, hashKey, liveScope } from '@ai-drama-studio/worker';
import { apiError, parse, found, OwnerOnly, Studio } from '../../studio.module.ts';

@Injectable()
export class Estimates {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  async prepare(db: Db, scope: RepositoryScope, canvasId: string, scopeNodeIds: string[]) {
    const graph = found(await new StageRepository(db, scope).getCanvas(canvasId), '画布');
    const selection = new Set(scopeNodeIds);
    if (selection.size !== scopeNodeIds.length) apiError(400, 'duplicate_scope', '执行范围包含重复节点');
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const capabilities = new Map(this.studio.config.ports.vendorAdapterRegistry.list().map((entry) => [entry.engineId, entry]));
    const selected = [...scopeNodeIds].sort().map((id) => found(byId.get(id), '范围节点'));
    const references = [...new Set(selected.flatMap(({ params }) => params.referenceArtifactIds ?? []))];
    if (references.length) {
      const rows = await db.select({ id: artifact.id }).from(artifact).where(and(
        liveScope(artifact, scope),
        or(
          eq(artifact.canvasId, canvasId),
          eq(artifact.productionId, graph.canvas.productionId),
          and(isNull(artifact.canvasId), isNull(artifact.productionId)),
        ),
        eq(artifact.mediaKind, 'image'),
        inArray(artifact.id, references),
      ));
      if (rows.length !== references.length) apiError(400, 'invalid_reference', '参考图必须属于当前作品或画布');
    }
    const priced = selected.map((node) => {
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
    const costByNodeId = new Map<string, bigint>(priced.map((row) => [row.nodeId, BigInt(row.costMicros)]));
    const items = priced.map(({ nodeId, engineId, referenceCount, computePoints, currency }) => ({
      nodeId, engineId, referenceCount, computePoints, currency,
    }));
    const estimate = runEstimateSchema.parse({
      quoteDigest: hashKey({ scope, canvasId, items: priced, revisions: selected.map(n => [n.id, n.state.rev, n.params,
        graph.bindings.filter(b => b.targetNodeId === n.id).map(b => [b.sourceNodeId, byId.get(b.sourceNodeId)?.state.rev]).sort()]) }),
      currency: items[0]?.currency ?? 'CNY', items,
      totalPoints: items.reduce((total, row) => total + row.computePoints, 0),
    });
    return { estimate, costByNodeId, graph, selected };
  }

  /**
   * 纯内存预估（供受控 Agent dryRun 预览阶段在模拟终态上计算预计点数，绝不写库且严禁暴露 costMicros）。
   */
  estimateSimulatedNodes(
    nodesById: ReadonlyMap<string, CanvasNode>,
    bindings: readonly Binding[],
    scopeNodeIds: readonly string[],
  ): { currency: Currency; totalPoints: number; items: AgentEstimatedNodeCost[] } {
    const capabilities = new Map(this.studio.config.ports.vendorAdapterRegistry.list().map((entry) => [entry.engineId, entry]));
    const defaultCurrency: Currency = this.studio.config.ports.vendorAdapterRegistry.list()[0]?.pricing.currency ?? 'CNY';
    const selection = new Set(scopeNodeIds);
    const items: AgentEstimatedNodeCost[] = [];
    for (const nodeId of [...selection].sort()) {
      const target = nodesById.get(nodeId);
      if (!target || target.intent !== 'produce' || target.state.pinned || !target.engineRef) continue;
      const capability = capabilities.get(target.engineRef.engineId);
      if (!capability) continue;
      const explicit = target.params.referenceArtifactIds ?? [];
      const image = bindings.find(({ targetNodeId, inputSlot }) => targetNodeId === target.id && inputSlot === 'image');
      const source = image && nodesById.get(image.sourceNodeId);
      const implicit = target.engineRef.engineId === MOTION_ENGINE && source
        && (source.state.primaryArtifactId || selection.has(source.id));
      const referenceCount = Math.min(capability.maxReferenceCount, explicit.length || (implicit ? 1 : 0));
      const price = estimateShotCost(capability, referenceCount);
      items.push(agentEstimatedNodeCostSchema.parse({
        nodeId: target.id,
        nodeTitle: target.title,
        engineId: capability.engineId,
        referenceCount,
        computePoints: price.computePoints,
        currency: price.currency,
      }));
    }
    return {
      currency: items[0]?.currency ?? defaultCurrency,
      totalPoints: items.reduce((sum, item) => sum + item.computePoints, 0),
      items,
    };
  }
}

@Controller('billing')
class BillingController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Get('balance')
  async balance(@Req() request: FastifyRequest) {
    return new LedgerRepository(this.studio.db, await this.studio.scope(request)).getBalanceSummary();
  }

  @Get('ledger')
  async ledger(@Req() request: FastifyRequest) {
    const repo = new LedgerRepository(this.studio.db, await this.studio.scope(request));
    return { entries: await repo.listPublicEntries(), ...await repo.getBalanceSummary() };
  }

  @OwnerOnly()
  @Post('dev-topup')
  async topup(@Req() request: FastifyRequest, @Body() body: unknown) {
    if (!this.studio.localBypassAllowed) apiError(404, 'not_found', '接口不存在');
    const input = parse(devTopupRequestSchema, body);
    const repo = new LedgerRepository(this.studio.db, await this.studio.scope(request));
    const { currency } = await repo.getBalanceSummary();
    await repo.recordLedgerEntry({ kind: 'grant', computePoints: input.computePoints, costMicros: 0n,
      idemKey: hashKey({ topup: input.idemKey }), currency });
    return repo.getBalanceSummary();
  }
}

@Module({ controllers: [BillingController], providers: [Estimates], exports: [Estimates] })
export class BillingModule {}
