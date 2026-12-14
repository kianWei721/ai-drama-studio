import { useEffect, useRef, useState } from 'react';
import { RUN_STATUSES } from '@ai-drama-studio/contracts';
import type { ProductionRunView, RunDiagnostics, RunStatus, TaskStatus } from '@ai-drama-studio/contracts';
import { getRunDiagnostics, listProductionRuns } from './api-client.ts';
import { canRunNode, isRunInFlight, isWorkspaceReadOnly, useStudioStore } from './studio-store.ts';

const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  pending: '排队中',
  planning: '规划中',
  running: '运行中',
  paused: '已暂停',
  succeeded: '已成功',
  partially_failed: '部分失败',
  failed: '失败',
  cancelled: '已取消',
};

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  submitted: '已提交',
  running: '运行中',
  retrying: '重试中',
  succeeded: '已成功',
  failed: '失败',
  canceled: '已取消',
  skipped: '已跳过',
};

const LEDGER_LABELS: Record<string, string> = {
  reserve: '冻结',
  settle: '结算',
  refund: '退款',
  grant: '赠送',
  expire: '过期',
};

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms} ms`;
  return `${(ms / 1_000).toFixed(1)} s`;
}

export function TaskPanel({ onClose }: { onClose: () => void }) {
  const productionId = useStudioStore((state) => state.productionId);
  const canvasId = useStudioStore((state) => state.canvasId);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const nodes = useStudioStore((state) => state.nodes);
  const activeRun = useStudioStore((state) => state.activeRun);
  const busy = useStudioStore((state) => state.busy);
  const selectShot = useStudioStore((state) => state.selectShot);
  const setView = useStudioStore((state) => state.setView);
  const requestEstimate = useStudioStore((state) => state.requestEstimate);
  const resumeRunTracking = useStudioStore((state) => state.resumeRunTracking);
  const toast = useStudioStore((state) => state.showToast);

  const [statusFilter, setStatusFilter] = useState<RunStatus | ''>('');
  const [runs, setRuns] = useState<ProductionRunView[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [diagnostics, setDiagnostics] = useState<RunDiagnostics | null>(null);
  const [diagLoadingId, setDiagLoadingId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const diagSeqRef = useRef(0);
  const currentProductionRef = useRef<string | null>(productionId);
  currentProductionRef.current = productionId;

  const readOnly = isWorkspaceReadOnly(connection, role);
  const running = isRunInFlight(activeRun);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      diagSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    diagSeqRef.current += 1;
    setDiagnostics(null);
    setDiagLoadingId(null);
    setErrorText(null);
    if (!productionId || connection !== 'online') {
      setRuns([]);
      setLoading(false);
    }
  }, [productionId, connection]);

  useEffect(() => {
    if (!productionId || connection !== 'online') return;
    let live = true;
    setLoading(true);
    setErrorText(null);
    void listProductionRuns(productionId, {
      ...(statusFilter ? { status: statusFilter } : {}),
      limit: 20,
    })
      .then((res) => {
        if (live && res.productionId === currentProductionRef.current) setRuns(res.runs);
      })
      .catch((error: unknown) => {
        if (live) setErrorText(error instanceof Error ? error.message : '任务列表加载失败');
      })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [productionId, connection, statusFilter, refreshTick]);

  async function openDiagnostics(runId: string) {
    const seq = ++diagSeqRef.current;
    const expectedProductionId = productionId;
    setDiagLoadingId(runId);
    setErrorText(null);
    try {
      const res = await getRunDiagnostics(runId);
      if (!mountedRef.current || seq !== diagSeqRef.current || res.productionId !== currentProductionRef.current || res.productionId !== expectedProductionId) {
        return;
      }
      setDiagnostics(res);
    } catch (error) {
      if (!mountedRef.current || seq !== diagSeqRef.current) return;
      setErrorText(error instanceof Error ? error.message : '诊断信息加载失败');
    } finally {
      if (mountedRef.current && seq === diagSeqRef.current) {
        setDiagLoadingId(null);
      }
    }
  }

  function closeDiagnostics() {
    diagSeqRef.current += 1;
    setDiagnostics(null);
    setDiagLoadingId(null);
  }

  async function copyDiagnostics() {
    if (!diagnostics) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
      toast('已复制脱敏诊断 JSON（不含凭据、原始正文与内部成本）', 'success');
    } catch {
      toast('剪贴板复制失败，请手动选中复制', 'error');
    }
  }

  function getRetryableNodeIds(item: ProductionRunView): string[] {
    if (canvasId && item.canvasId !== canvasId) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const task of item.tasks) {
      if (task.retryMode !== 'new_generation' || seen.has(task.nodeId)) continue;
      if (canRunNode(nodes.find((node) => node.id === task.nodeId))) {
        seen.add(task.nodeId);
        ids.push(task.nodeId);
      }
    }
    return ids;
  }

  function retryAsNewGeneration(item: ProductionRunView) {
    const runnableIds = getRetryableNodeIds(item);
    if (!runnableIds.length) {
      toast('没有可重新生成的未锁定节点', 'error');
      return;
    }
    onClose();
    void requestEstimate(runnableIds, `重新生成失败/未完成节点（原批次 ${item.runId.slice(-6)}）`);
  }

  function resumeExisting(item: ProductionRunView) {
    resumeRunTracking(item.runId, item.tasks.map((task) => task.nodeId), item.status);
    onClose();
  }

  return (
    <div className="account-overlay" onClick={onClose}>
      <section role="dialog" aria-modal="true" aria-label="任务视图与脱敏诊断"
        className="account-panel task-panel" onClick={(event) => event.stopPropagation()}>
        <button className="ghost close-panel" type="button" onClick={onClose}>关闭</button>
        <h2>任务视图与脱敏诊断</h2>
        <div className="task-toolbar">
          <label>按状态筛选
            <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as RunStatus | '')}>
              <option value="">全部状态</option>
              {RUN_STATUSES.map((status) => (
                <option key={status} value={status}>{RUN_STATUS_LABELS[status]}</option>
              ))}
            </select>
          </label>
          <button className="ghost" type="button" disabled={loading} onClick={() => setRefreshTick((v) => v + 1)}>
            {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
        {errorText && <p className="form-status error-text">{errorText}</p>}

        {diagnostics && (
          <section className="diag-box" aria-label="脱敏诊断样本">
            <div className="task-card-head">
              <strong>诊断样本 · {diagnostics.runId.slice(-8)}（已脱敏）</strong>
              <div className="task-card-actions">
                <button className="ghost" type="button" onClick={() => void copyDiagnostics()}>复制 JSON</button>
                <button className="ghost" type="button" onClick={closeDiagnostics}>收起</button>
              </div>
            </div>
            <p className="form-status">
              状态：{RUN_STATUS_LABELS[diagnostics.status]} · 总耗时 {formatDuration(diagnostics.durationMs)} ·
              冻结 {diagnostics.billingSummary.reservedPoints} 点 · 结算 {diagnostics.billingSummary.settledPoints} 点 ·
              退还 {diagnostics.billingSummary.refundedPoints} 点（已剔除凭据、原始正文与内部成本）
            </p>
            <ul className="diag-task-list">
              {diagnostics.tasks.map((task) => (
                <li key={task.taskId}>
                  <div>
                    <strong>{task.nodeTitle}</strong>（{TASK_STATUS_LABELS[task.status]} · 耗时 {formatDuration(task.durationMs)} ·
                    尝试 {task.attempts} 次 / 重试 {task.retryCount} 次 · 提示词 {task.promptLength} 字 / 参考图 {task.referenceCount} 张）
                  </div>
                  {task.artifact && (
                    <small>产物 rev {task.artifact.rev ?? '-'} · {task.artifact.mediaKind} · {task.artifact.blobDigest.slice(0, 12)}…</small>
                  )}
                  {task.errorSummary && <small className="error-text">失败原因：{task.errorSummary}</small>}
                  {task.ledger.length > 0 && (
                    <small>
                      账本：{task.ledger.map((entry) =>
                        `${LEDGER_LABELS[entry.kind] ?? entry.kind} ${entry.kind === 'settle' ? entry.settledPoints : entry.points} 点`).join(' / ')}
                    </small>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {!loading && runs.length === 0 ? (
          <p className="form-status">当前筛选条件下暂无运行记录。</p>
        ) : (
          <div className="task-run-list">
            {runs.map((item) => {
              const retryableCount = getRetryableNodeIds(item).length;
              return (
                <article key={item.runId} className="task-card">
                  <div className="task-card-head">
                    <div>
                      <strong>批次 {item.runId.slice(-8)}</strong>
                      <span className="badge">{RUN_STATUS_LABELS[item.status]}</span>
                      <small>耗时 {formatDuration(item.durationMs)} · {new Date(item.createdAt).toLocaleString()}</small>
                    </div>
                    <div className="task-card-actions">
                      <button className="ghost" type="button" disabled={diagLoadingId === item.runId}
                        onClick={() => void openDiagnostics(item.runId)}>
                        {diagLoadingId === item.runId ? '加载中…' : '查看诊断'}
                      </button>
                      {item.retryMode === 'resume_existing' && (
                        <button className="primary" type="button" onClick={() => resumeExisting(item)}>
                          恢复旧请求监听（不重复扣费）
                        </button>
                      )}
                      {item.retryMode === 'new_generation' && (
                        <button className="ghost" type="button"
                          disabled={busy || running || readOnly || retryableCount === 0}
                          title="原请求已终态，重试将重新报价并以新防重令牌发起新生成"
                          onClick={() => retryAsNewGeneration(item)}>
                          重新报价并新生成（{retryableCount} 项）
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="form-status">
                    共 {item.summary.total} 项：成功 {item.summary.succeeded} · 失败 {item.summary.failed} ·
                    取消 {item.summary.canceled} · 跳过 {item.summary.skipped} · 排队/运行 {item.summary.queued + item.summary.running}
                    {item.retryMode === 'resume_existing'
                      ? ' · 重试模式：恢复旧请求'
                      : item.retryMode === 'new_generation'
                        ? ' · 重试模式：需新报价发起新生成'
                        : ''}
                  </p>
                  {item.affectedShots.length > 0 && (
                    <div className="affected-shots">
                      <span>受影响镜头：</span>
                      {item.affectedShots.map((affected) => (
                        <button key={affected.shotId} className="ghost" type="button" onClick={() => {
                          selectShot(affected.shotId);
                          setView('story');
                          onClose();
                        }}>
                          #{affected.position + 1} {affected.title}
                        </button>
                      ))}
                    </div>
                  )}
                  <ul className="diag-task-list">
                    {item.tasks.map((task) => (
                      <li key={task.taskId}>
                        <span>
                          {task.shotTitle ? `[${task.shotTitle}] ` : ''}{task.nodeTitle} · {TASK_STATUS_LABELS[task.status]}
                          {task.engineId ? ` · ${task.engineId}` : ''} · {formatDuration(task.durationMs)}
                        </span>
                        {task.errorSummary && <small className="error-text">失败原因：{task.errorSummary}</small>}
                      </li>
                    ))}
                  </ul>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
