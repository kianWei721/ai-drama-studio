import { VersionHistory } from './workspace-controls.tsx';
import { useEffect } from 'react';
import { Background, Controls, Handle, Position, ReactFlow, useNodesState } from '@xyflow/react';
import type { Edge, Node, NodeProps } from '@xyflow/react';
import type { MediaKind, NodeKind, Shot, ShotSlotRole } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';
import { CanonicalParamForm } from './canonical-param-form.tsx';
import { EstimateBar } from './estimate-bar.tsx';
import {
  canRunNode, isRunInFlight, isWorkspaceReadOnly, mediaKindForNode, SHOT_STATUS_LABELS, useStudioStore,
} from './studio-store.ts';

type Renderer = Extract<NodeKind, 'visual' | 'prose' | 'sound' | 'frame'>;
const rendererByKind: Partial<Record<NodeKind, Renderer>> = {
  visual: 'visual', prose: 'prose', sound: 'sound', frame: 'frame',
};
type FlowNode = Node<Record<string, never>, Renderer>;
const positions: Record<ShotSlotRole, { x: number; y: number }> = {
  script: { x: 0, y: 0 }, keyframe: { x: 245, y: 0 }, motion: { x: 490, y: 85 }, voice: { x: 245, y: 175 },
};

const kindTitles: Record<NodeKind, string> = {
  visual: '视觉', prose: '文本', sound: '声音', frame: '分帧', script: '剧本', stage: '舞台', cut: '剪辑', note: '便签',
};
const mediaLabels: Record<MediaKind, string> = { image: '图像', video: '视频', audio: '音频', text: '文本' };

function NodeCard({ id, type }: NodeProps<FlowNode>) {
  const node = useStudioStore((state) => state.nodes.find((entry) => entry.id === id));
  const selected = useStudioStore((state) => state.selectedNodeId === id);
  const status = node?.state.status ?? 'draft';
  return (
    <article className={`flow-card flow-${type}${selected ? ' flow-selected' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-topline">
        <span className="node-kind" title={node ? kindTitles[node.kind] : undefined}>{node?.kind ?? type}</span>
        <span className={`node-run node-run-${status}`}>{SHOT_STATUS_LABELS[status]}</span>
      </div>
      <strong>{node?.title}</strong>
      <p>{node?.text || '暂无内容'}</p>
      <div className="node-badges">
        <span className="badge">v{node?.state.rev ?? 0}</span>
        {node?.state.dirty && <span className="badge badge-dirty">过期</span>}
        {node?.state.pinned && <span className="badge badge-pinned">已锁定</span>}
      </div>
      <Handle type="source" position={Position.Right} />
    </article>
  );
}

function VisualNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="visual" />; }
function ProseNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="prose" />; }
function SoundNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="sound" />; }
function FrameNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="frame" />; }
const nodeTypes = { visual: VisualNode, prose: ProseNode, sound: SoundNode, frame: FrameNode };

function flowNodesFor(nodes: readonly CanvasNode[], shot: Shot): FlowNode[] {
  return nodes.flatMap<FlowNode>((node) => {
    if (node.sourceShotId !== shot.id || !node.slotRole) return [];
    const type = rendererByKind[node.kind];
    if (!type) return [];
    // React Flow 要求传入空载荷，领域内容由节点标识从工作台读取。
    return [{ id: node.id, type, position: positions[node.slotRole], data: {} }];
  });
}

function ShotGraph({ shot }: { shot: Shot }) {
  const storeNodes = useStudioStore((state) => state.nodes);
  const bindings = useStudioStore((state) => state.bindings);
  const selectNode = useStudioStore((state) => state.selectNode);
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>([]);

  useEffect(() => {
    setNodes((previous) => {
      const positionById = new Map(previous.map((node) => [node.id, node.position]));
      return flowNodesFor(storeNodes, shot).map((node) => {
        const position = positionById.get(node.id);
        return position ? { ...node, position } : node;
      });
    });
  }, [storeNodes, shot, setNodes]);

  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges: Edge[] = bindings.filter(({ sourceNodeId, targetNodeId }) =>
    nodeIds.has(sourceNodeId) && nodeIds.has(targetNodeId),
  ).map(({ sourceNodeId, targetNodeId, inputSlot, position }) => ({
    id: JSON.stringify([targetNodeId, inputSlot, position]), source: sourceNodeId, target: targetNodeId,
  }));

  return (
    <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
      onNodeClick={(_, node) => selectNode(node.id)} onPaneClick={() => selectNode(null)}
      nodesConnectable={false} deleteKeyCode={null} fitView minZoom={0.2} maxZoom={2}
      fitViewOptions={{ padding: 0.18 }} aria-label="镜头节点画布">
      <Controls showInteractive={false} />
      <Background gap={18} color="#cac5b9" />
    </ReactFlow>
  );
}

function NodeInspector({ node, shot }: { node: CanvasNode; shot: Shot }) {
  const engines = useStudioStore((state) => state.engines);
  const artifacts = useStudioStore((state) => state.artifacts);
  const busy = useStudioStore((state) => state.busy);
  const activeRun = useStudioStore((state) => state.activeRun);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const saveParams = useStudioStore((state) => state.saveParams);
  const selectNodeEngine = useStudioStore((state) => state.selectNodeEngine);
  const toggleNodePin = useStudioStore((state) => state.toggleNodePin);
  const requestEstimate = useStudioStore((state) => state.requestEstimate);
  const promoteNodeToShotPrimary = useStudioStore((state) => state.promoteNodeToShotPrimary);
  const mediaKind = mediaKindForNode(node);
  const candidates = engines.filter((engine) => engine.mediaKind === mediaKind);
  const currentEngineId = node.engineRef?.engineId ?? '';
  const artifactId = artifacts[node.id]?.artifactId ?? node.state.primaryArtifactId;
  const canRun = canRunNode(node) && candidates.some(engine => engine.engineId === currentEngineId);
  const runActive = isRunInFlight(activeRun);
  const readOnly = isWorkspaceReadOnly(connection, role);
  const lockedForEdit = busy || runActive || readOnly;

  return (
    <>
      <h2>{node.title}</h2>
      <div className="inspector-meta">
        <span className="badge">kind · {node.kind}</span>
        <span className="badge">rev v{node.state.rev}</span>
        {node.state.dirty && <span className="badge badge-dirty">过期</span>}
        {node.state.pinned && <span className="badge badge-pinned">已锁定</span>}
        <span className={`node-run node-run-${node.state.status}`}>{SHOT_STATUS_LABELS[node.state.status]}</span>
      </div>
      <label>生成引擎（{mediaLabels[mediaKind]}）
        <select value={currentEngineId} disabled={lockedForEdit || node.state.pinned || candidates.length === 0}
          onChange={(event) => void selectNodeEngine(node.id, event.target.value)}>
          {!currentEngineId && <option value="" disabled>请选择引擎</option>}
          {currentEngineId && !candidates.some((engine) => engine.engineId === currentEngineId) && (
            <option value={currentEngineId}>{currentEngineId}（未注册）</option>
          )}
          {candidates.length === 0 && !currentEngineId && (
            <option value="">当前区域暂无{mediaLabels[mediaKind]}引擎</option>
          )}
          {candidates.map((engine) => (
            <option key={engine.engineId} value={engine.engineId}>
              {engine.engineId} · {engine.pricing.computePoints === 0 ? '免费' : `${engine.pricing.computePoints} 点`}
            </option>
          ))}
        </select>
      </label>
      <label className="pin-row">
        <input type="checkbox" checked={node.state.pinned} disabled={lockedForEdit}
          onChange={() => void toggleNodePin(node.id)} />
        <span>
          <strong>锁定版本 (Pin)</strong>
          <small>{node.state.pinned ? '已锁定，上游重跑不覆盖' : '锁定当前产物版本，避免上游变化覆盖'}</small>
        </span>
      </label>
      <div className="inspector-actions">
        <button className="ghost" type="button" disabled={!canRun || lockedForEdit}
          title={readOnly ? '只读审片角色无权发起生成' : canRun ? undefined : '运行需要已配置引擎且未锁定的生成节点'}
          onClick={() => void requestEstimate([node.id], `运行「${shot.title}」的${node.title}`)}>
          仅运行本节点
        </button>
        <button className="ghost" type="button" disabled={!artifactId || lockedForEdit}
          title={readOnly ? '只读审片角色无权修改主产物' : artifactId ? undefined : '该节点暂无产物'}
          onClick={() => void promoteNodeToShotPrimary(shot.id, node.id)}>
          设为本镜主产物
        </button>
      </div>
      <p className="form-status">
        {artifactId
          ? `产物已就绪 · 版本 v${node.state.rev} · ${SHOT_STATUS_LABELS[node.state.status]}`
          : '暂无产物：生成成功后即可设为本镜主产物。'}
      </p>
      <VersionHistory key={'history-' + node.id} nodeId={node.id} rev={node.state.rev} shotId={shot.id}
        primaryId={shot.primaryArtifactId} disabled={lockedForEdit} />
      <CanonicalParamForm key={node.id} params={node.params} pinned={node.state.pinned} disabled={lockedForEdit}
        onSave={(params) => saveParams(node.id, params)} />
    </>
  );
}

export function ProCanvas() {
  const shot = useStudioStore((state) => state.shots.find((entry) => entry.id === state.selectedShotId));
  const node = useStudioStore((state) => state.nodes.find((entry) => entry.id === state.selectedNodeId));
  const setView = useStudioStore((state) => state.setView);

  if (!shot) {
    return (
      <section aria-label="Pro Canvas">
        <div className="empty-state">
          <strong>尚未选择镜头</strong>
          <p>先到 Story Studio 创建故事并拆镜，再进入专业画布精调节点。</p>
          <button className="primary" type="button" onClick={() => setView('story')}>返回 Story Studio</button>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Pro Canvas">
      <div className="heading-row">
        <div><p className="eyebrow">专业画布</p><h1>{shot.title}</h1></div>
        <span className={`status-pill status-${shot.status === 'ready' ? 'succeeded' : 'queued'}`}>
          {SHOT_STATUS_LABELS[shot.status]}
        </span>
      </div>
      <div className="canvas-grid">
        <div className="canvas"><ShotGraph key={shot.id} shot={shot} /></div>
        <aside className="canvas-panel">
          {node
            ? <NodeInspector key={node.id} node={node} shot={shot} />
            : <p>选中画布节点后可查看状态、选择引擎、锁定版本并单独运行。</p>}
          <EstimateBar />
        </aside>
      </div>
    </section>
  );
}
