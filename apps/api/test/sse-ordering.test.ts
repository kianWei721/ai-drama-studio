import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunProgressEvent } from '@ai-drama-studio/contracts';
import { shouldAcceptSseTaskEvent } from '../src/modules/execution/sse-ordering.ts';

function event(status: RunProgressEvent['status'], timestamp: string): RunProgressEvent {
  return {
    eventType: 'task.updated',
    runId: 'run-1',
    taskId: 'task-1',
    nodeId: 'node-1',
    status,
    timestamp,
  };
}

test('服务端 SSE 任务事件单调序：终态不受跨进程时钟漂移误丢且永不回退', () => {
  const tDb = '2026-12-14T10:00:00.500Z';
  const tWorkerSkewed = '2026-12-14T10:00:00.420Z';
  const tLater = '2026-12-14T10:00:00.900Z';

  // Worker 时钟晚于 DB 时，running 与终态 succeeded/failed 仍必须放行
  assert.equal(shouldAcceptSseTaskEvent(event('queued', tDb), event('running', tWorkerSkewed)), true);
  assert.equal(shouldAcceptSseTaskEvent(event('queued', tDb), event('succeeded', tWorkerSkewed)), true);
  assert.equal(shouldAcceptSseTaskEvent(event('running', tDb), event('failed', tWorkerSkewed)), true);

  // 同毫秒内 running 后到达 queued 必须拦截
  assert.equal(shouldAcceptSseTaskEvent(event('running', tDb), event('queued', tDb)), false);
  assert.equal(shouldAcceptSseTaskEvent(event('running', tDb), event('queued', tLater)), false);

  // 终态后任何事件一律拦截
  assert.equal(shouldAcceptSseTaskEvent(event('succeeded', tWorkerSkewed), event('running', tLater)), false);
  assert.equal(shouldAcceptSseTaskEvent(event('canceled', tWorkerSkewed), event('succeeded', tLater)), false);

  // retrying 仅允许带严格更新时间戳重新进入 submitted / running
  assert.equal(shouldAcceptSseTaskEvent(event('retrying', tDb), event('running', tDb)), false);
  assert.equal(shouldAcceptSseTaskEvent(event('retrying', tDb), event('running', tLater)), true);
});
