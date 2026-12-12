import assert from 'node:assert/strict';
import test from 'node:test';
import { engineRefSchema } from '@ai-drama-studio/contracts';
import type { Binding, EngineCapability, Shot } from '@ai-drama-studio/contracts';
import {
  computeDirty, detectCycle, estimateShotCost, projectShotToNodes, reflectNodesToShot, shouldRecompute, validateKindIntent,
} from '../src/index.ts';
import type { CanvasNode } from '../src/index.ts';

const engineRef = { engineId: 'cn.test.image' };
const shot: Shot = {
  id: 'shot-1', episodeId: 'episode-1', position: 0, title: '站台', script: '等待末班车。',
  storyboard: '慢推站台。', dialogue: '车快到了。', shotSize: 'wide', shotAngle: 'low',
  durationSeconds: 5, primaryArtifactId: null, status: 'draft',
};

function bind(sourceNodeId: string, targetNodeId: string, position = 0): Binding {
  return { sourceNodeId, targetNodeId, inputSlot: 'visual', position };
}

test('验证合法组合和强制引擎规则', () => {
  assert.deepEqual(validateKindIntent('visual', 'produce', engineRef), { valid: true });
  assert.deepEqual(validateKindIntent('visual', 'produce'), { valid: false, reason: 'engine_required' });
  assert.deepEqual(validateKindIntent('visual', 'import'), { valid: true });
  assert.deepEqual(validateKindIntent('visual', 'import', engineRef), { valid: false, reason: 'engine_forbidden' });
  assert.deepEqual(validateKindIntent('frame', 'compose'), { valid: false, reason: 'kind_intent_mismatch' });
});

test('环检测支持无边、孤立分量、平行绑定和自环', () => {
  assert.equal(detectCycle([]), false);
  assert.equal(detectCycle([bind('a', 'b'), bind('a', 'b', 1), bind('c', 'd')]), false);
  assert.equal(detectCycle([bind('a', 'b'), bind('c', 'd'), bind('d', 'e'), bind('e', 'c')]), true);
  assert.equal(detectCycle([bind('a', 'a')]), true);
});

test('修订号或依赖快照变化时置脏，固定节点仅禁止自动重算', () => {
  const state = { rev: 2, pinned: false, consumed: { rev: 2, upstreamRevs: { a: 0 } } };
  assert.equal(computeDirty(state, { a: 0 }), false);
  assert.equal(computeDirty({ ...state, rev: 3 }, { a: 0 }), true);
  assert.equal(computeDirty({ ...state, consumed: null }, { a: 0 }), true);
  assert.equal(computeDirty(state, { a: 1 }), true);
  assert.equal(computeDirty(state, { a: null }), true);
  assert.equal(computeDirty(state, {}), true);
  assert.equal(computeDirty(state, { a: 0, b: 0 }), true);
  const pinned = { ...state, pinned: true };
  assert.equal(computeDirty(pinned, { a: 0 }), false);
  assert.equal(computeDirty(pinned, { a: 1 }), true);
  assert.equal(shouldRecompute(pinned, { a: 1 }), false);
  assert.equal(shouldRecompute(state, { a: 1 }), true);
  assert.equal(shouldRecompute(state, { a: 0 }), false);
});

test('受管槽位产出合法节点组合并允许传入区域引擎引用', () => {
  const nodes = projectShotToNodes(shot, [], { keyframe: engineRef });
  assert.deepEqual(nodes.map(({ slotRole, kind, intent }) => [slotRole, kind, intent]), [
    ['script', 'script', 'draft'], ['keyframe', 'visual', 'produce'],
    ['motion', 'visual', 'produce'], ['voice', 'sound', 'produce'],
  ]);
  for (const node of nodes) {
    assert.deepEqual(validateKindIntent(node.kind, node.intent, node.engineRef), { valid: true });
    if (node.intent === 'produce') assert.equal(engineRefSchema.safeParse(node.engineRef).success, true);
  }
  assert.deepEqual(nodes.find((node) => node.slotRole === 'keyframe')?.engineRef, engineRef);
});

test('重投影修复失效的未固定槽位并保留已有合法配置', () => {
  const nodes = projectShotToNodes(shot, []);
  const legacy = nodes.map((node) => {
    if (node.slotRole === 'motion') return { ...node, kind: 'video', intent: 'compose' } as unknown as CanvasNode;
    if (node.slotRole === 'keyframe') return { ...node, engineRef };
    return node;
  });
  const updated = projectShotToNodes(shot, legacy);
  const motion = updated.find((node) => node.slotRole === 'motion');
  assert.equal(motion?.kind, 'visual');
  assert.equal(motion?.intent, 'produce');
  assert.equal(motion?.state.rev, 1);
  assert.deepEqual(updated.find((node) => node.slotRole === 'keyframe')?.engineRef, engineRef);
});

test('展开幂等，固定节点只置脏，自由节点与其他镜头节点保持原值', () => {
  const nodes = projectShotToNodes(shot, []);
  const script = nodes.find((node) => node.slotRole === 'script')!;
  const motion = nodes.find((node) => node.slotRole === 'motion')!;
  assert.equal(nodes.length, 4);
  assert.deepEqual(projectShotToNodes(shot, nodes), nodes);
  const pinned: CanvasNode = {
    ...script, text: '手工编辑', state: {
      ...script.state, dirty: false, pinned: true, rev: 4, primaryArtifactId: 'locked-output', status: 'ready',
    },
  };
  const { sourceShotId, slotRole, ...freeNode } = script;
  assert.equal(sourceShotId, shot.id);
  assert.equal(slotRole, 'script');
  const orphan: CanvasNode = { ...motion, id: 'orphan', sourceShotId: 'missing' };
  const other = nodes.filter((node) => node.id !== script.id);
  const revised = projectShotToNodes({ ...shot, script: '新剧本', durationSeconds: 9 }, [pinned, freeNode, orphan, ...other]);
  assert.deepEqual(revised[0], { ...pinned, state: { ...pinned.state, dirty: true } });
  assert.equal(revised[1], freeNode);
  assert.equal(revised[2], orphan);
  assert.equal(revised.find((node) => node.id === motion.id)?.params.durationSeconds, 9);
  assert.equal(revised.find((node) => node.id === motion.id)?.state.rev, 1);

  const collision = projectShotToNodes(shot, [freeNode]);
  assert.equal(collision[0], freeNode);
  assert.equal(new Set(collision.map(({ id }) => id)).size, 5);
  assert.deepEqual(projectShotToNodes(shot, collision), collision);
});

test('画布仅回写主镜头产物和状态，保留剧本、分镜与对白', () => {
  const nodes = projectShotToNodes(shot, []).map((node) => ({
    ...node, text: '不得写回', state: {
      ...node.state, status: 'ready' as const, primaryArtifactId: node.slotRole === 'motion' ? 'main' : 'auxiliary',
    },
  }));
  assert.deepEqual(reflectNodesToShot(shot, nodes), { ...shot, status: 'ready', primaryArtifactId: 'main' });
  assert.equal(reflectNodesToShot(shot, nodes.filter((node) => node.slotRole !== 'motion')), shot);
});

test('按参考图数量档位累计整数算力点和微元', () => {
  const capability: EngineCapability = {
    engineId: 'cn.test.image', regions: ['cn'], mediaKind: 'image', maxReferenceCount: 5,
    pricing: {
      currency: 'CNY', computePoints: 10, costMicros: 100,
      referenceSurcharge: [{ upTo: 2, computePoints: 2, costMicros: 20 }, { upTo: 5, computePoints: 6, costMicros: 60 }],
    },
  };
  for (const count of [0, 1]) {
    assert.deepEqual(estimateShotCost(capability, count), { currency: 'CNY', computePoints: 10, costMicros: 100 });
  }
  assert.deepEqual(estimateShotCost(capability, 2), { currency: 'CNY', computePoints: 12, costMicros: 120 });
  for (const count of [3, 5]) {
    assert.deepEqual(estimateShotCost(capability, count), { currency: 'CNY', computePoints: 16, costMicros: 160 });
  }
  assert.throws(() => estimateShotCost(capability, 6), RangeError);
  assert.throws(() => estimateShotCost(capability, 1.25), RangeError);
  assert.throws(() => estimateShotCost({ ...capability, pricing: { ...capability.pricing, costMicros: Number.MAX_SAFE_INTEGER } }, 2), RangeError);
});
