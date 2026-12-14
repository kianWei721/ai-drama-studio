import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import {
  createDb, createDbPool, LOCAL_TENANT_ID, AuthRepository, artifact, ledger, nodeState, nodeTask, run,
} from '@ai-drama-studio/db';
import {
  engineCapabilitySchema, exportJobSchema, runEstimateSchema, runProgressEventSchema, shotSchema,
} from '@ai-drama-studio/contracts';
import {
  DEFAULT_DATABASE_URL, DEFAULT_REDIS_URL, hashKey, KEYFRAME_ENGINE, UnrecoverableError,
  createPersistentHandlers, createStudioConfig, createWorkerRuntime,
} from '@ai-drama-studio/worker';
import type { RunProgressEvent } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';

const runFile = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));

async function startProcess(entry: string, ready: RegExp, env: NodeJS.ProcessEnv, children: ChildProcess[]) {
  const child = spawn(process.execPath, [entry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.push(child);
  let logs = '';
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('进程启动超时：' + logs)), 20_000);
    function capture(chunk: Buffer) {
      logs = (logs + chunk.toString('utf8')).slice(-12000);
      const match = ready.exec(logs);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1] ?? match[0]);
      }
    }
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', (code) => { clearTimeout(timeout); reject(new Error('进程退出 ' + code + '：' + logs)); });
  });
}

async function readEvents(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: RunProgressEvent[] = [];
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('SSE 在收到 run.completed 前关闭');
      pending += decoder.decode(value, { stream: true });
      for (let index = pending.indexOf('\n\n'); index >= 0; index = pending.indexOf('\n\n')) {
        const frame = pending.slice(0, index);
        pending = pending.slice(index + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (!data) continue;
        const event = runProgressEventSchema.parse(JSON.parse(data.slice(6)));
        assert.ok(frame.includes('event: ' + event.eventType));
        events.push(event);
        if (event.eventType === 'run.completed') return events;
      }
    }
  } finally {
    await reader.cancel();
  }
}

test('真实 HTTP、SSE、PostgreSQL、Redis、Worker 与 FFmpeg 全链路', { timeout: 110_000 }, async (t) => {
  const databaseUrl = process.env.TEST_DATABASE_URL ?? DEFAULT_DATABASE_URL;
  const redisUrl = process.env.TEST_REDIS_URL ?? DEFAULT_REDIS_URL;
  const admin = createDbPool(databaseUrl);
  const name = 'studio_api_' + randomUUID().replaceAll('-', '');
  const storage = await mkdtemp(join(tmpdir(), 'studio-api-e2e-'));
  const children: ChildProcess[] = [];
  const url = new URL(databaseUrl);
  url.pathname = '/' + name;
  const pool = createDbPool(url.href);
  let created = false;
  const env = {
    ...process.env, DATABASE_URL: url.href, REDIS_URL: redisUrl,
    BLOB_STORE_DIR: storage, BULLMQ_PREFIX: name, USE_MOCK_ENGINES: 'true', REGION: 'cn', APP_MODE: 'local',
    API_HOST: '127.0.0.1', API_PORT: '0', REGISTRATION_BONUS_POINTS: '500',
  };
  try {
    await admin.query('create database "' + name + '"');
    created = true;
    const base = await startProcess('apps/api/dist/main.js', /STUDIO_API_URL=(http:\/\/[^\s]+)\r?\n/, env, children);
    const db = createDb(pool);
    const call = async (route: string, body?: unknown, options: RequestInit = {}) => {
      const headers = new Headers(options.headers);
      if (body !== undefined) headers.set('content-type', 'application/json');
      const response = await fetch(base + '/api' + route, {
        method: body === undefined ? 'GET' : 'POST', ...options, headers,
        ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
      });
      return response;
    };
    async function json<T>(path: string, body?: unknown, options?: RequestInit): Promise<T> {
      const response = await call(path, body, options);
      const text = await response.text();
      assert.ok(response.ok, path + ' HTTP ' + response.status + ' ' + text);
      return JSON.parse(text) as T;
    }
    assert.deepEqual(await json('/health'), { ok: true, region: 'cn', mode: 'local', db: 'ok', redis: 'ok' });
    const engines = engineCapabilitySchema.array().parse(await json('/engines?mediaKind=image'));
    assert.ok(engines.some(({ engineId }) => engineId === KEYFRAME_ENGINE));
    assert.ok(engines.every(({ mediaKind, regions }) => mediaKind === 'image' && regions.includes('cn')));
    const { production, episode, canvas } = await json<{
      production: { id: string }; episode: { id: string }; canvas: { id: string };
    }>('/productions', { title: '渡口的信', targetDurationSeconds: 9, aspectRatio: '16:9' });
    const path = '/productions/' + production.id;
    const credentials = { email: randomUUID() + '@example.test', password: randomUUID() };
    const browser = { headers: { 'x-studio-client': 'web', origin: base } };
    const registered = await call('/auth/register', { ...credentials, displayName: '审片测试' }, browser);
    assert.ok(registered.ok, '注册测试用户失败');
    const account = await registered.json() as { tenant: { id: string }; user: { id: string }; role: string };
    const cookie = registered.headers.get('set-cookie') ?? '';
    const otherHeaders = { cookie: cookie.split(';')[0]!, 'x-tenant-id': LOCAL_TENANT_ID, origin: base };

    await t.test('已登录用户按会话隔离，跨站写入被拒，角色变更立即生效', async () => {
      assert.match(cookie, /HttpOnly/i);
      assert.match(cookie, /SameSite=Lax/i);
      assert.equal(account.role, 'owner');
      assert.ok(!('token' in account));
      const me = await json<{ tenantId: string; balance: { balance: number } }>('/auth/me', undefined, { headers: otherHeaders });
      assert.equal(me.tenantId, account.tenant.id);
      assert.equal(me.balance.balance, 500);
      assert.equal((await call(path, undefined, { headers: otherHeaders })).status, 404);
      const input = { title: '独立租户', targetDurationSeconds: 9, aspectRatio: '9:16' };
      const crossSite = { ...otherHeaders, origin: 'https://example.invalid' };
      assert.equal((await call('/productions', input, { headers: crossSite })).status, 403);
      const own = await json<{ production: { id: string } }>('/productions', input, { headers: otherHeaders });
      const forged = { headers: { 'x-tenant-id': account.tenant.id } };
      assert.equal((await call('/productions/' + own.production.id, undefined, forged)).status, 404);
      await new AuthRepository(db, 'cn').addMembership(account.tenant.id, account.user.id, 'reviewer');
      assert.equal((await call('/productions/' + own.production.id, undefined, { headers: otherHeaders })).status, 200);
      for (const route of ['/productions', '/runs', '/billing/dev-topup']) {
        assert.equal((await call(route, input, { headers: otherHeaders })).status, 403);
      }
      assert.equal((await call('/auth/login', { ...credentials, password: randomUUID() }, browser)).status, 401);
      const login = await call('/auth/login', credentials, browser);
      assert.ok(login.ok);
      const session = { cookie: login.headers.get('set-cookie')!.split(';')[0]!, origin: base };
      assert.equal((await json<{ role: string }>('/auth/me', undefined, { headers: session })).role, 'reviewer');
      await json('/auth/logout', {}, { headers: session });
      assert.equal((await call('/productions', undefined, { headers: session })).status, 401);
      const script = await json<{ token: string }>('/auth/login', credentials);
      const bearer = { headers: { authorization: 'Bearer ' + script.token } };
      assert.equal((await json<{ tenantId: string }>('/auth/me', undefined, bearer)).tenantId, account.tenant.id);
    });

    const split = await json<{ shots: unknown[]; nodes: CanvasNode[]; bindings: unknown[] }>(path + '/split', {
      storyText: '阿明在渡口捡到一封信。他跟着邮戳来到旧船厂。', targetDurationSeconds: 9,
    });
    const shots = shotSchema.array().parse(split.shots);
    assert.equal(shots.reduce((total, shot) => total + shot.durationSeconds, 0), 9);
    assert.equal(split.nodes.length, shots.length * 4);
    assert.equal(split.bindings.length, shots.length * 3);
    const keyframe = split.nodes.find(({ slotRole }) => slotRole === 'keyframe')!;
    assert.equal(keyframe.params.aspectRatio, '16:9');
    const nodeUrl = '/nodes/' + encodeURIComponent(keyframe.id) + '/params';
    const nodeInput = { canvasId: canvas.id, params: { ...keyframe.params, prompt: '暮色中的渡口，人物手持一封信' } };
    const { node } = await json<{ node: CanvasNode }>(nodeUrl, nodeInput, { method: 'PATCH' });
    assert.equal(node.state.rev, keyframe.state.rev + 1);
    await json(nodeUrl, { ...nodeInput, pinned: true }, { method: 'PATCH' });
    const pinned = await call(nodeUrl, { ...nodeInput, params: { prompt: '不会覆盖锁定节点的参数' } }, { method: 'PATCH' });
    assert.equal(pinned.status, 409);
    assert.deepEqual(await pinned.json(), { code: 'pinned_node', message: '已锁定节点禁止覆盖内容', retryable: false });
    await json(nodeUrl, { ...nodeInput, pinned: false }, { method: 'PATCH' });
    const detail = await json<{ shots: unknown[]; nodes: CanvasNode[] }>(path);
    assert.deepEqual(detail.shots, shots);
    assert.equal(detail.nodes.find(({ id }) => id === node.id)?.params.prompt, nodeInput.params.prompt);

    const presetsRes = await json<{ presets: { id: string }[] }>('/director-presets');
    assert.deepEqual(presetsRes.presets.map((p) => p.id), ['cinematic_close', 'lonely_wide', 'vintage_soft', 'cold_hard']);
    const badUpload = await call('/blobs/upload', { dataBase64: Buffer.from('not-an-image').toString('base64') });
    assert.equal(badUpload.status, 400);
    const samplePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const uploaded = await json<{ artifactId: string; digest: string; mediaType: string; url: string }>('/blobs/upload', {
      dataBase64: samplePng,
    });
    assert.equal(uploaded.mediaType, 'image/png');
    assert.match(uploaded.url, /^\/api\/blobs\/[0-9a-f]{64}$/);
    const { character } = await json<{ character: { id: string } }>(path + '/characters', {
      name: '阿明', description: '年轻船工，黑框眼镜，深蓝帆布外套',
    });
    const { variant } = await json<{ variant: { id: string } }>('/characters/' + character.id + '/variants', {
      name: '雨夜常服', description: '淋湿的深蓝帆布外套', referenceArtifactIds: [uploaded.artifactId],
    });
    const { look } = await json<{ look: { id: string } }>(path + '/looks', {
      name: '冷蓝雨夜', description: '写实电影感', palette: '冷蓝与暖黄路灯对比', lighting: '逆光湿润反光',
    });
    const assetsBundle = await json<{
      characters: { id: string; variants: { id: string }[] }[];
      looks: { id: string }[];
      artifactUrls: Record<string, string>;
    }>(path + '/assets');
    assert.equal(assetsBundle.characters.length, 1);
    assert.equal(assetsBundle.characters[0]?.variants[0]?.id, variant.id);
    assert.equal(assetsBundle.looks[0]?.id, look.id);
    assert.equal(assetsBundle.artifactUrls[uploaded.artifactId], uploaded.url);

    const targetShot = shots.find(({ id }) => id === node.sourceShotId)!;
    await json(nodeUrl, { ...nodeInput, pinned: true }, { method: 'PATCH' });
    const patchedShot = await json<{ shot: unknown; nodes: CanvasNode[] }>('/shots/' + targetShot.id, {
      storyboard: '暮色细雨中的渡口，阿明紧握信封望向旧船厂',
    }, { method: 'PATCH' });
    const updatedTargetShot = shotSchema.parse(patchedShot.shot);
    assert.equal(updatedTargetShot.storyboard, '暮色细雨中的渡口，阿明紧握信封望向旧船厂');
    const pinnedAfterEdit = patchedShot.nodes.find(({ id }) => id === node.id);
    assert.equal(pinnedAfterEdit?.state.pinned, true);
    assert.equal(pinnedAfterEdit?.state.dirty, true);
    assert.equal(pinnedAfterEdit?.params.prompt, nodeInput.params.prompt);
    await json(nodeUrl, { ...nodeInput, pinned: false }, { method: 'PATCH' });

    const castRes = await json<{
      referenceArtifactIds: string[];
      engineSwitchedTo: string | null;
      prompts: { image: string; video: string };
      nodes: CanvasNode[];
    }>('/shots/' + targetShot.id + '/cast', {
      variantIds: [variant.id], lookId: look.id, presetId: 'cinematic_close',
    });
    assert.deepEqual(castRes.referenceArtifactIds, [uploaded.artifactId]);
    assert.equal(castRes.engineSwitchedTo, 'cn.volc.seedream-5-5');
    assert.match(castRes.prompts.image, /阿明/);
    assert.match(castRes.prompts.image, /85mm/);
    assert.match(castRes.prompts.video, /固定机位/);
    const castKeyframe = castRes.nodes.find(({ id }) => id === node.id)!;
    assert.deepEqual(castKeyframe.params.referenceArtifactIds, [uploaded.artifactId]);
    assert.equal(castKeyframe.engineRef?.engineId, 'cn.volc.seedream-5-5');

    // 验证绑定角色后编辑镜头文案不会抹掉已组装的角色/风格/预设提示词与参考图。
    const editedAfterCast = await json<{ shot: unknown; nodes: CanvasNode[] }>('/shots/' + targetShot.id, {
      dialogue: '阿明：这封信是谁寄来的？',
      storyboard: '远处灯塔忽然熄灭，阿明低头看信',
    }, { method: 'PATCH' });
    const finalTargetShot = shotSchema.parse(editedAfterCast.shot);
    const keyframeAfterDialogue = editedAfterCast.nodes.find(({ id }) => id === node.id)!;
    assert.deepEqual(keyframeAfterDialogue.params.referenceArtifactIds, [uploaded.artifactId]);
    assert.match(keyframeAfterDialogue.params.prompt ?? '', /阿明/);
    assert.match(keyframeAfterDialogue.params.prompt ?? '', /85mm/);

    await t.test('镜头重拼保留角色预设和参考图，已绑定角色不可删除', async () => {
      const { casts } = await json<{
        casts: { shotId: string; variantIds: string[]; lookId: string | null; presetId: string | null }[];
      }>(path);
      const binding = casts.find((entry) => entry.shotId === targetShot.id);
      assert.deepEqual(binding?.variantIds, [variant.id]);
      assert.equal(binding?.lookId, look.id);
      assert.equal(binding?.presetId, 'cinematic_close');
      assert.match(keyframeAfterDialogue.params.prompt ?? '', /灯塔忽然熄灭/);
      assert.match(keyframeAfterDialogue.params.prompt ?? '', /冷蓝/);
      const blocked = await call('/characters/' + character.id, undefined, { method: 'DELETE' });
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json() as { code: string }).code, 'asset_in_use');
      // 新建临时角色绑定后再验证 ?force=true 强制解除并软删
      const { character: tempChar } = await json<{ character: { id: string } }>(path + '/characters', {
        name: '临时路人', description: '雨伞',
      });
      const { variant: tempVar } = await json<{ variant: { id: string } }>('/characters/' + tempChar.id + '/variants', {
        name: '默认', description: '雨衣', referenceArtifactIds: [],
      });
      const secondShot = shots.find((s) => s.id !== targetShot.id)!;
      await json('/shots/' + secondShot.id + '/cast', { variantIds: [tempVar.id] });
      assert.equal((await call('/characters/' + tempChar.id, undefined, { method: 'DELETE' })).status, 409);
      const forced = await json<{ deleted: boolean; detachedShotIds: string[] }>(
        '/characters/' + tempChar.id + '?force=true', undefined, { method: 'DELETE' },
      );
      assert.equal(forced.deleted, true);
      assert.deepEqual(forced.detachedShotIds, [secondShot.id]);
    });

    const selection = { canvasId: canvas.id, scopeNodeIds: [node.id] };
    type Receipt = { run: { id: string }; tasks: { id: string; nodeId: string }[] };
    const otherNode = split.nodes.find((item) => item.slotRole === 'motion' && item.sourceShotId === targetShot.id)!;
    const batch = { canvasId: canvas.id, scopeNodeIds: [otherNode.id, node.id] };
    const quote = async (scope: typeof selection) => runEstimateSchema.parse(await json('/runs/estimate', scope));
    const balance = () => json<{ balance: number; frozen: number }>('/billing/balance');
    async function assertFullyRefunded(taskId: string) {
      const entries = await db.select().from(ledger).where(eq(ledger.taskId, taskId));
      assert.deepEqual(entries.map(({ kind }) => kind).sort(), ['refund', 'reserve']);
      assert.equal(entries.reduce((sum, row) => sum + row.computePoints, 0), 0);
      assert.equal((await db.select().from(artifact).where(eq(artifact.taskId, taskId))).length, 0);
    }

    await t.test('真实队列不可重试错误仅执行一次并在首次失败时全额退款', async () => {
      const before = await balance();
      const single = { canvasId: canvas.id, scopeNodeIds: [otherNode.id] };
      const { quoteDigest } = await quote(single);
      const work = await json<Receipt>('/runs', { ...single, quoteDigest, clientToken: randomUUID() });
      const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
      const handlers = createPersistentHandlers({ db, redis, config: createStudioConfig(env) });
      let attempts = 0;
      // 只替换执行步骤，保留真实队列失败监听器、事务与退款逻辑。
      const runtime = createWorkerRuntime({
        redisUrl, prefix: name,
        handlers: {
          ...handlers,
          async generation() {
            attempts++;
            throw new UnrecoverableError('测试不可恢复异常');
          },
        },
      });
      try {
        await runtime.ready();
        const stream = await readEvents(await call('/runs/' + work.run.id + '/events'));
        assert.equal(stream.at(-1)?.status, 'failed');
      } finally {
        await runtime.close();
        redis.disconnect();
      }
      assert.equal(attempts, 1);
      await assertFullyRefunded(work.tasks[0]!.id);
      assert.deepEqual(await balance(), before);
    });

    await t.test('无 Worker 时并发取消同一批次只退一次并主动推送结束事件', async () => {
      const before = await balance();
      const { quoteDigest, totalPoints } = await quote(batch);
      const work = await json<Receipt>('/runs', { ...batch, quoteDigest, clientToken: randomUUID() });
      assert.equal(work.tasks.length, 2);
      const held = await balance();
      assert.equal(held.frozen, totalPoints);
      assert.equal(held.balance, before.balance - totalPoints);
      const route = '/runs/' + work.run.id;
      const live = readEvents(await call(route + '/events'));
      void live.catch(() => {});
      const cancel = () => json(route + '/cancel', {});
      await Promise.all([cancel(), cancel()]);
      const stream = await live;
      assert.equal(stream.at(-1)?.status, 'cancelled');
      for (const task of work.tasks) {
        assert.ok(stream.some((event) => event.taskId === task.id && event.status === 'canceled'));
        await assertFullyRefunded(task.id);
      }
      assert.deepEqual(await balance(), before);
    });

    const previousRuns = await db.select().from(run);
    const estimate = await quote(selection);
    assert.equal(estimate.totalPoints, 20);
    assert.equal(estimate.items[0]?.nodeId, node.id);
    assert.equal(estimate.items[0]?.engineId, 'cn.volc.seedream-5-5');
    assert.equal(estimate.items[0]?.referenceCount, 1);
    assert.equal((await call('/runs', { ...selection, scopeNodeIds: [], clientToken: randomUUID() })).status, 400);
    const clientToken = randomUUID();
    assert.equal((await call('/runs', { ...selection, clientToken })).status, 400);
    const submission = { ...selection, clientToken, quoteDigest: estimate.quoteDigest };
    const changed = await call('/runs', { ...submission, quoteDigest: 'f'.repeat(64) });
    assert.equal(changed.status, 409);
    assert.equal((await changed.json() as { code: string }).code, 'quote_changed');
    const headers = { 'Idempotency-Key': hashKey({ canvasId: canvas.id, clientToken, scopeNodeIds: [node.id] }) };
    const createRun = () => json<Receipt>('/runs', submission, { headers });
    const first = await createRun();
    await createRun().then((response) => assert.deepEqual(response, first));
    await createRun().then((response) => assert.deepEqual(response, first));
    const replayed = await json<typeof first>('/runs', { ...submission, clientToken: randomUUID() });
    assert.deepEqual(replayed, first);
    assert.equal((await call('/runs', { ...submission, scopeNodeIds: [otherNode.id] })).status, 409);
    const runId = first.run.id;
    const taskId = first.tasks[0]!.id;
    assert.equal((await db.select().from(run)).length, previousRuns.length + 1);
    assert.equal((await db.select().from(nodeTask).where(eq(nodeTask.runId, runId))).length, 1);
    assert.deepEqual((await db.select().from(ledger).where(eq(ledger.taskId, taskId))).map(({ kind }) => kind), ['reserve']);

    const eventsResponse = await call('/runs/' + runId + '/events');
    assert.equal(eventsResponse.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const events = readEvents(eventsResponse);
    void events.catch(() => {});
    await startProcess('apps/worker/dist/main.js', /"transport":"bullmq"}/, env, children);
    const received = await events;
    assert.ok(received.some((event) => event.taskId === taskId && event.status === 'queued'));
    assert.ok(received.some((event) => event.taskId === taskId && event.status === 'running'));
    assert.equal(received.at(-1)?.status, 'succeeded');
    const completed = received.find((event) => event.taskId === taskId && event.status === 'succeeded')!;
    assert.ok(completed.artifactId && completed.blobDigest);
    const replay = await readEvents(await call('/runs/' + runId + '/events'));
    assert.equal(replay[0]?.artifactId, completed.artifactId);
    assert.equal(replay.at(-1)?.eventType, 'run.completed');
    assert.equal((await createRun()).run.id, runId);
    assert.deepEqual((await db.select().from(ledger).where(eq(ledger.taskId, taskId))).map(({ kind }) => kind).sort(), ['reserve', 'settle']);
    assert.equal((await db.select().from(artifact).where(eq(artifact.taskId, taskId))).length, 1);
    const [state] = await db.select().from(nodeState).where(eq(nodeState.nodeId, node.id));
    assert.equal(state?.primaryArtifactId, completed.artifactId);
    assert.equal(state?.status, 'ready');
    assert.ok(state?.consumed);

    await t.test('版本历史按画布与租户隔离，公开流水展示已结算点数并隐藏内部成本', async () => {
      const route = '/nodes/' + node.id + '/artifacts';
      assert.equal((await call(route)).status, 400);
      const history = route + '?canvasId=' + canvas.id;
      const { artifacts } = await json<{ artifacts: { id: string; rev: number }[] }>(history);
      assert.equal(artifacts[0]?.id, completed.artifactId);
      assert.equal(artifacts[0]?.rev, state.rev);
      assert.equal((await call(history, undefined, { headers: otherHeaders })).status, 404);
      const statement = await json<{ entries: { taskId: string; kind: string; settledPoints: number }[] }>('/billing/ledger');
      assert.doesNotMatch(JSON.stringify(statement), /costMicros|cost_micros|idemKey/);
      assert.equal(statement.entries.find((row) => row.taskId === taskId && row.kind === 'settle')?.settledPoints, 20);
    });

    const image = await call('/blobs/' + completed.blobDigest, undefined, { headers: { 'x-tenant-id': LOCAL_TENANT_ID } });
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.ok((await image.arrayBuffer()).byteLength > 0);
    assert.equal((await call(path, undefined, { headers: otherHeaders })).status, 404);
    assert.equal((await call(path + '/assets', undefined, { headers: otherHeaders })).status, 404);
    assert.equal((await call('/runs/' + runId + '/events', undefined, { headers: otherHeaders })).status, 404);
    assert.equal((await call('/blobs/' + completed.blobDigest, undefined, { headers: otherHeaders })).status, 404);
    const primary = await json<{ shot: unknown }>('/shots/' + finalTargetShot.id + '/primary', { nodeId: node.id, artifactId: completed.artifactId });
    assert.deepEqual(shotSchema.parse(primary.shot), { ...finalTargetShot, primaryArtifactId: completed.artifactId });
    const exportRequest = await json<{ exportJob: unknown }>(path + '/export', {
      episodeId: episode.id, mode: 'animatic', format: 'mp4_bundle',
    });
    let current = exportJobSchema.parse(exportRequest.exportJob);
    for (let attempt = 0; attempt < 120 && ['queued', 'running'].includes(current.status); attempt += 1) {
      await wait(250);
      current = exportJobSchema.parse(await json('/exports/' + current.exportId));
    }
    assert.equal(current.status, 'succeeded', current.errorMessage);
    const files = await Promise.all([
      [current.mp4Url, 'video/mp4'], [current.fcpxmlUrl, 'application/xml'], [current.srtUrl, 'application/x-subrip'],
    ].map(async ([downloadUrl, mime]) => {
      assert.match(downloadUrl ?? '', /^\/api\/blobs\/[0-9a-f]{64}$/);
      const response = await call(downloadUrl!.slice(4));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), mime);
      const data = Buffer.from(await response.arrayBuffer());
      assert.ok(data.length > 0);
      return data;
    }));
    assert.match(files[1]!.toString(), /<fcpxml version="1.10">/);
    assert.match(files[1]!.toString(), /src="\.\/output\.mp4"/);
    assert.match(files[2]!.toString(), /00:00:00,000 --> /);
    const mp4 = join(storage, 'verify.mp4');
    await writeFile(mp4, files[0]!);
    const probe = await runFile('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', mp4]);
    const info = JSON.parse(probe.stdout);
    assert.ok(info.streams.some((stream: { codec_type: string }) => stream.codec_type === 'video'));
    assert.ok(Math.abs(Number(info.format.duration) - 9) < 0.2);
    assert.match(info.format.tags.comment, /GB 45438-2025/);
    assert.ok(JSON.parse(info.format.tags.AIGC).AIGC.ProduceID);
    const partial = await call(current.mp4Url!.slice(4), undefined, { headers: { Range: 'bytes=0-15' } });
    assert.equal(partial.status, 206);
    assert.equal((await partial.arrayBuffer()).byteLength, 16);

    await json(nodeUrl, { ...nodeInput, params: { prompt: '出售身份证号码' } }, { method: 'PATCH' });
    const beforeFailure = await balance();
    const stale = await call('/runs', { ...submission, clientToken: randomUUID() });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as { code: string }).code, 'quote_changed');
    const rejected = await json<Receipt>('/runs', { ...batch, quoteDigest: (await quote(batch)).quoteDigest, clientToken: randomUUID() });
    const failure = await readEvents(await call('/runs/' + rejected.run.id + '/events'));
    assert.equal(failure.at(-1)?.status, 'failed');
    // 上游失败时，即使已有旧首帧也不能沿用旧图继续扣费。
    for (const task of rejected.tasks) {
      const expected = task.nodeId === node.id ? 'failed' : 'skipped';
      assert.ok(failure.some((event) => event.taskId === task.id && event.status === expected));
      await assertFullyRefunded(task.id);
    }
    assert.deepEqual(await balance(), beforeFailure);
  } finally {
    await Promise.all(children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        const exit = once(child, 'exit');
        child.kill();
        await exit;
      }
    }));
    await pool.end();
    try {
      if (created) await admin.query('drop database "' + name + '" with (force)');
      if (children.length) {
        const redis = new Redis(redisUrl, { connectTimeout: 1500, maxRetriesPerRequest: 0, retryStrategy: () => null });
        try {
          let cursor = '0';
          do {
            const [next, keys] = await redis.scan(cursor, 'MATCH', name + ':*');
            if (keys.length) await redis.unlink(...keys);
            cursor = next;
          } while (cursor !== '0');
        } finally {
          redis.disconnect();
        }
      }
    } finally {
      await admin.end();
      await rm(storage, { recursive: true, force: true });
    }
  }
});
