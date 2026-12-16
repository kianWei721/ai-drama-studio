import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ArtifactReviewDecision, ArtifactReviewDisplayStatus, ArtifactReviewView,
  CurrencyPointsBucket, EpisodeMetricView, ModelComparisonRow,
  ProductionArtifactReviewsResponse, ReworkReason, ShotMetricView,
} from '@ai-drama-studio/contracts';
import {
  ApiError, blobUrl, getProductionEpisodeMetrics, getProductionModelComparison,
  getProductionShotMetrics, listProductionArtifactReviews, submitProductionArtifactReview,
} from './api-client.ts';
import { useStudioStore } from './studio-store.ts';

type MetricsTab = 'reviews' | 'accounting' | 'models';

const DISPLAY_STATUS_LABEL: Record<ArtifactReviewDisplayStatus, string> = {
  unreviewed: '未审',
  candidate: '候选',
  adopted: '已采用',
  discarded: '已废弃',
  rework: '需返工',
};

const REWORK_REASON_LABEL: Record<ReworkReason, string> = {
  model_defect: '模型效果缺陷',
  requirement_change: '需求变更',
  manual_choice: '人工创意改选',
  technical_failure: '技术失败',
};

const TASK_KIND_LABEL: Record<string, string> = {
  keyframe_image: '关键帧图片',
  motion_video: '动效视频',
  voice_audio: '配音音频',
  script_split: '分镜文本',
  script_analysis: '剧本分析',
  autonomous_visual: '自由视觉节点',
  autonomous_prose: '自由文本节点',
  autonomous_sound: '自由音频节点',
};

const DIFFICULTY_LABEL: Record<string, string> = {
  ref_0_1: '0–1 张参考图',
  ref_2_4: '2–4 张参考图',
  ref_5_plus: '5+ 张参考图',
  short_script: '短剧本',
  long_script: '长剧本',
};

function shortId(id: string | null): string {
  if (!id) return '—';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function formatSeconds(ms: number): string {
  return `${(ms / 1_000).toFixed(1)}s`;
}

function formatRate(rate: number | null): string {
  if (rate === null) return '不可计算';
  return `${(rate * 100).toFixed(1)}%`;
}

function formatDecimal(val: number | null, suffix = ''): string {
  if (val === null) return '不可计算';
  return `${val.toFixed(2)}${suffix}`;
}

function CurrencyPointsCells({ buckets }: { buckets: readonly CurrencyPointsBucket[] }) {
  if (!buckets.length) return <span className="muted">无账务记录</span>;
  return (
    <div className="metrics-currency-list">
      {buckets.map((b) => (
        <div key={b.currency} className="metrics-currency-row">
          <strong>{b.currency}</strong>
          <span>实付 {b.actualSettledPoints} 点</span>
          <span>在途估算 {b.estimatedPoints} 点</span>
          <span>已退 {b.refundedPoints} 点</span>
          {b.unknownPoints > 0 && <span className="metrics-warn-tag">未知待对账 {b.unknownPoints} 点</span>}
          <span>每秒点数：{formatDecimal(b.pointsPerSecond, ' 点/秒')}</span>
        </div>
      ))}
    </div>
  );
}

function ArtifactReviewCard({
  productionId,
  item,
  canReview,
  submitting,
  onSubmit,
}: {
  productionId: string;
  item: ArtifactReviewView;
  canReview: boolean;
  submitting: boolean;
  onSubmit: (
    artifactId: string,
    decision: ArtifactReviewDecision,
    reworkReason: ReworkReason | null,
    reworkNote: string,
  ) => Promise<void>;
}) {
  const [decision, setDecision] = useState<ArtifactReviewDecision>(
    item.currentReview?.decision ?? 'candidate',
  );
  const [reworkReason, setReworkReason] = useState<ReworkReason>(
    item.currentReview?.reworkReason ?? 'model_defect',
  );
  const [reworkNote, setReworkNote] = useState<string>(item.currentReview?.reworkNote ?? '');

  useEffect(() => {
    setDecision(item.currentReview?.decision ?? 'candidate');
    setReworkReason(item.currentReview?.reworkReason ?? 'model_defect');
    setReworkNote(item.currentReview?.reworkNote ?? '');
  }, [item.artifactId, item.currentReview?.id]);

  return (
    <article className="metrics-artifact-card">
      <div className="metrics-artifact-head">
        <div>
          <strong>
            {item.shotTitle ? `镜 #${(item.shotPosition ?? 0) + 1} · ${item.shotTitle}` : (item.nodeTitle ?? '画布产物')}
          </strong>
          <span className="metrics-meta">
            版本 rev {item.rev ?? '—'} · {shortId(item.artifactId)} · {item.mediaKind}
            {item.engineId ? ` · ${item.engineId}` : ''}
          </span>
        </div>
        <div className="metrics-badges">
          {item.isShotPrimary && <span className="metrics-badge metrics-badge-primary">镜头主产物</span>}
          <span className={`metrics-badge metrics-status-${item.displayStatus}`}>
            {DISPLAY_STATUS_LABEL[item.displayStatus]}
          </span>
        </div>
      </div>

      <div className="metrics-artifact-body">
        {item.mediaKind === 'image' ? (
          <img
            className="metrics-thumb"
            src={blobUrl(item.blobDigest, productionId, 'thumbnail')}
            alt={item.nodeTitle ?? item.artifactId}
            loading="lazy"
          />
        ) : (
          <div className="metrics-thumb metrics-thumb-placeholder">{item.mediaKind.toUpperCase()}</div>
        )}
        <div className="metrics-lineage">
          <div>任务类型：{item.taskKind ? (TASK_KIND_LABEL[item.taskKind] ?? item.taskKind) : '—'}</div>
          <div>难度档：{item.difficultyTier ? (DIFFICULTY_LABEL[item.difficultyTier] ?? item.difficultyTier) : '—'}</div>
          <div>前驱版本：{shortId(item.parentArtifactId)}</div>
          <div>
            后续版本：
            {item.successorArtifactIds.length
              ? item.successorArtifactIds.map((id) => shortId(id)).join(', ')
              : '无'}
          </div>
          {item.currentReview && (
            <div className="metrics-current-review">
              当前结论：{DISPLAY_STATUS_LABEL[item.currentReview.decision]}
              {item.currentReview.reworkReason ? `（${REWORK_REASON_LABEL[item.currentReview.reworkReason]}）` : ''}
              {item.currentReview.reworkNote ? ` · ${item.currentReview.reworkNote}` : ''}
              {item.currentReview.reviewedBy ? ` · 评审人 ${item.currentReview.reviewedBy}` : ''}
            </div>
          )}
        </div>
      </div>

      {canReview && (
        <form
          className="metrics-review-form"
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmit(
              item.artifactId,
              decision,
              decision === 'rework' ? reworkReason : null,
              reworkNote,
            );
          }}
        >
          <select
            aria-label="评审结论"
            value={decision}
            onChange={(e) => setDecision(e.target.value as ArtifactReviewDecision)}
            disabled={submitting}
          >
            <option value="candidate">候选</option>
            <option value="adopted">采用</option>
            <option value="discarded">废弃</option>
            <option value="rework">返工</option>
          </select>
          {decision === 'rework' && (
            <select
              aria-label="返工原因"
              value={reworkReason}
              onChange={(e) => setReworkReason(e.target.value as ReworkReason)}
              disabled={submitting}
            >
              <option value="model_defect">模型效果缺陷</option>
              <option value="requirement_change">需求变更</option>
              <option value="manual_choice">人工创意改选</option>
              <option value="technical_failure">技术失败</option>
            </select>
          )}
          <input
            type="text"
            maxLength={500}
            placeholder="评审说明（可选）"
            value={reworkNote}
            onChange={(e) => setReworkNote(e.target.value)}
            disabled={submitting}
          />
          <button type="submit" disabled={submitting}>保存评审</button>
        </form>
      )}

      {item.history.length > 0 && (
        <details className="metrics-history">
          <summary>评审历史（{item.history.length} 条）</summary>
          <ul>
            {item.history.map((h) => (
              <li key={h.id}>
                <span>{h.isCurrent ? '[当前] ' : ''}{DISPLAY_STATUS_LABEL[h.decision]}</span>
                {h.reworkReason && <span> · {REWORK_REASON_LABEL[h.reworkReason]}</span>}
                {h.supersededByArtifactId && <span> · 替代版本 {shortId(h.supersededByArtifactId)}</span>}
                {h.reworkNote && <span> · {h.reworkNote}</span>}
                <span> · {new Date(h.reviewedAt).toLocaleString()}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}

export function MetricsStudio() {
  const connection = useStudioStore((s) => s.connection);
  const productionId = useStudioStore((s) => s.productionId);
  const productionTitle = useStudioStore((s) => s.productionTitle);
  const showToast = useStudioStore((s) => s.showToast);

  const [tab, setTab] = useState<MetricsTab>('reviews');
  const [filter, setFilter] = useState<'all' | ArtifactReviewDisplayStatus>('all');
  const [loading, setLoading] = useState(false);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewsData, setReviewsData] = useState<ProductionArtifactReviewsResponse | null>(null);
  const [shots, setShots] = useState<ShotMetricView[]>([]);
  const [episodes, setEpisodes] = useState<EpisodeMetricView[]>([]);
  const [modelRows, setModelRows] = useState<ModelComparisonRow[]>([]);
  const requestSeqRef = useRef(0);

  const loadAll = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    if (connection !== 'online' || !productionId) {
      setReviewsData(null);
      setShots([]);
      setEpisodes([]);
      setModelRows([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [revRes, shotRes, epRes, modelRes] = await Promise.all([
        listProductionArtifactReviews(productionId),
        getProductionShotMetrics(productionId),
        getProductionEpisodeMetrics(productionId),
        getProductionModelComparison(productionId),
      ]);
      if (seq !== requestSeqRef.current) return;
      setReviewsData(revRes);
      setShots(shotRes.shots);
      setEpisodes(epRes.episodes);
      setModelRows(modelRes.groups);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(err instanceof ApiError ? err.message : '加载生产复盘数据失败');
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, [connection, productionId]);

  useEffect(() => {
    // 切换作品或连接态时立即清空旧作品数据，防止失败或慢请求导致跨作品串台。
    setReviewsData(null);
    setShots([]);
    setEpisodes([]);
    setModelRows([]);
    setError(null);
    void loadAll();
  }, [loadAll]);

  async function handleReviewSubmit(
    artifactId: string,
    decision: ArtifactReviewDecision,
    reworkReason: ReworkReason | null,
    reworkNote: string,
  ) {
    if (!productionId) return;
    setSubmittingId(artifactId);
    setError(null);
    try {
      await submitProductionArtifactReview(productionId, artifactId, {
        decision,
        reworkReason,
        reworkNote,
      });
      showToast('已保存产物版本评审结论', 'success');
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '保存评审结论失败');
    } finally {
      setSubmittingId(null);
    }
  }

  if (connection !== 'online' || !productionId) {
    return (
      <section className="metrics-studio">
        <header className="metrics-header">
          <div>
            <h1>生产复盘与版本评审</h1>
            <p className="muted">连接后端并打开作品后可查看版本返工链、单镜/单集点数核算与模型描述统计。</p>
          </div>
        </header>
      </section>
    );
  }

  const filteredArtifacts = (reviewsData?.artifacts ?? []).filter(
    (item) => filter === 'all' || item.displayStatus === filter,
  );

  return (
    <section className="metrics-studio">
      <header className="metrics-header">
        <div>
          <h1>生产复盘 · {productionTitle || shortId(productionId)}</h1>
          <p className="muted">产物版本评审、返工链溯源、单镜/单集点数核算与同任务模型描述统计。</p>
        </div>
        <div className="metrics-header-actions">
          <button type="button" onClick={() => void loadAll()} disabled={loading}>
            {loading ? '刷新中…' : '刷新数据'}
          </button>
        </div>
      </header>

      <div className="metrics-tabs" role="tablist" aria-label="生产复盘视图">
        <button type="button" role="tab" aria-selected={tab === 'reviews'} onClick={() => setTab('reviews')}>
          版本评审与返工链 ({reviewsData?.summary.total ?? 0})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'accounting'} onClick={() => setTab('accounting')}>
          单镜与单集点数核算 ({shots.length} 镜)
        </button>
        <button type="button" role="tab" aria-selected={tab === 'models'} onClick={() => setTab('models')}>
          模型描述统计 ({modelRows.length} 组)
        </button>
      </div>

      {error && <div className="error-banner" role="alert"><span>{error}</span></div>}

      {tab === 'reviews' && (
        <div className="metrics-section">
          <div className="metrics-filter-bar">
            {(['all', 'unreviewed', 'candidate', 'adopted', 'discarded', 'rework'] as const).map((key) => {
              const count = key === 'all'
                ? (reviewsData?.summary.total ?? 0)
                : (reviewsData?.summary[key] ?? 0);
              const label = key === 'all' ? '全部' : DISPLAY_STATUS_LABEL[key];
              return (
                <button
                  key={key}
                  type="button"
                  className={filter === key ? 'metrics-pill active' : 'metrics-pill'}
                  onClick={() => setFilter(key)}
                >
                  {label} ({count})
                </button>
              );
            })}
          </div>
          {filteredArtifacts.length === 0 ? (
            <p className="muted">当前筛选下暂无产物版本记录。</p>
          ) : (
            <div className="metrics-artifact-grid">
              {filteredArtifacts.map((item) => (
                <ArtifactReviewCard
                  key={item.artifactId}
                  productionId={productionId}
                  item={item}
                  canReview={connection === 'online'}
                  submitting={submittingId === item.artifactId}
                  onSubmit={handleReviewSubmit}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'accounting' && (
        <div className="metrics-section">
          <p className="metrics-notice">
            公开页面仅展示整数点数与币种；估算、实付结算、已退款与未知待对账分列展示，有效时长为 0 时每秒点数显示「不可计算」。
          </p>

          <h2>单集汇总</h2>
          <table className="metrics-table">
            <thead>
              <tr>
                <th>剧集</th>
                <th>镜头数 / 已采用 / 匹配主产物</th>
                <th>计划时长 / 有效时长</th>
                <th>产物评审分布</th>
                <th>分币种点数核算</th>
              </tr>
            </thead>
            <tbody>
              {episodes.map((ep) => (
                <tr key={ep.episodeId}>
                  <td>#{ep.position + 1} {ep.title}</td>
                  <td>{ep.shotCount} / {ep.adoptedShotCount} / {ep.primaryMatchedShotCount}</td>
                  <td>{formatSeconds(ep.plannedDurationMs)} / {ep.hasValidDuration ? formatSeconds(ep.effectiveDurationMs) : '0.0s（无有效输出）'}</td>
                  <td>
                    总 {ep.artifactCounts.total} · 采 {ep.artifactCounts.adopted} · 返 {ep.artifactCounts.rework} · 未审 {ep.artifactCounts.unreviewed}
                  </td>
                  <td><CurrencyPointsCells buckets={ep.byCurrency} /></td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>单镜明细</h2>
          <table className="metrics-table">
            <thead>
              <tr>
                <th>镜头</th>
                <th>计划 / 有效时长</th>
                <th>主产物与采用一致性</th>
                <th>任务执行</th>
                <th>产物版本</th>
                <th>分币种点数核算</th>
              </tr>
            </thead>
            <tbody>
              {shots.map((shot) => (
                <tr key={shot.shotId}>
                  <td>#{shot.position + 1} {shot.title}</td>
                  <td>{formatSeconds(shot.plannedDurationMs)} / {shot.hasValidDuration ? formatSeconds(shot.effectiveDurationMs) : '0.0s'}</td>
                  <td>
                    {shot.adoptedMatchesPrimary === null
                      ? '未指定'
                      : shot.adoptedMatchesPrimary
                        ? '已采用与主产物一致'
                        : '存在差异（请核对）'}
                  </td>
                  <td>
                    总 {shot.taskCounts.total}（成 {shot.taskCounts.succeeded} / 败 {shot.taskCounts.failed} / 取消 {shot.taskCounts.canceled}）
                  </td>
                  <td>
                    总 {shot.artifactCounts.total}（采 {shot.artifactCounts.adopted} / 返 {shot.artifactCounts.rework} / 未审 {shot.artifactCounts.unreviewed}）
                  </td>
                  <td><CurrencyPointsCells buckets={shot.byCurrency} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'models' && (
        <div className="metrics-section">
          <p className="metrics-notice">
            <strong>仅作描述统计，不作优劣排名：</strong>
            按引擎 × 任务类型 × 难度档 × 币种分组并按产物版本去重；未审版本单独展示，技术失败不计入采用率分母；分母为 0 时显示「不可计算」。
          </p>
          {modelRows.length === 0 ? (
            <p className="muted">当前作品暂无已归属引擎的任务或产物样本。</p>
          ) : (
            <table className="metrics-table">
              <thead>
                <tr>
                  <th>引擎</th>
                  <th>任务类型</th>
                  <th>难度档</th>
                  <th>币种</th>
                  <th>样本任务 / 产出版本</th>
                  <th>任务失败 / 技术失败返工</th>
                  <th>未审 / 候选 / 已决（采/废/非技术返）</th>
                  <th>审核覆盖率</th>
                  <th>采用率</th>
                  <th>实付点数 / 均单版本</th>
                </tr>
              </thead>
              <tbody>
                {modelRows.map((row) => (
                  <tr key={`${row.engineId}-${row.taskKind}-${row.difficultyTier}-${row.currency}`}>
                    <td><code>{row.engineId}</code></td>
                    <td>{TASK_KIND_LABEL[row.taskKind] ?? row.taskKind}</td>
                    <td>{DIFFICULTY_LABEL[row.difficultyTier] ?? row.difficultyTier}</td>
                    <td>{row.currency}</td>
                    <td>{row.sampleTasks} / {row.succeededArtifacts}</td>
                    <td>{row.taskFailedCount} / {row.artifactTechFailureCount}</td>
                    <td>
                      {row.unreviewedCount} / {row.candidateCount} / {row.decidedCount} ({row.adoptedCount}/{row.discardedCount}/{row.reworkCount - row.artifactTechFailureCount})
                    </td>
                    <td>{formatRate(row.reviewCoverageRate)}</td>
                    <td>{formatRate(row.adoptionRate)}</td>
                    <td>{row.totalSettledPoints} 点 / {formatDecimal(row.avgPointsPerSucceededArtifact, ' 点')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
