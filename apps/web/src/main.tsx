import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { runtimeProfileSchema } from '@ai-drama-studio/contracts';
import { StoryStudio } from './story-studio.tsx';
import { useStudioStore } from './studio-store.ts';
import '@xyflow/react/dist/style.css';
import './studio.css';

const ProCanvas = lazy(() => import('./pro-canvas.tsx').then((module) => ({ default: module.ProCanvas })));
const queryClient = new QueryClient();

async function fetchProfile() {
  const response = await fetch('/api/health');
  if (!response.ok) throw new Error('API 暂不可用');
  const { region, mode } = await response.json();
  return runtimeProfileSchema.parse({ region, mode });
}

function Workspace() {
  const view = useStudioStore((state) => state.view);
  const setView = useStudioStore((state) => state.setView);
  const { data: profile } = useQuery({ queryKey: ['runtime-profile'], queryFn: fetchProfile, retry: false });
  return (
    <>
      <header className="topbar">
        <strong>AI Drama Studio</strong>
        <nav aria-label="工作台">
          <button aria-pressed={view === 'story'} onClick={() => setView('story')}>Story Studio</button>
          <button aria-pressed={view === 'canvas'} onClick={() => setView('canvas')}>Pro Canvas</button>
        </nav>
        <span>{profile ? (profile.region === 'cn' ? '中国区' : '全球区') : '本地工作台'}</span>
      </header>
      <main>
        {view === 'story' ? <StoryStudio /> :
          <Suspense fallback={<p role="status">画布加载中</p>}><ProCanvas /></Suspense>}
      </main>
    </>
  );
}

const host = document.getElementById('root');
if (!host) throw new Error('缺少工作台挂载点');

createRoot(host).render(
  <StrictMode><QueryClientProvider client={queryClient}><Workspace /></QueryClientProvider></StrictMode>,
);
