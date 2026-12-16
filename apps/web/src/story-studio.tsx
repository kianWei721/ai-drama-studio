import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import type { ShotAngle, ShotSize } from '@ai-drama-studio/contracts';
import { blobUrl } from './api-client.ts';
import { AssetDrawer } from './asset-drawer.tsx';
import { EstimateBar } from './estimate-bar.tsx';
import { ReleasablePreviewVideo } from './workspace-controls.tsx';
import {
  canRunNode, isRunInFlight, isWorkspaceReadOnly, SHOT_STATUS_LABELS, shotBudgetFor, useStudioStore,
} from './studio-store.ts';

const shotSizes: Record<ShotSize, string> = {
  extreme_wide: '大远景', wide: '远景', full: '全景', medium_full: '中全景', medium: '中景',
  medium_close: '中近景', close: '近景', extreme_close: '大特写', insert: '插入镜头',
};

const shotAngles: Record<ShotAngle, string> = {
  eye_level: '平视', high: '俯拍', low: '仰拍', dutch: '斜角', over_shoulder: '过肩', birds_eye: '鸟瞰',
  pov: '主观视角', profile: '侧脸',
};

function StoryComposer() {
  const createAndSplitStory = useStudioStore((state) => state.createAndSplitStory);
  const busy = useStudioStore((state) => state.busy);
  const busyLabel = useStudioStore((state) => state.busyLabel);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const activeRun = useStudioStore((state) => state.activeRun);
  const readOnly = isWorkspaceReadOnly(connection, role);
  const [title, setTitle] = useState('');
  const [storyText, setStoryText] = useState('');
  const [ratio, setRatio] = useState<'16:9' | '9:16' | '1:1' | '4:3' | '3:4'>('16:9');
  const [targetDuration, setTargetDuration] = useState(30);
  const budget = shotBudgetFor(targetDuration);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void createAndSplitStory(title, storyText, targetDuration, ratio);
  }

  return (
    <details className="composer">
      <summary>
        <span>新建故事 / AI 拆镜</span>
        <span className="composer-hint">输入故事，自动拆分镜与画布节点</span>
        <span className="composer-chevron" aria-hidden="true">▾</span>
      </summary>
      <form className="composer-body" onSubmit={submit}>
        <div className="composer-grid">
          <label>作品名
            <input name="title" value={title} onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：末班车" maxLength={60} />
          </label>
          <div className="composer-side">
            <label>画幅
              <select value={ratio} onChange={event => setRatio(event.target.value as typeof ratio)}>
                {['16:9', '9:16', '1:1', '4:3', '3:4'].map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            <label>目标时长
              <select name="targetDuration" value={targetDuration} onChange={(event) => setTargetDuration(Number(event.target.value))}>
                <option value={15}>15 秒</option>
                <option value={30}>30 秒</option>
                <option value={60}>60 秒</option>
              </select>
            </label>
            <p className="hint-chip">目标 {targetDuration} 秒 · 预算 {budget.minShots}~{budget.maxShots} 镜</p>
          </div>
        </div>
        <label>故事内容
          <textarea name="storyText" rows={4} minLength={10} maxLength={10000} value={storyText}
            onChange={(event) => setStoryText(event.target.value)}
            placeholder="一句或一段故事，例如：夜雨刚停，许意在停运的站台等末班车，却先等到一封没有署名的信。" />
        </label>
        <div className="composer-actions">
          <button className="primary" type="submit" disabled={busy || readOnly || connection === 'probing' || isRunInFlight(activeRun)}>
            {busy && busyLabel === 'AI 拆镜中' ? '拆镜中…' : '一键拆镜'}
          </button>
          <span className="form-status">
            {connection === 'online'
              ? '生成前会显示算力报价'
              : connection === 'demo'
                ? '本地演示模式：拆镜结果由本地规则生成，不会调用真实模型'
                : '正在探测本地后端…'}
          </span>
        </div>
      </form>
    </details>
  );
}

function ExportPanel() {
  const triggerExport = useStudioStore((state) => state.triggerExport);
  const exportJob = useStudioStore((state) => state.exportJob);
  const busy = useStudioStore((state) => state.busy);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const episodeAspectRatio = useStudioStore((state) => state.episodeAspectRatio);
  const [mode, setMode] = useState<'animatic' | 'render'>('animatic');
  const hasShots = useStudioStore((state) => state.shots.length > 0);
  const activeRun = useStudioStore((state) => state.activeRun);
  const readOnly = isWorkspaceReadOnly(connection, role);
  const exporting = exportJob !== null && (exportJob.status === 'queued' || exportJob.status === 'running');
  const exportLabels = { queued: '排队中', running: '导出中', succeeded: '已完成', failed: '失败' } as const;

  return (
    <section className="export-panel" aria-label="导出成片与后期工程包">
      <div>
        <p className="eyebrow">交付{episodeAspectRatio ? ` · ${episodeAspectRatio}` : ''}</p>
        <h2>导出成片 / 后期工程包</h2>
        <p className="export-copy">一次导出 MP4 成片、FCPXML 1.10 工程与 SRT 字幕文件。</p>
      </div>
      <div className="export-layout">
        <div className="segmented" aria-label="导出模式">
          <button type="button" aria-pressed={mode === 'animatic'}
            onClick={() => setMode('animatic')}>Animatic 预演包</button>
          <button type="button" aria-pressed={mode === 'render'}
            onClick={() => setMode('render')}>精渲成片包</button>
        </div>
        <button className="primary" type="button"
          disabled={busy || readOnly || exporting || !hasShots || connection === 'probing' || isRunInFlight(activeRun)}
          onClick={() => void triggerExport(mode)}>
          {exporting ? '导出中…' : '触发导出'}
        </button>
      </div>
      {exportJob && (
        <div className="export-status">
          <span className={`status-pill status-${exportJob.status}`}>{exportLabels[exportJob.status]}</span>
          {exportJob.status === 'succeeded' && (
            <div className="download-row">
              {exportJob.mp4Url && <a className="download" href={exportJob.mp4Url} download>MP4 成片</a>}
              {exportJob.fcpxmlUrl && <a className="download" href={exportJob.fcpxmlUrl} download>FCPXML 1.10</a>}
              {exportJob.srtUrl && <a className="download" href={exportJob.srtUrl} download>SRT 字幕</a>}
              {!exportJob.mp4Url && !exportJob.fcpxmlUrl && !exportJob.srtUrl && (
                <span className="form-status">
                  {connection === 'demo' ? '本地演示模式：未连接后端，没有真实文件产出。' : '导出完成，但后端未返回下载地址。'}
                </span>
              )}
            </div>
          )}
          {exportJob.errorMessage && <p className="form-status error-text">{exportJob.errorMessage}</p>}
        </div>
      )}
    </section>
  );
}

export function StoryStudio() {
  const shots = useStudioStore((state) => state.shots);
  const nodes = useStudioStore((state) => state.nodes);
  const artifacts = useStudioStore((state) => state.artifacts);
  const selectedShotId = useStudioStore((state) => state.selectedShotId);
  const preview = useStudioStore((state) => state.preview);
  const setPreview = useStudioStore((state) => state.setPreview);
  const selectShot = useStudioStore((state) => state.selectShot);
  const openCanvas = useStudioStore((state) => state.openCanvas);
  const productionId = useStudioStore((state) => state.productionId);
  const productionTitle = useStudioStore((state) => state.productionTitle);
  const activeRun = useStudioStore((state) => state.activeRun);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const episodeAspectRatio = useStudioStore((state) => state.episodeAspectRatio);
  const busy = useStudioStore((state) => state.busy);
  const readOnly = isWorkspaceReadOnly(connection, role);
  const requestEstimate = useStudioStore((state) => state.requestEstimate);
  const characters = useStudioStore((state) => state.characters);
  const looks = useStudioStore((state) => state.looks);
  const setAssetDrawerOpen = useStudioStore((state) => state.setAssetDrawerOpen);
  const editShot = useStudioStore((state) => state.editShot);
  const [playing, setPlaying] = useState(false);
  const [editingShot, setEditingShot] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftScript, setDraftScript] = useState('');
  const [draftStoryboard, setDraftStoryboard] = useState('');
  const [draftDialogue, setDraftDialogue] = useState('');
  const [draftSize, setDraftSize] = useState<ShotSize>('medium');
  const [draftAngle, setDraftAngle] = useState<ShotAngle>('eye_level');
  const [draftDuration, setDraftDuration] = useState(4);

  const shotIndex = shots.findIndex((entry) => entry.id === selectedShotId);
  const shot = shotIndex >= 0 ? shots[shotIndex] : undefined;
  const duration = shot?.durationSeconds ?? 0;
  const nextShotId = shots[shotIndex + 1]?.id ?? null;
  const engines = useStudioStore(state => state.engines);
  const runnable = nodes.filter(n => n.sourceShotId && canRunNode(n)
    && engines.some(engine => engine.engineId === n.engineRef?.engineId));
  const batches = [
    { label: '本集首帧', ids: runnable.filter(n => n.slotRole === 'keyframe').map(n => n.id) },
    { label: '本集精渲', ids: runnable.filter(n => n.slotRole === 'motion' || n.slotRole === 'keyframe').map(n => n.id) },
    { label: '仅重算过期节点', ids: runnable.filter(n => n.state.dirty).map(n => n.id) },
  ];
  const thumbnails = new Map(nodes.flatMap(n => {
    const digest = artifacts[n.id]?.blobDigest;
    return n.sourceShotId && n.slotRole === 'keyframe' && digest
      ? [[n.sourceShotId, blobUrl(digest, productionId, 'thumbnail')] as const]
      : [];
  }));
  const runActive = isRunInFlight(activeRun);

  useEffect(() => {
    setEditingShot(false);
  }, [selectedShotId]);

  function startEditShot() {
    if (!shot) return;
    setDraftTitle(shot.title);
    setDraftScript(shot.script);
    setDraftStoryboard(shot.storyboard);
    setDraftDialogue(shot.dialogue);
    setDraftSize(shot.shotSize);
    setDraftAngle(shot.shotAngle);
    setDraftDuration(shot.durationSeconds);
    setEditingShot(true);
  }

  async function saveShotEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!shot) return;
    const ok = await editShot(shot.id, {
      title: draftTitle.trim() || shot.title,
      script: draftScript,
      storyboard: draftStoryboard,
      dialogue: draftDialogue,
      shotSize: draftSize,
      shotAngle: draftAngle,
      durationSeconds: draftDuration,
    });
    if (ok) setEditingShot(false);
  }

  useEffect(() => {
    if (!playing || preview !== 'animatic') return;
    const timer = window.setTimeout(() => {
      if (nextShotId) selectShot(nextShotId);
      else setPlaying(false);
    }, Math.max(1, duration) * 1_000);
    return () => window.clearTimeout(timer);
  }, [playing, preview, nextShotId, duration, selectShot]);

  const media = useMemo(() => {
    if (!shot) return null;
    const fixed = shot.primaryArtifactId && artifacts[shot.primaryArtifactId];
    if (fixed && fixed.blobDigest && (preview === 'animatic' || fixed.mediaKind === 'video')) {
      return {
        id: fixed.artifactId,
        kind: fixed.mediaKind,
        src: blobUrl(fixed.blobDigest, productionId, fixed.mediaKind === 'video' ? 'proxy' : 'original'),
      };
    }
    const candidates = (['motion', 'keyframe'] as const).flatMap((role) => {
      const node = nodes.find((entry) => entry.sourceShotId === shot.id && entry.slotRole === role);
      if (!node) return [];
      const artifact = artifacts[node.id];
      return artifact?.blobDigest ? [{
        id: artifact.artifactId,
        kind: role === 'motion' ? 'video' as const : 'image' as const,
        src: blobUrl(artifact.blobDigest, productionId, role === 'motion' ? 'proxy' : 'original'),
      }] : [];
    });
    return candidates.find((artifact) => artifact.id === shot.primaryArtifactId) ?? candidates[0] ?? null;
  }, [shot, nodes, artifacts, preview, productionId]);

  const keyframeNode = shot ? nodes.find((entry) => entry.sourceShotId === shot.id && entry.slotRole === 'keyframe') : undefined;
  const motionNode = shot ? nodes.find((entry) => entry.sourceShotId === shot.id && entry.slotRole === 'motion') : undefined;
  const keyframeBusy = keyframeNode?.state.status === 'rendering' || keyframeNode?.state.status === 'queued';
  const motionBusy = motionNode?.state.status === 'rendering' || motionNode?.state.status === 'queued';
  const keyframeRefCount = keyframeNode?.params.referenceArtifactIds?.length ?? 0;

  return (
    <section aria-label="Story Studio">
      <div className="heading-row">
        <div><p className="eyebrow">分镜工坊{episodeAspectRatio ? ` · ${episodeAspectRatio}` : ''}</p><h1>{productionTitle}</h1></div>
        <div className="heading-actions">
          <button className="ghost" type="button" onClick={() => setAssetDrawerOpen(true)}>
            角色与风格库{characters.length + looks.length > 0 ? ` (${characters.length}/${looks.length})` : ''}
          </button>
          <div className="segmented" aria-label="预览模式">
            <button type="button" aria-pressed={preview === 'animatic'} onClick={() => setPreview('animatic')}>Animatic 预演</button>
            <button type="button" aria-pressed={preview === 'render'} onClick={() => { setPlaying(false); setPreview('render'); }}>精渲</button>
          </div>
        </div>
      </div>
      <StoryComposer />
      {shot && <div className="batch-actions">{batches.map(({ label, ids }) =>
        <button key={label} className="ghost" disabled={busy || readOnly || runActive || !ids.length}
          onClick={() => void requestEstimate(ids, label)}>{label} · {ids.length} 项</button>)}
        <small>{readOnly ? '只读审片角色无权发起生成' : '已排除锁定节点，确认报价后开始生成'}</small>
      </div>}
      {shot ? (
        <>
          <div className="story-grid">
            <div>
              {media ? (
                <figure className="stage-media">
                  {media.kind === 'video'
                    ? <ReleasablePreviewVideo controls playsInline muted={false} src={media.src} />
                    : <img alt={`${shot.title} 首帧产物`} src={media.src} />}
                  <figcaption>
                    {shotSizes[shot.shotSize]} · {shot.durationSeconds} 秒 · {media.kind === 'video' ? '视频产物' : '首帧产物'}
                  </figcaption>
                </figure>
              ) : (
                <div className={`preview preview-${shot.position % 3}`}>
                  <span className="preview-label">
                    {shotSizes[shot.shotSize]} · {shot.durationSeconds} 秒 · {SHOT_STATUS_LABELS[shot.status]}
                  </span>
                  {preview === 'animatic' ? (
                    <>
                      <div className="preview-caption"><h2>{shot.title}</h2><p>{shot.storyboard}</p></div>
                      <button className="preview-button" type="button" onClick={() => setPlaying(!playing)}>
                        {playing ? '暂停预演' : '播放预演'}
                      </button>
                    </>
                  ) : (
                    <div className="preview-caption"><h2>{shot.title}</h2><p>暂无精渲产物，请先生成视频。</p></div>
                  )}
                </div>
              )}
            </div>
            <aside className="shot-detail">
              <div className="shot-detail-head">
                <div>
                  <p className="eyebrow">当前镜头</p>
                  <h2>{shot.title}</h2>
                </div>
                <button className="ghost compact-btn" type="button" disabled={busy || readOnly || runActive}
                  onClick={() => (editingShot ? setEditingShot(false) : startEditShot())}>
                  {editingShot ? '取消' : '编辑本镜'}
                </button>
              </div>
              <div className="inspector-meta">
                <span className="badge">{shotSizes[shot.shotSize]} · {shotAngles[shot.shotAngle]}</span>
                <span className="badge">{shot.durationSeconds} 秒</span>
                {keyframeRefCount > 0 && <span className="badge badge-pinned">参考图 {keyframeRefCount} 张</span>}
                {keyframeNode?.state.dirty && <span className="badge badge-dirty">待重绘</span>}
                {keyframeNode?.state.pinned && <span className="badge badge-pinned">首帧已锁</span>}
              </div>
              {editingShot ? (
                <form className="shot-edit-form" onSubmit={(event) => void saveShotEdit(event)}>
                  <label>镜头标题
                    <input value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} maxLength={120} required />
                  </label>
                  <div className="form-grid">
                    <label>景别
                      <select value={draftSize} onChange={(e) => setDraftSize(e.target.value as ShotSize)}>
                        {(Object.keys(shotSizes) as ShotSize[]).map((size) => (
                          <option key={size} value={size}>{shotSizes[size]}</option>
                        ))}
                      </select>
                    </label>
                    <label>机位
                      <select value={draftAngle} onChange={(e) => setDraftAngle(e.target.value as ShotAngle)}>
                        {(Object.keys(shotAngles) as ShotAngle[]).map((angle) => (
                          <option key={angle} value={angle}>{shotAngles[angle]}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label>时长（秒，1~120）
                    <input type="number" min={1} max={120} value={draftDuration}
                      onChange={(e) => setDraftDuration(Math.max(1, Math.min(120, Number(e.target.value) || 1)))} />
                  </label>
                  <label>剧本
                    <textarea rows={2} maxLength={4000} value={draftScript} onChange={(e) => setDraftScript(e.target.value)} />
                  </label>
                  <label>分镜画面
                    <textarea rows={3} maxLength={4000} value={draftStoryboard} onChange={(e) => setDraftStoryboard(e.target.value)} />
                  </label>
                  <label>对白
                    <input maxLength={2000} value={draftDialogue} onChange={(e) => setDraftDialogue(e.target.value)} />
                  </label>
                  <button className="primary" type="submit" disabled={busy || readOnly || runActive}>保存镜头</button>
                </form>
              ) : (
                <>
                  <h3>剧本</h3><p>{shot.script}</p>
                  <h3>分镜</h3><p>{shot.storyboard}</p>
                  <h3>对白</h3><p>{shot.dialogue || '无对白'}</p>
                </>
              )}
              <div className="action-stack">
                <button className="ghost" type="button" disabled={busy || readOnly || runActive}
                  onClick={() => setAssetDrawerOpen(true)}>
                  绑定角色 / 导演预设
                </button>
                <button className="ghost" type="button"
                  disabled={!canRunNode(keyframeNode) || busy || readOnly || runActive || connection === 'probing'}
                  onClick={() => keyframeNode && void requestEstimate([keyframeNode.id], `生成「${shot.title}」首帧`)}>
                  {keyframeBusy ? '首帧生成中…' : '生成首帧'}
                </button>
                <button className="ghost" type="button"
                  disabled={!canRunNode(motionNode) || busy || readOnly || runActive || connection === 'probing'}
                  onClick={() => motionNode && void requestEstimate([motionNode.id], `生成「${shot.title}」视频`)}>
                  {motionBusy ? '视频生成中…' : '生成视频'}
                </button>
                <button className="primary" type="button" onClick={() => { setPlaying(false); openCanvas(shot.id); }}>
                  进画布精调 <span aria-hidden="true">↗</span>
                </button>
              </div>
              <EstimateBar />
              {shot.primaryArtifactId && (
                <p className="form-status">本镜主产物：{shot.primaryArtifactId.slice(0, 8)}…</p>
              )}
            </aside>
          </div>
          <h2 className="strip-title">镜头序列</h2>
          <div className="shot-strip">
            {shots.map((entry) => (
              <button key={entry.id} className="shot-card" type="button" aria-pressed={entry.id === shot.id}
                onClick={() => { setPlaying(false); selectShot(entry.id); }}>
                {thumbnails.has(entry.id)
                  ? <img className="shot-color" src={thumbnails.get(entry.id)} loading="lazy" alt="" />
                  : <span className={`shot-color preview-${entry.position % 3}`} aria-hidden="true" />}
                <span>
                  <strong>{entry.title}</strong>
                  <small>{shotSizes[entry.shotSize]} · {entry.durationSeconds} 秒 · {SHOT_STATUS_LABELS[entry.status]}</small>
                </span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <div className="empty-state">
          <strong>还没有分镜</strong>
          <p>展开上方「新建故事 / AI 拆镜」，输入一句或一段故事，即可生成分镜与画布节点。</p>
        </div>
      )}
      <ExportPanel />
      <AssetDrawer />
    </section>
  );
}
