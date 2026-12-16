import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { detectBlobMediaType } from '@ai-drama-studio/adapters-region';
import {
  generateMediaDerivative, mockMedia, VendorScheduledError, VendorScheduler,
} from '../src/index.ts';

describe('Stage 5B Worker 媒体派生、CN TTS Mock 与供应商调度（F43/F45）', () => {
  test('mockMedia("audio") 生成可识别为 audio/mp4 的离线 AAC 音频', async () => {
    const audio = await mockMedia('audio');
    assert.ok(audio.byteLength > 256);
    assert.equal(detectBlobMediaType(audio), 'audio/mp4');
  });

  test('generateMediaDerivative 为图片与视频生成合法缩略图与轻量化代理视频', async () => {
    const image = await mockMedia('image', '16:9');
    const imgThumb = await generateMediaDerivative(image, 'image', 'image/png', 'thumbnail_image');
    assert.equal(imgThumb.mediaType, 'image/png');
    assert.equal(detectBlobMediaType(imgThumb.bytes), 'image/png');
    assert.ok((imgThumb.width ?? 0) > 0 && (imgThumb.width ?? 999) <= 320);

    const video = await mockMedia('video', '16:9');
    const vidThumb = await generateMediaDerivative(video, 'video', 'video/mp4', 'thumbnail_image');
    assert.equal(detectBlobMediaType(vidThumb.bytes), 'image/png');
    const proxy = await generateMediaDerivative(video, 'video', 'video/mp4', 'proxy_video');
    assert.equal(proxy.mediaType, 'video/mp4');
    assert.equal(detectBlobMediaType(proxy.bytes), 'video/mp4');
  });

  test('VendorScheduler 强制并发上限、优先级抢占、限流与超时分类', async () => {
    const order: string[] = [];
    const scheduler = new VendorScheduler({
      limitsByEngine: {
        'cn.test.eng': { maxConcurrent: 1, rateLimitPerMinute: 10, timeoutMs: 2_000 },
      },
    });

    // 占满并发槽位 1，随后排队低优(10)与高优(1)，高优应先被唤醒
    const p0 = scheduler.schedule({ engineId: 'cn.test.eng', mediaKind: 'image', priority: 5 }, async () => {
      order.push('first');
      await delay(40);
      return 'first';
    });
    const pLow = scheduler.schedule({ engineId: 'cn.test.eng', mediaKind: 'image', priority: 10 }, async () => {
      order.push('low');
      return 'low';
    });
    const pHigh = scheduler.schedule({ engineId: 'cn.test.eng', mediaKind: 'image', priority: 1 }, async () => {
      order.push('high');
      return 'high';
    });
    await Promise.all([p0, pLow, pHigh]);
    assert.deepEqual(order, ['first', 'high', 'low']);

    // 限流触发 rate_limited（retryable: true）
    let clock = 1_000_000;
    const rateLimited = new VendorScheduler({
      limitsByEngine: { 'cn.test.rl': { maxConcurrent: 4, rateLimitPerMinute: 2, timeoutMs: 2_000 } },
      now: () => clock,
    });
    await rateLimited.schedule({ engineId: 'cn.test.rl', mediaKind: 'image' }, async () => 'ok1');
    await rateLimited.schedule({ engineId: 'cn.test.rl', mediaKind: 'image' }, async () => 'ok2');
    await assert.rejects(
      () => rateLimited.schedule({ engineId: 'cn.test.rl', mediaKind: 'image' }, async () => 'ok3'),
      (err: unknown) => err instanceof VendorScheduledError && err.code === 'rate_limited' && err.retryable === true,
    );
    // 时间推进 61 秒后窗口恢复
    clock += 61_000;
    assert.equal(await rateLimited.schedule({ engineId: 'cn.test.rl', mediaKind: 'image' }, async () => 'ok4'), 'ok4');

    // 超时触发 timeout（retryable: true）
    const timeoutSched = new VendorScheduler({
      limitsByEngine: { 'cn.test.to': { maxConcurrent: 2, rateLimitPerMinute: 10, timeoutMs: 1_000 } },
    });
    await assert.rejects(
      () => timeoutSched.schedule({ engineId: 'cn.test.to', mediaKind: 'image' }, () => delay(1_500)),
      (err: unknown) => err instanceof VendorScheduledError && err.code === 'timeout' && err.retryable === true,
    );
  });
});
