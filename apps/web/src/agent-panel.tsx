import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentAuditHealth, AgentAuditRecordView, AgentCanvasContext, AgentPlanRequest,
  AgentPreviewResponse, AgentProposalStatus, AgentProposalView, AgentToolMetadata,
  RunEstimate, Shot,
} from '@ai-drama-studio/contracts';
import {
  ApiError, confirmAgentExecution, confirmAgentStructure, createAgentProposal,
  getAgentAuditHealth, getAgentCanvasContext, listAgentAuditLogs, listAgentProposals,
  listAgentTools, previewAgentPlan, recoverAgentBatch, rejectAgentProposal, setAgentAuditFault,
} from './api-client.ts';
import { isWorkspaceReadOnly, useStudioStore } from './studio-store.ts';

const STATUS_LABELS: Record<AgentProposalStatus, string> = {
  pending_structure: '待结构确认',
  structure_applied: '待付费确认',
  executing: '执行中',
  completed: '已完成',
  partially_failed: '部分失败',
  failed: '已失败',
  rejected: '已取消',
  expired: '已过期',
};

const BATCH_STATUS_LABELS: Record<string, string> = {
  pending: '待处理',
  in_flight: '执行中',
  completed: '已完成',
  failed: '失败',
  unknown: '状态未知',
  skipped: '已跳过',
};

function makeConfirmToken(prefix: string): string {
  const rand = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '')
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}_${rand}`.slice(0, 64);
}

interface AgentPanelProps {
  shot: Shot;
  selectedNodeIds: readonly string[];
}

export function AgentPanel({ shot, selectedNodeIds }: AgentPanelProps) {
  const connection = useStudioStore((state) => state.connection);
  const runtimeMode = useStudioStore((state) => state.runtimeMode);
  const role = useStudioStore((state) => state.role);
  const canvasId = useStudioStore((state) => state.canvasId);
  const canvasRev = useStudioStore((state) => state.canvasRev);
  const nodes = useStudioStore((state) => state.nodes);
  const nodesById = useStudioStore((state) => state.nodesById);
  const refreshProduction = useStudioStore((state) => state.refreshProduction);
  const resumeRunTracking = useStudioStore((state) => state.resumeRunTracking);
  const showToast = useStudioStore((state) => state.showToast);

  const readOnly = isWorkspaceReadOnly(connection, role);
  const isLocalOwner = connection === 'online' && runtimeMode === 'local' && role === 'owner';

  const [tools, setTools] = useState<AgentToolMetadata[]>([]);
  const [context, setContext] = useState<AgentCanvasContext | null>(null);
  const [auditHealth, setAuditHealth] = useState<AgentAuditHealth | null>(null);
  const [proposals, setProposals] = useState<AgentProposalView[]>([]);
  const [auditLogs, setAuditLogs] = useState<AgentAuditRecordView[]>([]);
  const [auditDenied, setAuditDenied] = useState(false);

  const [activeProposal, setActiveProposal] = useState<AgentProposalView | null>(null);
  const [previewOnly, setPreviewOnly] = useState<AgentPreviewResponse | null>(null);
  const [lastPlanRequest, setLastPlanRequest] = useState<AgentPlanRequest | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  // 两段确认幂等令牌缓存（同提案重复点击复用同令牌，天然演示 F34/G01 幂等回执）
  const [structureTokens, setStructureTokens] = useState<Record<string, string>>({});
  const [executionTokens, setExecutionTokens] = useState<Record<string, string>>({});
  const [retryQuote, setRetryQuote] = useState<RunEstimate | null>(null);

  // 快捷受控工具 + 自然语言双轨输入（决策 5A）
  const [inputMode, setInputMode] = useState<'quick_ref' | 'quick_prompt' | 'nl'>('quick_ref');
  const [targetScope, setTargetScope] = useState<'selected' | 'shot_visual' | 'all_visual'>('shot_visual');
  const [selectedRefArtifactId, setSelectedRefArtifactId] = useState<string>('');
  const [selectedRefSourceNodeId, setSelectedRefSourceNodeId] = useState<string>('');
  const [promptAppend, setPromptAppend] = useState('电影级冷暖光影与主体质感增强');
  const [instruction, setInstruction] = useState('');
  const [includeExecution, setIncludeExecution] = useState(false);
  const initializedRefCanvas = useRef<string | null>(null);

  useEffect(() => {
    setActiveProposal(null);
    setPreviewOnly(null);
    setLastPlanRequest(null);
    setConflictMessage(null);
    setErrorMsg(null);
    setRetryQuote(null);
    setSelectedRefArtifactId('');
    setSelectedRefSourceNodeId('');
    initializedRefCanvas.current = null;
  }, [canvasId]);

  const loadPanelData = useCallback(async () => {
    if (connection !== 'online' || !canvasId) return;
    try {
      const [toolRes, healthRes, ctxRes, propRes] = await Promise.all([
        listAgentTools(),
        getAgentAuditHealth(),
        getAgentCanvasContext(canvasId),
        listAgentProposals(canvasId),
      ]);
      setTools(toolRes.tools);
      setAuditHealth(healthRes);
      setContext(ctxRes);
      setProposals(propRes.proposals);
      if (initializedRefCanvas.current !== canvasId) {
        initializedRefCanvas.current = canvasId;
        if (ctxRes.availableReferenceAssets.length) {
          setSelectedRefArtifactId(ctxRes.availableReferenceAssets[0]!.artifactId);
        }
      }
      if (role !== 'reviewer') {
        try {
          const auditRes = await listAgentAuditLogs({ canvasId, limit: 20 });
          setAuditLogs(auditRes.logs);
          setAuditDenied(false);
        } catch (err) {
          if (err instanceof ApiError && err.status === 403) {
            setAuditDenied(true);
            setAuditLogs([]);
          }
        }
      } else {
        setAuditDenied(true);
        setAuditLogs([]);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载受控助手数据失败');
    }
  }, [connection, canvasId, role]);

  useEffect(() => {
    void loadPanelData();
  }, [loadPanelData, canvasRev]);

  const resolvedTargetNodeIds = useMemo(() => {
    if (targetScope === 'selected' && selectedNodeIds.length > 0) {
      return [...selectedNodeIds];
    }
    if (targetScope === 'shot_visual') {
      return nodes
        .filter((n) => n.sourceShotId === shot.id && n.kind === 'visual')
        .map((n) => n.id);
    }
    return nodes
      .filter((n) => n.kind === 'visual' && n.intent === 'produce')
      .map((n) => n.id);
  }, [targetScope, selectedNodeIds, nodes, shot.id]);

  const referenceSourceCandidates = useMemo(
    () => nodes.filter((n) => n.kind === 'visual' && !resolvedTargetNodeIds.includes(n.id)),
    [nodes, resolvedTargetNodeIds],
  );

  const buildPlanRequest = useCallback((): AgentPlanRequest | null => {
    if (inputMode === 'nl') {
      const trimmed = instruction.trim();
      if (!trimmed) {
        setErrorMsg('请输入自然语言指令');
        return null;
      }
      return {
        instruction: trimmed,
        selectedNodeIds: resolvedTargetNodeIds,
        includeExecution,
        expectedCanvasRev: canvasRev,
      };
    }

    if (!resolvedTargetNodeIds.length) {
      setErrorMsg('当前目标范围没有可操作节点，请在画布中选中节点或切换范围');
      return null;
    }

    if (inputMode === 'quick_ref') {
      const toolInput: Record<string, unknown> = {
        targetNodeIds: resolvedTargetNodeIds,
        includeExecution,
        reason: '受控助手批量替换参考输入',
      };
      if (selectedRefSourceNodeId) {
        toolInput.replaceBindingSourceNodeId = selectedRefSourceNodeId;
      } else {
        toolInput.referenceArtifactIds = selectedRefArtifactId ? [selectedRefArtifactId] : [];
      }
      return {
        toolId: 'canvas.plan_replace_references',
        toolInput,
        expectedCanvasRev: canvasRev,
      };
    }

    if (!promptAppend.trim()) {
      setErrorMsg('请输入要补充的提示词内容');
      return null;
    }
    return {
      toolId: 'canvas.plan_update_prompts',
      toolInput: {
        targetNodeIds: resolvedTargetNodeIds,
        promptAppend: promptAppend.trim(),
        includeExecution,
        reason: '受控助手批量调整提示词',
      },
      expectedCanvasRev: canvasRev,
    };
  }, [
    inputMode, instruction, resolvedTargetNodeIds, includeExecution, canvasRev,
    selectedRefSourceNodeId, selectedRefArtifactId, promptAppend,
  ]);

  const handleRunPreview = async (overrideReq?: AgentPlanRequest) => {
    if (!canvasId) return;
    const req = overrideReq ?? buildPlanRequest();
    if (!req) return;
    setWorking(true);
    setErrorMsg(null);
    setConflictMessage(null);
    setLastPlanRequest(req);
    try {
      const res = await previewAgentPlan(canvasId, { ...req, expectedCanvasRev: canvasRev });
      setPreviewOnly(res);
      setActiveProposal(null);
      setRetryQuote(null);
      showToast('已生成只读预览（未写入业务状态）', 'info');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '预览失败');
    } finally {
      setWorking(false);
    }
  };

  const handleCreateProposal = async (overrideReq?: AgentPlanRequest) => {
    if (!canvasId) return;
    const req = overrideReq ?? buildPlanRequest();
    if (!req) return;
    setWorking(true);
    setErrorMsg(null);
    setConflictMessage(null);
    setLastPlanRequest(req);
    try {
      const { proposal } = await createAgentProposal(canvasId, { ...req, expectedCanvasRev: canvasRev });
      setActiveProposal(proposal);
      setPreviewOnly(null);
      setRetryQuote(null);
      setStructureTokens((prev) => ({ ...prev, [proposal.id]: makeConfirmToken('struct') }));
      setExecutionTokens((prev) => ({ ...prev, [proposal.id]: makeConfirmToken('exec') }));
      showToast('已创建受控提案，请核对影响与跳过锁定项后再确认', 'success');
      await loadPanelData();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'audit_unavailable') {
        setErrorMsg(err.message);
        // G13：审计不可用时自动降级为只读预览，不阻断查看影响
        try {
          const fallbackPreview = await previewAgentPlan(canvasId, { ...req, expectedCanvasRev: canvasRev });
          setPreviewOnly(fallbackPreview);
          setActiveProposal(null);
        } catch {
          // 忽略预览回退失败
        }
        await loadPanelData();
      } else {
        setErrorMsg(err instanceof Error ? err.message : '创建提案失败');
      }
    } finally {
      setWorking(false);
    }
  };

  const handleReject = async (proposal: AgentProposalView) => {
    setWorking(true);
    setErrorMsg(null);
    try {
      const { proposal: updated } = await rejectAgentProposal(proposal.id);
      setActiveProposal(updated);
      showToast(
        proposal.status === 'pending_structure'
          ? '已取消提案，未产生任何画布写入或扣费'
          : '已跳过付费生成，仅保留已应用结构变更',
        'info',
      );
      await loadPanelData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '取消提案失败');
    } finally {
      setWorking(false);
    }
  };

  const handleConfirmStructure = async (proposal: AgentProposalView, replayPreviousToken = false) => {
    setWorking(true);
    setErrorMsg(null);
    setConflictMessage(null);
    const token = structureTokens[proposal.id] ?? makeConfirmToken('struct');
    if (!structureTokens[proposal.id]) {
      setStructureTokens((prev) => ({ ...prev, [proposal.id]: token }));
    }
    try {
      const res = await confirmAgentStructure(proposal.id, token);
      setActiveProposal(res.proposal);
      await refreshProduction({ force: true });
      await loadPanelData();
      if (res.replayed || replayPreviousToken) {
        showToast('重复确认已幂等拦截，直接返回原结构确认回执（未二次写入）', 'info');
      } else if (res.proposal.status === 'structure_applied') {
        showToast(`结构变更已应用至 v${res.canvasRev}，请核对正式报价后二次确认生成`, 'success');
      } else {
        showToast(`结构变更已应用至 v${res.canvasRev}`, 'success');
      }
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'proposal_conflict' || err.code === 'proposal_expired')) {
        setConflictMessage(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : '结构确认失败');
      }
      await loadPanelData();
    } finally {
      setWorking(false);
    }
  };

  const handleConfirmExecution = async (proposal: AgentProposalView) => {
    if (!proposal.executionQuoteDigest || proposal.executionPoints === null) return;
    setWorking(true);
    setErrorMsg(null);
    setConflictMessage(null);
    const token = executionTokens[proposal.id] ?? makeConfirmToken('exec');
    if (!executionTokens[proposal.id]) {
      setExecutionTokens((prev) => ({ ...prev, [proposal.id]: token }));
    }
    try {
      const res = await confirmAgentExecution(proposal.id, {
        confirmToken: token,
        expectedQuoteDigest: proposal.executionQuoteDigest,
        maxAcceptedPoints: proposal.executionPoints,
      });
      setActiveProposal(res.proposal);
      if (res.run.id) {
        resumeRunTracking(res.run.id, res.proposal.executionScopeNodeIds, res.run.status);
      }
      showToast(
        res.replayed
          ? '重复付费确认已幂等拦截，未产生二次扣费'
          : `已冻结 ${res.proposal.executionPoints ?? 0} 点并提交生成任务`,
        res.replayed ? 'info' : 'success',
      );
      await loadPanelData();
    } catch (err) {
      if (err instanceof ApiError && ['proposal_conflict', 'proposal_expired', 'quote_changed'].includes(err.code)) {
        setConflictMessage(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : '付费生成确认失败');
      }
      await loadPanelData();
    } finally {
      setWorking(false);
    }
  };

  const handleReconcile = async (proposal: AgentProposalView) => {
    setWorking(true);
    setErrorMsg(null);
    try {
      const res = await recoverAgentBatch(proposal.id, { mode: 'reconcile' });
      setActiveProposal(res.proposal);
      setRetryQuote(res.retryQuote ?? null);
      if (res.requeuedRunId) {
        showToast('已对数据库排队任务幂等补投队列（零二次扣费）', 'success');
      } else {
        showToast('已完成服务端真实状态核查', 'info');
      }
      await loadPanelData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '状态核查失败');
    } finally {
      setWorking(false);
    }
  };

  const handleRetryFailed = async (proposal: AgentProposalView) => {
    if (!retryQuote) return;
    setWorking(true);
    setErrorMsg(null);
    try {
      const res = await recoverAgentBatch(proposal.id, {
        mode: 'retry_failed',
        confirmToken: makeConfirmToken('retry'),
        expectedQuoteDigest: retryQuote.quoteDigest,
        maxAcceptedPoints: retryQuote.totalPoints,
      });
      setActiveProposal(res.proposal);
      setRetryQuote(null);
      if (res.run?.id && res.retriedNodeIds?.length) {
        resumeRunTracking(res.run.id, res.retriedNodeIds, res.run.status);
      }
      showToast(`已仅对 ${res.retriedNodeIds?.length ?? 0} 个核实失败项发起局部重试`, 'success');
      await loadPanelData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '失败项重试被拒');
    } finally {
      setWorking(false);
    }
  };

  const handleToggleAuditFault = async () => {
    if (!auditHealth) return;
    setWorking(true);
    setErrorMsg(null);
    try {
      const next = await setAgentAuditFault(auditHealth.available);
      setAuditHealth(next);
      showToast(
        next.available ? '已恢复审计服务，Agent 写入通道已解锁' : '已开启审计不可用演练：Agent 写入已熔断，仅保留预览与手工编辑',
        next.available ? 'success' : 'info',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '切换审计状态失败');
    } finally {
      setWorking(false);
    }
  };

  if (connection !== 'online' || !canvasId) {
    return (
      <div className="agent-panel">
        <p className="eyebrow">受控画布助手</p>
        <p className="form-status">受控助手需连接在线后端服务以执行权限校验、版本冲突检测、报价绑定与不可变审计。</p>
      </div>
    );
  }

  const auditUnavailable = auditHealth ? !auditHealth.available : false;
  const activePreview = activeProposal?.preview ?? previewOnly?.preview ?? null;
  const hasUnknownBatchItem = Boolean(activeProposal?.batchItems.some((item) => item.phase === 'execution' && item.status === 'unknown'));
  const hasInFlightBatchItem = Boolean(activeProposal?.batchItems.some((item) => item.phase === 'execution' && item.status === 'in_flight'));

  return (
    <div className="agent-panel" aria-label="受控画布助手">
      <div className="agent-header">
        <div>
          <p className="eyebrow">受控画布助手 · v{canvasRev}</p>
          <h2>两阶段提案与受控执行</h2>
        </div>
        {isLocalOwner && auditHealth && (
          <button
            type="button"
            className="ghost agent-mini-btn"
            disabled={working}
            onClick={() => void handleToggleAuditFault()}
            title="本地开发 G13 熔断演练开关"
          >
            {auditUnavailable ? '恢复审计' : '演练审计熔断'}
          </button>
        )}
      </div>

      {auditUnavailable && (
        <div className="agent-alert agent-alert-warn" role="alert">
          <strong>审计不可用 · 已按 G13 熔断 Agent 写入</strong>
          <p>{auditHealth?.reason ?? '当前仅支持只读预览；您的手工画布编辑路径完全不受影响。'}</p>
        </div>
      )}

      {readOnly && (
        <p className="canvas-notice">当前为只读审片角色（reviewer）：仅允许只读预览，禁止写入提案或发起扣费。</p>
      )}

      <div className="agent-mode-tabs" role="tablist" aria-label="助手输入模式">
        <button type="button" className={inputMode === 'quick_ref' ? 'primary' : 'ghost'} onClick={() => setInputMode('quick_ref')}>
          换参考输入
        </button>
        <button type="button" className={inputMode === 'quick_prompt' ? 'primary' : 'ghost'} onClick={() => setInputMode('quick_prompt')}>
          调提示词
        </button>
        <button type="button" className={inputMode === 'nl' ? 'primary' : 'ghost'} onClick={() => setInputMode('nl')}>
          自然语言
        </button>
      </div>

      <div className="agent-form">
        <label>
          目标范围（已命中 {resolvedTargetNodeIds.length} 节点，锁定项将自动跳过）
          <select value={targetScope} onChange={(e) => setTargetScope(e.target.value as typeof targetScope)}>
            <option value="shot_visual">当前镜头视觉节点</option>
            <option value="all_visual">整集可生成视觉节点</option>
            <option value="selected">当前画布选中节点（{selectedNodeIds.length}）</option>
          </select>
        </label>

        {inputMode === 'quick_ref' && (
          <>
            <label>
              替换为项目参考图产物
              <select
                value={selectedRefArtifactId}
                onChange={(e) => {
                  setSelectedRefArtifactId(e.target.value);
                  if (e.target.value) setSelectedRefSourceNodeId('');
                }}
              >
                <option value="">（清空参考图列表或改用下方参考连线）</option>
                {(context?.availableReferenceAssets ?? []).map((asset) => (
                  <option key={asset.artifactId} value={asset.artifactId}>{asset.label}</option>
                ))}
              </select>
            </label>
            <label>
              或替换为画布参考连线源节点（可选）
              <select
                value={selectedRefSourceNodeId}
                onChange={(e) => {
                  setSelectedRefSourceNodeId(e.target.value);
                  if (e.target.value) setSelectedRefArtifactId('');
                }}
              >
                <option value="">不修改 reference 连线</option>
                {referenceSourceCandidates.map((n) => (
                  <option key={n.id} value={n.id}>{n.title}（{n.slotRole ?? '自主'}）</option>
                ))}
              </select>
            </label>
          </>
        )}

        {inputMode === 'quick_prompt' && (
          <label>
            追加提示词内容
            <textarea rows={2} value={promptAppend} onChange={(e) => setPromptAppend(e.target.value)} />
          </label>
        )}

        {inputMode === 'nl' && (
          <label>
            受控指令（单轮规划，不会自动修改或扣费）
            <textarea
              rows={3}
              placeholder="例如：批量替换当前镜头参考输入并跳过锁定节点"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
            />
          </label>
        )}

        <label className="agent-checkbox">
          <input
            type="checkbox"
            checked={includeExecution}
            onChange={(e) => setIncludeExecution(e.target.checked)}
          />
          <span>结构确认后准备局部生成（须独立二次报价确认，绝不自动运行全图）</span>
        </label>

        <div className="agent-actions">
          <button type="button" className="ghost" disabled={working} onClick={() => void handleRunPreview()}>
            仅只读预览
          </button>
          <button
            type="button"
            className="primary"
            disabled={working || readOnly || auditUnavailable}
            title={auditUnavailable ? '审计不可用，写入已熔断' : undefined}
            onClick={() => void handleCreateProposal()}
          >
            生成受控提案
          </button>
        </div>
      </div>

      {errorMsg && <p className="error-text" role="alert">{errorMsg}</p>}

      {conflictMessage && (
        <div className="agent-alert agent-alert-conflict" role="alert">
          <strong>提案冲突 / 已过期（旧确认已被拒）</strong>
          <p>{conflictMessage}</p>
          {lastPlanRequest && !readOnly && !auditUnavailable && (
            <button type="button" className="primary agent-mini-btn" disabled={working}
              onClick={() => void handleCreateProposal({ ...lastPlanRequest, expectedCanvasRev: canvasRev })}>
              基于最新 v{canvasRev} 重新提案
            </button>
          )}
        </div>
      )}

      {activePreview && (
        <div className="agent-card" role="region" aria-label="变更预览与确认">
          <div className="agent-card-head">
            <strong>{activeProposal ? '受控提案' : '只读预览（未落库）'}</strong>
            <span className="badge">
              {activeProposal ? STATUS_LABELS[activeProposal.status] : 'dryRun'}
            </span>
          </div>
          <p className="agent-summary">{activePreview.summary}</p>
          <ul className="agent-diff-list">
            <li>工具：{activeProposal?.toolId ?? previewOnly?.toolId}@{activeProposal?.toolVersion ?? previewOnly?.toolVersion}</li>
            <li>基线版本：v{activeProposal?.baseCanvasRev ?? previewOnly?.canvasRev}</li>
            <li>
              结构变更：新增 {activePreview.commandsPreview.createdNodeIds.length} / 更新 {activePreview.commandsPreview.updatedNodeIds.length} 节点，
              连线 +{activePreview.commandsPreview.createdBindings.length} / -{activePreview.commandsPreview.removedBindings.length}
            </li>
            <li>受影响下游：{activePreview.commandsPreview.affectedDownstreamNodeIds.length} 个节点</li>
            <li>
              预计付费范围：{activePreview.executionScopeNodeIds.length} 节点 · 模拟 {activePreview.estimatedPoints} 点（{activePreview.estimateCurrency}）
            </li>
          </ul>

          {activePreview.skippedPinnedItems.length > 0 && (
            <div className="agent-skipped-box">
              <strong>已跳过锁定项（{activePreview.skippedPinnedItems.length}）</strong>
              <ul>
                {activePreview.skippedPinnedItems.map((item) => (
                  <li key={item.nodeId}>
                    {item.nodeTitle}（{item.reason === 'direct_target_pinned' ? '目标已锁定' : '下游受保护锁定'}）
                  </li>
                ))}
              </ul>
            </div>
          )}

          {activeProposal && activeProposal.status === 'pending_structure' && (
            <div className="agent-confirm-box">
              <p className="form-status">阶段一 · 结构变更确认（不产生生成扣费）</p>
              <div className="agent-actions">
                <button type="button" className="ghost" disabled={working || readOnly || auditUnavailable}
                  onClick={() => void handleReject(activeProposal)}>
                  取消（无写入）
                </button>
                <button type="button" className="primary" disabled={working || readOnly || auditUnavailable}
                  onClick={() => void handleConfirmStructure(activeProposal)}>
                  确认应用结构变更
                </button>
              </div>
            </div>
          )}

          {activeProposal && activeProposal.appliedCanvasRev !== null && activeProposal.status !== 'rejected' && (
            <div className="agent-replay-row">
              <button
                type="button"
                className="ghost agent-mini-btn"
                disabled={working || readOnly || auditUnavailable}
                onClick={() => void handleConfirmStructure(activeProposal, true)}
              >
                验证重复确认幂等
              </button>
            </div>
          )}

          {activeProposal && activeProposal.status === 'structure_applied' && activeProposal.executionQuoteDigest && (
            <div className="agent-confirm-box agent-confirm-paid">
              <p className="form-status">
                阶段二 · 独立付费生成确认：基于落盘后 v{activeProposal.appliedCanvasRev} 正式报价{' '}
                <strong>{activeProposal.executionPoints} 点（{activeProposal.estimateCurrency}）</strong>
                ，摘要 {activeProposal.executionQuoteDigest.slice(0, 10)}…
              </p>
              <div className="agent-actions">
                <button type="button" className="ghost" disabled={working || readOnly || auditUnavailable}
                  onClick={() => void handleReject(activeProposal)}>
                  仅保留结构不生成
                </button>
                <button type="button" className="primary" disabled={working || readOnly || auditUnavailable}
                  onClick={() => void handleConfirmExecution(activeProposal)}>
                  确认冻结 {activeProposal.executionPoints} 点并生成
                </button>
              </div>
            </div>
          )}

          {activeProposal && activeProposal.batchItems.some((item) => item.phase === 'execution') && (
            <div className="agent-recovery-box">
              <strong>批处理执行状态与失败恢复（F36）</strong>
              <ul className="agent-diff-list">
                {activeProposal.batchItems.map((item) => (
                  <li key={item.id}>
                    #{item.seq} {item.targetNodeId ? (nodesById[item.targetNodeId]?.title ?? item.targetNodeId) : '结构变更批'}：
                    <span className="badge">{BATCH_STATUS_LABELS[item.status] ?? item.status}</span>
                    {item.lastErrorSummary ? ` · ${item.lastErrorSummary}` : ''}
                  </li>
                ))}
              </ul>
              <div className="agent-actions">
                <button type="button" className="ghost agent-mini-btn" disabled={working || readOnly || auditUnavailable}
                  onClick={() => void handleReconcile(activeProposal)}>
                  核查服务端真实状态
                </button>
                <button
                  type="button"
                  className="primary agent-mini-btn"
                  disabled={working || readOnly || auditUnavailable || hasUnknownBatchItem || hasInFlightBatchItem || !retryQuote}
                  title={hasUnknownBatchItem ? '存在未知项，禁止盲目重放，请先核查' : undefined}
                  onClick={() => void handleRetryFailed(activeProposal)}
                >
                  {retryQuote ? `重试核实失败项（${retryQuote.totalPoints} 点）` : '重跑核实失败项'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {proposals.length > 0 && (
        <details className="agent-details">
          <summary>最近提案（{proposals.length}）</summary>
          <ul className="agent-history-list">
            {proposals.slice(0, 6).map((p) => (
              <li key={p.id}>
                <button type="button" className="link-button agent-history-btn" onClick={() => {
                  setActiveProposal(p);
                  setPreviewOnly(null);
                  setRetryQuote(null);
                }}>
                  [{STATUS_LABELS[p.status]}] v{p.baseCanvasRev} · {p.summary.slice(0, 36)}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      <details className="agent-details">
        <summary>已注册受控工具（{tools.length}）</summary>
        <ul className="agent-history-list">
          {tools.map((t) => (
            <li key={t.toolId}>
              <code>{t.toolId}@{t.version}</code> · {t.title}（{t.risk} / {t.allowedRoles.join(',')}）
            </li>
          ))}
        </ul>
      </details>

      <details className="agent-details">
        <summary>脱敏调用审计（{auditDenied ? '权限受限' : auditLogs.length}）</summary>
        {auditDenied ? (
          <p className="form-status">当前角色无权查看内部操作审计日志。</p>
        ) : auditLogs.length === 0 ? (
          <p className="form-status">暂无审计记录。</p>
        ) : (
          <ul className="agent-history-list">
            {auditLogs.slice(0, 10).map((log) => (
              <li key={log.id}>
                <strong>{log.eventKind}</strong> [{log.outcome}] · {log.toolId ?? '-'}{log.toolVersion ? `@${log.toolVersion}` : ''} · {log.actorRole}
                {log.errorSummary ? `（${log.errorSummary}）` : ''}
              </li>
            ))}
          </ul>
        )}
      </details>
    </div>
  );
}
