import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CN_LAUNCH_CAPABILITIES, createSeedream55Adapter, createZhipuAdapters, MockVendorAdapter, scopedRegistry,
} from '../src/index.ts';
import type { GenerationRequest, OutputStore } from '../src/index.ts';

const scope = { tenantId: 't', region: 'cn', productionId: 'p', canvasId: 'c' } as const;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const mp4 = Buffer.from('000000186674797069736f6d', 'hex');
const assetUrl = 'https://media.example.test/output';

function request(engineId: string, params: GenerationRequest['params'] = { prompt: '月光落在窗沿' }): GenerationRequest {
  return { scope, engineRef: { engineId }, idemKey: 'task', params };
}

function recordedFetch(replies: Response[]) {
  const calls: Array<{ url: URL; init?: RequestInit; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, ...(init ? { init } : {}), body: init?.body ? JSON.parse(String(init.body)) : {} });
    const reply = replies.shift();
    assert.ok(reply, `请求超出预期 ${url.pathname}`);
    return reply;
  };
  return { calls, fetchImpl };
}

function store(mediaType: string) {
  const saved: Buffer[] = [];
  const outputStore: OutputStore = {
    async put(bytes) {
      saved.push(Buffer.from(bytes));
      return { storageKey: 'saved', mediaType };
    },
  };
  return { saved, outputStore };
}

test('智谱拆镜发送结构化请求、预算约束并落盘 JSON', async () => {
  const shots = [{
    title: '初见', script: '开窗', storyboard: '推近', dialogue: '',
    shotSize: 'close', shotAngle: 'eye_level', durationSeconds: 4,
  }];
  const records = recordedFetch([Response.json({ choices: [{ message: { content: JSON.stringify({ shots }) } }] })]);
  const data = store('application/json');
  const { text } = createZhipuAdapters({ apiKey: 'mock', ...records, ...data });
  const output = await text.generate({
    ...request(text.capability.engineId),
    shotBudget: { minShots: 1, maxShots: 1, targetDurationMs: 4000, minShotDurationMs: 1000, maxShotDurationMs: 5000, recommendedShotDurationMs: 4000 },
  });
  assert.equal(records.calls[0]?.url.pathname, '/api/paas/v4/chat/completions');
  const body = records.calls[0]!.body;
  assert.equal(body.model, 'glm-5.3-flash');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(JSON.stringify(body.messages), /镜数须在 1 至 1 之间/);
  assert.deepEqual(JSON.parse(data.saved[0]!.toString()), { shots });
  assert.equal(output.mediaKind, 'text');
  assert.equal(text.capability.pricing.costMicros, 0);
});

test('智谱文生图下载媒体，去除认证头并采用 BlobStore 识别的 MIME', async () => {
  const records = recordedFetch([Response.json({ data: [{ url: assetUrl }] }), new Response(png, {
    headers: { 'Content-Type': 'image/jpeg' },
  })]);
  const data = store('image/png');
  const { image } = createZhipuAdapters({ apiKey: 'mock', ...records, ...data });
  assert.deepEqual(await image.generate(request(image.capability.engineId, { prompt: '窗', aspectRatio: '9:16' })), {
    storageKey: 'saved', mediaKind: 'image', mediaType: 'image/png',
  });
  assert.equal(records.calls[0]?.url.pathname, '/api/paas/v4/images/generations');
  assert.deepEqual(records.calls[0]?.body, { model: 'cogview-3-flash', prompt: '窗', size: '768x1344' });
  assert.equal(records.calls[1]?.init?.headers, undefined);
  assert.deepEqual(data.saved, [png]);
  assert.equal(image.capability.pricing.computePoints, 0);
});

test('智谱 I2V 提交轻量内联参考图并轮询供应商任务号', async () => {
  const records = recordedFetch([
    Response.json({ id: 'task/a 1', task_status: 'PROCESSING' }),
    Response.json({ task_status: 'PROCESSING' }),
    Response.json({ task_status: 'SUCCESS', video_result: [{ url: assetUrl }] }),
    new Response(mp4),
  ]);
  const data = store('video/mp4');
  const { video } = createZhipuAdapters({
    apiKey: 'mock', ...records, ...data, pollIntervalMs: 0,
    resolveReference: async () => ({ data: png, mediaType: 'image/png' }),
  });
  await assert.rejects(video.generate(request(video.capability.engineId)), /需要一张参考图/);
  const result = await video.generate(request(video.capability.engineId, {
    prompt: '缓慢推进', durationSeconds: 4, referenceArtifactIds: ['frame'],
  }));
  assert.equal(result.mediaKind, 'video');
  assert.deepEqual(records.calls.map(({ url }) => url.pathname),
    ['/api/paas/v4/videos/generations', '/api/paas/v4/async-result/task%2Fa%201', '/api/paas/v4/async-result/task%2Fa%201', '/output']);
  assert.deepEqual(records.calls[0]?.body, {
    model: 'cogvideox-flash', prompt: '缓慢推进', image_url: `data:image/png;base64,${png.toString('base64')}`,
  });
  assert.deepEqual(data.saved, [mp4]);
  assert.equal(video.capability.maxReferenceCount, 1);
  assert.equal(video.capability.pricing.computePoints, 0);
});

test('智谱 I2V 在异步失败时结束，并在持续处理中有明确超时', async () => {
  const makeAdapter = (state: string, pollTimeoutMs: number) => createZhipuAdapters({
    apiKey: 'mock', outputStore: store('video/mp4').outputStore, pollIntervalMs: 2, pollTimeoutMs,
    resolveReference: async () => ({ url: assetUrl }),
    fetchImpl: async (input) => Response.json(String(input).includes('/async-result/')
      ? { task_status: state } : { id: 'test' }),
  }).video;
  const params = { referenceArtifactIds: ['frame'] };
  const failure = makeAdapter('FAIL', 1000);
  const timeLimit = makeAdapter('PROCESSING', 30);
  await assert.rejects(failure.generate(request(failure.capability.engineId, params)), /视频生成失败/);
  await assert.rejects(timeLimit.generate(request(timeLimit.capability.engineId, params)), /轮询超时/);
});

test('火山 5.5 严格使用参数白名单、精确尺寸并限制参考图', async () => {
  const calls = recordedFetch(Array.from({ length: 5 }, () => [
    Response.json({ data: [{ url: assetUrl }] }), new Response(png),
  ]).flat());
  const vendor = createSeedream55Adapter({
    apiKey: 'mock', ...calls, ...store('image/png'),
    resolveReference: async (_request, artifactId) => ({ url: `https://media.example.test/${artifactId}` }),
  });
  const ratios = {
    '1:1': '2048x2048', '4:3': '2304x1728', '3:4': '1728x2304', '16:9': '2560x1440', '9:16': '1440x2560',
  } as const;
  const engineId = vendor.capability.engineId;
  for (const aspectRatio of Object.keys(ratios) as (keyof typeof ratios)[]) {
    await vendor.generate(request(engineId, { prompt: '窗外', aspectRatio, referenceArtifactIds: ['a', 'b'], seed: 10 }));
  }
  assert.deepEqual(calls.calls.filter(({ body }) => body.model).map(({ body }) => body),
    Object.values(ratios).map((size) => ({
      model: 'doubao-seedream-5-5-261028', prompt: '窗外', size, response_format: 'url', watermark: true,
      image: ['https://media.example.test/a', 'https://media.example.test/b'],
    })));
  const deprecated = { prompt: '窗外', sequential_image_generation: 'auto' };
  await assert.rejects(vendor.generate(request(engineId, deprecated)), /sequential_image_generation/);
  await assert.rejects(vendor.generate(request(engineId, { prompt: '窗外', referenceArtifactIds: ['1', '2', '3', '4', '5'] })), /超出引擎上限/);
  assert.equal(calls.calls.length, 10);
});

test('适配器在发起网络请求前拦截越区、错引擎和超大参考图', async () => {
  const offline = recordedFetch([]);
  const vendor = createSeedream55Adapter({
    apiKey: 'mock', ...offline, ...store('image/png'),
    resolveReference: async () => ({ data: new Uint8Array(2_100_000), mediaType: 'image/png' }),
  });
  const job = request(vendor.capability.engineId);
  assert.equal(scopedRegistry('global', CN_LAUNCH_CAPABILITIES, [vendor]).resolve(job.engineRef, 'image'), undefined);
  await assert.rejects(vendor.generate({ ...job, scope: { ...scope, region: 'global' } }), /区域路由不匹配/);
  await assert.rejects(vendor.generate(request('cn.test.other')), /区域路由不匹配/);
  await assert.rejects(vendor.generate({ ...job, params: { ...job.params, referenceArtifactIds: ['large'] } }), /300 KB/);
  assert.equal(offline.calls.length, 0);
});

test('MockVendorAdapter 直接使用本地夹具和存储端口', async () => {
  const data = store('image/png');
  const capability = CN_LAUNCH_CAPABILITIES.find(({ engineId }) => engineId === 'cn.zhipu.cogview-3-flash')!;
  const local = new MockVendorAdapter(capability, data.outputStore, () => png);
  assert.equal((await local.generate(request(capability.engineId))).storageKey, 'saved');
  assert.deepEqual(data.saved, [png]);
});

test('智谱文本分析 analyzeText 透传 JSON、提取 usage、重试 429 并受区域门禁约束', async () => {
  const calls = recordedFetch([
    new Response('rate limited', { status: 429 }),
    Response.json({
      choices: [{ message: { content: '{"structure":[],"characters":[],"places":[],"rubric":[]}' } }],
      usage: { prompt_tokens: 128, completion_tokens: 64, total_tokens: 192 },
    }),
  ]);
  const { text } = createZhipuAdapters({ apiKey: 'mock', ...calls, ...store('text/plain') });
  const registry = scopedRegistry('cn', CN_LAUNCH_CAPABILITIES, [text]);
  const resolved = registry.resolve({ engineId: 'cn.zhipu.glm-5-3-flash' }, 'text')!;
  assert.ok(resolved.analyzeText);
  const res = await resolved.analyzeText({
    scope: { tenantId: scope.tenantId, region: 'cn' },
    engineRef: { engineId: 'cn.zhipu.glm-5-3-flash' },
    templateVersion: 'intake_analysis.v1',
    systemPrompt: 'sys',
    userPrompt: 'usr',
  });
  assert.equal(calls.calls.length, 2);
  assert.equal(res.engineId, 'cn.zhipu.glm-5-3-flash');
  assert.deepEqual(res.usage, { promptTokens: 128, completionTokens: 64, totalTokens: 192 });
  assert.match(res.rawText, /"structure"/);

  await assert.rejects(resolved.analyzeText({
    scope: { tenantId: scope.tenantId, region: 'global' },
    engineRef: { engineId: 'cn.zhipu.glm-5-3-flash' },
    templateVersion: 'intake_analysis.v1',
    systemPrompt: 'sys',
    userPrompt: 'usr',
  }), /区域路由不匹配/);
});
