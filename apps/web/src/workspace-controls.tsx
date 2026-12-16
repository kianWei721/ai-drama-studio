import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { RunStatus } from '@ai-drama-studio/contracts';
import { ApiError, blobUrl, request, setShotPrimary } from './api-client.ts';
import type { ProductionSummary } from './api-client.ts';
import { isRunInFlight, isWorkspaceReadOnly, useStudioStore } from './studio-store.ts';
import { TaskPanel } from './task-panel.tsx';

type Session = {
  authenticated: boolean;
  localBypassAllowed: boolean;
  user: { displayName: string } | null;
  role: 'owner' | 'editor' | 'reviewer' | null;
};
type Ledger = {
  balance: number;
  frozen: number;
  entries: { id: string; kind: string; points: number; settledPoints: number | null; createdAt: string }[];
};
const labels: Record<string, string> = { grant: '赠送', expire: '过期', reserve: '冻结', refund: '退还', settle: '实际消耗' };

export function WorkspaceControls() {
  const connection = useStudioStore(s => s.connection);
  const productionId = useStudioStore(s => s.productionId);
  const busy = useStudioStore(s => s.busy);
  const active = useStudioStore(s => s.activeRun);
  const nodes = useStudioStore(s => s.nodes);
  const switchProduction = useStudioStore(s => s.switchProduction);
  const setRole = useStudioStore(s => s.setRole);
  const applyCancelResult = useStudioStore(s => s.applyCancelResult);
  const toast = useStudioStore(s => s.showToast);
  const [session, setSession] = useState<Session>();
  const [ledger, setLedger] = useState<Ledger>();
  const [projects, setProjects] = useState<ProductionSummary[]>([]);
  const [panel, setPanel] = useState<'login' | 'register' | 'ledger' | 'tasks' | null>(null);
  const [pending, setPending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const running = isRunInFlight(active);
  const report = (error: unknown) => toast(error instanceof Error ? error.message : '请求失败', 'error');

  useEffect(() => {
    if (connection !== 'online') return;
    let live = true;
    async function load() {
      const me = await request<Session>('/auth/me');
      if (!live) return;
      setSession(me);
      setRole(me.role);
      if (!me.authenticated && !me.localBypassAllowed) {
        setPanel('login');
        return;
      }
      const [list, balance] = await Promise.all([
        request<{ productions: ProductionSummary[] }>('/productions'), request<Ledger>('/billing/ledger'),
      ]);
      if (live) {
        setProjects(list.productions);
        setLedger(balance);
      }
    }
    const update = () => load().catch(error => {
      if (!live) return;
      if (error instanceof ApiError && error.status === 401) {
        setSession(undefined);
        setRole(null);
        setPanel('login');
      } else {
        report(error);
      }
    });
    void update();
    // 长批次只轮询余额，流水在打开面板及运行结束时更新。
    const timer = running ? window.setInterval(() => {
      void request<Pick<Ledger, 'balance' | 'frozen'>>('/billing/balance').then(summary => {
        if (live) setLedger(current => current && { ...current, ...summary });
      }).catch(() => { /* 下一次刷新时重新同步余额 */ });
    }, 5000) : undefined;
    return () => { live = false; window.clearInterval(timer); };
  }, [connection, productionId, active, refresh]);

  if (connection !== 'online') return null;

  async function perform(path: string, body: unknown, reload = false) {
    setPending(true);
    try {
      const response = await request<{ run?: { id: string; status: RunStatus } }>(path, { method: 'POST', body });
      if (reload) {
        sessionStorage.removeItem('studio-production');
        location.reload();
      } else {
        setRefresh(value => value + 1);
        if (path.endsWith('/cancel')) {
          if (response.run) applyCancelResult(response.run.id, response.run.status);
          toast('已处理排队任务，运行中的任务会继续结算', 'info');
        }
      }
    } catch (error) { report(error); }
    finally { setPending(false); }
  }

  function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void perform('/auth/' + panel, Object.fromEntries(new FormData(event.currentTarget)), true);
  }

  const outstanding = nodes.filter(n => active?.scopeNodeIds.includes(n.id) &&
    ['queued', 'rendering'].includes(n.state.status)).length;
  return <>
    <div className="workspace-actions">
      <select aria-label="切换作品" value={productionId ?? ''} disabled={busy || running || !projects.length}
        onChange={event => void switchProduction(event.target.value)}>
        <option disabled value="">历史作品</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
      </select>
      {productionId && <button onClick={() => setPanel('tasks')}>任务与诊断</button>}
      {ledger && <button onClick={() => { setPanel('ledger'); setRefresh(v => v + 1); }}>
        {ledger.balance} 点 · 冻结 {ledger.frozen}</button>}
      {session?.authenticated
        ? <button disabled={pending || busy || running} onClick={() => void perform('/auth/logout', {}, true)}>
            {session.user?.displayName}{session.role === 'reviewer' ? ' · 只读' : ''} · 退出</button>
        : <button disabled={busy || running} onClick={() => setPanel('login')}>登录 / 注册</button>}
    </div>
    {running && active && <div className="run-strip">
      <span>生成中 · 共 {active.scopeNodeIds.length} 项 · 待完成 {outstanding} 项，完成前暂停编辑</span>
      <button disabled={pending || isWorkspaceReadOnly(connection, session?.role ?? null)}
        onClick={() => void perform('/runs/' + active.runId + '/cancel', {})}>取消排队任务</button>
    </div>}
    {panel === 'tasks' && <TaskPanel onClose={() => setPanel(null)} />}
    {panel && panel !== 'tasks' && <div className="account-overlay">
      <section role="dialog" aria-modal="true" className="account-panel">
        <button className="ghost close-panel" onClick={() => setPanel(null)}>关闭</button>
        {panel === 'ledger' && ledger ? <>
          <h2>算力流水</h2>
          <p>可用 {ledger.balance} 点 · 冻结 {ledger.frozen} 点</p>
          {session?.localBypassAllowed && session.role === 'owner' && <button className="ghost" disabled={pending}
            onClick={() => void perform('/billing/dev-topup', { computePoints: 500, idemKey: crypto.randomUUID() })}>
            本地测试补充 500 点</button>}
          <p>最近 50 笔 · 实际消耗从冻结点数结算</p>
          {ledger.entries.map(row => <div className="ledger-row" key={row.id}>
            <time>{new Date(row.createdAt).toLocaleString()}</time>
            <span>{labels[row.kind]} {row.kind === 'settle' ? row.settledPoints : row.points} 点</span>
          </div>)}
        </> : <form onSubmit={authenticate}>
          <h2>{panel === 'register' ? '内测注册' : '登录工作台'}</h2>
          {panel === 'register' && <label>昵称<input required name="displayName" maxLength={120} /></label>}
          <label>邮箱<input required name="email" type="email" autoComplete="username" /></label>
          <label>密码<input required name="password" type="password" minLength={8} maxLength={128}
            autoComplete={panel === 'register' ? 'new-password' : 'current-password'} /></label>
          <button className="primary" disabled={pending}>{panel === 'register' ? '注册并登录' : '登录'}</button>
          <button type="button" className="ghost" onClick={() => setPanel(panel === 'login' ? 'register' : 'login')}>
            {panel === 'login' ? '注册内测账号' : '已有账号'}</button>
        </form>}
      </section>
    </div>}
  </>;
}

type Version = { id: string; rev: number; blobDigest: string; mediaKind: string };

// F43：离屏/卸载时主动释放视频解码缓冲区，避免长会话内存累积。
export function ReleasablePreviewVideo({
  src,
  controls = false,
  playsInline = false,
  muted = true,
}: {
  src: string;
  controls?: boolean;
  playsInline?: boolean;
  muted?: boolean;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    return () => {
      if (!el) return;
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, [src]);
  return <video ref={ref} controls={controls} playsInline={playsInline} muted={muted} preload="metadata" src={src} />;
}

export function VersionHistory({ nodeId, rev, shotId, primaryId, disabled }: {
  nodeId: string; rev: number; shotId: string; primaryId: string | null; disabled: boolean;
}) {
  const productionId = useStudioStore(s => s.productionId);
  const canvasId = useStudioStore(s => s.canvasId);
  const online = useStudioStore(s => s.connection === 'online');
  const toast = useStudioStore(s => s.showToast);
  const refresh = useStudioStore(s => s.refreshProduction);
  const [items, setItems] = useState<Version[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!online || !canvasId) return;
    let live = true;
    void request<{ artifacts: Version[] }>('/nodes/' + nodeId + '/artifacts?canvasId=' + encodeURIComponent(canvasId))
      .then(result => { if (live) setItems(result.artifacts); })
      .catch(() => { if (live) toast('历史版本加载失败', 'error'); });
    return () => { live = false; };
  }, [canvasId, nodeId, rev, online, toast]);

  async function select(artifactId: string | null) {
    setSaving(true);
    try {
      await setShotPrimary(shotId, { nodeId, artifactId });
      await refresh();
    } catch { toast('主产物切换失败', 'error'); }
    finally { setSaving(false); }
  }
  if (!online || !items.length) return null;
  return <details className="version-list">
    <summary>历史产物 · {items.length} 版</summary>
    {primaryId && <button className="ghost" disabled={disabled || saving} onClick={() => void select(null)}>跟随最新</button>}
    {items.map(item => <button className="ghost" key={item.id} disabled={disabled || saving || primaryId === item.id}
      onClick={() => void select(item.id)}>
      {item.mediaKind === 'image'
        ? <img alt="" src={blobUrl(item.blobDigest, productionId, 'thumbnail')} loading="lazy" />
        : <ReleasablePreviewVideo src={blobUrl(item.blobDigest, productionId, 'proxy')} />}
      rev {item.rev} · {primaryId === item.id ? '已固定' : '设为本镜主产物'}
    </button>)}
  </details>;
}
