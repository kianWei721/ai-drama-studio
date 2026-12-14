import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_KIND_INTENT, MEDIA_KINDS, NODE_INTENTS, NODE_KINDS, RUN_STATUSES, SHOT_ANGLES,
  SHOT_SIZES, TASK_STATUSES, bindingSchema, canonicalParamsSchema, engineCapabilitySchema,
  ledgerEntrySchema, nodeKindSchema, nodeStateSchema, productionRunsResponseSchema,
  publicEngineCapabilitySchema, readRuntimeProfile, regionCodeSchema, runDiagnosticsSchema,
  runEstimateSchema, sanitizeDiagnosticText, TASK_RETRY_MODES, toPublicEngineCapability,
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

test('F05/F06 脱敏摘要与运行诊断契约禁止凭证、costMicros 及原始提示词字段', () => {
  assert.deepEqual(TASK_RETRY_MODES, ['resume_existing', 'new_generation', 'none']);
  assert.equal(sanitizeDiagnosticText(null), null);
  assert.equal(sanitizeDiagnosticText('   \r\n\t '), null);
  const leaked = '上游失败: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc Basic dXNlcjpwYXNz key=sk-secret12345678 '
    + 'https://api.example.test/v1?token=tok999&api_key=k888 password=my-pass\ncookie=sid=xyz; studio_session=TOPSECRET';
  const safe = sanitizeDiagnosticText(leaked, 300);
  assert.ok(safe);
  assert.doesNotMatch(safe, /eyJhbGci|dXNlcjpwYXNz|sk-secret12345678|tok999|k888|my-pass|sid=xyz|TOPSECRET/);
  assert.match(safe, /Bearer \[REDACTED\]/);
  assert.match(safe, /Basic \[REDACTED\]/);
  assert.match(safe, /\[REDACTED_KEY\]/);

  const infraLeak = 'connect ECONNREFUSED postgres://studio:myPass123@10.0.12.34:5432/drama '
    + 'redis://:redisSec@127.0.0.1:6379 {"access_token":"tok_abc","api_key":"k_xyz","x-api-key":"x_999"} '
    + "ENOENT open 'C:\\secret\\blobs\\a.png' /var/lib/studio/blobs/b.png db.internal:5432";
  const safeInfra = sanitizeDiagnosticText(infraLeak, 400);
  assert.ok(safeInfra);
  assert.doesNotMatch(safeInfra, /myPass123|redisSec|10\.0\.12\.34|127\.0\.0\.1|tok_abc|k_xyz|x_999|C:\\secret|\/var\/lib\/studio|db\.internal/);
  assert.match(safeInfra, /\[REDACTED_HOST\]/);
  assert.match(safeInfra, /\[REDACTED_PATH\]/);
  assert.equal(sanitizeDiagnosticText('内容审核未通过：命中违禁内容'), '内容审核未通过：命中违禁内容');
  const truncated = sanitizeDiagnosticText('a'.repeat(250), 20);
  assert.equal(truncated?.length, 20);
  assert.ok(truncated?.endsWith('…'));

  const now = '2026-01-01T00:00:00.000Z';
  const taskView = {
    taskId: '01ARZ3NDEKTSV4RRFFQ69G5FA1',
    nodeId: '01ARZ3NDEKTSV4RRFFQ69G5FA2',
    nodeTitle: '镜头 1 首帧',
    slotRole: 'keyframe',
    shotId: '01ARZ3NDEKTSV4RRFFQ69G5FA3',
    shotTitle: '镜头 1',
    engineId: 'cn.volc.seedream-5-5',
    status: 'failed',
    progress: 0,
    errorSummary: '内容审核未通过',
    retryMode: 'new_generation',
    createdAt: now,
    updatedAt: now,
    durationMs: 120,
  };
  const runsPayload = {
    productionId: '01ARZ3NDEKTSV4RRFFQ69G5FA0',
    runs: [{
      runId: '01ARZ3NDEKTSV4RRFFQ69G5FA4',
      canvasId: '01ARZ3NDEKTSV4RRFFQ69G5FA5',
      status: 'failed',
      retryMode: 'new_generation',
      createdAt: now,
      updatedAt: now,
      durationMs: 120,
      summary: { total: 1, queued: 0, running: 0, succeeded: 0, failed: 1, canceled: 0, skipped: 0 },
      affectedShots: [{ shotId: '01ARZ3NDEKTSV4RRFFQ69G5FA3', position: 0, title: '镜头 1' }],
      tasks: [taskView],
    }],
  };
  assert.equal(productionRunsResponseSchema.safeParse(runsPayload).success, true);
  assert.equal(productionRunsResponseSchema.safeParse({
    ...runsPayload,
    runs: [{ ...runsPayload.runs[0]!, tasks: [{ ...taskView, prompt: '不能泄露正文' }] }],
  }).success, false);

  const diagPayload = {
    runId: '01ARZ3NDEKTSV4RRFFQ69G5FA4',
    productionId: '01ARZ3NDEKTSV4RRFFQ69G5FA0',
    canvasId: '01ARZ3NDEKTSV4RRFFQ69G5FA5',
    status: 'succeeded',
    retryMode: 'none',
    createdAt: now,
    updatedAt: now,
    durationMs: 500,
    redacted: true,
    billingSummary: { currency: 'CNY', reservedPoints: 20, settledPoints: 20, refundedPoints: 0 },
    affectedShots: [{ shotId: '01ARZ3NDEKTSV4RRFFQ69G5FA3', position: 0, title: '镜头 1' }],
    tasks: [{
      taskId: taskView.taskId,
      nodeId: taskView.nodeId,
      nodeTitle: taskView.nodeTitle,
      slotRole: 'keyframe',
      shotId: taskView.shotId,
      shotTitle: taskView.shotTitle,
      engineId: taskView.engineId,
      targetRev: 2,
      promptLength: 42,
      referenceCount: 1,
      status: 'succeeded',
      progress: 100,
      attempts: 1,
      retryCount: 0,
      errorSummary: null,
      createdAt: now,
      updatedAt: now,
      durationMs: 500,
      artifact: {
        artifactId: '01ARZ3NDEKTSV4RRFFQ69G5FA6',
        rev: 2,
        mediaKind: 'image',
        mediaType: 'image/png',
        blobDigest: 'b'.repeat(64),
        createdAt: now,
      },
      ledger: [
        { kind: 'reserve', points: 20, settledPoints: null, currency: 'CNY', createdAt: now },
        { kind: 'settle', points: 20, settledPoints: 20, currency: 'CNY', createdAt: now },
      ],
    }],
  };
  assert.equal(runDiagnosticsSchema.safeParse(diagPayload).success, true);
  assert.equal(runDiagnosticsSchema.safeParse({ ...diagPayload, redacted: false }).success, false);
  assert.equal(runDiagnosticsSchema.safeParse({
    ...diagPayload,
    tasks: [{ ...diagPayload.tasks[0]!, prompt: 'raw prompt' }],
  }).success, false);
  assert.equal(runDiagnosticsSchema.safeParse({
    ...diagPayload,
    tasks: [{
      ...diagPayload.tasks[0]!,
      ledger: [{ ...diagPayload.tasks[0]!.ledger[0]!, costMicros: 200_000 }],
    }],
  }).success, false);
  assert.equal(runDiagnosticsSchema.safeParse({
    ...diagPayload,
    tasks: [{
      ...diagPayload.tasks[0]!,
      ledger: [{ ...diagPayload.tasks[0]!.ledger[0]!, idemKey: 'secret-idem' }],
    }],
  }).success, false);
});
