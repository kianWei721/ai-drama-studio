import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_KIND_INTENT, MEDIA_KINDS, NODE_INTENTS, NODE_KINDS, RUN_STATUSES, SHOT_ANGLES,
  SHOT_SIZES, TASK_STATUSES, bindingSchema, canonicalParamsSchema, engineCapabilitySchema,
  ledgerEntrySchema, nodeKindSchema, nodeStateSchema, publicEngineCapabilitySchema,
  readRuntimeProfile, regionCodeSchema, runEstimateSchema, toPublicEngineCapability,
} from '../src/index.ts';

test('固定区域、节点种类和意图的契约', () => {
  assert.deepEqual(regionCodeSchema.options, ['cn', 'global']);
  assert.deepEqual(NODE_KINDS, ['visual', 'prose', 'sound', 'frame', 'script', 'stage', 'cut', 'note']);
  assert.deepEqual(NODE_INTENTS, ['produce', 'import', 'derive', 'compose', 'analyze', 'draft']);
  assert.deepEqual(MEDIA_KINDS, ['image', 'video', 'audio', 'text']);
  assert.deepEqual(ALLOWED_KIND_INTENT, {
    visual: ['produce', 'import', 'derive'], prose: ['produce', 'import', 'analyze'],
    sound: ['produce', 'import', 'derive'], frame: ['draft'], script: ['produce', 'import', 'draft'],
    stage: ['produce'], cut: ['compose'], note: ['draft'],
  });
  assert.deepEqual(readRuntimeProfile({}), { region: 'cn', mode: 'local' });
  assert.deepEqual(readRuntimeProfile({ REGION: 'global', APP_MODE: 'production' }), { region: 'global', mode: 'production' });
  assert.throws(() => readRuntimeProfile({ REGION: 'unknown' }));
});

test('任务、运行状态及镜头规格与权威枚举完全一致', () => {
  assert.deepEqual(TASK_STATUSES, ['queued', 'submitted', 'running', 'retrying', 'succeeded', 'failed', 'canceled', 'skipped']);
  assert.deepEqual(RUN_STATUSES, ['pending', 'planning', 'running', 'paused', 'succeeded', 'partially_failed', 'failed', 'cancelled']);
  assert.deepEqual(SHOT_SIZES, ['extreme_wide', 'wide', 'full', 'medium_full', 'medium', 'medium_close', 'close', 'extreme_close', 'insert']);
  assert.deepEqual(SHOT_ANGLES, ['eye_level', 'high', 'low', 'birds_eye', 'dutch', 'over_shoulder', 'pov', 'profile']);
});

test('节点种类与引擎媒体类型分别校验', () => {
  const engine = {
    engineId: 'cn.test.image', regions: ['cn'], maxReferenceCount: 0,
    pricing: { currency: 'CNY', computePoints: 1, costMicros: 1, referenceSurcharge: [] },
  };
  assert.equal(nodeKindSchema.safeParse('image').success, false);
  assert.equal(engineCapabilitySchema.safeParse({ ...engine, kind: 'image' }).success, false);
  assert.equal(engineCapabilitySchema.safeParse({ ...engine, mediaKind: 'visual' }).success, false);
  assert.equal(engineCapabilitySchema.safeParse({ ...engine, mediaKind: 'image' }).success, true);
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

test('公开引擎能力与报价契约严格裁剪内部成本字段 costMicros', () => {
  const internal = engineCapabilitySchema.parse({
    engineId: 'cn.volc.seedream-5-5',
    regions: ['cn'],
    mediaKind: 'image',
    maxReferenceCount: 4,
    pricing: {
      currency: 'CNY',
      computePoints: 20,
      costMicros: 200_000,
      referenceSurcharge: [
        { upTo: 2, computePoints: 0, costMicros: 0 },
        { upTo: 4, computePoints: 5, costMicros: 50_000 },
      ],
    },
  });
  const pub = toPublicEngineCapability(internal);
  assert.doesNotMatch(JSON.stringify(pub), /costMicros/);
  assert.equal(publicEngineCapabilitySchema.safeParse(internal).success, false);
  assert.deepEqual(pub.pricing, {
    currency: 'CNY',
    computePoints: 20,
    referenceSurcharge: [
      { upTo: 2, computePoints: 0 },
      { upTo: 4, computePoints: 5 },
    ],
  });
  const quote = {
    currency: 'CNY',
    totalPoints: 20,
    quoteDigest: 'a'.repeat(64),
    items: [{ nodeId: 'n1', engineId: 'cn.volc.seedream-5-5', referenceCount: 1, computePoints: 20, currency: 'CNY' }],
  };
  assert.equal(runEstimateSchema.safeParse(quote).success, true);
  assert.equal(runEstimateSchema.safeParse({ ...quote, totalCostMicros: 200_000 }).success, false);
  assert.equal(runEstimateSchema.safeParse({
    ...quote,
    items: [{ ...quote.items[0]!, costMicros: 200_000 }],
  }).success, false);
});
