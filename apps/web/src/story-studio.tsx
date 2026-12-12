import { useEffect, useState } from 'react';
import type { ShotSize } from '@ai-drama-studio/contracts';
import { shots, useStudioStore } from './studio-store.ts';

const shotSizes: Record<ShotSize, string> = {
  extreme_wide: '大远景', wide: '远景', full: '全景', medium_full: '中全景', medium: '中景',
  medium_close: '中近景', close: '近景', extreme_close: '大特写', insert: '插入镜头',
};

export function StoryStudio() {
  const shot = useStudioStore((state) => state.shot);
  const preview = useStudioStore((state) => state.preview);
  const setPreview = useStudioStore((state) => state.setPreview);
  const selectShot = useStudioStore((state) => state.selectShot);
  const openCanvas = useStudioStore((state) => state.openCanvas);
  const [playing, setPlaying] = useState(false);
  const shotIndex = shots.findIndex((entry) => entry.id === shot.id);

  useEffect(() => {
    if (!playing || preview !== 'animatic') return;
    const timer = window.setTimeout(() => {
      const next = shots[shotIndex + 1];
      if (next) selectShot(next);
      else setPlaying(false);
    }, shot.durationSeconds * 1_000);
    return () => window.clearTimeout(timer);
  }, [playing, preview, selectShot, shot.durationSeconds, shotIndex]);

  return (
    <section aria-label="Story Studio">
      <div className="heading-row">
        <div><p className="eyebrow">分镜工坊</p><h1>末班车</h1></div>
        <div className="segmented" aria-label="预览模式">
          <button aria-pressed={preview === 'animatic'} onClick={() => setPreview('animatic')}>Animatic 预演</button>
          <button aria-pressed={preview === 'render'} onClick={() => { setPlaying(false); setPreview('render'); }}>精渲</button>
        </div>
      </div>
      <div className="story-grid">
        <div className={`preview preview-${shot.position}`}>
          {preview === 'animatic' ? (
            <>
              <span className="preview-label">{shotSizes[shot.shotSize]} · {shot.durationSeconds} 秒</span>
              <div className="preview-caption"><h2>{shot.title}</h2><p>{shot.storyboard}</p></div>
              <button className="preview-button" onClick={() => setPlaying(!playing)}>
                {playing ? '暂停预演' : '播放预演'}
              </button>
            </>
          ) : <div className="preview-caption"><h2>{shot.title}</h2><p>暂无精渲产物</p></div>}
        </div>
        <aside className="shot-detail">
          <p className="eyebrow">当前镜头</p>
          <h2>{shot.title}</h2>
          <h3>剧本</h3><p>{shot.script}</p>
          <h3>对白</h3><p>{shot.dialogue || '无对白'}</p>
          <button className="primary" onClick={() => openCanvas(shot)}>进画布精调 <span aria-hidden="true">↗</span></button>
        </aside>
      </div>
      <h2 className="strip-title">镜头序列</h2>
      <div className="shot-strip">
        {shots.map((entry) => (
          <button key={entry.id} className="shot-card" aria-pressed={entry.id === shot.id}
            onClick={() => { setPlaying(false); selectShot(entry); }}>
            <span className={`shot-color preview-${entry.position}`} aria-hidden="true" />
            <span><strong>{entry.title}</strong><small>{shotSizes[entry.shotSize]} · {entry.durationSeconds} 秒</small></span>
          </button>
        ))}
      </div>
    </section>
  );
}
