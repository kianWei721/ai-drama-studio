import { isWorkspaceReadOnly, useStudioStore } from './studio-store.ts';

export function EstimateBar() {
  const estimate = useStudioStore((state) => state.estimate);
  const label = useStudioStore((state) => state.estimateLabel);
  const scope = useStudioStore((state) => state.estimateScope);
  const busy = useStudioStore((state) => state.busy);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const demo = connection === 'demo';
  const readOnly = isWorkspaceReadOnly(connection, role);
  const cancelEstimate = useStudioStore((state) => state.cancelEstimate);
  const confirmEstimate = useStudioStore((state) => state.confirmEstimate);
  if (!estimate) return null;
  return (
    <div className="estimate-bar" role="status" aria-live="polite">
      <header>
        <span><strong>{label}</strong> · {scope.length} 个节点</span>
        <span className="estimate-points">{demo ? '演示报价' : '预计消耗'} {estimate.totalPoints} 算力点</span>
      </header>
      <ul className="estimate-items">
        {estimate.items.map((item) => (
          <li key={item.nodeId}>
            {item.engineId} · {item.referenceCount > 0 ? `${item.referenceCount} 张参考` : '无参考'} · {item.computePoints === 0 ? '免费' : `${item.computePoints} 点`}
          </li>
        ))}
      </ul>
      <div className="estimate-actions">
        <button className="primary" type="button" onClick={() => void confirmEstimate()} disabled={busy || readOnly}
          title={readOnly ? '只读审片角色无权发起扣费生成' : undefined}>
          {busy ? '提交中…' : '确认生成'}
        </button>
        <button className="ghost" type="button" onClick={cancelEstimate} disabled={busy}>取消</button>
      </div>
    </div>
  );
}
