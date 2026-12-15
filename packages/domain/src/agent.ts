import type {
  AgentBatchItemStatus, AgentBatchPhase, AgentSkippedPinnedItem, Binding,
  CanvasCommandsPreview, GraphCommand, PlanGraphPatchInput, PlanReplaceReferencesInput,
  PlanUpdatePromptsInput, TaskStatus,
} from '@ai-drama-studio/contracts';
import type { CanvasNode } from './index.ts';
import {
  GraphCommandValidationError, simulateCanvasCommands,
} from './canvas-commands.ts';
import type { GraphCommandSimulationResult, SimulatedGraphState } from './canvas-commands.ts';

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = stableValue(entry);
    }
    return out;
  }
  return value;
}

/**
 * 规范化画布核心状态用于计算 baseStateDigest（兼顾 canvas.rev 与 Worker 异步更新的 node_state.rev）。
 */
export function canonicalizeAgentBaseState(
  canvasRev: number,
  nodes: readonly CanvasNode[],
  bindings: readonly Binding[],
): string {
  const sortedNodes = [...nodes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => ({
      id: n.id,
      kind: n.kind,
      intent: n.intent,
      sourceShotId: n.sourceShotId ?? null,
      slotRole: n.slotRole ?? null,
      title: n.title,
      engineRef: n.engineRef ?? null,
      params: stableValue(n.params ?? {}),
      rev: n.state.rev,
      pinned: n.state.pinned,
      primaryArtifactId: n.state.primaryArtifactId ?? null,
    }));
  const sortedBindings = [...bindings]
    .map((b) => ({
      sourceNodeId: b.sourceNodeId,
      targetNodeId: b.targetNodeId,
      inputSlot: b.inputSlot,
      position: b.position,
    }))
    .sort((a, b) =>
      a.targetNodeId.localeCompare(b.targetNodeId)
      || a.inputSlot.localeCompare(b.inputSlot)
      || a.position - b.position
      || a.sourceNodeId.localeCompare(b.sourceNodeId));

  return JSON.stringify({
    canvasRev,
    nodes: sortedNodes,
    bindings: sortedBindings,
  });
}

export interface CompiledAgentPlan {
  commands: GraphCommand[];
  commandsPreview: CanvasCommandsPreview;
  skippedPinnedItems: AgentSkippedPinnedItem[];
  executionScopeNodeIds: string[];
  nextNodes: Map<string, CanvasNode>;
  nextBindings: Binding[];
  noOp: boolean;
  summary: string;
}

function emptyPreview(skippedPinnedNodeIds: string[]): CanvasCommandsPreview {
  return {
    createdNodeIds: [],
    updatedNodeIds: [],
    deletedNodeIds: [],
    restoredNodeIds: [],
    createdBindings: [],
    removedBindings: [],
    movedNodeIds: [],
    createdGroupIds: [],
    updatedGroupIds: [],
    deletedGroupIds: [],
    affectedDownstreamNodeIds: [],
    skippedPinnedNodeIds,
  };
}

function buildResultFromSimulation(
  graph: SimulatedGraphState,
  commands: GraphCommand[],
  directSkipped: AgentSkippedPinnedItem[],
  candidateExecutionNodeIds: readonly string[],
  summaryBuilder: (sim: GraphCommandSimulationResult | null, skippedCount: number) => string,
): CompiledAgentPlan {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  if (commands.length === 0) {
    const skippedIds = directSkipped.map((item) => item.nodeId).sort();
    return {
      commands: [],
      commandsPreview: emptyPreview(skippedIds),
      skippedPinnedItems: directSkipped,
      executionScopeNodeIds: [],
      nextNodes: nodeById,
      nextBindings: [...graph.bindings],
      noOp: true,
      summary: summaryBuilder(null, directSkipped.length),
    };
  }

  const sim = simulateCanvasCommands(graph, commands);
  const skippedMap = new Map<string, AgentSkippedPinnedItem>();
  for (const item of directSkipped) {
    skippedMap.set(item.nodeId, item);
  }
  for (const downstreamId of sim.skippedPinnedNodeIds) {
    if (!skippedMap.has(downstreamId)) {
      const node = sim.nextNodes.get(downstreamId) ?? nodeById.get(downstreamId);
      skippedMap.set(downstreamId, {
        nodeId: downstreamId,
        nodeTitle: node?.title ?? downstreamId,
        reason: 'downstream_pinned',
      });
    }
  }
  const skippedPinnedItems = [...skippedMap.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  const mergedSkippedIds = skippedPinnedItems.map((item) => item.nodeId);

  const executionScopeNodeIds = [...new Set(candidateExecutionNodeIds)]
    .filter((id) => {
      const n = sim.nextNodes.get(id);
      return Boolean(n && n.intent === 'produce' && n.engineRef && !n.state.pinned);
    })
    .sort();

  return {
    commands,
    commandsPreview: {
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
      skippedPinnedNodeIds: mergedSkippedIds,
    },
    skippedPinnedItems,
    executionScopeNodeIds,
    nextNodes: sim.nextNodes,
    nextBindings: sim.nextBindings,
    noOp: false,
    summary: summaryBuilder(sim, skippedPinnedItems.length),
  };
}

export function compileReplaceReferencesPlan(
  graph: SimulatedGraphState,
  input: PlanReplaceReferencesInput,
): CompiledAgentPlan {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const uniqueTargets = [...new Set(input.targetNodeIds)];
  const directSkipped: AgentSkippedPinnedItem[] = [];
  const commands: GraphCommand[] = [];
  const executableTargets: string[] = [];

  if (input.replaceBindingSourceNodeId && !nodeById.has(input.replaceBindingSourceNodeId)) {
    throw new GraphCommandValidationError(404, 'not_found', `参考连线源节点不存在于当前画布：${input.replaceBindingSourceNodeId}`);
  }

  for (const targetId of uniqueTargets) {
    const target = nodeById.get(targetId);
    if (!target) {
      throw new GraphCommandValidationError(404, 'not_found', `目标节点不存在于当前画布：${targetId}`);
    }
    if (target.state.pinned) {
      directSkipped.push({
        nodeId: target.id,
        nodeTitle: target.title,
        reason: 'direct_target_pinned',
      });
      continue;
    }

    let touched = false;
    if (input.referenceArtifactIds !== undefined) {
      const nextParams = { ...target.params, referenceArtifactIds: [...input.referenceArtifactIds] };
      commands.push({
        type: 'update_node',
        nodeId: target.id,
        params: nextParams,
      });
      touched = true;
    }

    if (input.replaceBindingSourceNodeId !== undefined) {
      const existingRefs = graph.bindings.filter((b) =>
        b.targetNodeId === target.id
        && b.inputSlot === 'reference'
        && (!input.sourceBindingNodeIdToRemove || b.sourceNodeId === input.sourceBindingNodeIdToRemove));
      for (const oldBinding of existingRefs) {
        if (input.replaceBindingSourceNodeId === oldBinding.sourceNodeId) continue;
        commands.push({
          type: 'delete_binding',
          sourceNodeId: oldBinding.sourceNodeId,
          targetNodeId: oldBinding.targetNodeId,
          inputSlot: oldBinding.inputSlot,
        });
        touched = true;
      }
      if (input.replaceBindingSourceNodeId !== null) {
        const alreadyConnected = graph.bindings.some((b) =>
          b.targetNodeId === target.id
          && b.inputSlot === 'reference'
          && b.sourceNodeId === input.replaceBindingSourceNodeId);
        if (!alreadyConnected) {
          commands.push({
            type: 'create_binding',
            binding: {
              sourceNodeId: input.replaceBindingSourceNodeId,
              targetNodeId: target.id,
              inputSlot: 'reference',
              position: 0,
            },
          });
          touched = true;
        }
      }
    }

    if (touched) {
      executableTargets.push(target.id);
    }
  }

  return buildResultFromSimulation(
    graph,
    commands,
    directSkipped,
    input.includeExecution ? executableTargets : [],
    (sim, skippedCount) => {
      if (!sim) {
        return skippedCount > 0
          ? `所选 ${skippedCount} 个目标节点均已锁定，已全部跳过（无结构写入）`
          : '目标节点的参考输入已与预期一致，无需写入变更';
      }
      const modCount = new Set([...sim.updatedNodeIds, ...sim.createdBindings.map((b) => b.targetNodeId), ...sim.removedBindings.map((b) => b.targetNodeId)]).size;
      return `批量替换 ${modCount} 个节点的参考输入`
        + (skippedCount > 0 ? `，跳过 ${skippedCount} 个锁定节点` : '')
        + (sim.affectedDownstreamNodeIds.length > 0 ? `，影响 ${sim.affectedDownstreamNodeIds.length} 个下游节点` : '');
    },
  );
}

export function compileUpdatePromptsPlan(
  graph: SimulatedGraphState,
  input: PlanUpdatePromptsInput,
): CompiledAgentPlan {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const uniqueTargets = [...new Set(input.targetNodeIds)];
  const directSkipped: AgentSkippedPinnedItem[] = [];
  const commands: GraphCommand[] = [];
  const executableTargets: string[] = [];

  for (const targetId of uniqueTargets) {
    const target = nodeById.get(targetId);
    if (!target) {
      throw new GraphCommandValidationError(404, 'not_found', `目标节点不存在于当前画布：${targetId}`);
    }
    if (target.state.pinned) {
      directSkipped.push({
        nodeId: target.id,
        nodeTitle: target.title,
        reason: 'direct_target_pinned',
      });
      continue;
    }

    const basePrompt = target.params.prompt ?? target.text ?? '';
    const nextPrompt = input.promptReplace !== undefined
      ? input.promptReplace
      : input.promptAppend !== undefined
        ? (basePrompt.trim() ? `${basePrompt.trim()}，${input.promptAppend}` : input.promptAppend)
        : target.params.prompt;
    const nextParams = {
      ...target.params,
      ...(nextPrompt !== undefined && nextPrompt.trim().length > 0 ? { prompt: nextPrompt.slice(0, 8_000) } : {}),
      ...(input.negativePrompt !== undefined ? { negativePrompt: input.negativePrompt } : {}),
    };
    commands.push({
      type: 'update_node',
      nodeId: target.id,
      params: nextParams,
    });
    executableTargets.push(target.id);
  }

  return buildResultFromSimulation(
    graph,
    commands,
    directSkipped,
    input.includeExecution ? executableTargets : [],
    (sim, skippedCount) => {
      if (!sim) {
        return skippedCount > 0
          ? `所选 ${skippedCount} 个目标节点均已锁定，已全部跳过（无结构写入）`
          : '无需要修改的提示词节点';
      }
      return `批量更新 ${sim.updatedNodeIds.length} 个节点的提示词参数`
        + (skippedCount > 0 ? `，跳过 ${skippedCount} 个锁定节点` : '')
        + (sim.affectedDownstreamNodeIds.length > 0 ? `，影响 ${sim.affectedDownstreamNodeIds.length} 个下游节点` : '');
    },
  );
}

export function compileGraphPatchPlan(
  graph: SimulatedGraphState,
  input: PlanGraphPatchInput,
): CompiledAgentPlan {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const directSkippedMap = new Map<string, AgentSkippedPinnedItem>();
  const filteredCommands: GraphCommand[] = [];

  const markSkipped = (n: CanvasNode) => {
    directSkippedMap.set(n.id, {
      nodeId: n.id,
      nodeTitle: n.title,
      reason: 'direct_target_pinned',
    });
  };

  for (const cmd of input.commands) {
    if (!input.skipPinnedTargets) {
      filteredCommands.push(cmd);
      continue;
    }
    if (cmd.type === 'update_node') {
      const target = nodeById.get(cmd.nodeId);
      const contentMutated = cmd.title !== undefined || cmd.text !== undefined
        || cmd.params !== undefined || cmd.engineRef !== undefined;
      if (target?.state.pinned && contentMutated) {
        markSkipped(target);
        continue;
      }
      filteredCommands.push(cmd);
      continue;
    }
    if (cmd.type === 'delete_nodes') {
      const kept: string[] = [];
      for (const nid of cmd.nodeIds) {
        const target = nodeById.get(nid);
        if (target?.state.pinned) {
          markSkipped(target);
        } else {
          kept.push(nid);
        }
      }
      if (kept.length) filteredCommands.push({ type: 'delete_nodes', nodeIds: kept });
      continue;
    }
    if (cmd.type === 'create_binding') {
      const target = nodeById.get(cmd.binding.targetNodeId);
      if (target?.state.pinned) {
        markSkipped(target);
        continue;
      }
      filteredCommands.push(cmd);
      continue;
    }
    if (cmd.type === 'delete_binding') {
      const target = nodeById.get(cmd.targetNodeId);
      if (target?.state.pinned) {
        markSkipped(target);
        continue;
      }
      filteredCommands.push(cmd);
      continue;
    }
    filteredCommands.push(cmd);
  }

  // 检查显式执行范围中的非法节点，跳过已锁定节点
  for (const execId of input.executionScopeNodeIds) {
    const existing = nodeById.get(execId);
    const willBeCreated = filteredCommands.some((c) => c.type === 'create_node' && c.nodeId === execId);
    if (!existing && !willBeCreated) {
      throw new GraphCommandValidationError(404, 'not_found', `执行范围节点不存在于当前画布：${execId}`);
    }
    if (existing?.state.pinned) {
      markSkipped(existing);
    }
  }

  return buildResultFromSimulation(
    graph,
    filteredCommands,
    [...directSkippedMap.values()],
    input.executionScopeNodeIds,
    (sim, skippedCount) => {
      if (!sim) {
        return skippedCount > 0
          ? `批量补丁目标节点均已锁定，已跳过 ${skippedCount} 项（无结构写入）`
          : '批量补丁无实际画布变更';
      }
      const parts: string[] = [];
      if (sim.createdNodeIds.length) parts.push(`新增 ${sim.createdNodeIds.length} 节点`);
      if (sim.updatedNodeIds.length) parts.push(`更新 ${sim.updatedNodeIds.length} 节点`);
      if (sim.deletedNodeIds.length) parts.push(`删除 ${sim.deletedNodeIds.length} 节点`);
      if (sim.createdBindings.length) parts.push(`新增 ${sim.createdBindings.length} 连线`);
      if (sim.removedBindings.length) parts.push(`移除 ${sim.removedBindings.length} 连线`);
      if (skippedCount > 0) parts.push(`跳过 ${skippedCount} 个锁定项`);
      return parts.length ? `受控图补丁：${parts.join('，')}` : '受控画布补丁预览';
    },
  );
}

export interface BatchRecoveryClassificationInput {
  phase: AgentBatchPhase;
  currentStatus: AgentBatchItemStatus;
  proposalAppliedCanvasRev: number | null;
  taskStatus: TaskStatus | null;
  hasReserve: boolean;
  hasSettle: boolean;
  hasRefund: boolean;
  queueJobState: string | null;
}

export interface BatchRecoveryDecision {
  nextStatus: AgentBatchItemStatus;
  retryEligible: boolean;
  requeueExistingRun: boolean;
  requiresManualCheck: boolean;
  reason: string;
}

/**
 * F36 失败恢复状态机（纯函数）：未知先核查真实数据库/账本/队列状态，严禁盲目重放已计费或未闭环冻结项。
 */
export function classifyBatchItemRecovery(input: BatchRecoveryClassificationInput): BatchRecoveryDecision {
  if (input.phase === 'structure') {
    if (input.proposalAppliedCanvasRev !== null) {
      return {
        nextStatus: 'completed',
        retryEligible: false,
        requeueExistingRun: false,
        requiresManualCheck: false,
        reason: '结构变更已在服务端落盘',
      };
    }
    return {
      nextStatus: input.currentStatus === 'pending' ? 'pending' : 'failed',
      retryEligible: false,
      requeueExistingRun: false,
      requiresManualCheck: false,
      reason: '结构变更尚未落盘，请确认或重新生成提案',
    };
  }

  // execution 阶段项
  if (input.taskStatus === 'succeeded' || input.hasSettle) {
    return {
      nextStatus: 'completed',
      retryEligible: false,
      requeueExistingRun: false,
      requiresManualCheck: false,
      reason: '任务已完成并结算，禁止重复执行',
    };
  }

  if (input.taskStatus === 'queued') {
    const jobMissingOrDead = !input.queueJobState || ['failed', 'completed', 'unknown'].includes(input.queueJobState);
    return {
      nextStatus: 'in_flight',
      retryEligible: false,
      requeueExistingRun: jobMissingOrDead,
      requiresManualCheck: false,
      reason: jobMissingOrDead
        ? '数据库已记录排队任务但队列作业缺失，将按原任务号幂等补投（不二次扣费）'
        : '任务仍在排队中，请等待执行完成',
    };
  }

  if (input.taskStatus === 'submitted' || input.taskStatus === 'running' || input.taskStatus === 'retrying') {
    return {
      nextStatus: 'in_flight',
      retryEligible: false,
      requeueExistingRun: false,
      requiresManualCheck: false,
      reason: '任务正在执行中，禁止重复发起',
    };
  }

  if (input.taskStatus === 'failed' || input.taskStatus === 'canceled' || input.taskStatus === 'skipped') {
    if (!input.hasReserve || input.hasRefund) {
      return {
        nextStatus: 'failed',
        retryEligible: true,
        requeueExistingRun: false,
        requiresManualCheck: false,
        reason: '任务已终态且冻结点数已退还（或未冻结），可经报价确认后安全重试',
      };
    }
    return {
      nextStatus: 'unknown',
      retryEligible: false,
      requeueExistingRun: false,
      requiresManualCheck: true,
      reason: '存在尚未退还的冻结流水，已锁定为未知状态，禁止盲目重放，请先对账核实',
    };
  }

  // 尚未创建 node_task
  if (!input.hasReserve) {
    return {
      nextStatus: input.currentStatus === 'pending' ? 'pending' : 'failed',
      retryEligible: input.currentStatus !== 'pending',
      requeueExistingRun: false,
      requiresManualCheck: false,
      reason: input.currentStatus === 'pending'
        ? '尚未提交执行'
        : '服务端未建任务且无扣费冻结，可经报价确认后安全重试',
    };
  }

  return {
    nextStatus: 'unknown',
    retryEligible: false,
    requeueExistingRun: false,
    requiresManualCheck: true,
    reason: '检测到冻结记录但缺少对应任务状态，已锁定禁止重放，请人工核查账本',
  };
}
