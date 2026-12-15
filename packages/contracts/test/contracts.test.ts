import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_KIND_INTENT, AUTONOMOUS_NODE_KINDS, CANVAS_GROUP_COLORS, MEDIA_KINDS, NODE_INTENTS,
  NODE_KINDS, RUN_STATUSES, SHOT_ANGLES, SHOT_SIZES, TASK_STATUSES, WRITABLE_INPUT_SLOTS,
  bindingSchema, canonicalParamsSchema, canvasCommandsRequestSchema, canvasGroupSchema,
  engineCapabilitySchema, ledgerEntrySchema, nodeKindSchema, nodeStateSchema,
  productionRunsResponseSchema, publicEngineCapabilitySchema, publicScriptAnalysisRecordSchema,
  rawAnalysisOutputSchema, readRuntimeProfile, regionCodeSchema, REVIEW_DECISION_KINDS,
  REVIEW_TARGET_KINDS, RUBRIC_DIMENSIONS, RUBRIC_RATINGS, runDiagnosticsSchema, runEstimateSchema,
  sanitizeDiagnosticText, STRUCTURE_ITEM_KEYS, TASK_RETRY_MODES, toPublicEngineCapability,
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

test('阶段二选题分析契约：固定量表枚举、拒绝爆款概率字段并严格裁剪 costMicros', () => {
  assert.deepEqual(STRUCTURE_ITEM_KEYS, ['opening', 'goal', 'conflict', 'turning_point', 'production_challenges']);
  assert.deepEqual(RUBRIC_DIMENSIONS, ['opening_conflict', 'character_goal', 'complex_shots', 'budget_risk']);
  assert.deepEqual(RUBRIC_RATINGS, ['clear', 'uncertain', 'missing_evidence']);
  assert.deepEqual(REVIEW_TARGET_KINDS, ['structure_item', 'character', 'place', 'rubric_dimension']);
  assert.deepEqual(REVIEW_DECISION_KINDS, ['accept', 'edit', 'reject']);

  const rawOutput = {
    structure: [{
      key: 'opening',
      summary: '雨夜站台拾信开场',
      evidenceStatus: 'supported',
      citations: [{ quote: '暴雨夜里邮差在站台灯下拆开信封' }],
    }],
    characters: [{ name: '邮差', aliases: ['阿信'], description: '夜班邮差', citations: [] }],
    places: [{ name: '旧站台', description: '雨夜车站', citations: [] }],
    rubric: [{
      dimension: 'opening_conflict',
      rating: 'clear',
      rationale: '开篇即建立悬念事件',
      constraints: ['雨夜反光控制'],
      uncertainties: [],
      citations: [{ quote: '暴雨夜里邮差在站台灯下拆开信封' }],
    }],
  };
  assert.equal(rawAnalysisOutputSchema.safeParse(rawOutput).success, true);
  // 禁止爆款概率/玄学打分字段
  assert.equal(rawAnalysisOutputSchema.safeParse({
    ...rawOutput,
    rubric: [{ ...rawOutput.rubric[0]!, viralProbability: 0.92 }],
  }).success, false);

  const now = '2026-12-14T10:00:00.000Z';
  const publicAnalysis = {
    id: '01ARZ3NDEKTSV4RRFFQ69G5FA1',
    candidateId: '01ARZ3NDEKTSV4RRFFQ69G5FA2',
    sourceRev: 1,
    dirty: false,
    status: 'succeeded',
    engineId: 'cn.zhipu.glm-5-3-flash',
    templateVersion: 'intake_analysis.v1',
    latencyMs: 320,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    currency: 'CNY',
    points: 0,
    validationSummary: {
      schemaValid: true,
      totalCitations: 1,
      validCitations: 1,
      rejectedCitations: 0,
      downgradedClaims: 0,
      rejectedDetails: [],
    },
    result: null,
    errorSummary: null,
    createdAt: now,
  };
  assert.equal(publicScriptAnalysisRecordSchema.safeParse(publicAnalysis).success, true);
  assert.equal(publicScriptAnalysisRecordSchema.safeParse({ ...publicAnalysis, costMicros: 1000 }).success, false);
});

test('阶段三画布命令契约：覆盖十类命令、自主节点枚举、分组色彩与越界校验', () => {
  assert.deepEqual(AUTONOMOUS_NODE_KINDS, ['visual', 'prose', 'sound']);
  assert.deepEqual(CANVAS_GROUP_COLORS, ['slate', 'sage', 'amber', 'rose', 'indigo']);
  assert.deepEqual(WRITABLE_INPUT_SLOTS, ['story', 'prompt', 'reference', 'image', 'audio', 'context']);

  const parsed = canvasCommandsRequestSchema.parse({
    expectedCanvasRev: 1,
    commands: [
      { type: 'create_node', nodeId: 'n1', kind: 'prose', intent: 'import', title: '词条', posX: 10, posY: 20 },
      { type: 'update_node', nodeId: 'n1', title: '新词条', text: '细雨' },
      { type: 'create_binding', binding: { sourceNodeId: 'n1', targetNodeId: 'n2', inputSlot: 'prompt', position: 0 } },
      { type: 'delete_binding', sourceNodeId: 'n1', targetNodeId: 'n2', inputSlot: 'prompt' },
      { type: 'move_nodes', moves: [{ nodeId: 'n1', posX: 30, posY: 40 }] },
      { type: 'create_group', groupId: 'g1', title: '组一', posX: 0, posY: 0, width: 200, height: 150, nodeIds: ['n1'] },
      { type: 'update_group', groupId: 'g1', delta: { dx: 10, dy: -10 } },
      { type: 'delete_group', groupId: 'g1' },
      { type: 'delete_nodes', nodeIds: ['n1'] },
      { type: 'restore_nodes', nodes: [{ nodeId: 'n1', posX: 30, posY: 40 }] },
    ],
  });
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.commands.length, 10);

  // 拒绝非法自主节点种类、空命令批次、非法 expectedCanvasRev 和越界坐标
  assert.equal(canvasCommandsRequestSchema.safeParse({ expectedCanvasRev: 1, commands: [] }).success, false);
  assert.equal(canvasCommandsRequestSchema.safeParse({ expectedCanvasRev: 0, commands: [{ type: 'delete_group', groupId: 'g1' }] }).success, false);
  assert.equal(canvasCommandsRequestSchema.safeParse({
    expectedCanvasRev: 1,
    commands: [{ type: 'create_node', nodeId: 'f1', kind: 'frame', intent: 'draft', title: '非法框', posX: 0, posY: 0 }],
  }).success, false);
  assert.equal(canvasCommandsRequestSchema.safeParse({
    expectedCanvasRev: 1,
    commands: [{ type: 'move_nodes', moves: [{ nodeId: 'n1', posX: Number.NaN, posY: 0 }] }],
  }).success, false);

  assert.equal(canvasGroupSchema.safeParse({
    id: 'g1', canvasId: 'c1', title: '组', color: 'sage', posX: 0, posY: 0, width: 320, height: 240,
  }).success, true);
  assert.equal(canvasGroupSchema.safeParse({
    id: 'g1', canvasId: 'c1', title: '组', color: 'sage', posX: 0, posY: 0, width: 0, height: 240,
  }).success, false);
});
