import { Background, Controls, Handle, Position, ReactFlow, useNodesState } from '@xyflow/react';
import type { Edge, Node, NodeProps } from '@xyflow/react';
import type { NodeKind, Shot } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';
import { CanonicalParamForm } from './canonical-param-form.tsx';
import { useStudioStore } from './studio-store.ts';

type Renderer = Extract<NodeKind, 'visual' | 'prose' | 'sound' | 'frame'>;
const rendererByKind: Partial<Record<NodeKind, Renderer>> = {
  visual: 'visual', prose: 'prose', sound: 'sound', frame: 'frame', script: 'prose',
};
type FlowNode = Node<Record<string, never>, Renderer>;
const positions = { script: { x: 0, y: 0 }, keyframe: { x: 245, y: 0 }, motion: { x: 490, y: 85 }, voice: { x: 245, y: 175 } };

function NodeCard({ id, type }: NodeProps<FlowNode>) {
  const node = useStudioStore((state) => state.nodes.find((entry) => entry.id === id));
  const selected = useStudioStore((state) => state.selectedNodeId === id);
  return (
    <article className={`flow-card flow-${type}${selected ? ' flow-selected' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <span className="node-category">{type}</span>
      <strong>{node?.title}</strong>
      <p>{node?.text || '暂无内容'}</p>
      <Handle type="source" position={Position.Right} />
    </article>
  );
}

function VisualNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="visual" />; }
function ProseNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="prose" />; }
function SoundNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="sound" />; }
function FrameNode(props: NodeProps<FlowNode>) { return <NodeCard {...props} type="frame" />; }
const nodeTypes = { visual: VisualNode, prose: ProseNode, sound: SoundNode, frame: FrameNode };

function flowNodesFor(nodes: CanvasNode[], shot: Shot): FlowNode[] {
  return nodes.flatMap<FlowNode>((node) => {
    if (node.sourceShotId !== shot.id || !node.slotRole) return [];
    const type = rendererByKind[node.kind];
    if (!type) return [];
    // React Flow 要求传入空载荷，领域内容由节点标识从工作台读取。
    return [{ id: node.id, type, position: positions[node.slotRole], data: {} }];
  });
}

function ShotGraph({ shot }: { shot: Shot }) {
  const [nodes, , onNodesChange] = useNodesState(flowNodesFor(useStudioStore.getState().nodes, shot));
  const bindings = useStudioStore((state) => state.bindings);
  const selectNode = useStudioStore((state) => state.selectNode);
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

export function ProCanvas() {
  const shot = useStudioStore((state) => state.shot);
  const node = useStudioStore((state) => state.nodes.find((entry) => entry.id === state.selectedNodeId));
  const saveParams = useStudioStore((state) => state.saveParams);

  return (
    <section aria-label="Pro Canvas">
      <div className="heading-row"><div><p className="eyebrow">专业画布</p><h1>{shot.title}</h1></div></div>
      <div className="canvas-grid">
        <div className="canvas"><ShotGraph key={shot.id} shot={shot} /></div>
        <aside className="canvas-panel">
          {node
            ? <><h2>{node.title}</h2><CanonicalParamForm key={node.id} params={node.params} pinned={node.state.pinned}
              onSave={(params) => saveParams(node.id, params)} /></>
            : <p>选中画布节点后可编辑生成参数。</p>}
        </aside>
      </div>
    </section>
  );
}
