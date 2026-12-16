import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider, SelectionMode,
  useNodesState, useStore,
} from '@xyflow/react';
import type { Connection, Edge, Node, NodeProps, OnSelectionChangeParams } from '@xyflow/react';
import type {
  AutonomousNodeKind, Binding, CanvasGroupColor, MediaKind, NodeKind, Shot,
} from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';
import { isProtectedManagedBinding } from '@ai-drama-studio/domain';
import { blobUrl } from './api-client.ts';
import { CanonicalParamForm } from './canonical-param-form.tsx';
import {
  buildAutonomousIndexMap, buildShotIndexMap, defaultNodePosition, NODE_CARD_HEIGHT,
  NODE_CARD_WIDTH, resolveCompatibleInputSlot, zoomToLodTier,
} from './canvas-editor-logic.ts';
import { EstimateBar } from './estimate-bar.tsx';
import { AgentPanel } from './agent-panel.tsx';
import {
  canRunNode, isRunInFlight, isWorkspaceReadOnly, mediaKindForNode, SHOT_STATUS_LABELS, useStudioStore,
} from './studio-store.ts';
import { VersionHistory } from './workspace-controls.tsx';

type CardRenderer = Extract<NodeKind, 'visual' | 'prose' | 'sound' | 'frame'>;
type FlowNodeType = CardRenderer | 'groupFrame';
type FlowNode = Node<{ groupId?: string }, FlowNodeType>;

const rendererByKind: Partial<Record<NodeKind, CardRenderer>> = {
  visual: 'visual', prose: 'prose', sound: 'sound', frame: 'frame', script: 'prose', note: 'prose',
};

const kindTitles: Record<NodeKind, string> = {
  visual: '视觉', prose: '文本', sound: '声音', frame: '分帧', script: '剧本', stage: '舞台', cut: '剪辑', note: '便签',
};
const mediaLabels: Record<MediaKind, string> = { image: '图像', video: '视频', audio: '音频', text: '文本' };
const groupColorLabels: Record<CanvasGroupColor, string> = {
  slate: '石板灰', sage: '青灰绿', amber: '琥珀金', rose: '玫瑰粉', indigo: '靛青蓝',
};

const zoomLodSelector = (state: { transform: [number, number, number] }) => zoomToLodTier(state.transform[2]);

const NodeCard = memo(function NodeCard({ id, type, selected }: NodeProps<FlowNode>) {
  const node = useStudioStore((state) => state.nodesById[id]);
  const artifact = useStudioStore((state) => state.artifacts[id]);
  const productionId = useStudioStore((state) => state.productionId);
  const lod = useStore(zoomLodSelector);
  const status = node?.state.status ?? 'draft';
  const isAutonomous = Boolean(node && !node.slotRole);

  if (lod === 'micro') {
    return (
      <div className={`flow-micro flow-${type}${selected ? ' flow-selected' : ''}`} title={node?.title}>
        <Handle type="target" position={Position.Left} className="flow-handle-micro" />
        <i className={`micro-dot node-run-${status}`} aria-hidden="true" />
        <span className="micro-title">{node?.title ?? id}</span>
        <Handle type="source" position={Position.Right} className="flow-handle-micro" />
      </div>
    );
  }

  const thumbUrl = lod === 'detail' && node?.kind === 'visual' && artifact?.blobDigest
    ? blobUrl(artifact.blobDigest, productionId, 'thumbnail')
    : null;

  return (
    <article className={`flow-card flow-${type}${selected ? ' flow-selected' : ''}${isAutonomous ? ' flow-autonomous' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-topline">
        <span className="node-kind" title={node ? kindTitles[node.kind] : undefined}>
          {isAutonomous ? `自主·${kindTitles[node!.kind]}` : (node?.kind ?? type)}
        </span>
        <span className={`node-run node-run-${status}`}>{SHOT_STATUS_LABELS[status]}</span>
      </div>
      <strong>{node?.title ?? id}</strong>
      {thumbUrl && (
        <img className="flow-card-thumb" src={thumbUrl} alt={node?.title ?? ''} width={196} height={68} loading="lazy" decoding="async" />
      )}
      {lod === 'detail' && (
        <p className="flow-card-excerpt">{node?.text || '暂无内容'}</p>
      )}
      <div className="node-badges">
        <span className="badge">v{node?.state.rev ?? 0}</span>
        {node?.state.dirty && <span className="badge badge-dirty">过期</span>}
        {node?.state.pinned && <span className="badge badge-pinned">已锁定</span>}
      </div>
      <Handle type="source" position={Position.Right} />
    </article>
  );
});

const GroupFrameCard = memo(function GroupFrameCard({ id, selected }: NodeProps<FlowNode>) {
  const groupId = id.startsWith('group:') ? id.slice(6) : id;
  const group = useStudioStore((state) => state.groupsById[groupId]);
  const ungroupCanvasGroup = useStudioStore((state) => state.ungroupCanvasGroup);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const busy = useStudioStore((state) => state.busy);
  const readOnly = isWorkspaceReadOnly(connection, role);

  if (!group) return null;
  return (
    <div
      className={`canvas-group-frame canvas-group-${group.color}${selected ? ' canvas-group-selected' : ''}`}
      style={{ width: group.width, height: group.height }}
    >
      <div className="canvas-group-header">
        <strong>{group.title}</strong>
        {!readOnly && (
          <button
            type="button"
            className="canvas-group-ungroup nodrag nopan"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              void ungroupCanvasGroup(group.id);
            }}
          >
            解组
          </button>
        )}
      </div>
    </div>
  );
});

const VisualNode = memo((props: NodeProps<FlowNode>) => <NodeCard {...props} type="visual" />);
const ProseNode = memo((props: NodeProps<FlowNode>) => <NodeCard {...props} type="prose" />);
const SoundNode = memo((props: NodeProps<FlowNode>) => <NodeCard {...props} type="sound" />);
const FrameNode = memo((props: NodeProps<FlowNode>) => <NodeCard {...props} type="frame" />);

const nodeTypes = {
  visual: VisualNode,
  prose: ProseNode,
  sound: SoundNode,
  frame: FrameNode,
  groupFrame: GroupFrameCard,
};

function bindingEdgeId(b: Binding): string {
  return `${b.sourceNodeId}=>${b.targetNodeId}:${b.inputSlot}:${b.position}`;
}

interface GraphViewProps {
  shot: Shot | null;
  viewMode: 'shot' | 'episode';
  selectedNodeIds: string[];
  onSelectedNodeIdsChange: (ids: string[]) => void;
  selectedEdge: Binding | null;
  onSelectEdge: (binding: Binding | null) => void;
}

function CanvasGraphInner({
  shot,
  viewMode,
  selectedNodeIds,
  onSelectedNodeIdsChange,
  selectedEdge,
  onSelectEdge,
}: GraphViewProps) {
  const storeNodes = useStudioStore((state) => state.nodes);
  const nodesById = useStudioStore((state) => state.nodesById);
  const bindings = useStudioStore((state) => state.bindings);
  const groups = useStudioStore((state) => state.groups);
  const groupsById = useStudioStore((state) => state.groupsById);
  const shots = useStudioStore((state) => state.shots);
  const engines = useStudioStore((state) => state.engines);
  const pendingMoves = useStudioStore((state) => state.pendingMoves);
  const activeRun = useStudioStore((state) => state.activeRun);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const selectNode = useStudioStore((state) => state.selectNode);
  const stageNodeMoves = useStudioStore((state) => state.stageNodeMoves);
  const connectCanvasNodes = useStudioStore((state) => state.connectCanvasNodes);
  const moveCanvasGroup = useStudioStore((state) => state.moveCanvasGroup);
  const showToast = useStudioStore((state) => state.showToast);

  const readOnly = isWorkspaceReadOnly(connection, role);
  const runActive = isRunInFlight(activeRun);
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>([]);
  const groupDragOriginRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const storeNodesRef = useRef(storeNodes);
  storeNodesRef.current = storeNodes;

  // 仅在拓扑、坐标、分组或视图切换时重建 React Flow 节点数组，避免 SSE 状态更新触发全图 setNodes
  const topologyKey = useMemo(() => {
    const nodeSig = storeNodes
      .filter((n) => (viewMode === 'episode' ? true : !shot ? false : n.sourceShotId === shot.id || !n.sourceShotId))
      .map((n) => {
        const staged = pendingMoves[n.id];
        return `${n.id}:${n.kind}:${n.sourceShotId ?? ''}:${staged?.posX ?? n.posX ?? ''}:${staged?.posY ?? n.posY ?? ''}:${n.groupId ?? ''}`;
      })
      .join('|');
    const groupSig = groups
      .map((g) => `${g.id}:${g.posX}:${g.posY}:${g.width}:${g.height}:${g.color}:${g.title}`)
      .join('|');
    return `${viewMode}#${shot?.id ?? ''}#${nodeSig}#${groupSig}`;
  }, [storeNodes, groups, pendingMoves, viewMode, shot]);

  useEffect(() => {
    const currentNodes = storeNodesRef.current;
    const visibleDomainNodes = currentNodes.filter((n) => {
      if (viewMode === 'episode') return true;
      if (!shot) return false;
      return n.sourceShotId === shot.id || (!n.slotRole && !n.sourceShotId);
    });
    const visibleIds = new Set(visibleDomainNodes.map((n) => n.id));
    const shotIndexById = buildShotIndexMap(shots);
    const autoIndexById = buildAutonomousIndexMap(currentNodes);

    const cardNodes: FlowNode[] = visibleDomainNodes.flatMap((n) => {
      const type = rendererByKind[n.kind];
      if (!type) return [];
      const staged = pendingMoves[n.id];
      const pos = staged
        ? { x: staged.posX, y: staged.posY }
        : defaultNodePosition(n, {
          mode: viewMode,
          shotIndexById,
          autonomousIndexById: autoIndexById,
          shotCount: shots.length,
        });
      return [{
        id: n.id,
        type,
        position: pos,
        width: NODE_CARD_WIDTH,
        height: NODE_CARD_HEIGHT,
        draggable: !readOnly,
        data: {},
      }];
    });

    const visibleGroups = groups.filter((g) => (
      viewMode === 'episode'
      || currentNodes.some((n) => n.groupId === g.id && visibleIds.has(n.id))
      || currentNodes.every((n) => n.groupId !== g.id)
    ));
    const groupFlowNodes: FlowNode[] = visibleGroups.map((g) => ({
      id: `group:${g.id}`,
      type: 'groupFrame',
      position: { x: g.posX, y: g.posY },
      width: g.width,
      height: g.height,
      zIndex: -1,
      draggable: !readOnly,
      selectable: true,
      data: { groupId: g.id },
    }));

    setNodes((prev) => {
      const prevSelected = new Set(prev.filter((item) => item.selected).map((item) => item.id));
      return [...groupFlowNodes, ...cardNodes].map((item) => (
        prevSelected.has(item.id) ? { ...item, selected: true } : item
      ));
    });
  }, [topologyKey, shots, groups, pendingMoves, viewMode, shot, readOnly, setNodes]);

  const visibleNodeIdSet = useMemo(
    () => new Set(nodes.filter((n) => n.type !== 'groupFrame').map((n) => n.id)),
    [nodes],
  );

  const bindingByEdgeId = useMemo(() => {
    const map = new Map<string, Binding>();
    for (const b of bindings) {
      if (visibleNodeIdSet.has(b.sourceNodeId) && visibleNodeIdSet.has(b.targetNodeId)) {
        map.set(bindingEdgeId(b), b);
      }
    }
    return map;
  }, [bindings, visibleNodeIdSet]);

  const edges = useMemo<Edge[]>(() => {
    const selectedId = selectedEdge ? bindingEdgeId(selectedEdge) : null;
    return [...bindingByEdgeId.entries()].map(([id, b]) => {
      const protectedEdge = isProtectedManagedBinding(nodesById[b.sourceNodeId], nodesById[b.targetNodeId], b.inputSlot);
      return {
        id,
        source: b.sourceNodeId,
        target: b.targetNodeId,
        label: b.inputSlot,
        selected: id === selectedId,
        style: protectedEdge
          ? { stroke: '#2c5e4f', strokeWidth: 2 }
          : { stroke: id === selectedId ? '#c44536' : '#6c655c', strokeWidth: id === selectedId ? 2.4 : 1.6 },
      };
    });
  }, [bindingByEdgeId, nodesById, selectedEdge]);

  const handleConnect = useCallback((conn: Connection) => {
    if (readOnly) {
      showToast('只读角色无权修改连线', 'error');
      return;
    }
    if (runActive) {
      showToast('存在运行中任务，请等待完成后再建立连线', 'error');
      return;
    }
    if (!conn.source || !conn.target) return;
    const source = nodesById[conn.source];
    const target = nodesById[conn.target];
    if (!source || !target) return;
    const engineMedia = new Map(engines.map((e) => [e.engineId, e.mediaKind]));
    const resolved = resolveCompatibleInputSlot(source, target, bindings, conn.targetHandle, engineMedia);
    if (!resolved.slot) {
      showToast(resolved.reason ?? '端口类型不兼容', 'error');
      return;
    }
    void connectCanvasNodes({
      sourceNodeId: source.id,
      targetNodeId: target.id,
      inputSlot: resolved.slot,
    });
  }, [readOnly, runActive, nodesById, engines, bindings, connectCanvasNodes, showToast]);

  const handleNodeDragStart = useCallback((_: unknown, dragged: FlowNode) => {
    if (dragged.type === 'groupFrame') {
      groupDragOriginRef.current.set(dragged.id, { x: dragged.position.x, y: dragged.position.y });
    }
  }, []);

  const handleNodeDragStop = useCallback((_: unknown, dragged: FlowNode, draggedNodes: FlowNode[]) => {
    if (readOnly) return;
    if (dragged.type === 'groupFrame') {
      const groupId = dragged.id.startsWith('group:') ? dragged.id.slice(6) : dragged.id;
      const origin = groupDragOriginRef.current.get(dragged.id) ?? (() => {
        const g = groupsById[groupId];
        return g ? { x: g.posX, y: g.posY } : dragged.position;
      })();
      groupDragOriginRef.current.delete(dragged.id);
      const dx = Math.round(dragged.position.x - origin.x);
      const dy = Math.round(dragged.position.y - origin.y);
      if (dx !== 0 || dy !== 0) {
        void moveCanvasGroup(groupId, dx, dy);
      }
      return;
    }
    const movedCards = (draggedNodes.length ? draggedNodes : [dragged])
      .filter((n) => n.type !== 'groupFrame')
      .map((n) => ({ nodeId: n.id, posX: Math.round(n.position.x), posY: Math.round(n.position.y) }));
    if (movedCards.length) {
      stageNodeMoves(movedCards);
    }
  }, [readOnly, groupsById, moveCanvasGroup, stageNodeMoves]);

  const handleSelectionChange = useCallback((params: OnSelectionChangeParams) => {
    const nextIds = params.nodes.filter((n) => n.type !== 'groupFrame').map((n) => n.id);
    if (nextIds.length !== selectedNodeIds.length || nextIds.some((id, i) => selectedNodeIds[i] !== id)) {
      onSelectedNodeIdsChange(nextIds);
    }
    if (nextIds.length === 1) {
      selectNode(nextIds[0]!);
    }
  }, [selectedNodeIds, onSelectedNodeIdsChange, selectNode]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodesChange={onNodesChange}
      onConnect={handleConnect}
      onNodeClick={(_, item) => {
        onSelectEdge(null);
        if (item.type !== 'groupFrame') selectNode(item.id);
      }}
      onEdgeClick={(_, edge) => {
        const b = bindingByEdgeId.get(edge.id) ?? null;
        onSelectEdge(b);
      }}
      onPaneClick={() => {
        selectNode(null);
        onSelectEdge(null);
      }}
      onNodeDragStart={handleNodeDragStart}
      onNodeDragStop={handleNodeDragStop}
      onSelectionChange={handleSelectionChange}
      onlyRenderVisibleElements
      nodesConnectable={!readOnly && !runActive}
      selectionMode={SelectionMode.Partial}
      multiSelectionKeyCode="Shift"
      deleteKeyCode={null}
      fitView
      minZoom={0.15}
      maxZoom={2}
      fitViewOptions={{ padding: 0.18 }}
      aria-label="镜头节点画布"
    >
      <Controls showInteractive={false} />
      <Background gap={18} color="#cac5b9" />
    </ReactFlow>
  );
}

function NodeInspector({ node, shot }: { node: CanvasNode; shot: Shot | null }) {
  const engines = useStudioStore((state) => state.engines);
  const artifacts = useStudioStore((state) => state.artifacts);
  const bindings = useStudioStore((state) => state.bindings);
  const nodesById = useStudioStore((state) => state.nodesById);
  const busy = useStudioStore((state) => state.busy);
  const activeRun = useStudioStore((state) => state.activeRun);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const saveParams = useStudioStore((state) => state.saveParams);
  const selectNodeEngine = useStudioStore((state) => state.selectNodeEngine);
  const toggleNodePin = useStudioStore((state) => state.toggleNodePin);
  const requestEstimate = useStudioStore((state) => state.requestEstimate);
  const promoteNodeToShotPrimary = useStudioStore((state) => state.promoteNodeToShotPrimary);
  const updateAutonomousNodeMeta = useStudioStore((state) => state.updateAutonomousNodeMeta);
  const disconnectCanvasBinding = useStudioStore((state) => state.disconnectCanvasBinding);
  const previewDeleteNodes = useStudioStore((state) => state.previewDeleteNodes);

  const [editTitle, setEditTitle] = useState(node.title);
  const [editText, setEditText] = useState(node.text);
  useEffect(() => {
    setEditTitle(node.title);
    setEditText(node.text);
  }, [node.id, node.title, node.text]);

  const mediaKind = mediaKindForNode(node);
  const candidates = engines.filter((engine) => engine.mediaKind === mediaKind);
  const currentEngineId = node.engineRef?.engineId ?? '';
  const artifactId = artifacts[node.id]?.artifactId ?? node.state.primaryArtifactId;
  const canRun = canRunNode(node) && candidates.some((engine) => engine.engineId === currentEngineId);
  const runActive = isRunInFlight(activeRun);
  const readOnly = isWorkspaceReadOnly(connection, role);
  const lockedForEdit = busy || runActive || readOnly;
  const isAutonomous = !node.slotRole;
  const incidentBindings = bindings.filter((b) => b.sourceNodeId === node.id || b.targetNodeId === node.id);

  return (
    <>
      <h2>{node.title}</h2>
      <div className="inspector-meta">
        <span className="badge">kind · {node.kind}</span>
        <span className="badge">{isAutonomous ? (node.sourceShotId ? '自主·镜头级' : '自主·画布级') : `受管·${node.slotRole}`}</span>
        <span className="badge">rev v{node.state.rev}</span>
        {node.state.dirty && <span className="badge badge-dirty">过期</span>}
        {node.state.pinned && <span className="badge badge-pinned">已锁定</span>}
        <span className={`node-run node-run-${node.state.status}`}>{SHOT_STATUS_LABELS[node.state.status]}</span>
      </div>

      {isAutonomous && (
        <div className="autonomous-meta-box">
          <label>节点标题
            <input
              value={editTitle}
              disabled={lockedForEdit || node.state.pinned}
              onChange={(event) => setEditTitle(event.target.value)}
            />
          </label>
          <label>节点正文 / 提示补充
            <textarea
              rows={3}
              value={editText}
              disabled={lockedForEdit || node.state.pinned}
              onChange={(event) => setEditText(event.target.value)}
            />
          </label>
          <div className="inspector-actions">
            <button
              type="button"
              className="ghost"
              disabled={lockedForEdit || node.state.pinned || (editTitle === node.title && editText === node.text)}
              onClick={() => void updateAutonomousNodeMeta(node.id, { title: editTitle, text: editText })}
            >
              保存自主节点内容
            </button>
            <button
              type="button"
              className="ghost"
              disabled={lockedForEdit || node.state.pinned}
              onClick={() => void previewDeleteNodes([node.id])}
            >
              删除自主节点
            </button>
          </div>
        </div>
      )}

      {node.intent === 'produce' && (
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
      )}

      <label className="pin-row">
        <input type="checkbox" checked={node.state.pinned} disabled={lockedForEdit}
          onChange={() => void toggleNodePin(node.id)} />
        <span>
          <strong>锁定版本 (Pin)</strong>
          <small>{node.state.pinned ? '已锁定，上游重跑不覆盖' : '锁定当前产物版本，避免上游变化覆盖'}</small>
        </span>
      </label>

      {shot && node.sourceShotId === shot.id && (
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
      )}

      {incidentBindings.length > 0 && (
        <div className="binding-list-box">
          <strong>当前连线（{incidentBindings.length}）</strong>
          <ul>
            {incidentBindings.map((b) => {
              const sourceTitle = nodesById[b.sourceNodeId]?.title ?? b.sourceNodeId;
              const targetTitle = nodesById[b.targetNodeId]?.title ?? b.targetNodeId;
              const protectedEdge = isProtectedManagedBinding(nodesById[b.sourceNodeId], nodesById[b.targetNodeId], b.inputSlot);
              return (
                <li key={bindingEdgeId(b)}>
                  <span>{sourceTitle} → {targetTitle} [{b.inputSlot}]</span>
                  <button
                    type="button"
                    className="link-button"
                    disabled={lockedForEdit || protectedEdge}
                    title={protectedEdge ? '受管主干依赖连线不可删除' : '断开此连线'}
                    onClick={() => void disconnectCanvasBinding(b)}
                  >
                    {protectedEdge ? '受管保护' : '断开'}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <p className="form-status">
        {artifactId
          ? `产物已就绪 · 版本 v${node.state.rev} · ${SHOT_STATUS_LABELS[node.state.status]}`
          : '暂无产物：生成成功后即可设为本镜主产物。'}
      </p>
      {shot && node.sourceShotId === shot.id && (
        <VersionHistory key={'history-' + node.id} nodeId={node.id} rev={node.state.rev} shotId={shot.id}
          primaryId={shot.primaryArtifactId} disabled={lockedForEdit} />
      )}
      <CanonicalParamForm key={node.id} params={node.params} pinned={node.state.pinned} disabled={lockedForEdit}
        onSave={(params) => saveParams(node.id, params)} />
    </>
  );
}

export function ProCanvas() {
  const shot = useStudioStore((state) => state.shots.find((entry) => entry.id === state.selectedShotId) ?? null);
  const selectedNode = useStudioStore((state) => (state.selectedNodeId ? state.nodesById[state.selectedNodeId] ?? null : null));
  const nodesById = useStudioStore((state) => state.nodesById);
  const canvasRev = useStudioStore((state) => state.canvasRev);
  const layoutDirty = useStudioStore((state) => state.layoutDirty);
  const pendingMoveCount = useStudioStore((state) => Object.keys(state.pendingMoves).length);
  const undoCount = useStudioStore((state) => state.undoStack.length);
  const redoCount = useStudioStore((state) => state.redoStack.length);
  const clipboardCount = useStudioStore((state) => state.clipboardNodeIds.length);
  const canvasConflict = useStudioStore((state) => state.canvasConflict);
  const deletePreview = useStudioStore((state) => state.deletePreview);
  const busy = useStudioStore((state) => state.busy);
  const activeRun = useStudioStore((state) => state.activeRun);
  const connection = useStudioStore((state) => state.connection);
  const role = useStudioStore((state) => state.role);
  const setView = useStudioStore((state) => state.setView);
  const createAutonomousNode = useStudioStore((state) => state.createAutonomousNode);
  const saveCanvasLayout = useStudioStore((state) => state.saveCanvasLayout);
  const createCanvasGroup = useStudioStore((state) => state.createCanvasGroup);
  const copySelectedNodes = useStudioStore((state) => state.copySelectedNodes);
  const pasteClipboardNodes = useStudioStore((state) => state.pasteClipboardNodes);
  const previewDeleteNodes = useStudioStore((state) => state.previewDeleteNodes);
  const confirmDeleteNodes = useStudioStore((state) => state.confirmDeleteNodes);
  const cancelDeletePreview = useStudioStore((state) => state.cancelDeletePreview);
  const disconnectCanvasBinding = useStudioStore((state) => state.disconnectCanvasBinding);
  const undoCanvas = useStudioStore((state) => state.undoCanvas);
  const redoCanvas = useStudioStore((state) => state.redoCanvas);
  const resolveCanvasConflict = useStudioStore((state) => state.resolveCanvasConflict);

  const [viewMode, setViewMode] = useState<'shot' | 'episode'>('shot');
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdge, setSelectedEdge] = useState<Binding | null>(null);
  const [newNodeKind, setNewNodeKind] = useState<AutonomousNodeKind>('prose');
  const [newNodeScope, setNewNodeScope] = useState<'shot' | 'canvas'>('shot');
  const [groupTitle, setGroupTitle] = useState('视觉分组');
  const [groupColor, setGroupColor] = useState<CanvasGroupColor>('sage');
  const [sideTab, setSideTab] = useState<'inspector' | 'agent'>('inspector');

  const readOnly = isWorkspaceReadOnly(connection, role);
  const runActive = isRunInFlight(activeRun);
  const effectiveSelection = useMemo(() => {
    if (selectedNodeIds.length) return selectedNodeIds;
    return selectedNode ? [selectedNode.id] : [];
  }, [selectedNodeIds, selectedNode]);
  const deletableSelection = useMemo(
    () => effectiveSelection.filter((id) => {
      const n = nodesById[id];
      return Boolean(n && !n.slotRole && !n.state.pinned);
    }),
    [effectiveSelection, nodesById],
  );

  // 键盘快捷键：Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y / Ctrl+C / Ctrl+V（输入控件内忽略）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        void undoCanvas();
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault();
        void redoCanvas();
      } else if (key === 'c' && effectiveSelection.length) {
        event.preventDefault();
        copySelectedNodes(effectiveSelection);
      } else if (key === 'v' && clipboardCount > 0) {
        event.preventDefault();
        void pasteClipboardNodes(viewMode);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undoCanvas, redoCanvas, copySelectedNodes, pasteClipboardNodes, effectiveSelection, clipboardCount, viewMode]);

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

  const handleAddAutonomous = () => {
    const labelMap: Record<AutonomousNodeKind, string> = {
      prose: '补充提示词',
      visual: '参考图像节点',
      sound: '辅助音频节点',
    };
    void createAutonomousNode({
      kind: newNodeKind,
      title: labelMap[newNodeKind],
      text: newNodeKind === 'prose' ? '电影质感细节补充' : '',
      sourceShotId: newNodeScope === 'shot' ? shot.id : null,
      posX: 40 + (Math.round(canvasRev * 37) % 180),
      posY: 360 + (Math.round(canvasRev * 29) % 120),
    });
  };

  const selectedEdgeProtected = selectedEdge
    ? isProtectedManagedBinding(nodesById[selectedEdge.sourceNodeId], nodesById[selectedEdge.targetNodeId], selectedEdge.inputSlot)
    : false;

  return (
    <section aria-label="Pro Canvas">
      <div className="heading-row">
        <div>
          <p className="eyebrow">专业画布 · v{canvasRev}</p>
          <h1>{viewMode === 'shot' ? shot.title : '整集画布视图'}</h1>
        </div>
        <div className="canvas-mode-switch" role="group" aria-label="画布视图切换">
          <button type="button" className={viewMode === 'shot' ? 'primary' : 'ghost'} onClick={() => setViewMode('shot')}>
            当前镜头
          </button>
          <button type="button" className={viewMode === 'episode' ? 'primary' : 'ghost'} onClick={() => setViewMode('episode')}>
            整集画布
          </button>
          <span className={`status-pill status-${shot.status === 'ready' ? 'succeeded' : 'queued'}`}>
            {SHOT_STATUS_LABELS[shot.status]}
          </span>
        </div>
      </div>

      <div className="canvas-toolbar" role="toolbar" aria-label="画布编辑工具栏">
        <div className="canvas-toolbar-group">
          <select aria-label="自主节点类型" value={newNodeKind} disabled={readOnly || runActive || busy}
            onChange={(e) => setNewNodeKind(e.target.value as AutonomousNodeKind)}>
            <option value="prose">文本提示词</option>
            <option value="visual">参考图像</option>
            <option value="sound">辅助音频</option>
          </select>
          <select aria-label="自主节点归属" value={newNodeScope} disabled={readOnly || runActive || busy}
            onChange={(e) => setNewNodeScope(e.target.value as 'shot' | 'canvas')}>
            <option value="shot">挂当前镜头</option>
            <option value="canvas">画布级自主</option>
          </select>
          <button type="button" className="ghost" disabled={readOnly || runActive || busy} onClick={handleAddAutonomous}>
            + 自主节点
          </button>
        </div>

        <div className="canvas-toolbar-group">
          <input
            aria-label="分组名称"
            className="canvas-group-input"
            value={groupTitle}
            disabled={readOnly || busy}
            onChange={(e) => setGroupTitle(e.target.value)}
            placeholder="分组标题"
          />
          <select aria-label="分组颜色" value={groupColor} disabled={readOnly || busy}
            onChange={(e) => setGroupColor(e.target.value as CanvasGroupColor)}>
            {(Object.keys(groupColorLabels) as CanvasGroupColor[]).map((c) => (
              <option key={c} value={c}>{groupColorLabels[c]}</option>
            ))}
          </select>
          <button
            type="button"
            className="ghost"
            disabled={readOnly || busy || effectiveSelection.length === 0}
            onClick={() => void createCanvasGroup({ nodeIds: effectiveSelection, title: groupTitle, color: groupColor, mode: viewMode })}
          >
            成组（{effectiveSelection.length}）
          </button>
        </div>

        <div className="canvas-toolbar-group">
          <button type="button" className="ghost" disabled={effectiveSelection.length === 0}
            onClick={() => copySelectedNodes(effectiveSelection)}>
            复制
          </button>
          <button type="button" className="ghost" disabled={readOnly || runActive || busy || clipboardCount === 0}
            onClick={() => void pasteClipboardNodes(viewMode)}>
            粘贴{clipboardCount > 0 ? ` (${clipboardCount})` : ''}
          </button>
          <button type="button" className="ghost" disabled={readOnly || runActive || busy || deletableSelection.length === 0}
            title={deletableSelection.length ? '预览删除影响后确认' : '仅可删除未锁定的自主节点（受管节点受保护）'}
            onClick={() => void previewDeleteNodes(deletableSelection)}>
            删除预览
          </button>
        </div>

        <div className="canvas-toolbar-group">
          <button type="button" className="ghost" disabled={readOnly || busy || undoCount === 0}
            onClick={() => void undoCanvas()}>
            撤销 ({undoCount})
          </button>
          <button type="button" className="ghost" disabled={readOnly || busy || redoCount === 0}
            onClick={() => void redoCanvas()}>
            重做 ({redoCount})
          </button>
          <button
            type="button"
            className={layoutDirty ? 'primary' : 'ghost'}
            disabled={readOnly || busy || !layoutDirty}
            onClick={() => void saveCanvasLayout()}
          >
            {layoutDirty ? `保存布局 (${pendingMoveCount})*` : '布局已保存'}
          </button>
          <button
            type="button"
            className={sideTab === 'agent' ? 'primary' : 'ghost'}
            onClick={() => setSideTab((cur) => (cur === 'agent' ? 'inspector' : 'agent'))}
          >
            {sideTab === 'agent' ? '返回节点属性' : '受控助手'}
          </button>
        </div>
      </div>

      {readOnly && (
        <p className="canvas-notice">当前为只读审片角色（reviewer），画布编辑命令已锁定。</p>
      )}
      {runActive && !readOnly && (
        <p className="canvas-notice">当前画布存在运行中任务：拓扑与内容编辑已临时锁定，节点拖拽布局与视觉分组仍可正常操作。</p>
      )}

      {canvasConflict && (
        <div className="canvas-conflict-bar" role="alert">
          <span>
            画布版本冲突：服务端已更新至 <strong>v{canvasConflict.serverRev}</strong>，您的本地编辑「{canvasConflict.label}」已完整保留。
          </span>
          <div className="canvas-conflict-actions">
            <button type="button" className="ghost" disabled={busy} onClick={() => void resolveCanvasConflict('reload')}>
              加载最新版（放弃本地改动）
            </button>
            <button type="button" className="primary" disabled={busy} onClick={() => void resolveCanvasConflict('retry')}>
              以 v{canvasConflict.serverRev} 重试保存
            </button>
          </div>
        </div>
      )}

      {deletePreview && (
        <div className="canvas-delete-preview" role="region" aria-label="删除影响预览">
          <div>
            <strong>删除影响预览（尚未提交）：</strong>
            将删除 {deletePreview.preview.deletedNodeIds.length} 个自主节点、
            级联清理 {deletePreview.preview.removedBindings.length} 条连线、
            标记 {deletePreview.preview.affectedDownstreamNodeIds.length} 个下游节点过期
            {deletePreview.preview.skippedPinnedNodeIds.length > 0
              ? `（其中 ${deletePreview.preview.skippedPinnedNodeIds.length} 个已锁定节点受保护不重算）`
              : ''}；历史产物与账本不受影响，删除后支持撤销恢复。
          </div>
          <div className="canvas-conflict-actions">
            <button type="button" className="ghost" disabled={busy} onClick={cancelDeletePreview}>取消</button>
            <button type="button" className="primary" disabled={busy} onClick={() => void confirmDeleteNodes()}>确认删除</button>
          </div>
        </div>
      )}

      {selectedEdge && (
        <div className="canvas-edge-bar">
          <span>
            已选中连线：{nodesById[selectedEdge.sourceNodeId]?.title ?? selectedEdge.sourceNodeId}
            {' → '}
            {nodesById[selectedEdge.targetNodeId]?.title ?? selectedEdge.targetNodeId}
            {' ['}{selectedEdge.inputSlot}{']'}
          </span>
          <button
            type="button"
            className="ghost"
            disabled={readOnly || runActive || busy || selectedEdgeProtected}
            title={selectedEdgeProtected ? '受管主干依赖连线（story/image/audio）受保护不可删除' : undefined}
            onClick={() => {
              const target = selectedEdge;
              setSelectedEdge(null);
              void disconnectCanvasBinding(target);
            }}
          >
            {selectedEdgeProtected ? '受管主干受保护' : '断开此连线'}
          </button>
        </div>
      )}

      <div className="canvas-grid">
        <div className="canvas">
          <ReactFlowProvider>
            <CanvasGraphInner
              shot={shot}
              viewMode={viewMode}
              selectedNodeIds={selectedNodeIds}
              onSelectedNodeIdsChange={setSelectedNodeIds}
              selectedEdge={selectedEdge}
              onSelectEdge={setSelectedEdge}
            />
          </ReactFlowProvider>
        </div>
        <aside className="canvas-panel">
          <div className="canvas-side-tabs" role="tablist" aria-label="右侧面板切换">
            <button
              type="button"
              role="tab"
              aria-selected={sideTab === 'inspector'}
              className={sideTab === 'inspector' ? 'primary' : 'ghost'}
              onClick={() => setSideTab('inspector')}
            >
              节点属性
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideTab === 'agent'}
              className={sideTab === 'agent' ? 'primary' : 'ghost'}
              onClick={() => setSideTab('agent')}
            >
              受控助手
            </button>
          </div>
          {sideTab === 'agent'
            ? <AgentPanel shot={shot} selectedNodeIds={effectiveSelection} />
            : (
              <>
                {selectedNode
                  ? <NodeInspector key={selectedNode.id} node={selectedNode} shot={shot} />
                  : (
                    <div className="inspector-empty">
                      <p>选中画布节点后可查看状态、编辑自主节点、选择引擎、锁定版本并单独运行。</p>
                      <p className="form-status">提示：拖拽节点右/左侧锚点可建立兼容端口连线；按住 Shift 拖拽可框选多节点成组、复制或批量移动后点击「保存布局」。</p>
                    </div>
                  )}
                <EstimateBar />
              </>
            )}
        </aside>
      </div>
    </section>
  );
}
