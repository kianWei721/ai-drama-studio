import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_KIND_INTENT, NODE_INTENTS, NODE_KINDS, bindingSchema, canonicalParamsSchema,
  ledgerEntrySchema, nodeStateSchema, readRuntimeProfile, regionCodeSchema,
} from '../src/index.ts';

test('固定区域、节点种类和意图的契约', () => {
  assert.deepEqual(regionCodeSchema.options, ['cn', 'global']);
  assert.equal(NODE_KINDS.length, 8);
  assert.equal(NODE_INTENTS.length, 6);
  assert.deepEqual(Object.keys(ALLOWED_KIND_INTENT), [...NODE_KINDS]);
  assert.deepEqual(readRuntimeProfile({}), { region: 'cn', mode: 'local' });
  assert.deepEqual(readRuntimeProfile({ REGION: 'global', APP_MODE: 'production' }), { region: 'global', mode: 'production' });
  assert.throws(() => readRuntimeProfile({ REGION: 'unknown' }));
});

test('生成参数只接收九个声明字段，拒绝临时供应商字段和越界数值', () => {
  assert.deepEqual(canonicalParamsSchema.parse({ durationSeconds: 4, frameRate: 24, aspectRatio: '16:9' }), {
    durationSeconds: 4, frameRate: 24, aspectRatio: '16:9',
  });
  assert.equal(Object.keys(canonicalParamsSchema.shape).length, 9);
  assert.equal(canonicalParamsSchema.safeParse({ vendorPayload: {} }).success, false);
  assert.equal(canonicalParamsSchema.safeParse({ durationSeconds: 0 }).success, false);
  assert.equal(canonicalParamsSchema.safeParse({ frameRate: '24' }).success, false);
});

test('节点状态和输入绑定校验修订号、消费快照和顺序', () => {
  assert.equal(nodeStateSchema.safeParse({
    rev: 1, pinned: false, dirty: false, consumed: { rev: 1, upstreamRevs: { a: 0 } },
    status: 'ready', primaryArtifactId: null,
  }).success, true);
  assert.equal(bindingSchema.safeParse({ sourceNodeId: 'a', targetNodeId: 'b', inputSlot: 'image', position: -1 }).success, false);
});

test('流水金额接受安全整数微元和区域货币代码', () => {
  const entry = {
    id: 'entry-1', tenantId: 'tenant-1', region: 'cn', taskId: 'task-1', idemKey: 'charge-1',
    costMicros: 3_000, currency: 'CNY', computePoints: 6, createdAt: '2026-01-01T00:00:00Z',
  };
  assert.deepEqual(ledgerEntrySchema.parse(entry), entry);
  for (const costMicros of [1.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(ledgerEntrySchema.safeParse({ ...entry, costMicros }).success, false);
  }
  assert.equal(ledgerEntrySchema.safeParse({ ...entry, currency: 'cny' }).success, false);
});
