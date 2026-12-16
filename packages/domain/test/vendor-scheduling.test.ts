import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  classifyVendorFailure, computeMissingChunkIndices, defaultVendorLimitsFor,
  expectedChunkByteLength, normalizeTaskPriority,
} from '../src/index.ts';

describe('Stage 5B 供应商调度分类与分片数学纯函数（F42/F45）', () => {
  test('classifyVendorFailure 区分可重试与不可重试错误且遵循 Fail-Closed', () => {
    const rate = classifyVendorFailure(Object.assign(new Error('HTTP 429 rate limit exceeded'), { status: 429 }));
    assert.equal(rate.code, 'rate_limited');
    assert.equal(rate.retryable, true);

    const timeout = classifyVendorFailure(Object.assign(new Error('request timed out'), { name: 'AbortError' }));
    assert.equal(timeout.code, 'timeout');
    assert.equal(timeout.retryable, true);

    const upstream = classifyVendorFailure(Object.assign(new Error('503 service unavailable'), { status: 503 }));
    assert.equal(upstream.code, 'upstream_down');
    assert.equal(upstream.retryable, true);

    const region = classifyVendorFailure(Object.assign(new Error('当前区域缺少适用的引擎适配器'), { name: 'RegionRoutingError' }));
    assert.equal(region.code, 'region_unavailable');
    assert.equal(region.retryable, false);

    const precheck = classifyVendorFailure(new Error('输入预检违规拦截'));
    assert.equal(precheck.code, 'precheck_failed');
    assert.equal(precheck.retryable, false);

    const auth = classifyVendorFailure(Object.assign(new Error('invalid api key'), { status: 401 }));
    assert.equal(auth.code, 'auth_failed');
    assert.equal(auth.retryable, false);

    // 回归：含数字 14290/5032 不得误判为 429/503；含「审核」命中 precheck_failed
    assert.equal(classifyVendorFailure(new Error('task 14290 failed on node 5032')).code, 'job_failed');
    assert.equal(classifyVendorFailure(new Error('内容审核未通过')).code, 'precheck_failed');
  });

  test('normalizeTaskPriority 与 defaultVendorLimitsFor 夹紧合法区间', () => {
    assert.equal(normalizeTaskPriority(undefined), 5);
    assert.equal(normalizeTaskPriority(0), 1);
    assert.equal(normalizeTaskPriority(99), 20);
    assert.equal(normalizeTaskPriority(2), 2);

    const audioLimits = defaultVendorLimitsFor('audio', { maxConcurrent: 8, timeoutMs: 25_000 });
    assert.equal(audioLimits.maxConcurrent, 8);
    assert.equal(audioLimits.timeoutMs, 25_000);
    assert.equal(audioLimits.rateLimitPerMinute, 45);
  });

  test('分片字节长度与缺失分片计算精确覆盖尾片边界', () => {
    assert.equal(expectedChunkByteLength(2_500, 1_024, 0), 1_024);
    assert.equal(expectedChunkByteLength(2_500, 1_024, 1), 1_024);
    assert.equal(expectedChunkByteLength(2_500, 1_024, 2), 452);
    assert.throws(() => expectedChunkByteLength(2_500, 1_024, 3), RangeError);
    assert.deepEqual(computeMissingChunkIndices(4, [2, 0]), [1, 3]);
  });
});
