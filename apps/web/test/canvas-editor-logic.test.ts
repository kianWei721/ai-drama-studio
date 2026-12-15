import assert from 'node:assert/strict';
import test from 'node:test';
import type { Binding, GraphCommand } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';
import {
  adaptHistoryEntryForDirection, buildPasteCommands, computeGroupBounds, MAX_UNDO_STEPS,
  popCanvasRedo, popCanvasUndo, pushCanvasHistory, resolveCompatibleInputSlot, zoomToLodTier,
} from '../src/canvas-editor-logic.ts';
import type { CanvasHistoryState } from '../src/canvas-editor-logic.ts';

function sampleNode(overrides: Partial<CanvasNode> & { id: string }): CanvasNode {
  return {
    kind: 'prose',
    intent: 'import',
    title: overrides.id,
    text: '示例文本',
    params: {},
    posX: 100,
    posY: 120,
    groupId: null,
    state: { rev: 1, dirty: false, pinned: false, consumed: null, status: 'ready', primaryArtifactId: null },
    ...overrides,
  };
}

test('F23 50 步差量撤销/重做栈上限与新操作清重做栈，支持节点/分组 ID 适配', () => {
  let state: CanvasHistoryState = { undoStack: [], redoStack: [] };
  for (let i = 1; i <= 55; i += 1) {
    state = pushCanvasHistory(state, {
      id: `h-${i}`,
      label: `step-${i}`,
      forward: [{ type: 'move_nodes', moves: [{ nodeId: 'n1', posX: i, posY: i }] }],
      inverse: [{ type: 'move_nodes', moves: [{ nodeId: 'n1', posX: i - 1, posY: i - 1 }] }],
    });
  }
  assert.equal(state.undoStack.length, MAX_UNDO_STEPS);
  assert.equal(state.undoStack[0]?.id, 'h-6');
  assert.equal(state.undoStack[49]?.id, 'h-55');
  assert.equal(state.redoStack.length, 0);

  const u1 = popCanvasUndo(state);
  assert.equal(u1.entry?.id, 'h-55');
  assert.equal(u1.next.undoStack.length, 49);
  assert.equal(u1.next.redoStack.length, 1);

  const r1 = popCanvasRedo(u1.next);
  assert.equal(r1.entry?.id, 'h-55');
  assert.equal(r1.next.undoStack.length, 50);
  assert.equal(r1.next.redoStack.length, 0);

  // 新写入必须清空 redoStack
  const u2 = popCanvasUndo(r1.next);
  const afterNew = pushCanvasHistory(u2.next, {
    id: 'h-new',
    label: 'new',
    forward: [{ type: 'move_nodes', moves: [{ nodeId: 'n1', posX: 99, posY: 99 }] }],
    inverse: [{ type: 'move_nodes', moves: [{ nodeId: 'n1', posX: 0, posY: 0 }] }],
  });
  assert.equal(afterNew.redoStack.length, 0);

  // 重做曾新建并撤销软删的节点应自动转为 restore_nodes，防撞 node_canvas_pk
  const createEntry = {
    id: 'h-create',
    label: '新建节点',
    forward: [
      { type: 'create_node', nodeId: 'n-new', kind: 'prose', intent: 'import', title: '词', text: '', posX: 10, posY: 20, groupId: null },
      { type: 'create_binding', binding: { sourceNodeId: 'n-new', targetNodeId: 'n-target', inputSlot: 'prompt', position: 0 } },
    ] as GraphCommand[],
    inverse: [{ type: 'delete_nodes', nodeIds: ['n-new'] }] as GraphCommand[],
  };
  const adaptedRedo = adaptHistoryEntryForDirection(createEntry, 'redo', () => 'unused');
  assert.equal(adaptedRedo.commandsToRun.length, 1);
  assert.equal(adaptedRedo.commandsToRun[0]?.type, 'restore_nodes');

  // 撤销解组（重新 create_group）应分配新 groupId 并同步改写配对 delete_group
  const ungroupEntry = {
    id: 'h-ungroup',
    label: '解组',
    forward: [{ type: 'delete_group', groupId: 'g-old' }] as GraphCommand[],
    inverse: [{ type: 'create_group', groupId: 'g-old', title: '组', color: 'sage', posX: 0, posY: 0, width: 200, height: 180, nodeIds: ['n1'] }] as GraphCommand[],
  };
  const adaptedUndo = adaptHistoryEntryForDirection(ungroupEntry, 'undo', () => 'g-fresh-2');
  assert.equal(adaptedUndo.commandsToRun[0]?.type, 'create_group');
  if (adaptedUndo.commandsToRun[0]?.type === 'create_group') {
    assert.equal(adaptedUndo.commandsToRun[0].groupId, 'g-fresh-2');
  }
  assert.equal(adaptedUndo.updatedEntry.forward[0]?.type, 'delete_group');
  if (adaptedUndo.updatedEntry.forward[0]?.type === 'delete_group') {
    assert.equal(adaptedUndo.updatedEntry.forward[0].groupId, 'g-fresh-2');
  }
});

test('F22 复制/粘贴生成新 ID 且只保留选中集合内部连线，绝不复制外部连线', () => {
  const nA = sampleNode({ id: 'a', kind: 'prose', title: '节点A', posX: 10, posY: 20 });
  const nB = sampleNode({ id: 'b', kind: 'prose', title: '节点B', posX: 250, posY: 20 });
  const nExt = sampleNode({ id: 'ext', kind: 'visual', intent: 'produce', engineRef: { engineId: 'cn.img' }, title: '外部节点' });
  const bindings: Binding[] = [
    { sourceNodeId: 'a', targetNodeId: 'b', inputSlot: 'context', position: 0 },
    { sourceNodeId: 'b', targetNodeId: 'ext', inputSlot: 'prompt', position: 0 },
  ];
  let seq = 0;
  const built = buildPasteCommands({
    selectedIds: ['a', 'b'],
    nodes: [nA, nB, nExt],
    bindings,
    positionsById: new Map([['a', { x: 10, y: 20 }], ['b', { x: 250, y: 20 }]]),
    nextId: () => `copy-${++seq}`,
    offset: { dx: 40, dy: 60 },
  });
  assert.deepEqual(built.createdNodeIds, ['copy-1', 'copy-2']);
  const bindingCmds = built.forward.filter((c) => c.type === 'create_binding');
  assert.equal(bindingCmds.length, 1);
  if (bindingCmds[0]?.type === 'create_binding') {
    assert.equal(bindingCmds[0].binding.sourceNodeId, 'copy-1');
    assert.equal(bindingCmds[0].binding.targetNodeId, 'copy-2');
    assert.equal(bindingCmds[0].binding.inputSlot, 'context');
  }
  assert.deepEqual(built.inverse, [{ type: 'delete_nodes', nodeIds: ['copy-1', 'copy-2'] }]);
});

test('F18/F19/F25/F26 端口自动匹配、三档缩放 LOD 与分组外接框计算', () => {
  const textNode = sampleNode({ id: 't1', kind: 'prose' });
  const audioNode = sampleNode({ id: 's1', kind: 'sound' });
  const imgNode = sampleNode({ id: 'v1', kind: 'visual', intent: 'produce', engineRef: { engineId: 'cn.img' } });
  const engineMedia = new Map([['cn.img', 'image' as const]]);

  assert.equal(resolveCompatibleInputSlot(textNode, imgNode, [], null, engineMedia).slot, 'prompt');
  assert.equal(resolveCompatibleInputSlot(audioNode, imgNode, [], null, engineMedia).slot, null);
  assert.equal(
    resolveCompatibleInputSlot(
      textNode,
      imgNode,
      [{ sourceNodeId: 'other', targetNodeId: 'v1', inputSlot: 'prompt', position: 0 }],
      'prompt',
      engineMedia,
    ).slot,
    null,
  );

  assert.equal(zoomToLodTier(0.25), 'micro');
  assert.equal(zoomToLodTier(0.39), 'micro');
  assert.equal(zoomToLodTier(0.4), 'compact');
  assert.equal(zoomToLodTier(0.69), 'compact');
  assert.equal(zoomToLodTier(0.7), 'detail');
  assert.equal(zoomToLodTier(1.2), 'detail');

  const bounds = computeGroupBounds([{ x: 100, y: 200 }, { x: 400, y: 300 }], 30);
  assert.equal(bounds.posX, 70);
  assert.equal(bounds.posY, 146);
  assert.ok(bounds.width >= 584);
  assert.ok(bounds.height >= 336);
});
