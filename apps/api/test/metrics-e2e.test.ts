import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import {
  AuthRepository, createDb, createDbPool, LOCAL_TENANT_ID,
  costReconciliation, membership, nodeTask,
} from '@ai-drama-studio/db';
import {
  artifactReviewViewSchema, productionArtifactReviewsResponseSchema,
  productionEpisodeMetricsResponseSchema, productionModelComparisonResponseSchema,
  productionShotMetricsResponseSchema, runEstimateSchema, runProgressEventSchema,
} from '@ai-drama-studio/contracts';
import type { RunProgressEvent } from '@ai-drama-studio/contracts';
import { DEFAULT_DATABASE_URL, DEFAULT_REDIS_URL } from '@ai-drama-studio/worker';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));

async function startProcess(entry: string, ready: RegExp, env: NodeJS.ProcessEnv, children: ChildProcess[]) {
  const child = spawn(process.execPath, [entry], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  children.push(child);
  let logs = '';
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`进程 ${entry} 启动超时：${logs}`)), 25_000);
    const onData = (chunk: Buffer) => {
      logs = (logs + chunk.toString('utf8')).slice(-12_000);
      const match = ready.exec(logs);
      if (match) {
        clearTimeout(timer);
        resolve(match[1] ?? match[0]);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`进程 ${entry} 退出 ${code}：${logs}`)); });
  });
}

async function reqJson<T>(base: string, path: string, options: {
  method?: string;
  token?: string;
  body?: unknown;
} = {}): Promise<{ status: number; raw: string; data: T }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const raw = await res.text();
  return { status: res.status, raw, data: (raw ? JSON.parse(raw) : null) as T };
}

async function waitRunCompleted(base: string, runId: string): Promise<RunProgressEvent[]> {
  const response = await fetch(`${base}/api/runs/${encodeURIComponent(runId)}/events`, {
    headers: { accept: 'text/event-stream' },
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: RunProgressEvent[] = [];
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('SSE 在收到 run.completed 前关闭');
      pending += decoder.decode(value, { stream: true });
      for (let idx = pending.indexOf('\n\n'); idx >= 0; idx = pending.indexOf('\n\n')) {
        const frame = pending.slice(0, idx);
        pending = pending.slice(idx + 2);
        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
        if (!dataLine) continue;
        const parsed = runProgressEventSchema.parse(JSON.parse(dataLine.slice(6)));
        events.push(parsed);
        if (parsed.eventType === 'run.completed') return events;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function assertNoInternalCostLeak(rawJson: string, label: string) {
  assert.doesNotMatch(rawJson, /costMicros|cost_micros/i, `${label} 严禁泄露内部微元成本（G10）`);
}

test('阶段 ⑤-A 生产复盘、返工链、点数核算、模型描述统计与内部对账 CLI 真实全链路验收', { timeout: 90_000 }, async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL ?? DEFAULT_DATABASE_URL;
  const redisUrl = process.env.TEST_REDIS_URL ?? DEFAULT_REDIS_URL;
  const admin = createDbPool(databaseUrl);
  const name = 'studio_metrics_' + randomUUID().replaceAll('-', '');
  const storage = await mkdtemp(join(tmpdir(), 'studio-metrics-e2e-'));
  const children: ChildProcess[] = [];
  const url = new URL(databaseUrl);
  url.pathname = '/' + name;
  const pool = createDbPool(url.href);
  let created = false;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: url.href,
    REDIS_URL: redisUrl,
    BLOB_STORE_DIR: storage,
    BULLMQ_PREFIX: name,
    USE_MOCK_ENGINES: 'true',
    REGION: 'cn',
    APP_MODE: 'local',
    API_HOST: '127.0.0.1',
    API_PORT: '0',
    REGISTRATION_BONUS_POINTS: '500',
  };

  try {
    await admin.query(`create database "${name}"`);
    created = true;
    const base = await startProcess('apps/api/dist/main.js', /STUDIO_API_URL=(http:\/\/[^\s]+)\r?\n/, env, children);
    await startProcess('apps/worker/dist/main.js', /"transport":"bullmq"/, env, children);
    const db = createDb(pool);

    // 1. 创建作品并拆镜
    const prodRes = await reqJson<{
      production: { id: string };
      episode: { id: string };
      canvas: { id: string };
    }>(base, '/api/productions', {
      method: 'POST',
      body: { title: '阶段5A复盘验收', targetDurationSeconds: 15, aspectRatio: '16:9' },
    });
    assert.equal(prodRes.status, 201);
    const { production, canvas } = prodRes.data;

    const splitRes = await reqJson<{
      shots: { id: string; position: number; durationSeconds: number }[];
      nodes: { id: string; sourceShotId: string | null; slotRole: string | null; engineRef?: { engineId: string } | null }[];
    }>(base, `/api/productions/${production.id}/split`, {
      method: 'POST',
      body: {
        storyText: '夜雨落在老站台。许意打开信封。远方车灯亮起。',
        targetDurationSeconds: 15,
      },
    });
    assert.equal(splitRes.status, 201);
    assert.ok(splitRes.data.shots.length >= 2);
    const shot1 = splitRes.data.shots[0]!;
    const shot2 = splitRes.data.shots[1]!;
    const keyframeNode1 = splitRes.data.nodes.find((n) => n.sourceShotId === shot1.id && n.slotRole === 'keyframe');
    assert.ok(keyframeNode1);

    // 切到计费引擎 cn.volc.seedream-4-0（10 点/次），以验证实付点数与每秒点数非零计算
    const setEngineRes = await reqJson(base, `/api/nodes/${encodeURIComponent(keyframeNode1.id)}/params`, {
      method: 'PATCH',
      body: { canvasId: canvas.id, params: { prompt: '夜雨老站台首版提示词' }, engineRef: { engineId: 'cn.volc.seedream-4-0' } },
    });
    assert.equal(setEngineRes.status, 200);

    // 2. 第 1 次生成（v1）
    const est1 = await reqJson<unknown>(base, '/api/runs/estimate', {
      method: 'POST',
      body: { canvasId: canvas.id, scopeNodeIds: [keyframeNode1.id] },
    });
    assert.equal(est1.status, 201);
    const quote1 = runEstimateSchema.parse(est1.data);

    const run1 = await reqJson<{ run: { id: string }; tasks: { id: string }[] }>(base, '/api/runs', {
      method: 'POST',
      body: {
        canvasId: canvas.id,
        scopeNodeIds: [keyframeNode1.id],
        clientToken: `${name}-run-1`,
        quoteDigest: quote1.quoteDigest,
      },
    });
    assert.equal(run1.status, 201);
    const events1 = await waitRunCompleted(base, run1.data.run.id);
    const task1Event = events1.find((e) => e.eventType === 'task.updated' && e.status === 'succeeded' && e.artifactId);
    assert.ok(task1Event?.artifactId);
    const artifactV1Id = task1Event.artifactId;
    const task1Id = run1.data.tasks[0]!.id;

    // 核验 node_task 归因字段与 cost_reconciliation 估算态
    const [task1Row] = await db.select().from(nodeTask).where(eq(nodeTask.id, task1Id));
    assert.ok(task1Row?.engineId);
    assert.equal(task1Row.taskKind, 'keyframe_image');
    assert.equal(task1Row.difficultyTier, 'ref_0_1');
    assert.ok(task1Row.attemptCount >= 1);
    assert.ok(task1Row.startedAt);
    assert.ok(task1Row.endedAt);

    const [recon1] = await db.select().from(costReconciliation).where(eq(costReconciliation.taskId, task1Id));
    assert.ok(recon1);
    assert.equal(recon1.costSource, 'estimated');
    assert.equal(recon1.actualCostMicros, null);

    // 3. 创建同租户 reviewer 与跨租户 outsider 验证权限与隔离
    const authRepo = new AuthRepository(db, 'cn');
    const reviewerUser = await authRepo.registerUser({
      email: 'reviewer-5a@example.com',
      password: 'Password123!',
      displayName: '审片员',
      bonusPoints: 100,
    });
    await db.insert(membership).values({
      tenantId: LOCAL_TENANT_ID,
      region: 'cn',
      userId: reviewerUser.user.id,
      role: 'reviewer',
    });
    const reviewerSession = await authRepo.createSession({
      userId: reviewerUser.user.id,
      tenantId: LOCAL_TENANT_ID,
    });
    const outsiderSession = await authRepo.createSession({
      userId: reviewerUser.user.id,
      tenantId: reviewerUser.tenant.tenantId,
    });

    // 跨租户不可见（404）
    const crossList = await reqJson(base, `/api/productions/${production.id}/artifacts/reviews`, {
      token: outsiderSession.rawToken,
    });
    assert.equal(crossList.status, 404);
    const crossReview = await reqJson(base, `/api/productions/${production.id}/artifacts/${artifactV1Id}/review`, {
      method: 'POST',
      token: outsiderSession.rawToken,
      body: { decision: 'adopted' },
    });
    assert.equal(crossReview.status, 404);
    const crossShots = await reqJson(base, `/api/productions/${production.id}/metrics/shots`, {
      token: outsiderSession.rawToken,
    });
    assert.equal(crossShots.status, 404);

    // reviewer 允许提交版本评审（标注 v1 返工）
    const reviewV1 = await reqJson<unknown>(base, `/api/productions/${production.id}/artifacts/${artifactV1Id}/review`, {
      method: 'POST',
      token: reviewerSession.rawToken,
      body: { decision: 'rework', reworkReason: 'model_defect', reworkNote: '构图偏移需返工' },
    });
    assert.equal(reviewV1.status, 201);
    assertNoInternalCostLeak(reviewV1.raw, 'reviewV1');
    const parsedV1Review = artifactReviewViewSchema.parse(reviewV1.data);
    assert.equal(parsedV1Review.displayStatus, 'rework');
    assert.equal(parsedV1Review.currentReview?.reworkReason, 'model_defect');

    // 4. 修改参数后第 2 次生成（v2）：验证旧版本保留 + parent_artifact_id + superseded_by_artifact_id 自动贯通
    const patchRes = await reqJson(base, `/api/nodes/${encodeURIComponent(keyframeNode1.id)}/params`, {
      method: 'PATCH',
      body: { canvasId: canvas.id, params: { prompt: '夜雨老站台，人物居中构图清晰', seed: 42 } },
    });
    assert.equal(patchRes.status, 200);

    const est2 = await reqJson<unknown>(base, '/api/runs/estimate', {
      method: 'POST',
      body: { canvasId: canvas.id, scopeNodeIds: [keyframeNode1.id] },
    });
    const quote2 = runEstimateSchema.parse(est2.data);
    const run2 = await reqJson<{ run: { id: string }; tasks: { id: string }[] }>(base, '/api/runs', {
      method: 'POST',
      body: {
        canvasId: canvas.id,
        scopeNodeIds: [keyframeNode1.id],
        clientToken: `${name}-run-2`,
        quoteDigest: quote2.quoteDigest,
      },
    });
    assert.equal(run2.status, 201);
    const events2 = await waitRunCompleted(base, run2.data.run.id);
    const task2Event = events2.find((e) => e.eventType === 'task.updated' && e.status === 'succeeded' && e.artifactId);
    assert.ok(task2Event?.artifactId);
    const artifactV2Id = task2Event.artifactId;
    assert.notEqual(artifactV2Id, artifactV1Id);

    // 将 v2 标记 adopted 并设为镜头主产物
    const reviewV2 = await reqJson<unknown>(base, `/api/productions/${production.id}/artifacts/${artifactV2Id}/review`, {
      method: 'POST',
      token: reviewerSession.rawToken,
      body: { decision: 'adopted', reworkNote: '构图与细节达标' },
    });
    assert.equal(reviewV2.status, 201);
    const primaryRes = await reqJson(base, `/api/shots/${shot1.id}/primary`, {
      method: 'POST',
      body: { nodeId: keyframeNode1.id, artifactId: artifactV2Id },
    });
    assert.equal(primaryRes.status, 201);

    // 5. 验证版本评审列表与返工链
    const listRes = await reqJson<unknown>(base, `/api/productions/${production.id}/artifacts/reviews`);
    assert.equal(listRes.status, 200);
    assertNoInternalCostLeak(listRes.raw, 'artifacts/reviews');
    const reviewsList = productionArtifactReviewsResponseSchema.parse(listRes.data);
    assert.equal(reviewsList.summary.total, 2);
    assert.equal(reviewsList.summary.rework, 1);
    assert.equal(reviewsList.summary.adopted, 1);
    const v1Item = reviewsList.artifacts.find((a) => a.artifactId === artifactV1Id);
    const v2Item = reviewsList.artifacts.find((a) => a.artifactId === artifactV2Id);
    assert.equal(v1Item?.currentReview?.supersededByArtifactId, artifactV2Id);
    assert.deepEqual(v1Item?.successorArtifactIds, [artifactV2Id]);
    assert.equal(v2Item?.parentArtifactId, artifactV1Id);
    assert.equal(v2Item?.isShotPrimary, true);

    // 6. 验证单镜与单集点数核算（G10 严禁出现 costMicros）
    const shotMetricsRes = await reqJson<unknown>(base, `/api/productions/${production.id}/metrics/shots`);
    assert.equal(shotMetricsRes.status, 200);
    assertNoInternalCostLeak(shotMetricsRes.raw, 'metrics/shots');
    const shotMetrics = productionShotMetricsResponseSchema.parse(shotMetricsRes.data);
    const s1Metric = shotMetrics.shots.find((s) => s.shotId === shot1.id)!;
    const s2Metric = shotMetrics.shots.find((s) => s.shotId === shot2.id)!;
    assert.equal(s1Metric.hasValidDuration, true);
    assert.equal(s1Metric.adoptedMatchesPrimary, true);
    assert.equal(s1Metric.taskCounts.succeeded, 2);
    assert.equal(s1Metric.artifactCounts.adopted, 1);
    assert.equal(s1Metric.artifactCounts.rework, 1);
    assert.equal(s1Metric.byCurrency[0]?.actualSettledPoints, quote1.totalPoints + quote2.totalPoints);
    assert.ok(s1Metric.byCurrency[0]!.pointsPerSecond !== null);
    assert.equal(s2Metric.hasValidDuration, false);
    assert.equal(s2Metric.effectiveDurationMs, 0);

    const epMetricsRes = await reqJson<unknown>(base, `/api/productions/${production.id}/metrics/episodes`);
    assert.equal(epMetricsRes.status, 200);
    assertNoInternalCostLeak(epMetricsRes.raw, 'metrics/episodes');
    const epMetrics = productionEpisodeMetricsResponseSchema.parse(epMetricsRes.data);
    assert.equal(epMetrics.episodes[0]?.adoptedShotCount, 1);
    assert.equal(epMetrics.episodes[0]?.primaryMatchedShotCount, 1);

    // 7. 验证模型描述统计（仅描述统计，无排名/打分/costMicros）
    const modelRes = await reqJson<unknown>(base, `/api/productions/${production.id}/metrics/models`);
    assert.equal(modelRes.status, 200);
    assertNoInternalCostLeak(modelRes.raw, 'metrics/models');
    const modelComp = productionModelComparisonResponseSchema.parse(modelRes.data);
    assert.equal(modelComp.descriptiveOnly, true);
    assert.equal(modelComp.groups.length, 1);
    const g = modelComp.groups[0]!;
    assert.equal(g.sampleTasks, 2);
    assert.equal(g.succeededArtifacts, 2);
    assert.equal(g.adoptedCount, 1);
    assert.equal(g.reworkCount, 1);
    assert.equal(g.decidedCount, 2);
    assert.equal(g.reviewCoverageRate, 1);
    assert.equal(g.adoptionRate, 0.5);

    // 8. 验证内部对账 CLI（估算与实付严格分列，核对后才进实付）
    const cliSummary1 = await execFileAsync(
      process.execPath,
      ['--conditions=source', 'apps/worker/src/reconcile-cost-cli.ts', '--tenant', LOCAL_TENANT_ID, '--region', 'cn'],
      { cwd: root, env },
    );
    const summaryBefore = JSON.parse(cliSummary1.stdout) as {
      buckets: { currency: string; estimatedCount: number; actualReconciledCount: number; actualReconciledCostMicros: string }[];
    };
    assert.equal(summaryBefore.buckets[0]?.estimatedCount, 2);
    assert.equal(summaryBefore.buckets[0]?.actualReconciledCount, 0);
    assert.equal(summaryBefore.buckets[0]?.actualReconciledCostMicros, '0');

    await execFileAsync(
      process.execPath,
      [
        '--conditions=source', 'apps/worker/src/reconcile-cost-cli.ts',
        '--tenant', LOCAL_TENANT_ID, '--region', 'cn',
        '--task', task1Id, '--actual-micros', '12345', '--bill-ref', 'BILL-2026-E2E-1', '--by', 'e2e-ops',
      ],
      { cwd: root, env },
    );

    const cliSummary2 = await execFileAsync(
      process.execPath,
      ['--conditions=source', 'apps/worker/src/reconcile-cost-cli.ts', '--tenant', LOCAL_TENANT_ID, '--region', 'cn'],
      { cwd: root, env },
    );
    const summaryAfter = JSON.parse(cliSummary2.stdout) as {
      buckets: { currency: string; estimatedCount: number; actualReconciledCount: number; actualReconciledCostMicros: string }[];
    };
    assert.equal(summaryAfter.buckets[0]?.estimatedCount, 1);
    assert.equal(summaryAfter.buckets[0]?.actualReconciledCount, 1);
    assert.equal(summaryAfter.buckets[0]?.actualReconciledCostMicros, '12345');
  } finally {
    for (const child of children) {
      if (!child.killed) child.kill('SIGTERM');
    }
    await pool.end().catch(() => {});
    if (created) {
      await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1`, [name]).catch(() => {});
      await admin.query(`drop database if exists "${name}"`).catch(() => {});
    }
    await admin.end().catch(() => {});
    await rm(storage, { recursive: true, force: true }).catch(() => {});
  }
});
