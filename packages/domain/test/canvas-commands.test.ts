import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GraphCommandValidationError, hasTopologyOrContentMutation, isProtectedManagedBinding,
  simulateCanvasCommands,
} from '../src/index.ts';
import type { CanvasNode } from '../src/index.ts';

function baseNodes(): CanvasNode[] {
  return [
    {
      id: 'shot1:script', kind: 'script', intent: 'draft', sourceShotId: 'shot1', slotRole: 'script',
      title: '分镜文案', text: '雨夜站台', params: {}, posX: 0, posY: 0, groupId: null,
      state: { rev: 1, dirty: false, pinned: false, consumed: null, status: 'ready', primaryArtifactId: null },
    },
    {
      id: 'shot1:keyframe', kind: 'visual', intent: 'produce', sourceShotId: 'shot1', slotRole: 'keyframe',
      title: '首帧', text: '雨夜', params: {}, engineRef: { engineId: 'cn.zhipu.cogview-3-flash' },
      posX: 250, posY: 0, groupId: null,
      state: { rev: 1, dirty: false, pinned: false, consumed: null, status: 'ready', primaryArtifactId: 'art-kf' },
    },
    {
      id: 'shot1:voice', kind: 'sound', intent: 'produce', sourceShotId: 'shot1', slotRole: 'voice',
      title: '人声', text: '台词', params: {}, engineRef: { engineId: 'cn.mock.voice' },
      posX: 250, posY: 180, groupId: null,
      state: { rev: 1, dirty: false, pinned: false, consumed: null, status: 'ready', primaryArtifactId: null },
    },
    {
      id: 'shot1:motion', kind: 'visual', intent: 'produce', sourceShotId: 'shot1', slotRole: 'motion',
      title: '动态精渲', text: '推镜', params: {}, engineRef: { engineId: 'cn.zhipu.cogvideox-flash' },
      posX: 500, posY: 90, groupId: null,
      state: { rev: 1, dirty: false, pinned: false, consumed: null, status: 'ready', primaryArtifactId: null },
    },
  ];
}

const baseBindings = [
  { sourceNodeId: 'shot1:script', targetNodeId: 'shot1:keyframe', inputSlot: 'story', position: 0 },
  { sourceNodeId: 'shot1:keyframe', targetNodeId: 'shot1:motion', inputSlot: 'image', position: 0 },
  { sourceNodeId: 'shot1:voice', targetNodeId: 'shot1:motion', inputSlot: 'audio', position: 0 },
];

const engineMedia = new Map([
  ['cn.zhipu.cogview-3-flash', 'image' as const],
  ['cn.zhipu.cogvideox-flash', 'video' as const],
  ['cn.mock.voice', 'audio' as const],
]);

test('F17–F20/F25 端口兼容矩阵、3 条受管主干保护、批量成环拦截与删除预览', () => {
  const nodes = baseNodes();
  assert.equal(isProtectedManagedBinding(nodes[0], nodes[1], 'story'), true);
  assert.equal(isProtectedManagedBinding(nodes[1], nodes[3], 'image'), true);
  assert.equal(isProtectedManagedBinding(nodes[2], nodes[3], 'audio'), true);

  // 1) 纯布局和分组不算拓扑/内容修改（允许在活跃 Run 期间执行）
  assert.equal(hasTopologyOrContentMutation([{ type: 'move_nodes', moves: [{ nodeId: 'a', posX: 10, posY: 20 }] }]), false);
  assert.equal(hasTopologyOrContentMutation([{ type: 'delete_group', groupId: 'g1' }]), false);
  assert.equal(hasTopologyOrContentMutation([{ type: 'create_binding', binding: { sourceNodeId: 'a', targetNodeId: 'b', inputSlot: 'prompt', position: 0 } }]), true);

  // 2) 创建镜头级自主节点 + 画布级自主节点并建立合法连线
  const sim = simulateCanvasCommands({
    canvasId: 'c1',
    nodes,
    bindings: baseBindings,
    groups: [],
    engineMediaKindById: engineMedia,
    validShotIds: new Set(['shot1']),
  }, [
    {
      type: 'create_node', nodeId: 'auto-note', kind: 'prose', intent: 'import',
      title: '自主提示词增强', text: '冷蓝电影质感', sourceShotId: 'shot1', posX: 20, posY: 260,
    },
    {
      type: 'create_node', nodeId: 'auto-ref', kind: 'visual', intent: 'import',
      title: '自主参考图', text: '', posX: 20, posY: 380,
    },
    {
      type: 'create_binding',
      binding: { sourceNodeId: 'auto-note', targetNodeId: 'shot1:keyframe', inputSlot: 'prompt', position: 0 },
    },
    {
      type: 'create_binding',
      binding: { sourceNodeId: 'auto-ref', targetNodeId: 'shot1:keyframe', inputSlot: 'reference', position: 0 },
    },
  ]);
  assert.deepEqual(sim.createdNodeIds, ['auto-note', 'auto-ref']);
  assert.equal(sim.createdBindings.length, 2);
  assert.ok(sim.affectedDownstreamNodeIds.includes('shot1:motion'));

  // 3) 拒绝类型不符（音频连到图像 reference 端口）
  assert.throws(() => simulateCanvasCommands({
    canvasId: 'c1', nodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    { type: 'create_binding', binding: { sourceNodeId: 'shot1:voice', targetNodeId: 'shot1:keyframe', inputSlot: 'reference', position: 0 } },
  ]), (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'port_type_mismatch');

  // 4) 拒绝删除 3 条受管主干绑定与受管节点
  for (const b of baseBindings) {
    assert.throws(() => simulateCanvasCommands({
      canvasId: 'c1', nodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
    }, [
      { type: 'delete_binding', sourceNodeId: b.sourceNodeId, targetNodeId: b.targetNodeId, inputSlot: b.inputSlot },
    ]), (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'managed_binding_protected');
  }
  assert.throws(() => simulateCanvasCommands({
    canvasId: 'c1', nodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    { type: 'delete_nodes', nodeIds: ['shot1:keyframe'] },
  ]), (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'managed_node_protected');

  // 5) 批量连线形成环被原子拦截（G05）
  assert.throws(() => simulateCanvasCommands({
    canvasId: 'c1', nodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    { type: 'create_node', nodeId: 'p1', kind: 'prose', intent: 'import', title: 'P1', text: '', posX: 0, posY: 300 },
    { type: 'create_node', nodeId: 'p2', kind: 'prose', intent: 'import', title: 'P2', text: '', posX: 100, posY: 300 },
    { type: 'create_binding', binding: { sourceNodeId: 'p1', targetNodeId: 'p2', inputSlot: 'context', position: 0 } },
    { type: 'create_binding', binding: { sourceNodeId: 'p2', targetNodeId: 'p1', inputSlot: 'context', position: 0 } },
  ]), (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'cycle_detected');

  // 6) 删除自主节点同步收集级联绑定与受影响下游，并通过 restore_nodes 完整恢复（G04 / F20 / F23）
  const nodesAfterCreate = [...sim.nextNodes.values()];
  const deleted = simulateCanvasCommands({
    canvasId: 'c1', nodes: nodesAfterCreate, bindings: sim.nextBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    { type: 'delete_nodes', nodeIds: ['auto-note'] },
  ]);
  assert.deepEqual(deleted.deletedNodeIds, ['auto-note']);
  assert.equal(deleted.removedBindings.length, 1);
  assert.equal(deleted.nextBindings.some((b) => b.sourceNodeId === 'auto-note'), false);

  const restored = simulateCanvasCommands({
    canvasId: 'c1',
    nodes: [...deleted.nextNodes.values()],
    deletedAutonomousNodes: [sim.nextNodes.get('auto-note')!],
    bindings: deleted.nextBindings,
    groups: [],
    engineMediaKindById: engineMedia,
  }, [
    {
      type: 'restore_nodes',
      nodes: [{ nodeId: 'auto-note', posX: 30, posY: 270 }],
      bindings: deleted.removedBindings,
    },
  ]);
  assert.deepEqual(restored.restoredNodeIds, ['auto-note']);
  assert.equal(restored.nextBindings.some((b) => b.sourceNodeId === 'auto-note' && b.targetNodeId === 'shot1:keyframe'), true);

  // 7) 分组创建、delta 批移与解组均不改动 node_binding 也不标 dirty（F25）
  const grouped = simulateCanvasCommands({
    canvasId: 'c1', nodes: nodesAfterCreate, bindings: sim.nextBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    {
      type: 'create_group', groupId: 'grp-1', title: '风格辅助组', color: 'sage',
      posX: 0, posY: 220, width: 320, height: 260, nodeIds: ['auto-note', 'auto-ref'],
    },
    { type: 'update_group', groupId: 'grp-1', delta: { dx: 100, dy: -20 } },
    { type: 'delete_group', groupId: 'grp-1' },
  ]);
  assert.equal(grouped.nextNodes.get('auto-note')?.posX, 120);
  assert.equal(grouped.nextNodes.get('auto-note')?.posY, 240);
  assert.equal(grouped.nextNodes.get('auto-note')?.groupId, null);
  assert.equal(grouped.contentDirtyNodeIds.size, 0);
  assert.equal(grouped.nextBindings.length, sim.nextBindings.length);
});

test('阶段三审查回归：引擎媒体兼容、同批组合命令净差量、失效镜头归属清理与锁定下游预览', () => {
  const nodes = baseNodes();
  // 1) P1-4：sound 节点禁止绑定图像引擎，keyframe 禁止切视频引擎
  assert.throws(() => simulateCanvasCommands({
    canvasId: 'c1', nodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    {
      type: 'create_node', nodeId: 'bad-sound', kind: 'sound', intent: 'produce',
      title: '错配音频', text: '', engineRef: { engineId: 'cn.zhipu.cogview-3-flash' }, posX: 0, posY: 300,
    },
  ]), (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'invalid_engine');

  assert.throws(() => simulateCanvasCommands({
    canvasId: 'c1', nodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    { type: 'update_node', nodeId: 'shot1:keyframe', engineRef: { engineId: 'cn.zhipu.cogvideox-flash' } },
  ]), (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'invalid_engine');

  // 自主图像节点连入 keyframe[reference] 后切换为视频引擎必须被拦截
  const withImgRef = simulateCanvasCommands({
    canvasId: 'c1', nodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    {
      type: 'create_node', nodeId: 'auto-img', kind: 'visual', intent: 'produce',
      title: '参考图', text: '', engineRef: { engineId: 'cn.zhipu.cogview-3-flash' }, posX: 0, posY: 300,
    },
    {
      type: 'create_binding',
      binding: { sourceNodeId: 'auto-img', targetNodeId: 'shot1:keyframe', inputSlot: 'reference', position: 0 },
    },
  ]);
  assert.throws(() => simulateCanvasCommands({
    canvasId: 'c1',
    nodes: [...withImgRef.nextNodes.values()],
    bindings: withImgRef.nextBindings,
    groups: [],
    engineMediaKindById: engineMedia,
  }, [
    { type: 'update_node', nodeId: 'auto-img', engineRef: { engineId: 'cn.zhipu.cogvideox-flash' } },
  ]), (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'port_type_mismatch');

  // 2) P0-2：同批 delete_binding + create_binding、delete_nodes + restore_nodes、create + delete + restore
  const combo = simulateCanvasCommands({
    canvasId: 'c1',
    nodes: [...withImgRef.nextNodes.values()],
    bindings: withImgRef.nextBindings,
    groups: [],
    engineMediaKindById: engineMedia,
  }, [
    { type: 'delete_binding', sourceNodeId: 'auto-img', targetNodeId: 'shot1:keyframe', inputSlot: 'reference' },
    { type: 'create_binding', binding: { sourceNodeId: 'auto-img', targetNodeId: 'shot1:keyframe', inputSlot: 'reference', position: 0 } },
    { type: 'delete_nodes', nodeIds: ['auto-img'] },
    {
      type: 'restore_nodes',
      nodes: [{ nodeId: 'auto-img', posX: 88, posY: 99 }],
      bindings: [{ sourceNodeId: 'auto-img', targetNodeId: 'shot1:keyframe', inputSlot: 'reference', position: 0 }],
    },
    { type: 'create_node', nodeId: 'ephemeral', kind: 'prose', intent: 'import', title: '临时', text: 'A', posX: 10, posY: 10 },
    { type: 'delete_nodes', nodeIds: ['ephemeral'] },
    { type: 'restore_nodes', nodes: [{ nodeId: 'ephemeral', posX: 20, posY: 30 }] },
  ]);
  assert.deepEqual(combo.deletedNodeIds, []);
  assert.deepEqual(combo.restoredNodeIds, []);
  assert.deepEqual(combo.createdNodeIds, ['ephemeral']);
  assert.deepEqual(combo.removedBindings, []);
  assert.deepEqual(combo.createdBindings, []);
  assert.equal(combo.nextNodes.get('ephemeral')?.posX, 20);

  // 3) P1-5 & P0-2：恢复已删节点时旧镜头失效则清 sourceShotId，且同批 update_node 保留并进入 revBumpNodeIds
  const archivedShotNode: CanvasNode = {
    id: 'old-auto', kind: 'prose', intent: 'import', sourceShotId: 'deleted-shot',
    title: '旧词', text: '旧', params: {}, posX: 0, posY: 0, groupId: null,
    state: { rev: 2, dirty: false, pinned: false, consumed: null, status: 'ready', primaryArtifactId: null },
  };
  const restoredWithEdit = simulateCanvasCommands({
    canvasId: 'c1',
    nodes,
    deletedAutonomousNodes: [archivedShotNode],
    bindings: baseBindings,
    groups: [],
    validShotIds: new Set(['shot1']),
    engineMediaKindById: engineMedia,
  }, [
    { type: 'restore_nodes', nodes: [{ nodeId: 'old-auto', posX: 50, posY: 60 }] },
    { type: 'update_node', nodeId: 'old-auto', title: '新词', text: '新内容' },
  ]);
  assert.deepEqual(restoredWithEdit.restoredNodeIds, ['old-auto']);
  assert.equal(restoredWithEdit.nextNodes.get('old-auto')?.sourceShotId, undefined);
  assert.equal(restoredWithEdit.nextNodes.get('old-auto')?.title, '新词');
  assert.equal(restoredWithEdit.revBumpNodeIds.has('old-auto'), true);

  // 4) P2-7：下游已锁定节点准确出现在 skippedPinnedNodeIds 预览中
  const pinnedNodes = baseNodes();
  pinnedNodes[3]!.state.pinned = true;
  const pinnedPreview = simulateCanvasCommands({
    canvasId: 'c1', nodes: pinnedNodes, bindings: baseBindings, groups: [], engineMediaKindById: engineMedia,
  }, [
    { type: 'update_node', nodeId: 'shot1:keyframe', text: '新首帧描述' },
  ]);
  assert.ok(pinnedPreview.affectedDownstreamNodeIds.includes('shot1:motion'));
  assert.deepEqual(pinnedPreview.skippedPinnedNodeIds, ['shot1:motion']);
});
