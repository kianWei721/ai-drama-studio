import assert from 'node:assert/strict';
import test from 'node:test';
import type { Shot } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';
import {
  aggregateShotStatuses, mapTaskStatusToShotStatus, reconnectDelayMs,
  shouldAcceptClientTaskEvent, shouldApplyProductionRefresh,
} from '../src/run-progress.ts';

test('客户端任务进度单调门禁：终态不可回退、跨进程时钟漂移不丢终态、同毫秒乱序被拦截', () => {
  const t1 = '2026-12-14T10:00:00.100Z';
  const t0 = '2026-12-14T10:00:00.050Z';
  const t2 = '2026-12-14T10:00:00.200Z';

  // 终态永不回退，即使迟到事件时间戳更新
  for (const terminal of ['succeeded', 'failed', 'canceled', 'skipped'] as const) {
    assert.equal(shouldAcceptClientTaskEvent({ status: terminal, timestamp: t1 }, { status: 'queued', timestamp: t2 }), false);
    assert.equal(shouldAcceptClientTaskEvent({ status: terminal, timestamp: t1 }, { status: 'running', timestamp: t2 }), false);
    assert.equal(shouldAcceptClientTaskEvent({ status: terminal, timestamp: t1 }, { status: 'failed', timestamp: t2 }), false);
  }

  // 终态无视跨进程时钟漂移，必然覆盖非终态
  assert.equal(shouldAcceptClientTaskEvent({ status: 'queued', timestamp: t1 }, { status: 'succeeded', timestamp: t0 }), true);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'running', timestamp: t1 }, { status: 'failed', timestamp: t0 }), true);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'queued', timestamp: t1 }, { status: 'canceled', timestamp: t0 }), true);

  // 非终态单调推进，拦截同毫秒或更早的旧状态倒退
  assert.equal(shouldAcceptClientTaskEvent({ status: 'queued', timestamp: t1 }, { status: 'running', timestamp: t1 }), true);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'running', timestamp: t1 }, { status: 'queued', timestamp: t1 }), false);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'running', timestamp: t1 }, { status: 'queued', timestamp: t2 }), false);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'running', timestamp: t1 }, { status: 'running', timestamp: t1 }), false);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'running', timestamp: t1 }, { status: 'running', timestamp: t2 }), true);

  // retrying 仅允许带严格更新时间戳回到 submitted / running
  assert.equal(shouldAcceptClientTaskEvent({ status: 'retrying', timestamp: t1 }, { status: 'running', timestamp: t1 }), false);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'retrying', timestamp: t1 }, { status: 'running', timestamp: t2 }), true);
  assert.equal(shouldAcceptClientTaskEvent({ status: 'retrying', timestamp: t1 }, { status: 'queued', timestamp: t2 }), false);
});

test('取消或跳过任务保留已有主产物就绪态，多节点镜头按优先级聚合不互踩', () => {
  assert.equal(mapTaskStatusToShotStatus('canceled', true), 'ready');
  assert.equal(mapTaskStatusToShotStatus('canceled', false), 'draft');
  assert.equal(mapTaskStatusToShotStatus('skipped', true), 'ready');
  assert.equal(mapTaskStatusToShotStatus('failed', true), 'failed');

  const shot: Shot = {
    id: 'shot-1', episodeId: 'ep-1', position: 0, title: '镜头 1', script: 's', storyboard: 'sb',
    dialogue: '', shotSize: 'wide', shotAngle: 'eye_level', durationSeconds: 4, status: 'draft', primaryArtifactId: null,
  };
  const makeNode = (id: string, slotRole: 'keyframe' | 'motion', status: Shot['status']): CanvasNode => ({
    id, sourceShotId: shot.id, slotRole, kind: 'visual', intent: 'produce', title: id, text: '', params: {},
    engineRef: { engineId: 'cn.zhipu.cogview-3-flash' },
    state: { rev: 1, dirty: false, pinned: false, consumed: null, status, primaryArtifactId: null },
  });

  // keyframe 已就绪但 motion 仍在排队，镜头应为 queued 而不是过早 ready
  assert.equal(aggregateShotStatuses([shot], [makeNode('k', 'keyframe', 'ready'), makeNode('m', 'motion', 'queued')])[0]?.status, 'queued');
  // motion 被取消回到 draft，但 keyframe 已就绪，镜头保持 ready
  assert.equal(aggregateShotStatuses([shot], [makeNode('k', 'keyframe', 'ready'), makeNode('m', 'motion', 'draft')])[0]?.status, 'ready');
  // motion 失败时，镜头暴露 failed
  assert.equal(aggregateShotStatuses([shot], [makeNode('k', 'keyframe', 'ready'), makeNode('m', 'motion', 'failed')])[0]?.status, 'failed');
});

test('SSE 重连指数退避有封顶', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 10].map(reconnectDelayMs), [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]);
});

test('refreshProduction 序号与终态守卫：禁止滞后快照覆盖较新请求或把终态回退为运行中', () => {
  const base = {
    requestSeq: 2,
    latestSeq: 2,
    isOnline: true,
    sameProduction: true,
    force: true,
    snapshotUnchanged: false,
    capturedRun: { runId: 'run-1', status: 'running' as const },
    currentRun: { runId: 'run-1', status: 'cancelled' as const },
    incomingRun: null,
  };
  // 最新序号且服务端已终态：放行
  assert.equal(shouldApplyProductionRefresh(base), true);
  // 滞后序号 R1 晚于 R2 到达：拦截
  assert.equal(shouldApplyProductionRefresh({ ...base, requestSeq: 1, latestSeq: 2 }), false);
  // 同批次本地已终态 cancelled，滞后快照仍带 running：拦截，绝不回退锁死界面
  assert.equal(shouldApplyProductionRefresh({
    ...base,
    incomingRun: { runId: 'run-1', status: 'running' },
  }), false);
  // 发起刷新时 capturedRun 为 null，期间新批次 run-2 已启动：拦截
  assert.equal(shouldApplyProductionRefresh({
    ...base,
    capturedRun: null,
    currentRun: { runId: 'run-2', status: 'running' },
  }), false);
  // 非强制刷新且本地状态已变动：拦截
  assert.equal(shouldApplyProductionRefresh({
    ...base,
    force: false,
    snapshotUnchanged: false,
  }), false);
});
