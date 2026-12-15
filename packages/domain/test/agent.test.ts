import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Binding, MediaKind } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '../src/index.ts';
import {
  GraphCommandValidationError,
  canonicalizeAgentBaseState,
  classifyBatchItemRecovery,
  compileGraphPatchPlan,
  compileReplaceReferencesPlan,
  compileUpdatePromptsPlan,
} from '../src/index.ts';

const engineMedia = new Map<string, MediaKind>([
  ['cn.zhipu.cogview-3-flash', 'image'],
  ['cn.zhipu.cogvideox-flash', 'video'],
  ['cn.zhipu.glm-5-3-flash', 'text'],
]);

function makeNode(overrides: Partial<CanvasNode> & Pick<CanvasNode, 'id' | 'title'>): CanvasNode {
  return {
    kind: 'visual',
    intent: 'produce',
    text: '示例镜头画面',
    params: { prompt: '原始提示词', referenceArtifactIds: ['art_old'] },
    engineRef: { engineId: 'cn.zhipu.cogview-3-flash' },
    posX: 100,
    posY: 100,
    groupId: null,
    state: {
      rev: 1,
      dirty: false,
      pinned: false,
      consumed: null,
      status: 'ready',
      primaryArtifactId: 'art_cur',
    },
    ...overrides,
  };
}

describe('阶段 ④ 受控画布 Agent 领域逻辑', () => {
  test('canonicalizeAgentBaseState 对 canvasRev、节点 rev 与 pinned 变化敏感', () => {
    const n1 = makeNode({ id: 'n1', title: '节点一' });
    const n2 = makeNode({ id: 'n2', title: '节点二' });
    const bindings: Binding[] = [{ sourceNodeId: 'n1', targetNodeId: 'n2', inputSlot: 'reference', position: 0 }];

    const base = canonicalizeAgentBaseState(1, [n1, n2], bindings);
    const sameReordered = canonicalizeAgentBaseState(1, [n2, n1], bindings);
    assert.equal(base, sameReordered);

    const canvasRevChanged = canonicalizeAgentBaseState(2, [n1, n2], bindings);
    assert.notEqual(base, canvasRevChanged);

    // Worker 异步更新 node_state.rev 不改 canvas.rev，但摘要必须变化
    const workerRevChanged = canonicalizeAgentBaseState(1, [{ ...n1, state: { ...n1.state, rev: 2 } }, n2], bindings);
    assert.notEqual(base, workerRevChanged);

    const pinnedChanged = canonicalizeAgentBaseState(1, [{ ...n1, state: { ...n1.state, pinned: true } }, n2], bindings);
    assert.notEqual(base, pinnedChanged);
  });

  test('compileReplaceReferencesPlan 跳过已锁定节点并正确计算下游影响与执行范围', () => {
    const kf1 = makeNode({ id: 'kf1', title: '镜1首帧', sourceShotId: 's1', slotRole: 'keyframe' });
    const kf2Pinned = makeNode({
      id: 'kf2',
      title: '镜2首帧（锁定）',
      sourceShotId: 's2',
      slotRole: 'keyframe',
      state: { rev: 2, dirty: false, pinned: true, consumed: null, status: 'ready', primaryArtifactId: 'art_2' },
    });
    const motion1 = makeNode({
      id: 'm1',
      title: '镜1动态',
      sourceShotId: 's1',
      slotRole: 'motion',
      engineRef: { engineId: 'cn.zhipu.cogvideox-flash' },
    });
    const bindings: Binding[] = [
      { sourceNodeId: 'kf1', targetNodeId: 'm1', inputSlot: 'image', position: 0 },
    ];

    const plan = compileReplaceReferencesPlan({
      canvasId: 'cv1',
      nodes: [kf1, kf2Pinned, motion1],
      bindings,
      groups: [],
      engineMediaKindById: engineMedia,
    }, {
      targetNodeIds: ['kf1', 'kf2'],
      referenceArtifactIds: ['art_new'],
      includeExecution: true,
    });

    assert.equal(plan.noOp, false);
    assert.deepEqual(plan.commandsPreview.updatedNodeIds, ['kf1']);
    assert.deepEqual(plan.commandsPreview.affectedDownstreamNodeIds, ['m1']);
    assert.deepEqual(plan.skippedPinnedItems, [
      { nodeId: 'kf2', nodeTitle: '镜2首帧（锁定）', reason: 'direct_target_pinned' },
    ]);
    // 绝不自动扩展全图：仅包含被修改且未锁定的目标节点 kf1
    assert.deepEqual(plan.executionScopeNodeIds, ['kf1']);
    assert.deepEqual(plan.nextNodes.get('kf1')?.params.referenceArtifactIds, ['art_new']);
    assert.deepEqual(plan.nextNodes.get('kf2')?.params.referenceArtifactIds, ['art_old']);
  });

  test('全部目标均已锁定时返回 noOp 预览且不报错', () => {
    const pinnedNode = makeNode({
      id: 'kf_locked',
      title: '锁定首帧',
      state: { rev: 1, dirty: false, pinned: true, consumed: null, status: 'ready', primaryArtifactId: null },
    });
    const plan = compileUpdatePromptsPlan({
      canvasId: 'cv1',
      nodes: [pinnedNode],
      bindings: [],
      groups: [],
      engineMediaKindById: engineMedia,
    }, {
      targetNodeIds: ['kf_locked'],
      promptAppend: '增强细节',
      includeExecution: true,
    });

    assert.equal(plan.noOp, true);
    assert.deepEqual(plan.commands, []);
    assert.deepEqual(plan.executionScopeNodeIds, []);
    assert.equal(plan.skippedPinnedItems.length, 1);
  });

  test('compileGraphPatchPlan 复用环检测与受管连线保护', () => {
    const n1 = makeNode({ id: 'n1', title: '图1' });
    const n2 = makeNode({ id: 'n2', title: '图2' });
    const bindings: Binding[] = [
      { sourceNodeId: 'n1', targetNodeId: 'n2', inputSlot: 'reference', position: 0 },
    ];
    assert.throws(() => compileGraphPatchPlan({
      canvasId: 'cv1',
      nodes: [n1, n2],
      bindings,
      groups: [],
      engineMediaKindById: engineMedia,
    }, {
      commands: [{
        type: 'create_binding',
        binding: { sourceNodeId: 'n2', targetNodeId: 'n1', inputSlot: 'reference', position: 0 },
      }],
      skipPinnedTargets: true,
      executionScopeNodeIds: [],
    }), (error: unknown) => error instanceof GraphCommandValidationError && error.code === 'cycle_detected');
  });

  test('classifyBatchItemRecovery 严守 F36 先查后动，禁止盲目重放已计费与未退还冻结项', () => {
    // 1. 已完成结算 -> completed，不可重放
    const done = classifyBatchItemRecovery({
      phase: 'execution',
      currentStatus: 'unknown',
      proposalAppliedCanvasRev: 2,
      taskStatus: 'succeeded',
      hasReserve: true,
      hasSettle: true,
      hasRefund: false,
      queueJobState: 'completed',
    });
    assert.equal(done.nextStatus, 'completed');
    assert.equal(done.retryEligible, false);

    // 2. DB queued 但 BullMQ 作业缺失 -> 幂等补投原 Run，不二次建任务扣费
    const orphanQueued = classifyBatchItemRecovery({
      phase: 'execution',
      currentStatus: 'unknown',
      proposalAppliedCanvasRev: 2,
      taskStatus: 'queued',
      hasReserve: true,
      hasSettle: false,
      hasRefund: false,
      queueJobState: null,
    });
    assert.equal(orphanQueued.nextStatus, 'in_flight');
    assert.equal(orphanQueued.requeueExistingRun, true);
    assert.equal(orphanQueued.retryEligible, false);

    // 3. 任务失败且已退款 -> 可安全重试
    const refundedFail = classifyBatchItemRecovery({
      phase: 'execution',
      currentStatus: 'in_flight',
      proposalAppliedCanvasRev: 2,
      taskStatus: 'failed',
      hasReserve: true,
      hasSettle: false,
      hasRefund: true,
      queueJobState: 'completed',
    });
    assert.equal(refundedFail.nextStatus, 'failed');
    assert.equal(refundedFail.retryEligible, true);

    // 4. 任务失败但存在未退还冻结 -> 锁定 unknown，人工核查，严禁自动重试
    const unrefundedFail = classifyBatchItemRecovery({
      phase: 'execution',
      currentStatus: 'in_flight',
      proposalAppliedCanvasRev: 2,
      taskStatus: 'failed',
      hasReserve: true,
      hasSettle: false,
      hasRefund: false,
      queueJobState: 'completed',
    });
    assert.equal(unrefundedFail.nextStatus, 'unknown');
    assert.equal(unrefundedFail.retryEligible, false);
    assert.equal(unrefundedFail.requiresManualCheck, true);
  });
});
