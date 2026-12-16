import { WorkspaceControls } from './workspace-controls.tsx';
import { StrictMode, Suspense, lazy, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { StoryStudio } from './story-studio.tsx';
import { isRunInFlight, useStudioStore } from './studio-store.ts';
import '@xyflow/react/dist/style.css';
import './studio.css';

const ProCanvas = lazy(() => import('./pro-canvas.tsx').then((module) => ({ default: module.ProCanvas })));
const IntakeStudio = lazy(() => import('./intake-studio.tsx').then((module) => ({ default: module.IntakeStudio })));
const MetricsStudio = lazy(() => import('./metrics-studio.tsx').then((module) => ({ default: module.MetricsStudio })));
const CanvasBenchmark = lazy(() => import('./canvas-benchmark.tsx').then((module) => ({ default: module.CanvasBenchmark })));

function ConnectionBadge() {
  const connection = useStudioStore((state) => state.connection);
  const region = useStudioStore((state) => state.region);
  const reconnect = useStudioStore((state) => state.reconnect);
  const busy = useStudioStore((state) => state.busy);
  const run = useStudioStore((state) => state.activeRun);
  if (connection === 'probing') {
    return <span className="topbar-status"><i className="status-dot" aria-hidden="true" />探测后端…</span>;
  }
  if (connection === 'online') {
    return (
      <span className="topbar-status">
        <i className="status-dot status-online" aria-hidden="true" />
        已连后端 · {region === 'global' ? 'Global' : 'CN'}
      </span>
    );
  }
  return (
    <span className="topbar-status">
      <i className="status-dot status-demo" aria-hidden="true" />
      本地演示模式
      <button className="link-button" type="button" disabled={busy || isRunInFlight(run)} onClick={() => void reconnect()}>
        重试连接
      </button>
    </span>
  );
}

function Notices() {
  const errorBanner = useStudioStore((state) => state.errorBanner);
  const toast = useStudioStore((state) => state.toast);
  const clearError = useStudioStore((state) => state.clearError);
  return (
    <>
      {errorBanner && (
        <div className="error-banner" role="alert">
          <span>{errorBanner}</span>
          <button type="button" onClick={clearError}>关闭</button>
        </div>
      )}
      {toast && <div className={`toast toast-${toast.tone}`} role="status">{toast.message}</div>}
    </>
  );
}

function Workspace() {
  const view = useStudioStore((state) => state.view);
  const setView = useStudioStore((state) => state.setView);
  const bootstrap = useStudioStore((state) => state.bootstrap);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  return (
    <>
      <header className="topbar">
        <strong>AI Drama Studio</strong>
        <nav aria-label="工作台">
          <button type="button" aria-pressed={view === 'intake'} onClick={() => setView('intake')}>选题分析</button>
          <button type="button" aria-pressed={view === 'story'} onClick={() => setView('story')}>Story Studio</button>
          <button type="button" aria-pressed={view === 'canvas'} onClick={() => setView('canvas')}>Pro Canvas</button>
          <button type="button" aria-pressed={view === 'metrics'} onClick={() => setView('metrics')}>生产复盘</button>
        </nav>
        <ConnectionBadge />
        <WorkspaceControls />
      </header>
      <Notices />
      <main>
        {view === 'intake' ? (
          <Suspense fallback={<p role="status">选题分析加载中</p>}><IntakeStudio /></Suspense>
        ) : view === 'story' ? (
          <StoryStudio />
        ) : view === 'metrics' ? (
          <Suspense fallback={<p role="status">生产复盘加载中</p>}><MetricsStudio /></Suspense>
        ) : (
          <Suspense fallback={<p role="status">画布加载中</p>}><ProCanvas /></Suspense>
        )}
      </main>
    </>
  );
}

const benchParams = new URLSearchParams(window.location.search);
const isCanvasBench = benchParams.get('bench') === 'canvas';
const benchNodeCount = Number(benchParams.get('nodes') ?? '300');
const benchMode = benchParams.get('mode') === 'unoptimized_baseline' ? 'unoptimized_baseline' : 'optimized';

const host = document.getElementById('root');
if (!host) throw new Error('缺少工作台挂载点');

const root = createRoot(host);
import.meta.hot?.dispose(() => root.unmount());
root.render(
  <StrictMode>
    {isCanvasBench
      ? (
        <Suspense fallback={<p role="status">基准画布加载中</p>}>
          <CanvasBenchmark initialNodeCount={benchNodeCount} initialMode={benchMode} />
        </Suspense>
      )
      : <Workspace />}
  </StrictMode>,
);
