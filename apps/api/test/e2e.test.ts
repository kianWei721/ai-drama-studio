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
  createDb, createDbPool, LOCAL_TENANT_ID, AuthRepository, IntakeRepository, artifact, ledger, nodeState, nodeTask, run,
} from '@ai-drama-studio/db';
import {
  compareCandidatesResponseSchema, exportJobSchema, productionRunsResponseSchema,
  publicEngineCapabilitySchema, publicScriptAnalysisRecordSchema, runDiagnosticsSchema,
  runEstimateSchema, runProgressEventSchema, shotSchema,
} from '@ai-drama-studio/contracts';
import {
  DEFAULT_DATABASE_URL, DEFAULT_REDIS_URL, GENERATION_QUEUE, hashKey, KEYFRAME_ENGINE, UnrecoverableError,
  createPersistentHandlers, createStudioConfig, createWorkerRuntime, reconcileOrphanRuns,
} from '@ai-drama-studio/worker';
import { Queue } from 'bullmq';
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
    const rawEngines = await json<unknown>('/engines?mediaKind=image');
    assert.doesNotMatch(JSON.stringify(rawEngines), /costMicros|cost_micros/);
    const engines = publicEngineCapabilitySchema.array().parse(rawEngines);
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
      const own = await json<{ production: { id: string }; episode: { id: string }; canvas: { id: string } }>('/productions', input, { headers: otherHeaders });
      const forged = { headers: { 'x-tenant-id': account.tenant.id } };
      assert.equal((await call('/productions/' + own.production.id, undefined, forged)).status, 404);
      const ownChar = await json<{ character: { id: string } }>(
        '/productions/' + own.production.id + '/characters',
        { name: '权限角色', description: '测试角色' },
        { headers: otherHeaders },
      );
      // 降为 editor：允许创作写操作，禁止 owner 专属删除角色与本地充值。
      await new AuthRepository(db, 'cn').addMembership(account.tenant.id, account.user.id, 'editor');
      const ownSplit = await json<{ nodes: CanvasNode[] }>(
        '/productions/' + own.production.id + '/split',
        { storyText: '雨夜中两人擦肩而过，留下一封没有署名的信。', targetDurationSeconds: 9 },
        { headers: otherHeaders },
      );
      const ownKeyframe = ownSplit.nodes.find((n) => n.slotRole === 'keyframe')!;
      assert.equal((await call('/characters/' + ownChar.character.id, undefined, { method: 'DELETE', headers: otherHeaders })).status, 403);
      assert.equal((await call('/%63haracters/' + ownChar.character.id + '?force=true', undefined, { method: 'DELETE', headers: otherHeaders })).status, 403);
      assert.equal((await call('/billing/dev-topup', { computePoints: 100, idemKey: randomUUID() }, { headers: otherHeaders })).status, 403);
      assert.equal((await call('/billing/dev%2Dtopup', { computePoints: 100, idemKey: randomUUID() }, { headers: otherHeaders })).status, 403);
      // 降为 reviewer：允许只读查询与只读报价，禁止所有写操作与扣费生成。
      await new AuthRepository(db, 'cn').addMembership(account.tenant.id, account.user.id, 'reviewer');
      assert.equal((await call('/productions/' + own.production.id, undefined, { headers: otherHeaders })).status, 200);
      const reviewerEstimate = await call('/runs/estimate', { canvasId: own.canvas.id, scopeNodeIds: [ownKeyframe.id] }, { headers: otherHeaders });
      assert.equal(reviewerEstimate.ok, true);
      assert.doesNotMatch(await reviewerEstimate.text(), /costMicros|cost_micros|totalCostMicros/);
      for (const route of [
        '/productions',
        '/runs',
        '/billing/dev-topup',
        '/productions/' + own.production.id + '/split',
        '/productions/' + own.production.id + '/export',
      ]) {
        assert.equal((await call(route, input, { headers: otherHeaders })).status, 403);
      }
      assert.equal((await call('/characters/' + ownChar.character.id, undefined, { method: 'DELETE', headers: otherHeaders })).status, 403);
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
    const badUpload = await call('/blobs/upload', { productionId: production.id, dataBase64: Buffer.from('not-an-image').toString('base64') });
    assert.equal(badUpload.status, 400);
    const samplePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const uploaded = await json<{ artifactId: string; digest: string; mediaType: string; url: string }>('/blobs/upload', {
      productionId: production.id,
      dataBase64: samplePng,
    });
    assert.equal(uploaded.mediaType, 'image/png');
    assert.match(uploaded.url, /^\/api\/productions\/[^/]+\/blobs\/[0-9a-f]{64}$/);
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
      // 新建带参考图的临时角色绑定后再验证 ?force=true 强制解除、软删并清理节点残留参考图与受管提示词
      const { character: tempChar } = await json<{ character: { id: string } }>(path + '/characters', {
        name: '临时路人', description: '雨伞',
      });
      const { variant: tempVar } = await json<{ variant: { id: string } }>('/characters/' + tempChar.id + '/variants', {
        name: '默认', description: '雨衣', referenceArtifactIds: [uploaded.artifactId],
      });
      const secondShot = shots.find((s) => s.id !== targetShot.id)!;
      const tempBound = await json<{ nodes: CanvasNode[] }>('/shots/' + secondShot.id + '/cast', { variantIds: [tempVar.id] });
      const secondKeyframeBefore = tempBound.nodes.find((n) => n.slotRole === 'keyframe')!;
      const secondMotionBefore = tempBound.nodes.find((n) => n.slotRole === 'motion')!;
      assert.deepEqual(secondKeyframeBefore.params.referenceArtifactIds, [uploaded.artifactId]);
      assert.match(secondKeyframeBefore.params.prompt ?? '', /临时路人/);
      assert.match(secondMotionBefore.params.prompt ?? '', /临时路人/);
      // 将 motion 节点锁定，验证强删时仅置脏不改参、不增 rev，同时未锁定的 keyframe 同步清理参考图与提示词。
      const secondMotionUrl = '/nodes/' + encodeURIComponent(secondMotionBefore.id) + '/params';
      await json(secondMotionUrl, { canvasId: canvas.id, params: secondMotionBefore.params, pinned: true }, { method: 'PATCH' });
      assert.equal((await call('/characters/' + tempChar.id, undefined, { method: 'DELETE' })).status, 409);
      const beforeForce = await json<{ canvas: { rev: number } }>(path);
      const forced = await json<{ deleted: boolean; detachedShotIds: string[] }>(
        '/characters/' + tempChar.id + '?force=true', undefined, { method: 'DELETE' },
      );
      assert.equal(forced.deleted, true);
      assert.deepEqual(forced.detachedShotIds, [secondShot.id]);
      const afterForce = await json<{ canvas: { rev: number }; nodes: CanvasNode[] }>(path);
      assert.equal(afterForce.canvas.rev, beforeForce.canvas.rev + 1);
      const secondKeyframeAfter = afterForce.nodes.find((n) => n.id === secondKeyframeBefore.id)!;
      const secondMotionAfter = afterForce.nodes.find((n) => n.id === secondMotionBefore.id)!;
      assert.equal(secondKeyframeAfter.state.dirty, true);
      assert.equal(secondKeyframeAfter.params.referenceArtifactIds, undefined);
      assert.doesNotMatch(secondKeyframeAfter.params.prompt ?? '', /临时路人/);
      assert.equal(secondMotionAfter.state.pinned, true);
      assert.equal(secondMotionAfter.state.dirty, true);
      assert.equal(secondMotionAfter.state.rev, secondMotionBefore.state.rev);
      assert.equal(secondMotionAfter.params.prompt, secondMotionBefore.params.prompt);
      await json(secondMotionUrl, { canvasId: canvas.id, params: secondMotionBefore.params, pinned: false }, { method: 'PATCH' });
    });

    const selection = { canvasId: canvas.id, scopeNodeIds: [node.id] };
    type Receipt = { run: { id: string }; tasks: { id: string; nodeId: string }[] };
    const otherNode = split.nodes.find((item) => item.slotRole === 'motion' && item.sourceShotId === targetShot.id)!;
    const batch = { canvasId: canvas.id, scopeNodeIds: [otherNode.id, node.id] };
    const quote = async (scope: typeof selection) => {
      const raw = await json<unknown>('/runs/estimate', scope);
      assert.doesNotMatch(JSON.stringify(raw), /costMicros|cost_micros|totalCostMicros/);
      return runEstimateSchema.parse(raw);
    };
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

    await t.test('孤儿队列运行经 reconcileOrphanRuns 安全取消并全额退款', async () => {
      const before = await balance();
      const { quoteDigest } = await quote(selection);
      const work = await json<Receipt>('/runs', { ...selection, quoteDigest, clientToken: randomUUID() });
      const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
      const generationQueue = new Queue(GENERATION_QUEUE, { connection: redis, prefix: name });
      try {
        const queuedJob = await generationQueue.getJob(work.run.id);
        if (queuedJob) await queuedJob.remove();
        await db.update(run).set({ updatedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(run.id, work.run.id));
        const report = await reconcileOrphanRuns({ db, redis, generationQueue, staleAfterMs: 60_000 });
        assert.ok(report.reconciled.includes(work.run.id));
      } finally {
        await generationQueue.close();
        redis.disconnect();
      }
      await assertFullyRefunded(work.tasks[0]!.id);
      assert.deepEqual(await balance(), before);
    });

    await t.test('混合态取消：Task 1 运行中并发取消排队中的付费 Task 2，前者正常结算后者全额退款且不重跑', async () => {
      const secondShot = shots.find((s) => s.id !== targetShot.id)!;
      const secondKf = split.nodes.find((item) => item.slotRole === 'keyframe' && item.sourceShotId === secondShot.id)!;
      const mixedScope = { canvasId: canvas.id, scopeNodeIds: [secondKf.id, node.id] };
      const before = await balance();
      const mixedQuote = await quote(mixedScope);
      assert.equal(mixedQuote.totalPoints, 40);
      const work = await json<Receipt>('/runs', {
        ...mixedScope, quoteDigest: mixedQuote.quoteDigest, clientToken: randomUUID(),
      });
      assert.equal((await balance()).frozen, 40);
      const firstTask = work.tasks.find((item) => item.nodeId === secondKf.id)!;
      const secondTask = work.tasks.find((item) => item.nodeId === node.id)!;
      // 将首个付费任务（20 点）置为 running，并发取消排队中的另一个付费任务（20 点），再启动真 Worker 完成运行中任务。
      await db.update(nodeTask).set({ status: 'running', progress: 50 }).where(eq(nodeTask.id, firstTask.id));
      const cancelRoute = '/runs/' + work.run.id + '/cancel';
      const [c1, c2] = await Promise.all([
        json<{ run: { status: string }; canceledCount: number }>(cancelRoute, {}),
        json<{ run: { status: string }; canceledCount: number }>(cancelRoute, {}),
      ]);
      assert.equal(c1.canceledCount + c2.canceledCount, 1);
      assert.equal(c1.run.status, 'running');
      // 运行中时任务视图应将进行中的 run 标注为 resume_existing（恢复旧监听而非新生成扣费）。
      const inFlightRuns = productionRunsResponseSchema.parse(await json(path + '/runs?status=running'));
      const activeEntry = inFlightRuns.runs.find((item) => item.runId === work.run.id);
      assert.ok(activeEntry);
      assert.equal(activeEntry.retryMode, 'resume_existing');
      assert.equal(activeEntry.summary.running, 1);
      assert.equal(activeEntry.summary.canceled, 1);
      // 被取消的付费 Task 2（20 点）立即全额退款，剩余冻结精确为 Task 1 的 20 点。
      await assertFullyRefunded(secondTask.id);
      assert.deepEqual(await balance(), { ...before, balance: before.balance - 20, frozen: 20 });
      // 启动真实 Worker 完成仍在 running 的 Task 1，并核实已取消的 Task 2 不会被执行或二次退款。
      const workerRedis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
      const workerRuntime = createWorkerRuntime({
        redisUrl, prefix: name,
        handlers: createPersistentHandlers({ db, redis: workerRedis, config: createStudioConfig(env) }),
      });
      try {
        await workerRuntime.ready();
        const stream = await readEvents(await call('/runs/' + work.run.id + '/events'));
        assert.equal(stream.at(-1)?.status, 'cancelled');
        assert.ok(stream.some((ev) => ev.taskId === firstTask.id && ev.status === 'succeeded'));
        assert.ok(stream.some((ev) => ev.taskId === secondTask.id && ev.status === 'canceled'));
      } finally {
        await workerRuntime.close();
        workerRedis.disconnect();
      }
      // Task 1 结算 20 点，Task 2 仅有 reserve + refund（无二次退款），最终余额净扣 20、冻结清零，重复取消返回 0。
      assert.deepEqual((await db.select().from(ledger).where(eq(ledger.taskId, firstTask.id))).map(({ kind }) => kind).sort(), ['reserve', 'settle']);
      await assertFullyRefunded(secondTask.id);
      assert.deepEqual(await balance(), { ...before, balance: before.balance - 20, frozen: 0 });
      const repeatCancel = await json<{ run: { status: string }; canceledCount: number }>(cancelRoute, {});
      assert.equal(repeatCancel.run.status, 'cancelled');
      assert.equal(repeatCancel.canceledCount, 0);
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
    const [first, secondConcurrent, thirdConcurrent] = await Promise.all([createRun(), createRun(), createRun()]);
    assert.deepEqual(secondConcurrent, first);
    assert.deepEqual(thirdConcurrent, first);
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
    const taskLedgerRows = await db.select().from(ledger).where(eq(ledger.taskId, taskId));
    assert.deepEqual(taskLedgerRows.map(({ kind }) => kind).sort(), ['reserve', 'settle']);
    assert.equal(taskLedgerRows.find(({ kind }) => kind === 'reserve')?.costMicros, 200_000n);
    assert.equal(taskLedgerRows.find(({ kind }) => kind === 'settle')?.costMicros, 200_000n);
    assert.equal((await db.select().from(artifact).where(eq(artifact.taskId, taskId))).length, 1);
    const [state] = await db.select().from(nodeState).where(eq(nodeState.nodeId, node.id));
    assert.equal(state?.primaryArtifactId, completed.artifactId);
    assert.equal(state?.status, 'ready');
    assert.ok(state?.consumed);

    await t.test('多版本历史按画布与租户隔离，支持回切旧版与恢复跟随最新，公开流水隐藏内部成本', async () => {
      const route = '/nodes/' + node.id + '/artifacts';
      assert.equal((await call(route)).status, 400);
      const history = route + '?canvasId=' + canvas.id;
      const firstHistory = await json<{ artifacts: { id: string; rev: number }[] }>(history);
      assert.equal(firstHistory.artifacts[0]?.id, completed.artifactId);
      assert.equal(firstHistory.artifacts[0]?.rev, state.rev);
      assert.equal((await call(history, undefined, { headers: otherHeaders })).status, 404);
      // 修订参数触发第二版产物，验证多版本列表与主产物回切/传 null 恢复跟随最新。
      await json(nodeUrl, {
        canvasId: canvas.id,
        params: { ...keyframeAfterDialogue.params, prompt: (keyframeAfterDialogue.params.prompt ?? '') + '，细雨反光增强' },
      }, { method: 'PATCH' });
      const secondQuote = await quote(selection);
      const secondRun = await json<Receipt>('/runs', { ...selection, quoteDigest: secondQuote.quoteDigest, clientToken: randomUUID() });
      // 模拟运行中 SSE 断线后重连，核实重连流仍完整收敛到终态与新产物。
      const drop = new AbortController();
      const dropped = await call('/runs/' + secondRun.run.id + '/events', undefined, { signal: drop.signal });
      assert.equal(dropped.status, 200);
      drop.abort();
      const secondEvents = await readEvents(await call('/runs/' + secondRun.run.id + '/events'));
      const secondCompleted = secondEvents.find((event) => event.taskId === secondRun.tasks[0]!.id && event.status === 'succeeded')!;
      assert.ok(secondCompleted.artifactId && secondCompleted.artifactId !== completed.artifactId);
      const multi = await json<{ artifacts: { id: string; rev: number }[] }>(history);
      assert.equal(multi.artifacts.length, 2);
      assert.equal(multi.artifacts[0]?.id, secondCompleted.artifactId);
      assert.equal(multi.artifacts[1]?.id, completed.artifactId);
      assert.ok(multi.artifacts[0]!.rev > multi.artifacts[1]!.rev);
      const switchedOld = await json<{ shot: unknown }>('/shots/' + finalTargetShot.id + '/primary', {
        nodeId: node.id, artifactId: completed.artifactId,
      });
      assert.equal(shotSchema.parse(switchedOld.shot).primaryArtifactId, completed.artifactId);
      const resetFollowLatest = await json<{ shot: unknown }>('/shots/' + finalTargetShot.id + '/primary', {
        nodeId: node.id, artifactId: null,
      });
      assert.equal(shotSchema.parse(resetFollowLatest.shot).primaryArtifactId, null);
      const statement = await json<{ entries: { taskId: string; kind: string; settledPoints: number }[] }>('/billing/ledger');
      assert.doesNotMatch(JSON.stringify(statement), /costMicros|cost_micros|idemKey/);
      assert.equal(statement.entries.find((row) => row.taskId === taskId && row.kind === 'settle')?.settledPoints, 20);
    });

    const image = await call('/blobs/' + completed.blobDigest + '?productionId=' + encodeURIComponent(production.id), undefined, { headers: { 'x-tenant-id': LOCAL_TENANT_ID } });
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.ok((await image.arrayBuffer()).byteLength > 0);
    assert.equal((await call(path, undefined, { headers: otherHeaders })).status, 404);
    assert.equal((await call(path + '/assets', undefined, { headers: otherHeaders })).status, 404);
    assert.equal((await call('/runs/' + runId + '/events', undefined, { headers: otherHeaders })).status, 404);
    assert.equal((await call('/blobs/' + completed.blobDigest + '?productionId=' + encodeURIComponent(production.id), undefined, { headers: otherHeaders })).status, 404);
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
      assert.match(downloadUrl ?? '', /^\/api\/productions\/[^/]+\/blobs\/[0-9a-f]{64}$/);
      const response = await call(downloadUrl!.slice(4));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), mime);
      const data = Buffer.from(await response.arrayBuffer());
      assert.ok(data.length > 0);
      return data;
    }));
    assert.match(files[1]!.toString(), /<fcpxml version="1.10">/);
    assert.match(files[1]!.toString(), /src="\.\/output\.mp4"/);
    const srtText = files[2]!.toString('utf8');
    assert.match(srtText, /^1\r\n\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}\r\n阿明：这封信是谁寄来的？\r\n$/);
    assert.doesNotMatch(srtText, /镜头 \d/);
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

    await t.test('9:16 竖屏剧集端到端 API→Queue→Worker 导出经 ffprobe 验证 720x1280', async () => {
      const portrait = await json<{ production: { id: string }; episode: { id: string; aspectRatio?: string } }>(
        '/productions', { title: '竖屏短剧端到端', targetDurationSeconds: 8, aspectRatio: '9:16' },
      );
      assert.equal(portrait.episode.aspectRatio, '9:16');
      await json('/productions/' + portrait.production.id + '/split', {
        storyText: '霓虹雨夜里主角转身看见旧车站的钟表停在十二点。', targetDurationSeconds: 8,
      });
      const req = await json<{ exportJob: unknown }>('/productions/' + portrait.production.id + '/export', {
        episodeId: portrait.episode.id, mode: 'animatic', format: 'mp4_bundle',
      });
      let job = exportJobSchema.parse(req.exportJob);
      for (let attempt = 0; attempt < 120 && ['queued', 'running'].includes(job.status); attempt += 1) {
        await wait(250);
        job = exportJobSchema.parse(await json('/exports/' + job.exportId));
      }
      assert.equal(job.status, 'succeeded', job.errorMessage);
      const mp4Res = await call(job.mp4Url!.slice(4));
      assert.equal(mp4Res.status, 200);
      const portraitMp4 = join(storage, 'verify-9x16.mp4');
      await writeFile(portraitMp4, Buffer.from(await mp4Res.arrayBuffer()));
      const portraitProbe = await runFile('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', portraitMp4,
      ]);
      const vStream = JSON.parse(portraitProbe.stdout).streams[0];
      assert.deepEqual([vStream.width, vStream.height], [720, 1280]);
      const fcpxmlRes = await call(job.fcpxmlUrl!.slice(4));
      assert.match(await fcpxmlRes.text(), /width="720" height="1280"/);
    });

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
    // 核实失败批次结束后刷新作品详情仍保留节点 failed 状态（不被刷新抹除回 draft/ready）。
    const afterFailureDetail = await json<{ nodes: CanvasNode[]; activeRun: unknown }>(path);
    assert.equal(afterFailureDetail.activeRun, null);
    assert.equal(afterFailureDetail.nodes.find((entry) => entry.id === node.id)?.state.status, 'failed');

    await t.test('F05/F06 作品任务视图、脱敏运行诊断、筛选校验与跨租户隔离', async () => {
      const allRunsRaw = await json<unknown>(path + '/runs?limit=10');
      assert.doesNotMatch(JSON.stringify(allRunsRaw), /costMicros|cost_micros|idemKey|出售身份证号码|灯塔忽然熄灭/);
      const allRuns = productionRunsResponseSchema.parse(allRunsRaw);
      assert.ok(allRuns.runs.length >= 2);
      assert.equal(allRuns.runs[0]?.runId, rejected.run.id);
      assert.equal(allRuns.runs[0]?.status, 'failed');
      assert.equal(allRuns.runs[0]?.retryMode, 'new_generation');
      assert.ok(allRuns.runs[0]?.affectedShots.some((s) => s.shotId === targetShot.id));
      const failedTaskView = allRuns.runs[0]?.tasks.find((task) => task.nodeId === node.id);
      assert.equal(failedTaskView?.status, 'failed');
      assert.equal(failedTaskView?.retryMode, 'new_generation');
      assert.ok(failedTaskView?.errorSummary && failedTaskView.errorSummary.length > 0);

      const succeededOnly = productionRunsResponseSchema.parse(await json(path + '/runs?status=succeeded'));
      assert.ok(succeededOnly.runs.length >= 1);
      assert.ok(succeededOnly.runs.every((item) => item.status === 'succeeded'));
      const paidRunView = succeededOnly.runs.find((item) => item.runId === runId);
      assert.ok(paidRunView);
      assert.equal(paidRunView.retryMode, 'none');

      const failedOnly = productionRunsResponseSchema.parse(await json(path + '/runs?status=failed&limit=1'));
      assert.equal(failedOnly.runs.length, 1);
      assert.equal(failedOnly.runs[0]?.runId, rejected.run.id);

      assert.equal((await call(path + '/runs?status=not_a_status')).status, 400);
      assert.equal((await call(path + '/runs?limit=0')).status, 400);
      assert.equal((await call(path + '/runs?limit=99')).status, 400);

      const paidDiagRaw = await json<unknown>('/runs/' + runId + '/diagnostics');
      const paidDiagText = JSON.stringify(paidDiagRaw);
      assert.doesNotMatch(paidDiagText, /costMicros|cost_micros|idemKey|灯塔忽然熄灭|出售身份证号码|Bearer\s+[A-Za-z0-9]/);
      const paidDiag = runDiagnosticsSchema.parse(paidDiagRaw);
      assert.equal(paidDiag.redacted, true);
      assert.equal(paidDiag.retryMode, 'none');
      assert.deepEqual(paidDiag.billingSummary, {
        currency: 'CNY', reservedPoints: 20, settledPoints: 20, refundedPoints: 0,
      });
      assert.equal(paidDiag.tasks.length, 1);
      const paidTaskDiag = paidDiag.tasks[0]!;
      assert.equal(paidTaskDiag.taskId, taskId);
      assert.equal(paidTaskDiag.artifact?.artifactId, completed.artifactId);
      assert.ok((paidTaskDiag.artifact?.rev ?? 0) >= 1);
      assert.ok(paidTaskDiag.attempts >= 1);
      assert.ok(paidTaskDiag.promptLength > 0);
      assert.equal(paidTaskDiag.referenceCount, 1);
      assert.deepEqual(paidTaskDiag.ledger.map((item) => item.kind).sort(), ['reserve', 'settle']);

      const failedDiagRaw = await json<unknown>('/runs/' + rejected.run.id + '/diagnostics');
      const failedDiagText = JSON.stringify(failedDiagRaw);
      assert.doesNotMatch(failedDiagText, /costMicros|cost_micros|idemKey|出售身份证号码|灯塔忽然熄灭/);
      const failedDiag = runDiagnosticsSchema.parse(failedDiagRaw);
      assert.equal(failedDiag.redacted, true);
      assert.equal(failedDiag.retryMode, 'new_generation');
      assert.equal(failedDiag.billingSummary.settledPoints, 0);
      assert.equal(failedDiag.billingSummary.refundedPoints, failedDiag.billingSummary.reservedPoints);
      assert.ok(failedDiag.billingSummary.reservedPoints > 0);
      const failedNodeDiag = failedDiag.tasks.find((task) => task.nodeId === node.id);
      assert.equal(failedNodeDiag?.status, 'failed');
      assert.ok(failedNodeDiag?.errorSummary && failedNodeDiag.errorSummary.length > 0);

      // 确认 otherHeaders 属于有效登录的另一租户，再校验跨租户读取任务视图与诊断均返回 404（G08 隔离）。
      assert.equal((await call('/auth/me', undefined, { headers: otherHeaders })).status, 200);
      assert.equal((await call(path + '/runs', undefined, { headers: otherHeaders })).status, 404);
      assert.equal((await call('/runs/' + runId + '/diagnostics', undefined, { headers: otherHeaders })).status, 404);
      assert.equal((await call('/runs/' + rejected.run.id + '/diagnostics', undefined, { headers: otherHeaders })).status, 404);
    });

    await t.test('阶段二（F09–F15）：剧本分析引文校验、多本对比、reviewer 复核不覆盖与 60s 幂等立项', async () => {
      const scriptA = [
        '暴雨夜里，值夜邮差陈默在旧站台灯下拆开一封无署名急件。',
        '信中要求他在午夜十二点前把铜钥匙交到渡口钟楼，否则妹妹将被带走。',
        '巡警老周拦住去路，称渡口早已封锁，陈默只得借货运列车翻越围栏。',
        '钟楼顶层齿轮轰鸣，陈默推开铁门，却发现约见者竟是失踪三年的师父。',
      ].join('\n');
      const scriptB = '清晨微风吹过安静的社区书店，林砚整理完书架后泡了一杯热茶望向窗外。';

      const createdA = await json<{ candidate: { id: string; rev: number }; revision: { rev: number } }>('/candidates', {
        title: '暴雨夜渡口急件', content: scriptA, targetDurationSeconds: 60, aspectRatio: '16:9',
      });
      const createdB = await json<{ candidate: { id: string; rev: number } }>('/candidates', {
        title: '清晨书店随笔', content: scriptB, targetDurationSeconds: 60, aspectRatio: '9:16',
      });
      const candA = createdA.candidate.id;
      const candB = createdB.candidate.id;

      // 1) 分析 A 与 B，校验 G10 无 costMicros、token 缺失为 null、全部确定结论引文精确命中原文（G11 = 100%）
      const analyzeARaw = await json<{ accepted: boolean; analysis: unknown }>(`/candidates/${candA}/analyze`, {});
      assert.equal(analyzeARaw.accepted, true);
      assert.doesNotMatch(JSON.stringify(analyzeARaw), /costMicros|cost_micros|viralProbability|viralScore/);
      const analysisA = publicScriptAnalysisRecordSchema.parse(analyzeARaw.analysis);
      assert.equal(analysisA.promptTokens, null);
      assert.equal(analysisA.templateVersion, 'intake_analysis.v1');
      assert.ok(analysisA.result);
      for (const item of analysisA.result.structure) {
        if (item.evidenceStatus === 'supported') {
          assert.ok(item.citations.length > 0);
          for (const c of item.citations) {
            assert.equal(scriptA.slice(c.startOffset, c.endOffset), c.quote);
          }
        }
      }
      for (const item of analysisA.result.rubric) {
        if (item.rating === 'clear') {
          assert.ok(item.citations.length > 0);
          for (const c of item.citations) {
            assert.equal(scriptA.slice(c.startOffset, c.endOffset), c.quote);
          }
        }
      }
      const analyzeBRaw = await json<{ accepted: boolean; analysis: unknown }>(`/candidates/${candB}/analyze`, {});
      assert.equal(analyzeBRaw.accepted, true);
      const analysisB = publicScriptAnalysisRecordSchema.parse(analyzeBRaw.analysis);
      assert.equal(analysisB.result?.rubric.find((r) => r.dimension === 'opening_conflict')?.rating, 'uncertain');

      // 2) 合规同步预检拦截含违禁词的正文、标题、跨 8,000 字边界及纯空白正文
      assert.equal((await call('/candidates', { title: '纯空白', content: '   \n\t   \n   ' })).status, 400);
      const blockedCand = await json<{ candidate: { id: string } }>('/candidates', {
        title: '违规样本', content: '本段剧本包含违规内容：出售身份证号码，用于测试同步预检阻断。',
      });
      assert.equal((await call(`/candidates/${blockedCand.candidate.id}/analyze`, {})).status, 422);
      const blockedTitleCand = await json<{ candidate: { id: string } }>('/candidates', {
        title: '出售身份证号码标题测试', content: '这是一段正常合法的剧本正文，用来验证标题预检不会被绕过。',
      });
      assert.equal((await call(`/candidates/${blockedTitleCand.candidate.id}/analyze`, {})).status, 422);
      const boundaryScript = '甲'.repeat(7997) + '出售身份证号码' + '乙'.repeat(200);
      const boundaryCand = await json<{ candidate: { id: string } }>('/candidates', {
        title: '跨边界样本', content: boundaryScript,
      });
      assert.equal((await call(`/candidates/${boundaryCand.candidate.id}/analyze`, {})).status, 422);

      // 3) 多本并排对比（无爆款概率，跨租户 404）
      const comparedRaw = await json<unknown>(`/candidates/compare?ids=${candA},${candB}`);
      assert.doesNotMatch(JSON.stringify(comparedRaw), /costMicros|cost_micros|viralProbability|viralScore/);
      const compared = compareCandidatesResponseSchema.parse(comparedRaw);
      assert.equal(compared.candidates.length, 2);
      assert.equal(compared.candidates[0]?.candidateId, candA);
      assert.equal((await call(`/candidates/compare?ids=${candA}`)).status, 400);
      assert.equal((await call(`/candidates/compare?ids=${candA},${candB}`, undefined, { headers: otherHeaders })).status, 404);

      // 4) 人工复核（编辑结构项 + 手工新增角色），重跑分析不覆盖人工决策（F10/F13）
      const dec1 = await json<{ decision: { id: string }; merged: { structure: { key: string; summary: string }[] } }>(
        `/candidates/${candA}/decisions`,
        {
          targetKind: 'structure_item',
          targetKey: 'opening',
          decision: 'edit',
          overridePayload: { summary: '人工精修：雨夜急件开启营救倒计时' },
          reason: '强化开场镜头视觉抓手',
        },
      );
      assert.equal(dec1.merged.structure.find((s) => s.key === 'opening')?.summary, '人工精修：雨夜急件开启营救倒计时');
      await json(`/candidates/${candA}/decisions`, {
        targetKind: 'character',
        targetKey: 'manual_shifu',
        decision: 'accept',
        sourceAnalysisId: null,
        overridePayload: { name: '失踪师父', description: '钟楼顶层神秘约见者' },
        reason: '补录关键转折角色',
      });
      await json(`/candidates/${candA}/analyze`, {});
      const afterRerun = await json<{
        merged: {
          structure: { key: string; summary: string; reviewDecision: string | null }[];
          effectiveCharacters: { name: string }[];
        };
      }>(`/candidates/${candA}`);
      assert.equal(afterRerun.merged.structure.find((s) => s.key === 'opening')?.summary, '人工精修：雨夜急件开启营救倒计时');
      assert.ok(afterRerun.merged.effectiveCharacters.some((c) => c.name === '失踪师父'));

      // 5) 源文同内容幂等不升版，改内容升 rev=2 自动标记旧分析 dirty=true，仍可查 ?rev=1 原文
      const sameRev = await json<{ created: boolean; candidate: { rev: number } }>(`/candidates/${candA}/revisions`, {
        content: scriptA,
      });
      assert.equal(sameRev.created, false);
      assert.equal(sameRev.candidate.rev, 1);
      const bumpedRev = await json<{ created: boolean; candidate: { rev: number } }>(`/candidates/${candA}/revisions`, {
        content: scriptA + '\n补写尾声：黎明破晓，兄妹在渡口重逢。',
      });
      assert.equal(bumpedRev.created, true);
      assert.equal(bumpedRev.candidate.rev, 2);
      const dirtyDetail = await json<{ candidate: { dirty: boolean; rev: number }; revision: { rev: number; content: string } }>(
        `/candidates/${candA}?rev=1`,
      );
      assert.equal(dirtyDetail.candidate.rev, 2);
      assert.equal(dirtyDetail.candidate.dirty, true);
      assert.equal(dirtyDetail.revision.rev, 1);
      assert.equal(dirtyDetail.revision.content, scriptA);

      // 6) RBAC 与跨租户隔离：otherHeaders（reviewer 角色）允许对自有租户候选提交复核，禁止导入/编辑/分析/立项；跨租户全 404
      const otherTenantIntake = new IntakeRepository(db, { tenantId: account.tenant.id, region: 'cn' });
      const { candidate: otherCand } = await otherTenantIntake.createCandidate({
        title: '另一租户审片剧本', content: scriptA, targetDurationMs: 60_000, aspectRatio: '16:9',
      });
      assert.equal((await call(`/candidates/${otherCand.id}`, undefined, { headers: otherHeaders })).status, 200);
      assert.equal((await call(`/candidates/${otherCand.id}/decisions`, {
        targetKind: 'structure_item', targetKey: 'opening', decision: 'accept', reason: '审片认可',
      }, { headers: otherHeaders })).status, 201);
      assert.equal((await call('/candidates', { title: '禁建', content: scriptA }, { headers: otherHeaders })).status, 403);
      assert.equal((await call(`/candidates/${otherCand.id}/revisions`, { content: scriptB }, { headers: otherHeaders })).status, 403);
      assert.equal((await call(`/candidates/${otherCand.id}/analyze`, {}, { headers: otherHeaders })).status, 403);
      assert.equal((await call(`/candidates/${otherCand.id}/promote`, {}, { headers: otherHeaders })).status, 403);
      assert.equal((await call(`/candidates/${candA}`, undefined, { headers: otherHeaders })).status, 404);
      assert.equal((await call(`/candidates/${candA}/decisions`, {
        targetKind: 'structure_item', targetKey: 'opening', decision: 'accept', reason: '越权尝试',
      }, { headers: otherHeaders })).status, 404);

      // 7) F15 人工立项：并发双击幂等防重（仅建 1 个 production），60s 归一总和 = 60s，并自动导入复核生效人物与场景
      const promoteCall = () => json<{
        reused: boolean;
        production: { id: string; title: string };
        promotionMeta: {
          sourceRev: number; targetDurationSeconds: number; rawShotCount: number;
          rawDurationsSeconds: number[]; normalizedDurationsSeconds: number[];
          importedCharacterCount: number; importedPlaceCount: number;
        };
      }>(`/candidates/${candA}/promote`, { sourceRev: 1, targetDurationSeconds: 60 });
      const [p1, p2] = await Promise.all([promoteCall(), promoteCall()]);
      assert.equal(p1.production.id, p2.production.id);
      assert.equal(Number(p1.reused) + Number(p2.reused), 1);
      const promotedMeta = p1.promotionMeta;
      assert.equal(promotedMeta.sourceRev, 1);
      assert.equal(promotedMeta.targetDurationSeconds, 60);
      assert.ok(promotedMeta.rawShotCount >= 12 && promotedMeta.rawShotCount <= 18);
      assert.equal(promotedMeta.normalizedDurationsSeconds.reduce((sum, s) => sum + s, 0), 60);
      assert.ok(promotedMeta.importedCharacterCount >= 1);
      assert.ok(promotedMeta.importedPlaceCount >= 1);

      const importedAssets = await json<{ characters: { name: string }[]; places: { name: string }[] }>(
        `/productions/${p1.production.id}/assets`,
      );
      assert.ok(importedAssets.characters.some((c) => c.name === '失踪师父'));
      assert.ok(importedAssets.places.length >= 1);

      // 8) 立项非最新 rev（candA 当前 rev=2 但立项 sourceRev=1）后，列表与对比接口仍准确返回 promotedProductionId
      const listAfterPromote = await json<{ candidates: { id: string; status: string; promotedProductionId: string | null }[] }>('/candidates');
      const candAList = listAfterPromote.candidates.find((c) => c.id === candA);
      assert.equal(candAList?.status, 'promoted');
      assert.equal(candAList?.promotedProductionId, p1.production.id);
      const compareAfterPromote = compareCandidatesResponseSchema.parse(await json(`/candidates/compare?ids=${candA},${candB}`));
      assert.equal(compareAfterPromote.candidates[0]?.promotedProductionId, p1.production.id);
    });

    await t.test('阶段三（F17–F25）：统一画布命令、端口与环校验、分组、乐观锁冲突、RBAC 与重拆镜保护自主节点', async () => {
      const stageDetail = await json<{
        canvas: { id: string; rev: number };
        shots: { id: string }[];
        nodes: CanvasNode[];
        bindings: { sourceNodeId: string; targetNodeId: string; inputSlot: string }[];
        groups: { id: string; title: string }[];
      }>(path);
      const cid = stageDetail.canvas.id;
      let canvasRev = stageDetail.canvas.rev;
      assert.ok(canvasRev >= 1);
      const shot0 = stageDetail.shots[0]!;
      const kfNode = stageDetail.nodes.find((n) => n.sourceShotId === shot0.id && n.slotRole === 'keyframe')!;
      const scriptNode = stageDetail.nodes.find((n) => n.sourceShotId === shot0.id && n.slotRole === 'script')!;
      const voiceNode = stageDetail.nodes.find((n) => n.sourceShotId === shot0.id && n.slotRole === 'voice')!;
      const motionNode = stageDetail.nodes.find((n) => n.sourceShotId === shot0.id && n.slotRole === 'motion')!;

      // 1) reviewer 与跨租户无权调用 /commands（G08）
      assert.equal((await call(`/canvases/${cid}/commands`, {
        expectedCanvasRev: canvasRev,
        commands: [{ type: 'move_nodes', moves: [{ nodeId: kfNode.id, posX: 300, posY: 40 }] }],
      }, { headers: otherHeaders })).status, 403);

      // 2) 创建镜头级自主节点 + 画布级自主节点 + 合法连线 + 分组
      const createdCmd = await json<{
        canvasRev: number;
        nodes: CanvasNode[];
        bindings: { sourceNodeId: string; targetNodeId: string; inputSlot: string }[];
        groups: { id: string; title: string }[];
      }>(`/canvases/${cid}/commands`, {
        expectedCanvasRev: canvasRev,
        commands: [
          {
            type: 'create_node', nodeId: 'auto_prompt_1', kind: 'prose', intent: 'import',
            title: '镜头级自主补充词', text: '潮湿反光地面', sourceShotId: shot0.id, posX: 40, posY: 320,
          },
          {
            type: 'create_node', nodeId: 'auto_prompt_2', kind: 'prose', intent: 'import',
            title: '画布级全局风格词', text: '胶片颗粒', posX: 40, posY: 460,
          },
          {
            type: 'create_binding',
            binding: { sourceNodeId: 'auto_prompt_2', targetNodeId: 'auto_prompt_1', inputSlot: 'context', position: 0 },
          },
          {
            type: 'create_binding',
            binding: { sourceNodeId: 'auto_prompt_1', targetNodeId: kfNode.id, inputSlot: 'prompt', position: 0 },
          },
          {
            type: 'create_group', groupId: 'grp_notes', title: '自主提示组', color: 'sage',
            posX: 20, posY: 300, width: 280, height: 260, nodeIds: ['auto_prompt_1', 'auto_prompt_2'],
          },
        ],
      });
      assert.equal(createdCmd.canvasRev, canvasRev + 1);
      const oldCanvasRev = canvasRev;
      canvasRev = createdCmd.canvasRev;
      assert.ok(createdCmd.nodes.some((n) => n.id === 'auto_prompt_1' && n.sourceShotId === shot0.id && !n.slotRole));
      assert.ok(createdCmd.groups.some((g) => g.id === 'grp_notes'));

      // 3) 乐观锁冲突返回 409 canvas_rev_conflict + serverRev（F24）
      const conflictRes = await call(`/canvases/${cid}/commands`, {
        expectedCanvasRev: oldCanvasRev,
        commands: [{ type: 'move_nodes', moves: [{ nodeId: 'auto_prompt_1', posX: 99, posY: 399 }] }],
      });
      assert.equal(conflictRes.status, 409);
      const conflictBody = await conflictRes.json() as { code: string; details?: { serverRev: number } };
      assert.equal(conflictBody.code, 'canvas_rev_conflict');
      assert.equal(conflictBody.details?.serverRev, canvasRev);

      // 4) 拒绝成环（G05）、拒绝端口类型不符（F19）、拒绝删受管主干连线与受管节点（F18/F20）
      const cycleRes = await call(`/canvases/${cid}/commands`, {
        expectedCanvasRev: canvasRev,
        commands: [{
          type: 'create_binding',
          binding: { sourceNodeId: 'auto_prompt_1', targetNodeId: 'auto_prompt_2', inputSlot: 'context', position: 0 },
        }],
      });
      assert.equal(cycleRes.status, 409);
      assert.equal((await cycleRes.json() as { code: string }).code, 'cycle_detected');

      const mismatchRes = await call(`/canvases/${cid}/commands`, {
        expectedCanvasRev: canvasRev,
        commands: [{
          type: 'create_binding',
          binding: { sourceNodeId: voiceNode.id, targetNodeId: kfNode.id, inputSlot: 'reference', position: 0 },
        }],
      });
      assert.equal(mismatchRes.status, 400);
      assert.equal((await mismatchRes.json() as { code: string }).code, 'port_type_mismatch');

      for (const [sId, tId, slot] of [
        [scriptNode.id, kfNode.id, 'story'],
        [kfNode.id, motionNode.id, 'image'],
        [voiceNode.id, motionNode.id, 'audio'],
      ] as const) {
        const delProtected = await call(`/canvases/${cid}/commands`, {
          expectedCanvasRev: canvasRev,
          commands: [{ type: 'delete_binding', sourceNodeId: sId, targetNodeId: tId, inputSlot: slot }],
        });
        assert.equal(delProtected.status, 409);
        assert.equal((await delProtected.json() as { code: string }).code, 'managed_binding_protected');
      }

      // 5) dryRun 删除预览不改图；真删除自主节点后无悬空绑定；restore_nodes 恢复
      const dryDel = await json<{ dryRun: boolean; canvasRev: number; preview: { deletedNodeIds: string[]; removedBindings: unknown[] } }>(
        `/canvases/${cid}/commands`,
        { expectedCanvasRev: canvasRev, dryRun: true, commands: [{ type: 'delete_nodes', nodeIds: ['auto_prompt_1'] }] },
      );
      assert.equal(dryDel.dryRun, true);
      assert.equal(dryDel.canvasRev, canvasRev);
      assert.deepEqual(dryDel.preview.deletedNodeIds, ['auto_prompt_1']);
      assert.equal(dryDel.preview.removedBindings.length, 2);

      const delOk = await json<{ canvasRev: number; bindings: { sourceNodeId: string; targetNodeId: string }[] }>(
        `/canvases/${cid}/commands`,
        { expectedCanvasRev: canvasRev, commands: [{ type: 'delete_nodes', nodeIds: ['auto_prompt_1'] }] },
      );
      canvasRev = delOk.canvasRev;
      assert.equal(delOk.bindings.some((b) => b.sourceNodeId === 'auto_prompt_1' || b.targetNodeId === 'auto_prompt_1'), false);

      const restoredOk = await json<{ canvasRev: number; nodes: CanvasNode[]; bindings: { sourceNodeId: string; targetNodeId: string; inputSlot: string }[] }>(
        `/canvases/${cid}/commands`,
        {
          expectedCanvasRev: canvasRev,
          commands: [{
            type: 'restore_nodes',
            nodes: [{ nodeId: 'auto_prompt_1', posX: 50, posY: 330, groupId: 'grp_notes' }],
            bindings: [{ sourceNodeId: 'auto_prompt_2', targetNodeId: 'auto_prompt_1', inputSlot: 'context', position: 0 }],
          }],
        },
      );
      canvasRev = restoredOk.canvasRev;
      assert.ok(restoredOk.nodes.some((n) => n.id === 'auto_prompt_1'));
      assert.ok(restoredOk.bindings.some((b) => b.sourceNodeId === 'auto_prompt_2' && b.targetNodeId === 'auto_prompt_1'));

      // 6) 整集重拆镜绝不误删自主节点，镜头级自主节点（含已软删节点）自动转为画布级且保留内部绑定（G06 + 决策 2A + P1-5）
      const createdBeforeResplit = await json<{ canvasRev: number }>(`/canvases/${cid}/commands`, {
        expectedCanvasRev: canvasRev,
        commands: [{
          type: 'create_node', nodeId: 'auto_deleted_before_resplit', kind: 'prose', intent: 'import',
          title: '重拆镜前删除的镜头级节点', text: '旧镜备注', sourceShotId: shot0.id, posX: 80, posY: 520,
        }],
      });
      const softDelShotAuto = await json<{ canvasRev: number }>(`/canvases/${cid}/commands`, {
        expectedCanvasRev: createdBeforeResplit.canvasRev,
        commands: [{ type: 'delete_nodes', nodeIds: ['auto_deleted_before_resplit'] }],
      });
      canvasRev = softDelShotAuto.canvasRev;

      const resplit = await json<{ nodes: CanvasNode[]; bindings: { sourceNodeId: string; targetNodeId: string }[] }>(
        path + '/split',
        { storyText: '黎明微光照亮渡口，旧钟楼停止转动，邮差收起信封踏上归途。', targetDurationSeconds: 9 },
      );
      const keptAuto1 = resplit.nodes.find((n) => n.id === 'auto_prompt_1');
      const keptAuto2 = resplit.nodes.find((n) => n.id === 'auto_prompt_2');
      assert.ok(keptAuto1, '重拆镜不应删除镜头级自主节点');
      assert.equal(keptAuto1.sourceShotId, undefined, '原镜头级自主节点应自动转为画布级');
      assert.ok(keptAuto2, '重拆镜不应删除画布级自主节点');
      assert.ok(resplit.bindings.some((b) => b.sourceNodeId === 'auto_prompt_2' && b.targetNodeId === 'auto_prompt_1'));

      // 重拆镜后恢复旧镜头级已删自主节点，sourceShotId 必须已清为 undefined（无悬空旧镜头引用）
      const afterResplitDetail = await json<{ canvas: { rev: number } }>(path);
      const restoredAfterResplit = await json<{ canvasRev: number; nodes: CanvasNode[] }>(
        `/canvases/${cid}/commands`,
        {
          expectedCanvasRev: afterResplitDetail.canvas.rev,
          commands: [{ type: 'restore_nodes', nodes: [{ nodeId: 'auto_deleted_before_resplit', posX: 90, posY: 530 }] }],
        },
      );
      const revivedNode = restoredAfterResplit.nodes.find((n) => n.id === 'auto_deleted_before_resplit');
      assert.ok(revivedNode);
      assert.equal(revivedNode.sourceShotId, undefined);
    });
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
