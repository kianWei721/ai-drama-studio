import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, ne, notInArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { RegionRoutingError } from '@ai-drama-studio/adapters-engine';
import {
  AssetRepository, PlanRepository, StageRepository,
  artifact, canvas, character, characterVariant, place, prop, run,
} from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import {
  AGENT_PROPOSAL_TOOL_IDS, TERMINAL_RUN_STATUSES,
  agentCanvasContextSchema, agentProposalPreviewSchema, canvasGroupSchema,
  commandBindingSchema, sanitizeDiagnosticText,
} from '@ai-drama-studio/contracts';
import type {
  AgentCanvasContext, AgentPlanRequest, AgentPlannerMode, AgentProposalPreview,
  AgentProposalToolId, AgentReferenceAsset, Binding, Currency, GraphCommand,
  PlanGraphPatchInput, PlanReplaceReferencesInput, PlanUpdatePromptsInput,
} from '@ai-drama-studio/contracts';
import {
  GraphCommandValidationError, canonicalizeAgentBaseState,
  compileGraphPatchPlan, compileReplaceReferencesPlan, compileUpdatePromptsPlan,
} from '@ai-drama-studio/domain';
import type { CanvasNode, CompiledAgentPlan } from '@ai-drama-studio/domain';
import { SPLIT_ENGINE, hashKey, liveScope, repositoryConnection } from '@ai-drama-studio/worker';
import { wireNode } from '../../serializers.ts';
import { apiError, found, Studio } from '../../studio.module.ts';
import type { RequestPrincipal } from '../../studio.module.ts';
import { Estimates } from '../billing/billing.module.ts';
import { AgentAuditService } from './agent-audit.service.ts';
import { ToolRegistry } from './tool-registry.ts';

const AGENT_PLANNER_TEMPLATE_VERSION = 'agent_canvas_planner.v1';

const AGENT_PLANNER_SYSTEM_PROMPT = [
  '你是 AI 漫剧工作台的专业画布受控助手规划器。请严格根据 <AGENT_PLAN_CONTEXT> 中的画布数据与用户指令，输出唯一一个合法 JSON 对象，不得包含 Markdown 代码块或多余文字。',
  '硬性约束：',
  `1. 仅可选择已注册的提案工具 toolId：${AGENT_PROPOSAL_TOOL_IDS.join('、')}。`,
  '2. 仅可引用 <AGENT_PLAN_CONTEXT> 中真实存在的 nodeId 与 artifactId，严禁编造跨项目 ID。',
  '3. 不得修改已锁定（pinned=true）节点的内容，系统将自动跳过锁定项；不得擅自扩展为全图生成。',
  '4. JSON 格式：{"toolId":"...","toolInput":{...},"rationale":"一句话说明"}。',
].join('\n');

const llmPlanOutputSchema = z.strictObject({
  toolId: z.enum(AGENT_PROPOSAL_TOOL_IDS),
  toolInput: z.record(z.string(), z.unknown()),
  rationale: z.string().trim().max(300).optional(),
});

export interface CompiledPlanBundle {
  productionId: string;
  canvasId: string;
  canvasRev: number;
  baseStateDigest: string;
  toolId: AgentProposalToolId;
  toolVersion: string;
  plannerMode: AgentPlannerMode;
  userInstruction: string;
  commands: GraphCommand[];
  preview: AgentProposalPreview;
  executionScopeNodeIds: string[];
  estimatedPoints: number;
  estimateCurrency: Currency;
  previewQuoteDigest: string | null;
}

@Injectable()
export class AgentPlannerService {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(Estimates) private readonly estimates: Estimates,
    @Inject(ToolRegistry) private readonly registry: ToolRegistry,
    @Inject(AgentAuditService) private readonly audit: AgentAuditService,
  ) {}

  private engineMediaKindMap() {
    return new Map(
      this.studio.config.ports.vendorAdapterRegistry.list().map((entry) => [entry.engineId, entry.mediaKind]),
    );
  }

  private async listForeignProductionArtifactIds(
    db: Db,
    scope: RepositoryScope,
    productionId: string,
  ): Promise<Set<string>> {
    const [otherChars, otherPlaces, otherProps] = await Promise.all([
      db.select({ id: character.id }).from(character)
        .where(and(liveScope(character, scope), ne(character.productionId, productionId))),
      db.select({ refs: place.referenceArtifactIds }).from(place)
        .where(and(liveScope(place, scope), ne(place.productionId, productionId))),
      db.select({ refs: prop.referenceArtifactIds }).from(prop)
        .where(and(liveScope(prop, scope), ne(prop.productionId, productionId))),
    ]);
    const otherCharIds = otherChars.map((c) => c.id);
    const otherVariants = otherCharIds.length
      ? await db.select({ refs: characterVariant.referenceArtifactIds }).from(characterVariant)
        .where(and(liveScope(characterVariant, scope), inArray(characterVariant.characterId, otherCharIds)))
      : [];
    const foreign = new Set<string>();
    for (const row of [...otherVariants, ...otherPlaces, ...otherProps]) {
      for (const artId of row.refs) foreign.add(artId);
    }
    return foreign;
  }

  private async collectReferenceAssets(
    db: Db,
    scope: RepositoryScope,
    productionId: string,
    canvasId: string,
    nodes: readonly CanvasNode[],
  ): Promise<AgentReferenceAsset[]> {
    const assetRepo = new AssetRepository(db, scope);
    const [characters, places, props, canvasImageArtifacts, uploadedArtifacts, foreignArtifactIds] = await Promise.all([
      assetRepo.listCharacters(productionId),
      assetRepo.listPlaces(productionId),
      assetRepo.listProps(productionId),
      db.select({ id: artifact.id, nodeId: artifact.nodeId, rev: artifact.rev })
        .from(artifact)
        .where(and(
          liveScope(artifact, scope),
          eq(artifact.canvasId, canvasId),
          eq(artifact.mediaKind, 'image'),
        )),
      db.select({ id: artifact.id })
        .from(artifact)
        .where(and(
          liveScope(artifact, scope),
          isNull(artifact.canvasId),
          eq(artifact.mediaKind, 'image'),
        )),
      this.listForeignProductionArtifactIds(db, scope, productionId),
    ]);
    const variants = await assetRepo.listCharacterVariants(characters.map((c) => c.id));
    const charById = new Map(characters.map((c) => [c.id, c]));

    const seen = new Set<string>();
    const assets: AgentReferenceAsset[] = [];
    const push = (item: AgentReferenceAsset) => {
      if (seen.has(item.artifactId)) return;
      seen.add(item.artifactId);
      assets.push(item);
    };

    for (const variant of variants) {
      const ch = charById.get(variant.characterId);
      for (const artId of variant.referenceArtifactIds) {
        push({
          artifactId: artId,
          label: `角色·${ch?.name ?? '未命名'}（${variant.name}）`,
          sourceKind: 'character_variant',
          sourceId: variant.id,
        });
      }
    }
    for (const pl of places) {
      for (const artId of pl.referenceArtifactIds) {
        push({
          artifactId: artId,
          label: `场景·${pl.name}`,
          sourceKind: 'place',
          sourceId: pl.id,
        });
      }
    }
    for (const pr of props) {
      for (const artId of pr.referenceArtifactIds) {
        push({
          artifactId: artId,
          label: `道具·${pr.name}`,
          sourceKind: 'prop',
          sourceId: pr.id,
        });
      }
    }
    const nodeTitleById = new Map(nodes.map((n) => [n.id, n.title]));
    for (const art of canvasImageArtifacts) {
      push({
        artifactId: art.id,
        label: `节点图·${art.nodeId ? (nodeTitleById.get(art.nodeId) ?? art.nodeId) : art.id}${art.rev ? ` v${art.rev}` : ''}`,
        sourceKind: 'node_artifact',
        sourceId: art.nodeId ?? art.id,
      });
    }
    // 仅暴露未归属其他作品的租户上传参考图，杜绝跨作品泄露（G08）
    for (const art of uploadedArtifacts) {
      if (foreignArtifactIds.has(art.id)) continue;
      push({
        artifactId: art.id,
        label: `上传参考图·${art.id.slice(-6)}`,
        sourceKind: 'uploaded_asset',
        sourceId: art.id,
      });
    }
    return assets;
  }

  /**
   * F29：读取受权限裁剪的画布上下文；跨项目/跨租户/跨区域请求被拒并记录拒绝审计。
   */
  async readCanvasContext(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    canvasId: string,
  ): Promise<AgentCanvasContext> {
    try {
      this.registry.resolveAndValidate('canvas.read_context', principal, { canvasId });
    } catch (error) {
      await this.audit.recordBestEffort(scope, {
        canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'tool_rejected',
        toolId: 'canvas.read_context',
        toolVersion: '1.0.0',
        outcome: 'rejected',
        errorCode: 'invalid_tool_params',
        errorSummary: error instanceof Error ? error.message : '参数校验失败',
        payloadSummary: { canvasId },
      });
      throw error;
    }

    const context = await this.studio.db.transaction(async (tx) => {
      const db = repositoryConnection(tx);
      const stageRepo = new StageRepository(db, scope);
      const graph = await stageRepo.getCanvas(canvasId);
      if (!graph) {
        return null;
      }
      const planRepo = new PlanRepository(db, scope);
      const prod = found(await planRepo.getProduction(graph.canvas.productionId), '作品');
      const episodes = await planRepo.listEpisodes(prod.id);
      const shots = episodes[0] ? await planRepo.listShots(episodes[0].id) : [];
      const [activeRun] = await db.select({ id: run.id }).from(run).where(and(
        liveScope(run, scope),
        eq(run.canvasId, canvasId),
        notInArray(run.status, [...TERMINAL_RUN_STATUSES]),
      )).limit(1);

      const wiredNodes = graph.nodes.map(wireNode);
      const bindings: Binding[] = graph.bindings.map(({ sourceNodeId, targetNodeId, inputSlot, position }) =>
        commandBindingSchema.parse({ sourceNodeId, targetNodeId, inputSlot, position }));
      const canvasRev = Number(graph.canvas.rev);
      const baseStateDigest = hashKey(canonicalizeAgentBaseState(canvasRev, wiredNodes, bindings));
      const availableReferenceAssets = await this.collectReferenceAssets(db, scope, prod.id, canvasId, wiredNodes);

      return agentCanvasContextSchema.parse({
        productionId: prod.id,
        productionTitle: prod.title,
        canvasId: graph.canvas.id,
        canvasRev,
        baseStateDigest,
        hasActiveRun: Boolean(activeRun),
        activeRunId: activeRun?.id ?? null,
        shots: shots.map((s) => ({
          id: s.id,
          position: s.position,
          title: s.title,
          status: s.status,
        })),
        nodes: wiredNodes.map((n) => ({
          id: n.id,
          kind: n.kind,
          intent: n.intent,
          title: n.title,
          sourceShotId: n.sourceShotId ?? null,
          slotRole: n.slotRole ?? null,
          engineRef: n.engineRef ?? null,
          params: n.params,
          posX: n.posX ?? null,
          posY: n.posY ?? null,
          groupId: n.groupId ?? null,
          state: {
            rev: n.state.rev,
            dirty: n.state.dirty,
            pinned: n.state.pinned,
            status: n.state.status,
            primaryArtifactId: n.state.primaryArtifactId,
          },
        })),
        bindings,
        groups: graph.groups.map((g) => canvasGroupSchema.parse(g)),
        availableReferenceAssets,
      });
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    if (!context) {
      await this.audit.recordBestEffort(scope, {
        canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'tool_rejected',
        toolId: 'canvas.read_context',
        toolVersion: '1.0.0',
        outcome: 'rejected',
        errorCode: 'not_found',
        errorSummary: '画布不存在或无权访问（已阻断跨项目/跨租户读取）',
        payloadSummary: { canvasId },
      });
      apiError(404, 'not_found', '画布不存在或无权访问');
    }

    await this.audit.recordBestEffort(scope, {
      canvasId: context.canvasId,
      actorUserId: principal.userId,
      actorRole: principal.role,
      eventKind: 'context_read',
      toolId: 'canvas.read_context',
      toolVersion: '1.0.0',
      outcome: 'allowed',
      payloadSummary: {
        productionId: context.productionId,
        canvasRev: context.canvasRev,
        nodeCount: context.nodes.length,
        bindingCount: context.bindings.length,
      },
    });
    return context;
  }

  private async verifyReferenceArtifactOwnership(
    db: Db,
    scope: RepositoryScope,
    productionId: string,
    canvasId: string,
    referenceArtifactIds: readonly string[],
  ) {
    const unique = [...new Set(referenceArtifactIds)];
    if (!unique.length) return;
    const [rows, foreignArtifactIds] = await Promise.all([
      db.select({
        id: artifact.id,
        canvasId: artifact.canvasId,
        productionId: artifact.productionId,
      }).from(artifact).where(and(
        liveScope(artifact, scope),
        or(
          eq(artifact.canvasId, canvasId),
          eq(artifact.productionId, productionId),
          and(isNull(artifact.canvasId), isNull(artifact.productionId)),
        ),
        eq(artifact.mediaKind, 'image'),
        inArray(artifact.id, unique),
      )),
      this.listForeignProductionArtifactIds(db, scope, productionId),
    ]);
    if (
      rows.length !== unique.length
      || rows.some((row) =>
        (row.productionId !== null && row.productionId !== productionId)
        || (row.canvasId === null && row.productionId === null && foreignArtifactIds.has(row.id)))
    ) {
      apiError(400, 'invalid_reference', '参考图必须属于当前画布或本作品资产库（已拒绝跨项目或非法产物引用）');
    }
  }

  private async planViaTextAdapter(
    scope: RepositoryScope,
    context: AgentCanvasContext,
    request: AgentPlanRequest,
  ): Promise<{ toolId: AgentProposalToolId; toolInput: Record<string, unknown>; rationale?: string }> {
    const instruction = request.instruction?.trim() ?? '';
    const { ports } = this.studio.config;
    const engineRef = { engineId: SPLIT_ENGINE };

    const precheck = ports.compliancePipeline.precheckInput({
      scope: { ...scope, productionId: context.productionId, canvasId: context.canvasId },
      engineRef,
      idemKey: hashKey({ scope, canvasId: context.canvasId, instruction }),
      params: { prompt: instruction },
    });
    if (precheck.status !== 'approved') {
      apiError(precheck.status === 'unavailable' ? 503 : 422, 'precheck_failed', precheck.reason);
    }

    let adapter;
    try {
      adapter = ports.vendorAdapterRegistry.resolve(engineRef, 'text');
    } catch (error) {
      if (error instanceof RegionRoutingError) {
        apiError(503, 'engine_unavailable', '当前区域的文本规划引擎不可用');
      }
      throw error;
    }
    if (!adapter?.analyzeText) {
      apiError(503, 'engine_unavailable', '当前区域的文本规划引擎不可用');
    }

    const compactContext = {
      instruction,
      selectedNodeIds: request.selectedNodeIds ?? [],
      includeExecution: Boolean(request.includeExecution),
      canvasRev: context.canvasRev,
      nodes: context.nodes.slice(0, 120).map((n) => ({
        id: n.id,
        kind: n.kind,
        intent: n.intent,
        slotRole: n.slotRole,
        title: n.title,
        pinned: n.state.pinned,
        rev: n.state.rev,
        referenceArtifactIds: n.params.referenceArtifactIds ?? [],
      })),
      availableReferenceAssets: context.availableReferenceAssets.slice(0, 40),
    };
    const userPrompt = `<AGENT_PLAN_CONTEXT>\n${JSON.stringify(compactContext)}\n</AGENT_PLAN_CONTEXT>`;

    const output = await adapter.analyzeText({
      scope,
      engineRef,
      templateVersion: AGENT_PLANNER_TEMPLATE_VERSION,
      systemPrompt: AGENT_PLANNER_SYSTEM_PROMPT,
      userPrompt,
    });

    let decoded: unknown;
    try {
      const cleaned = output.rawText.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/iu, '');
      decoded = JSON.parse(cleaned);
    } catch {
      apiError(502, 'planner_invalid_output', '受控规划器返回了非合法 JSON，未产生任何画布修改');
    }
    const parsed = llmPlanOutputSchema.safeParse(decoded);
    if (!parsed.success) {
      apiError(502, 'planner_invalid_output', '受控规划器返回了未注册或不符合契约的工具调用');
    }
    return {
      toolId: parsed.data.toolId,
      toolInput: parsed.data.toolInput,
      ...(parsed.data.rationale ? { rationale: parsed.data.rationale } : {}),
    };
  }

  async compilePlan(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    canvasId: string,
    request: AgentPlanRequest,
  ): Promise<CompiledPlanBundle> {
    const [stageRow] = await this.studio.db.select({ id: canvas.id, productionId: canvas.productionId, rev: canvas.rev })
      .from(canvas).where(and(liveScope(canvas, scope), eq(canvas.id, canvasId)));
    if (!stageRow) {
      await this.audit.recordBestEffort(scope, {
        canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'tool_rejected',
        toolId: request.toolId ?? null,
        outcome: 'rejected',
        errorCode: 'not_found',
        errorSummary: '目标画布不存在或无权访问',
        payloadSummary: { canvasId, toolId: request.toolId ?? null },
      });
      apiError(404, 'not_found', '画布不存在或无权访问');
    }

    const stageRepo = new StageRepository(this.studio.db, scope);
    const graph = found(await stageRepo.getCanvas(canvasId), '画布');
    const wiredNodes = graph.nodes.map(wireNode);
    const bindings: Binding[] = graph.bindings.map(({ sourceNodeId, targetNodeId, inputSlot, position }) =>
      commandBindingSchema.parse({ sourceNodeId, targetNodeId, inputSlot, position }));
    const canvasRev = Number(graph.canvas.rev);
    const baseStateDigest = hashKey(canonicalizeAgentBaseState(canvasRev, wiredNodes, bindings));

    if (request.expectedCanvasRev !== undefined && request.expectedCanvasRev !== canvasRev) {
      apiError(409, 'canvas_rev_conflict', '画布版本已变化，请刷新后再生成提案', false, { serverRev: canvasRev });
    }

    let plannerMode: AgentPlannerMode = 'deterministic';
    let resolvedToolId: string;
    let resolvedToolInput: unknown;
    let userInstruction = request.instruction?.trim() ?? '';

    if (request.toolId) {
      resolvedToolId = request.toolId;
      resolvedToolInput = request.toolInput ?? {};
    } else {
      plannerMode = 'llm_assisted';
      const context = await this.readCanvasContext(scope, principal, canvasId);
      const planned = await this.planViaTextAdapter(scope, context, request);
      resolvedToolId = planned.toolId;
      resolvedToolInput = planned.toolInput;
    }

    let validated: { metadata: { toolId: string; version: string }; input: unknown };
    try {
      validated = this.registry.resolveAndValidate(resolvedToolId, principal, resolvedToolInput, {
        requiredCategory: 'propose',
      });
    } catch (error) {
      await this.audit.recordBestEffort(scope, {
        canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'tool_rejected',
        toolId: resolvedToolId,
        outcome: 'rejected',
        errorCode: 'tool_validation_failed',
        errorSummary: error instanceof Error ? error.message : '工具校验被拒',
        payloadSummary: { canvasId, toolId: resolvedToolId, plannerMode },
      });
      throw error;
    }

    const planRepo = new PlanRepository(this.studio.db, scope);
    const episodes = await planRepo.listEpisodes(stageRow.productionId);
    const validShotIds = new Set(
      (episodes[0] ? await planRepo.listShots(episodes[0].id) : []).map((s) => s.id),
    );
    const engineMediaKindById = this.engineMediaKindMap();
    const simState = {
      canvasId,
      nodes: wiredNodes,
      bindings,
      groups: graph.groups,
      engineMediaKindById,
      validShotIds,
    };

    const toolId = validated.metadata.toolId as AgentProposalToolId;
    let compiled: CompiledAgentPlan;
    try {
      if (toolId === 'canvas.plan_replace_references') {
        const input = validated.input as PlanReplaceReferencesInput;
        if (input.referenceArtifactIds) {
          await this.verifyReferenceArtifactOwnership(this.studio.db, scope, stageRow.productionId, canvasId, input.referenceArtifactIds);
        }
        compiled = compileReplaceReferencesPlan(simState, input);
        if (!userInstruction) userInstruction = input.reason ?? '批量替换参考输入';
      } else if (toolId === 'canvas.plan_update_prompts') {
        const input = validated.input as PlanUpdatePromptsInput;
        compiled = compileUpdatePromptsPlan(simState, input);
        if (!userInstruction) userInstruction = input.reason ?? '批量更新提示词';
      } else {
        const input = validated.input as PlanGraphPatchInput;
        const referencedArts = input.commands.flatMap((cmd) => (
          (cmd.type === 'create_node' || cmd.type === 'update_node') && cmd.params?.referenceArtifactIds
            ? cmd.params.referenceArtifactIds
            : []
        ));
        if (referencedArts.length) {
          await this.verifyReferenceArtifactOwnership(this.studio.db, scope, stageRow.productionId, canvasId, referencedArts);
        }
        compiled = compileGraphPatchPlan(simState, input);
        if (!userInstruction) userInstruction = input.reason ?? '受控画布补丁';
      }

      // 前置校验参考图唯一性与目标引擎 maxReferenceCount 上限（避免非法参数延迟到确认期报错或静默截断）
      const capabilities = new Map(this.studio.config.ports.vendorAdapterRegistry.list().map((entry) => [entry.engineId, entry]));
      const touchedNodeIds = new Set([...compiled.commandsPreview.createdNodeIds, ...compiled.commandsPreview.updatedNodeIds]);
      for (const nid of touchedNodeIds) {
        const nextNode = compiled.nextNodes.get(nid);
        if (!nextNode) continue;
        const refs = nextNode.params.referenceArtifactIds ?? [];
        if (new Set(refs).size !== refs.length) {
          throw new GraphCommandValidationError(400, 'invalid_reference', `节点「${nextNode.title}」的参考图列表不能包含重复项`);
        }
        const cap = nextNode.engineRef ? capabilities.get(nextNode.engineRef.engineId) : undefined;
        if (cap && refs.length > cap.maxReferenceCount) {
          throw new GraphCommandValidationError(
            400,
            'too_many_references',
            `节点「${nextNode.title}」的参考图数量（${refs.length}）超出引擎 ${cap.engineId} 上限（${cap.maxReferenceCount}）`,
          );
        }
      }
    } catch (error) {
      await this.audit.recordBestEffort(scope, {
        canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'tool_rejected',
        toolId,
        toolVersion: validated.metadata.version,
        outcome: 'rejected',
        errorCode: error instanceof GraphCommandValidationError ? error.code : 'plan_failed',
        errorSummary: error instanceof Error ? error.message : '提案编译校验失败',
        payloadSummary: { canvasId, toolId, plannerMode },
      });
      if (error instanceof GraphCommandValidationError) {
        apiError(error.status, error.code, error.message);
      }
      throw error;
    }

    const simEstimate = this.estimates.estimateSimulatedNodes(
      compiled.nextNodes,
      compiled.nextBindings,
      compiled.executionScopeNodeIds,
    );
    const previewQuoteDigest = compiled.executionScopeNodeIds.length
      ? hashKey({
        scope,
        canvasId,
        baseStateDigest,
        executionScopeNodeIds: compiled.executionScopeNodeIds,
        items: simEstimate.items,
      })
      : null;

    const preview = agentProposalPreviewSchema.parse({
      commandsPreview: compiled.commandsPreview,
      skippedPinnedItems: compiled.skippedPinnedItems,
      executionScopeNodeIds: compiled.executionScopeNodeIds,
      estimatedPoints: simEstimate.totalPoints,
      estimateCurrency: simEstimate.currency,
      estimatedItems: simEstimate.items,
      noOp: compiled.noOp,
      summary: compiled.summary,
    });

    return {
      productionId: stageRow.productionId,
      canvasId,
      canvasRev,
      baseStateDigest,
      toolId,
      toolVersion: validated.metadata.version,
      plannerMode,
      userInstruction: sanitizeDiagnosticText(userInstruction, 500) ?? toolId,
      commands: compiled.commands,
      preview,
      executionScopeNodeIds: compiled.executionScopeNodeIds,
      estimatedPoints: simEstimate.totalPoints,
      estimateCurrency: simEstimate.currency,
      previewQuoteDigest,
    };
  }
}
