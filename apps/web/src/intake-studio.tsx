import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AspectRatio, CandidateListItem, CompareCandidatesResponse, EvidenceStatus,
  PublicScriptAnalysisRecord, ReviewDecisionKind, ReviewDecisionOverride,
  ReviewTargetKind, RubricDimension, RubricRating, StructureItemKey, VerifiedCitation,
} from '@ai-drama-studio/contracts';
import {
  addCandidateRevision, analyzeCandidate, compareCandidates, createCandidate,
  getCandidateDetail, listCandidateAnalyses, listCandidates, promoteCandidate,
  submitCandidateDecision,
} from './api-client.ts';
import type { CandidateDetailResponse, PromoteCandidateResponse } from './api-client.ts';
import { isWorkspaceReadOnly, useStudioStore } from './studio-store.ts';

const STRUCTURE_LABELS: Record<StructureItemKey, string> = {
  opening: '开篇',
  goal: '人物目标',
  conflict: '核心冲突',
  turning_point: '关键转折',
  production_challenges: '制作难点',
};

const RUBRIC_LABELS: Record<RubricDimension, string> = {
  opening_conflict: '开篇冲突',
  character_goal: '人物目标',
  complex_shots: '复杂镜头',
  budget_risk: '预算风险',
};

const EVIDENCE_LABELS: Record<EvidenceStatus, string> = {
  supported: '有直接依据',
  uncertain: '存疑',
  missing_evidence: '缺证',
};

const RATING_LABELS: Record<RubricRating, string> = {
  clear: '明确',
  uncertain: '存疑',
  missing_evidence: '缺证',
};

const DECISION_LABELS: Record<ReviewDecisionKind, string> = {
  accept: '已接受',
  edit: '人工已改',
  reject: '已驳回',
};

const ANALYSIS_STATUS_LABELS: Record<PublicScriptAnalysisRecord['status'], string> = {
  succeeded: '通过',
  failed: '调用失败',
  rejected_schema: '结构拦截',
  rejected_citation: '引文拦截',
};

function formatToken(value: number | null): string {
  return value === null ? '未知' : String(value);
}

function renderHighlightedScript(
  content: string,
  highlight: { sourceRev: number; startOffset: number; endOffset: number } | null,
  viewingRev: number,
) {
  if (!highlight || highlight.sourceRev !== viewingRev) {
    return <pre className="intake-script-pre">{content}</pre>;
  }
  const start = Math.max(0, Math.min(content.length, highlight.startOffset));
  const end = Math.max(start, Math.min(content.length, highlight.endOffset));
  return (
    <pre className="intake-script-pre">
      {content.slice(0, start)}
      <mark className="intake-cite-mark" data-testid="intake-highlight">{content.slice(start, end)}</mark>
      {content.slice(end)}
    </pre>
  );
}

export function IntakeStudio() {
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const switchProduction = useStudioStore((state) => state.switchProduction);
  const setView = useStudioStore((state) => state.setView);
  const toast = useStudioStore((state) => state.showToast);

  const canAuthor = !isWorkspaceReadOnly(connection, role);
  const canReview = connection === 'online' && (role === 'owner' || role === 'editor' || role === 'reviewer');

  const [candidates, setCandidates] = useState<CandidateListItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CandidateDetailResponse | null>(null);
  const [analyses, setAnalyses] = useState<PublicScriptAnalysisRecord[]>([]);
  const [showAnalyses, setShowAnalyses] = useState(false);

  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compareData, setCompareData] = useState<CompareCandidatesResponse | null>(null);

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newDuration, setNewDuration] = useState(60);
  const [newAspect, setNewAspect] = useState<AspectRatio>('16:9');

  const [editingScript, setEditingScript] = useState(false);
  const [draftContent, setDraftContent] = useState('');
  const [highlight, setHighlight] = useState<{ sourceRev: number; startOffset: number; endOffset: number } | null>(null);

  const [reviewModal, setReviewModal] = useState<{
    targetKind: ReviewTargetKind;
    targetKey: string;
    label: string;
    decision: ReviewDecisionKind;
    summary?: string;
    name?: string;
    aliasesText?: string;
    description?: string;
    rating?: RubricRating;
    rationale?: string;
    mergedFromKeys?: string[];
  } | null>(null);
  const [reviewReason, setReviewReason] = useState('');

  const [manualEntityKind, setManualEntityKind] = useState<'character' | 'place' | null>(null);
  const [manualName, setManualName] = useState('');
  const [manualDesc, setManualDesc] = useState('');

  const [promoteDuration, setPromoteDuration] = useState(60);
  const [importAssetsOnPromote, setImportAssetsOnPromote] = useState(true);
  const [lastPromotion, setLastPromotion] = useState<PromoteCandidateResponse | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSeqRef.current += 1;
      detailSeqRef.current += 1;
    };
  }, []);

  const refreshList = useCallback(async (preferredId?: string | null) => {
    if (connection !== 'online') return;
    const seq = ++listSeqRef.current;
    try {
      const items = await listCandidates();
      if (!mountedRef.current || seq !== listSeqRef.current) return;
      setCandidates(items);
      setSelectedId((prev) => {
        if (preferredId && items.some((i) => i.id === preferredId)) return preferredId;
        if (prev && items.some((i) => i.id === prev)) return prev;
        return items[0]?.id ?? null;
      });
    } catch (error) {
      if (!mountedRef.current || seq !== listSeqRef.current) return;
      setErrorText(error instanceof Error ? error.message : '候选剧本列表加载失败');
    }
  }, [connection]);

  const loadDetail = useCallback(async (candidateId: string, rev?: number) => {
    if (connection !== 'online') return;
    const seq = ++detailSeqRef.current;
    setErrorText(null);
    try {
      const res = await getCandidateDetail(candidateId, rev);
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      setDetail(res);
      setDraftContent(res.revision.content);
      setPromoteDuration(res.revision.targetDurationSeconds);
    } catch (error) {
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      setErrorText(error instanceof Error ? error.message : '候选详情加载失败');
    }
  }, [connection]);

  useEffect(() => {
    if (connection !== 'online') {
      setCandidates([]);
      setSelectedId(null);
      setDetail(null);
      setCompareData(null);
      return;
    }
    void refreshList();
  }, [connection, refreshList]);

  useEffect(() => {
    if (!selectedId || connection !== 'online') {
      setDetail(null);
      return;
    }
    setHighlight(null);
    setEditingScript(false);
    setShowAnalyses(false);
    setLastPromotion(null);
    void loadDetail(selectedId);
  }, [selectedId, connection, loadDetail]);

  async function handleCreateCandidate() {
    if (!canAuthor) return;
    setBusyAction('create');
    setErrorText(null);
    try {
      const created = await createCandidate({
        title: newTitle.trim(),
        content: newContent,
        targetDurationSeconds: newDuration,
        aspectRatio: newAspect,
      });
      setShowCreateForm(false);
      setNewTitle('');
      setNewContent('');
      toast(`已导入候选剧本「${created.candidate.title}」(rev ${created.candidate.rev})`, 'success');
      await refreshList(created.candidate.id);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '导入候选剧本失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveRevision() {
    if (!detail || !canAuthor) return;
    setBusyAction('revision');
    setErrorText(null);
    try {
      const res = await addCandidateRevision(detail.candidate.id, { content: draftContent });
      setEditingScript(false);
      toast(res.created ? `已保存新版本 rev ${res.revision.rev}（旧分析已标记过期）` : '原文无变化，未生成新版本', 'info');
      await Promise.all([refreshList(detail.candidate.id), loadDetail(detail.candidate.id, res.revision.rev)]);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '保存剧本新版本失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAnalyze() {
    if (!detail || !canAuthor) return;
    setBusyAction('analyze');
    setErrorText(null);
    try {
      const res = await analyzeCandidate(detail.candidate.id, { sourceRev: detail.revision.rev });
      if (res.accepted) {
        const down = res.analysis.validationSummary.downgradedClaims;
        toast(
          down > 0
            ? `分析完成（已自动降级 ${down} 条无效/缺证结论待人工核查）`
            : '剧本结构、实体与 4 维选题分析已完成',
          down > 0 ? 'info' : 'success',
        );
      } else {
        toast(`本次分析被拦截（${ANALYSIS_STATUS_LABELS[res.analysis.status]}），未覆盖旧成功结果`, 'error');
      }
      await Promise.all([refreshList(detail.candidate.id), loadDetail(detail.candidate.id, detail.revision.rev)]);
      if (showAnalyses) {
        const hist = await listCandidateAnalyses(detail.candidate.id);
        if (mountedRef.current) setAnalyses(hist.analyses);
      }
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '运行剧本分析失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleOpenAnalyses() {
    if (!detail) return;
    if (showAnalyses) {
      setShowAnalyses(false);
      return;
    }
    setBusyAction('analyses');
    try {
      const res = await listCandidateAnalyses(detail.candidate.id);
      if (mountedRef.current) {
        setAnalyses(res.analyses);
        setShowAnalyses(true);
      }
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '加载模型留痕失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleLocateCitation(cite: VerifiedCitation) {
    if (!detail) return;
    setEditingScript(false);
    if (detail.revision.rev !== cite.sourceRev) {
      await loadDetail(detail.candidate.id, cite.sourceRev);
    }
    setHighlight({
      sourceRev: cite.sourceRev,
      startOffset: cite.startOffset,
      endOffset: cite.endOffset,
    });
  }

  async function handleQuickDecision(
    targetKind: ReviewTargetKind,
    targetKey: string,
    decision: 'accept' | 'reject',
    reason: string,
  ) {
    if (!detail || !canReview) return;
    setBusyAction(`dec:${targetKey}`);
    setErrorText(null);
    try {
      await submitCandidateDecision(detail.candidate.id, {
        targetKind,
        targetKey,
        decision,
        sourceAnalysisId: detail.candidate.activeAnalysisId,
        reason,
      });
      toast(`已记录人工复核：${DECISION_LABELS[decision]}`, 'success');
      await Promise.all([refreshList(detail.candidate.id), loadDetail(detail.candidate.id, detail.revision.rev)]);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '提交复核决策失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSubmitEditModal() {
    if (!detail || !reviewModal || !canReview) return;
    setBusyAction('dec-edit');
    setErrorText(null);
    const overridePayload: ReviewDecisionOverride = {};
    if (reviewModal.targetKind === 'structure_item') {
      if (reviewModal.summary !== undefined) overridePayload.summary = reviewModal.summary;
    } else if (reviewModal.targetKind === 'character') {
      if (reviewModal.name) overridePayload.name = reviewModal.name;
      if (reviewModal.description !== undefined) overridePayload.description = reviewModal.description;
      if (reviewModal.aliasesText !== undefined) {
        overridePayload.aliases = reviewModal.aliasesText.split(/[、,，\n]/u).map((s) => s.trim()).filter(Boolean);
      }
      if (reviewModal.mergedFromKeys?.length) overridePayload.mergedFromKeys = reviewModal.mergedFromKeys;
    } else if (reviewModal.targetKind === 'place') {
      if (reviewModal.name) overridePayload.name = reviewModal.name;
      if (reviewModal.description !== undefined) overridePayload.description = reviewModal.description;
    } else if (reviewModal.targetKind === 'rubric_dimension') {
      if (reviewModal.rating) overridePayload.rating = reviewModal.rating;
      if (reviewModal.rationale !== undefined) overridePayload.rationale = reviewModal.rationale;
    }
    try {
      await submitCandidateDecision(detail.candidate.id, {
        targetKind: reviewModal.targetKind,
        targetKey: reviewModal.targetKey,
        decision: reviewModal.decision,
        sourceAnalysisId: detail.candidate.activeAnalysisId,
        overridePayload: reviewModal.decision === 'edit' ? overridePayload : null,
        reason: reviewReason.trim() || '人工复核调整',
      });
      setReviewModal(null);
      setReviewReason('');
      toast('已保存人工复核决策（重跑分析不会覆盖）', 'success');
      await Promise.all([refreshList(detail.candidate.id), loadDetail(detail.candidate.id, detail.revision.rev)]);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '保存复核决策失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAddManualEntity() {
    if (!detail || !manualEntityKind || !manualName.trim() || !canReview) return;
    setBusyAction('manual-entity');
    setErrorText(null);
    try {
      const targetKey = `manual_${Date.now().toString(36)}`;
      await submitCandidateDecision(detail.candidate.id, {
        targetKind: manualEntityKind,
        targetKey,
        decision: 'accept',
        sourceAnalysisId: null,
        overridePayload: { name: manualName.trim(), description: manualDesc.trim() },
        reason: '人工补录遗漏实体',
      });
      setManualEntityKind(null);
      setManualName('');
      setManualDesc('');
      toast('已补录实体并纳入立项清单', 'success');
      await loadDetail(detail.candidate.id, detail.revision.rev);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '补录实体失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRunCompare() {
    if (compareIds.length < 2) {
      toast('请先勾选至少 2 份候选剧本再对比', 'info');
      return;
    }
    setBusyAction('compare');
    setErrorText(null);
    try {
      const res = await compareCandidates(compareIds);
      if (mountedRef.current) setCompareData(res);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '多本对比加载失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePromote() {
    if (!detail || !canAuthor) return;
    setBusyAction('promote');
    setErrorText(null);
    try {
      const res = await promoteCandidate(detail.candidate.id, {
        sourceRev: detail.revision.rev,
        targetDurationSeconds: promoteDuration,
        aspectRatio: detail.revision.aspectRatio,
        importAssets: importAssetsOnPromote,
      });
      setLastPromotion(res);
      toast(
        res.reused
          ? `该版本 rev ${detail.revision.rev} 已立项，复用原作品「${res.production.title}」`
          : `立项并拆镜完成（共 ${res.promotionMeta?.rawShotCount ?? '-'} 镜，总时长 ${res.promotionMeta?.targetDurationSeconds ?? promoteDuration}s）`,
        'success',
      );
      await Promise.all([refreshList(detail.candidate.id), loadDetail(detail.candidate.id, detail.revision.rev)]);
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '人工立项拆镜失败');
    } finally {
      setBusyAction(null);
    }
  }

  async function openPromotedInStoryStudio(productionId: string) {
    await switchProduction(productionId);
    setView('story');
  }

  if (connection !== 'online') {
    return (
      <section className="intake-shell" aria-label="选题分析工作台">
        <div className="empty-state">
          <strong>选题分析需要连接后端服务</strong>
          <p>当前处于本地演示模式，请启动后端 API 与数据库后刷新页面使用剧本结构分析、引文定位与人工立项。</p>
        </div>
      </section>
    );
  }

  return (
    <section className="intake-shell" aria-label="选题分析工作台">
      <div className="heading-row">
        <div>
          <p className="eyebrow">阶段 ② · 内容分析与选题（F09–F15）</p>
          <h1>剧本分析、多本对比与人工立项</h1>
        </div>
        <div className="intake-top-actions">
          <button className="ghost" type="button" disabled={compareIds.length < 2 || busyAction === 'compare'}
            onClick={() => void handleRunCompare()}>
            对比已选（{compareIds.length}）
          </button>
          <button className="primary" type="button" disabled={!canAuthor}
            title={canAuthor ? undefined : '审片角色无权导入新剧本，仅可提交复核决策'}
            onClick={() => setShowCreateForm((v) => !v)}>
            {showCreateForm ? '收起导入' : '+ 导入候选剧本'}
          </button>
        </div>
      </div>

      {errorText && <p className="form-status error-text" role="alert">{errorText}</p>}

      {showCreateForm && (
        <section className="intake-card" aria-label="导入候选剧本">
          <h2>导入候选剧本</h2>
          <div className="intake-form-grid">
            <label>剧本标题
              <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="如：暴雨夜渡口急件" />
            </label>
            <label>目标时长（秒）
              <input type="number" min={8} max={180} value={newDuration}
                onChange={(e) => setNewDuration(Number(e.target.value) || 60)} />
            </label>
            <label>画幅
              <select value={newAspect} onChange={(e) => setNewAspect(e.target.value as AspectRatio)}>
                <option value="16:9">16:9 横屏</option>
                <option value="9:16">9:16 竖屏</option>
                <option value="1:1">1:1 方形</option>
              </select>
            </label>
          </div>
          <label>剧本原文（保留原分段用于精确引文定位）
            <textarea rows={6} value={newContent} onChange={(e) => setNewContent(e.target.value)}
              placeholder="粘贴 10 字以上的原创或已授权剧本原文…" />
          </label>
          <div className="intake-top-actions">
            <button className="primary" type="button"
              disabled={!canAuthor || busyAction === 'create' || !newTitle.trim() || newContent.trim().length < 10}
              onClick={() => void handleCreateCandidate()}>
              {busyAction === 'create' ? '导入中…' : '确认导入'}
            </button>
          </div>
        </section>
      )}

      {compareData && (
        <section className="intake-card" aria-label="多剧本选题对比表">
          <div className="task-card-head">
            <h2>选题对比（统一 4 维量表 · 不输出爆款概率）</h2>
            <button className="ghost" type="button" onClick={() => setCompareData(null)}>关闭对比</button>
          </div>
          <div className="intake-compare-wrap">
            <table className="intake-compare-table">
              <thead>
                <tr>
                  <th>评估维度</th>
                  {compareData.candidates.map((c) => (
                    <th key={c.candidateId}>
                      <div>{c.title}</div>
                      <small>
                        rev {c.rev} · 人物 {c.characterCount} / 场景 {c.placeCount}
                        {c.dirty ? ' · 旧分析已过期' : ''}
                      </small>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(['opening_conflict', 'character_goal', 'complex_shots', 'budget_risk'] as const).map((dim) => (
                  <tr key={dim}>
                    <th>{RUBRIC_LABELS[dim]}</th>
                    {compareData.candidates.map((c) => {
                      const item = c.rubric.find((r) => r.dimension === dim);
                      return (
                        <td key={c.candidateId}>
                          {item ? (
                            <>
                              <div className="node-badges">
                                <span className={`badge intake-rating-${item.rating}`}>{RATING_LABELS[item.rating]}</span>
                                {item.reviewDecision && <span className="badge">{DECISION_LABELS[item.reviewDecision]}</span>}
                                {item.downgradedFrom && <span className="badge badge-dirty">引文异常已降级</span>}
                              </div>
                              <p>{item.rationale || '暂无说明'}</p>
                              {item.constraints.length > 0 && <small>约束：{item.constraints.join('；')}</small>}
                              {item.uncertainties.length > 0 && <small className="error-text">不确定项：{item.uncertainties.join('；')}</small>}
                              {item.citations.length > 0 && <small>依据：“{item.citations[0]!.quote.slice(0, 36)}”</small>}
                            </>
                          ) : <small>尚未分析</small>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="intake-layout">
        <aside className="intake-sidebar" aria-label="候选剧本列表">
          <h3>候选剧本（{candidates.length}）</h3>
          {candidates.length === 0 ? (
            <p className="form-status">暂无候选剧本，点击右上角导入至少 2 份剧本即可开始分析与对比。</p>
          ) : (
            <ul className="intake-cand-list">
              {candidates.map((c) => {
                const checked = compareIds.includes(c.id);
                return (
                  <li key={c.id} className={selectedId === c.id ? 'intake-cand-active' : ''}>
                    <label className="intake-check-inline">
                      <input type="checkbox" checked={checked} onChange={() => {
                        setCompareIds((prev) => prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]);
                      }} />
                      <button type="button" className="intake-cand-btn" onClick={() => setSelectedId(c.id)}>
                        <strong>{c.title}</strong>
                        <small>
                          rev {c.rev} · {c.status}
                          {c.dirty ? ' · 分析已过期(dirty)' : ''}
                          {c.promotedProductionId ? ' · 已立项' : ''}
                        </small>
                      </button>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <div className="intake-main">
          {!detail ? (
            <div className="empty-state">
              <strong>请选择一份候选剧本</strong>
              <p>选择左侧剧本后可运行结构分析、点击引文高亮定位原文、提交人工复核或立项进入 60 秒拆镜。</p>
            </div>
          ) : (
            <>
              <section className="intake-card">
                <div className="task-card-head">
                  <div>
                    <h2>{detail.candidate.title}</h2>
                    <div className="node-badges">
                      <span className="badge">最新 rev {detail.candidate.rev}</span>
                      <span className="badge">当前查看 rev {detail.revision.rev}</span>
                      {detail.candidate.dirty && <span className="badge badge-dirty">源文已更新，旧分析已过期 (dirty)</span>}
                      {detail.revision.promotedProductionId && <span className="badge badge-pinned">本版本已立项</span>}
                    </div>
                  </div>
                  <div className="intake-top-actions">
                    <select aria-label="切换原文版本" value={detail.revision.rev}
                      onChange={(e) => void loadDetail(detail.candidate.id, Number(e.target.value))}>
                      {detail.revisions.map((r) => (
                        <option key={r.rev} value={r.rev}>
                          rev {r.rev}{r.promotedProductionId ? '（已立项）' : ''}
                        </option>
                      ))}
                    </select>
                    <button className="ghost" type="button" disabled={!canAuthor}
                      onClick={() => { setEditingScript((v) => !v); setDraftContent(detail.revision.content); }}>
                      {editingScript ? '取消改稿' : '编辑原文升版'}
                    </button>
                    <button className="primary" type="button" disabled={!canAuthor || busyAction === 'analyze'}
                      onClick={() => void handleAnalyze()}>
                      {busyAction === 'analyze' ? '分析中…' : '运行结构与选题分析'}
                    </button>
                    <button className="ghost" type="button" onClick={() => void handleOpenAnalyses()}>
                      {showAnalyses ? '收起留痕' : '模型留痕 (F14)'}
                    </button>
                  </div>
                </div>

                {editingScript ? (
                  <div className="intake-edit-box">
                    <textarea rows={7} value={draftContent} onChange={(e) => setDraftContent(e.target.value)} />
                    <div className="intake-top-actions">
                      <button className="primary" type="button" disabled={busyAction === 'revision'}
                        onClick={() => void handleSaveRevision()}>
                        {busyAction === 'revision' ? '保存中…' : '保存为新 rev'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="intake-script-box">
                    {highlight && highlight.sourceRev === detail.revision.rev && (
                      <div className="intake-cite-banner">
                        <span>已定位原文 rev {highlight.sourceRev} 偏移 [{highlight.startOffset}, {highlight.endOffset})</span>
                        <button className="ghost" type="button" onClick={() => setHighlight(null)}>清除高亮</button>
                      </div>
                    )}
                    {renderHighlightedScript(detail.revision.content, highlight, detail.revision.rev)}
                  </div>
                )}
              </section>

              {showAnalyses && (
                <section className="intake-card" aria-label="模型留痕历史">
                  <h3>模型运行留痕（不含内部供应商成本）</h3>
                  {analyses.length === 0 ? <p className="form-status">暂无分析运行记录。</p> : (
                    <ul className="diag-task-list">
                      {analyses.map((an) => (
                        <li key={an.id}>
                          <strong>
                            {an.engineId} · 模板 {an.templateVersion} · rev {an.sourceRev} · {ANALYSIS_STATUS_LABELS[an.status]}
                            {an.id === detail.candidate.activeAnalysisId ? '（当前生效）' : ''}
                          </strong>
                          <small>
                            耗时 {an.latencyMs} ms · Token 输入/输出/总计：{formatToken(an.promptTokens)} / {formatToken(an.completionTokens)} / {formatToken(an.totalTokens)} ·
                            可见费用 {an.points} 点 ({an.currency}) · 引文通过 {an.validationSummary.validCitations}/{an.validationSummary.totalCitations}
                            （降级 {an.validationSummary.downgradedClaims}）
                          </small>
                          {an.errorSummary && <small className="error-text">拦截原因：{an.errorSummary}</small>}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}

              {detail.activeAnalysis && (
                <>
                  <section className="intake-card" aria-label="结构分析与人工复核">
                    <h3>结构分析 5 要素（点击引文精确高亮原文）</h3>
                    <div className="intake-grid-2">
                      {detail.merged.structure.map((item) => (
                        <article key={item.key} className="intake-subcard">
                          <div className="task-card-head">
                            <strong>{STRUCTURE_LABELS[item.key]}</strong>
                            <div className="node-badges">
                              <span className={`badge intake-rating-${item.evidenceStatus === 'supported' ? 'clear' : item.evidenceStatus}`}>
                                {EVIDENCE_LABELS[item.evidenceStatus]}
                              </span>
                              {item.downgradedFrom && <span className="badge badge-dirty">引文无效已降级</span>}
                              {item.reviewDecision && <span className="badge">{DECISION_LABELS[item.reviewDecision]}</span>}
                            </div>
                          </div>
                          <p>{item.summary || item.missingReason || '暂无结论'}</p>
                          {item.originalSummary && <small>原 AI 结论：{item.originalSummary}</small>}
                          {item.reviewReason && <small>复核原因：{item.reviewReason}</small>}
                          {item.citations.length > 0 && (
                            <div className="intake-cites">
                              {item.citations.map((cite, idx) => (
                                <button key={`${cite.startOffset}-${idx}`} type="button" className="ghost intake-cite-btn"
                                  onClick={() => void handleLocateCitation(cite)}>
                                  定位 rev {cite.sourceRev}：“{cite.quote.slice(0, 28)}{cite.quote.length > 28 ? '…' : ''}”
                                </button>
                              ))}
                            </div>
                          )}
                          {canReview && (
                            <div className="intake-review-bar">
                              <button className="ghost" type="button"
                                onClick={() => void handleQuickDecision('structure_item', item.key, 'accept', '人工核对原文确认')}>接受</button>
                              <button className="ghost" type="button" onClick={() => {
                                setReviewReason(item.reviewReason ?? '');
                                setReviewModal({
                                  targetKind: 'structure_item', targetKey: item.key, label: STRUCTURE_LABELS[item.key],
                                  decision: 'edit', summary: item.summary,
                                });
                              }}>修改</button>
                              <button className="ghost" type="button"
                                onClick={() => void handleQuickDecision('structure_item', item.key, 'reject', '与剧本事实不符，人工驳回')}>驳回</button>
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  </section>

                  <section className="intake-card" aria-label="人物与场景提取修正">
                    <div className="task-card-head">
                      <h3>人物与场景清单（立项将自动导入生效项）</h3>
                      {canReview && (
                        <div className="intake-top-actions">
                          <button className="ghost" type="button" onClick={() => setManualEntityKind('character')}>+ 补录人物</button>
                          <button className="ghost" type="button" onClick={() => setManualEntityKind('place')}>+ 补录场景</button>
                        </div>
                      )}
                    </div>
                    {manualEntityKind && (
                      <div className="intake-inline-form">
                        <input value={manualName} onChange={(e) => setManualName(e.target.value)}
                          placeholder={manualEntityKind === 'character' ? '人物名称' : '场景名称'} />
                        <input value={manualDesc} onChange={(e) => setManualDesc(e.target.value)} placeholder="简短描述" />
                        <button className="primary" type="button" disabled={!manualName.trim()}
                          onClick={() => void handleAddManualEntity()}>保存补录</button>
                        <button className="ghost" type="button" onClick={() => setManualEntityKind(null)}>取消</button>
                      </div>
                    )}
                    <div className="intake-grid-2">
                      <div>
                        <h4>人物（生效 {detail.merged.effectiveCharacters.length}）</h4>
                        {detail.merged.characters.map((ch) => (
                          <article key={ch.entityKey} className={`intake-subcard${ch.excluded ? ' intake-excluded' : ''}`}>
                            <div className="task-card-head">
                              <strong>{ch.name}{ch.source === 'manual' ? '（手工）' : ''}</strong>
                              {ch.reviewDecision && <span className="badge">{DECISION_LABELS[ch.reviewDecision]}</span>}
                            </div>
                            {ch.aliases.length > 0 && <small>别名：{ch.aliases.join('、')}</small>}
                            <p>{ch.description || '暂无描述'}</p>
                            {canReview && (
                              <div className="intake-review-bar">
                                <button className="ghost" type="button"
                                  onClick={() => void handleQuickDecision('character', ch.entityKey, 'accept', '确认人物')}>接受</button>
                                <button className="ghost" type="button" onClick={() => {
                                  setReviewReason(ch.reviewReason ?? '');
                                  setReviewModal({
                                    targetKind: 'character', targetKey: ch.entityKey, label: `人物：${ch.name}`,
                                    decision: 'edit', name: ch.name, aliasesText: ch.aliases.join('、'),
                                    description: ch.description, mergedFromKeys: ch.mergedFromKeys,
                                  });
                                }}>修改/合并别名</button>
                                <button className="ghost" type="button"
                                  onClick={() => void handleQuickDecision('character', ch.entityKey, 'reject', '误提取人物，排除导入')}>驳回</button>
                              </div>
                            )}
                          </article>
                        ))}
                      </div>
                      <div>
                        <h4>场景（生效 {detail.merged.effectivePlaces.length}）</h4>
                        {detail.merged.places.map((pl) => (
                          <article key={pl.entityKey} className={`intake-subcard${pl.excluded ? ' intake-excluded' : ''}`}>
                            <div className="task-card-head">
                              <strong>{pl.name}{pl.source === 'manual' ? '（手工）' : ''}</strong>
                              {pl.reviewDecision && <span className="badge">{DECISION_LABELS[pl.reviewDecision]}</span>}
                            </div>
                            <p>{pl.description || '暂无描述'}</p>
                            {canReview && (
                              <div className="intake-review-bar">
                                <button className="ghost" type="button"
                                  onClick={() => void handleQuickDecision('place', pl.entityKey, 'accept', '确认场景')}>接受</button>
                                <button className="ghost" type="button" onClick={() => {
                                  setReviewReason(pl.reviewReason ?? '');
                                  setReviewModal({
                                    targetKind: 'place', targetKey: pl.entityKey, label: `场景：${pl.name}`,
                                    decision: 'edit', name: pl.name, description: pl.description,
                                  });
                                }}>修改</button>
                                <button className="ghost" type="button"
                                  onClick={() => void handleQuickDecision('place', pl.entityKey, 'reject', '误提取场景，排除导入')}>驳回</button>
                              </div>
                            )}
                          </article>
                        ))}
                      </div>
                    </div>
                  </section>

                  <section className="intake-card" aria-label="4 维选题量表">
                    <h3>4 维选题评估量表（无爆款概率预测）</h3>
                    <div className="intake-grid-2">
                      {detail.merged.rubric.map((r) => (
                        <article key={r.dimension} className="intake-subcard">
                          <div className="task-card-head">
                            <strong>{RUBRIC_LABELS[r.dimension]}</strong>
                            <div className="node-badges">
                              <span className={`badge intake-rating-${r.rating}`}>{RATING_LABELS[r.rating]}</span>
                              {r.downgradedFrom && <span className="badge badge-dirty">引文异常已降级</span>}
                              {r.reviewDecision && <span className="badge">{DECISION_LABELS[r.reviewDecision]}</span>}
                            </div>
                          </div>
                          <p>{r.rationale}</p>
                          {r.constraints.length > 0 && <small>制作约束：{r.constraints.join('；')}</small>}
                          {r.uncertainties.length > 0 && <small className="error-text">不确定项：{r.uncertainties.join('；')}</small>}
                          {r.citations.length > 0 && (
                            <div className="intake-cites">
                              {r.citations.map((cite, idx) => (
                                <button key={`${cite.startOffset}-${idx}`} type="button" className="ghost intake-cite-btn"
                                  onClick={() => void handleLocateCitation(cite)}>
                                  定位 rev {cite.sourceRev}：“{cite.quote.slice(0, 28)}{cite.quote.length > 28 ? '…' : ''}”
                                </button>
                              ))}
                            </div>
                          )}
                          {canReview && (
                            <div className="intake-review-bar">
                              <button className="ghost" type="button"
                                onClick={() => void handleQuickDecision('rubric_dimension', r.dimension, 'accept', '认同该维度评估')}>接受</button>
                              <button className="ghost" type="button" onClick={() => {
                                setReviewReason(r.reviewReason ?? '');
                                setReviewModal({
                                  targetKind: 'rubric_dimension', targetKey: r.dimension, label: RUBRIC_LABELS[r.dimension],
                                  decision: 'edit', rating: r.rating, rationale: r.rationale,
                                });
                              }}>修改评级</button>
                              <button className="ghost" type="button"
                                onClick={() => void handleQuickDecision('rubric_dimension', r.dimension, 'reject', '驳回该项建议')}>驳回</button>
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  </section>
                </>
              )}

              <section className="intake-card" aria-label="人工立项入拆镜">
                <h3>人工立项并进入分镜制作（F15 · 同版本幂等防重）</h3>
                <div className="intake-form-grid">
                  <label>立项目标时长（秒）
                    <input type="number" min={8} max={180} value={promoteDuration}
                      disabled={!canAuthor}
                      onChange={(e) => setPromoteDuration(Number(e.target.value) || 60)} />
                  </label>
                  <label className="intake-check-inline">
                    <input type="checkbox" checked={importAssetsOnPromote} disabled={!canAuthor}
                      onChange={(e) => setImportAssetsOnPromote(e.target.checked)} />
                    <span>自动导入复核生效的人物与场景至作品资产库</span>
                  </label>
                </div>
                <div className="intake-top-actions">
                  <button className="primary" type="button" disabled={!canAuthor || busyAction === 'promote'}
                    onClick={() => void handlePromote()}>
                    {busyAction === 'promote'
                      ? '立项拆镜中…'
                      : detail.revision.promotedProductionId
                        ? `复用已立项作品 (rev ${detail.revision.rev})`
                        : `选定 rev ${detail.revision.rev} 立项并拆镜`}
                  </button>
                  {(lastPromotion?.production.id ?? detail.revision.promotedProductionId) && (
                    <button className="ghost" type="button"
                      onClick={() => void openPromotedInStoryStudio(
                        lastPromotion?.production.id ?? detail.revision.promotedProductionId!,
                      )}>
                      前往 Story Studio 报价、生成与导出 →
                    </button>
                  )}
                </div>
                {(lastPromotion?.promotionMeta ?? detail.revision.promotionMeta) && (() => {
                  const meta = (lastPromotion?.promotionMeta ?? detail.revision.promotionMeta)!;
                  const rawSum = meta.rawDurationsSeconds.reduce((s, v) => s + v, 0);
                  const normSum = meta.normalizedDurationsSeconds.reduce((s, v) => s + v, 0);
                  return (
                    <p className="form-status">
                      立项留痕：源版本 rev {meta.sourceRev} · 原始 {meta.rawShotCount} 镜（原时长和 {rawSum}s → 归一后 {normSum}s / 目标 {meta.targetDurationSeconds}s）·
                      自动导入人物 {meta.importedCharacterCount} 个、场景 {meta.importedPlaceCount} 个
                    </p>
                  );
                })()}
              </section>
            </>
          )}
        </div>
      </div>

      {reviewModal && (
        <div className="account-overlay" onClick={() => setReviewModal(null)}>
          <section role="dialog" aria-modal="true" aria-label="编辑复核决策"
            className="account-panel" onClick={(e) => e.stopPropagation()}>
            <button className="ghost close-panel" type="button" onClick={() => setReviewModal(null)}>关闭</button>
            <h2>人工修改 · {reviewModal.label}</h2>
            {reviewModal.targetKind === 'structure_item' && (
              <label>修正后的结论摘要
                <textarea rows={4} value={reviewModal.summary ?? ''}
                  onChange={(e) => setReviewModal({ ...reviewModal, summary: e.target.value })} />
              </label>
            )}
            {reviewModal.targetKind === 'character' && (
              <>
                <label>规范人物名
                  <input value={reviewModal.name ?? ''}
                    onChange={(e) => setReviewModal({ ...reviewModal, name: e.target.value })} />
                </label>
                <label>别名（逗号或顿号分隔）
                  <input value={reviewModal.aliasesText ?? ''}
                    onChange={(e) => setReviewModal({ ...reviewModal, aliasesText: e.target.value })} />
                </label>
                <label>描述
                  <textarea rows={3} value={reviewModal.description ?? ''}
                    onChange={(e) => setReviewModal({ ...reviewModal, description: e.target.value })} />
                </label>
                {detail && detail.merged.characters.filter((c) => c.entityKey !== reviewModal.targetKey && !c.excluded).length > 0 && (
                  <fieldset className="intake-merge-box">
                    <legend>合并以下重复人物到此项（原名称将收入别名）</legend>
                    {detail.merged.characters
                      .filter((c) => c.entityKey !== reviewModal.targetKey && !c.excluded)
                      .map((other) => {
                        const selected = reviewModal.mergedFromKeys?.includes(other.entityKey) ?? false;
                        return (
                          <label key={other.entityKey} className="intake-check-inline">
                            <input type="checkbox" checked={selected} onChange={() => {
                              const prev = reviewModal.mergedFromKeys ?? [];
                              setReviewModal({
                                ...reviewModal,
                                mergedFromKeys: selected ? prev.filter((k) => k !== other.entityKey) : [...prev, other.entityKey],
                              });
                            }} />
                            <span>{other.name}</span>
                          </label>
                        );
                      })}
                  </fieldset>
                )}
              </>
            )}
            {reviewModal.targetKind === 'place' && (
              <>
                <label>场景名称
                  <input value={reviewModal.name ?? ''}
                    onChange={(e) => setReviewModal({ ...reviewModal, name: e.target.value })} />
                </label>
                <label>描述
                  <textarea rows={3} value={reviewModal.description ?? ''}
                    onChange={(e) => setReviewModal({ ...reviewModal, description: e.target.value })} />
                </label>
              </>
            )}
            {reviewModal.targetKind === 'rubric_dimension' && (
              <>
                <label>人工评定等级
                  <select value={reviewModal.rating ?? 'uncertain'}
                    onChange={(e) => setReviewModal({ ...reviewModal, rating: e.target.value as RubricRating })}>
                    <option value="clear">明确</option>
                    <option value="uncertain">存疑</option>
                    <option value="missing_evidence">缺证</option>
                  </select>
                </label>
                <label>评估说明
                  <textarea rows={3} value={reviewModal.rationale ?? ''}
                    onChange={(e) => setReviewModal({ ...reviewModal, rationale: e.target.value })} />
                </label>
              </>
            )}
            <label>决策原因
              <input value={reviewReason} onChange={(e) => setReviewReason(e.target.value)} placeholder="记录为何修改或复核" />
            </label>
            <div className="intake-top-actions">
              <button className="primary" type="button" disabled={busyAction === 'dec-edit'}
                onClick={() => void handleSubmitEditModal()}>保存复核决策</button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
