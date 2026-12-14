import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Redis } from 'ioredis';
import { createDbPool } from '@ai-drama-studio/db';
import {
  exportJobSchema, productionRunsResponseSchema, runDiagnosticsSchema,
  runEstimateSchema, runProgressEventSchema, sanitizeDiagnosticText,
} from '@ai-drama-studio/contracts';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const apiEntry = join(root, 'apps', 'api', 'dist', 'main.js');
const workerEntry = join(root, 'apps', 'worker', 'dist', 'main.js');

const DEFAULT_ADMIN_DB = 'postgresql://postgres:postgres@127.0.0.1:15432/postgres';
const DEFAULT_REDIS_URL = 'redis://127.0.0.1:16379';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function assertSafeTarget(rawUrl, label) {
  const parsed = new URL(rawUrl);
  if (!LOOPBACK_HOSTS.has(parsed.hostname) && process.env.VERIFY_ALLOW_REMOTE !== '1') {
    throw new Error(`${label} 必须指向本机回环地址（当前拒绝非本地主机，如需放行请显式设置 VERIFY_ALLOW_REMOTE=1）`);
  }
  return parsed;
}

async function startProcess(entry, readyPattern, env, children) {
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  let logs = '';
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('进程启动超时：' + (sanitizeDiagnosticText(logs, 300) ?? '无输出')));
    }, 25_000);
    function onData(chunk) {
      logs = (logs + chunk.toString('utf8')).slice(-12_000);
      const match = readyPattern.exec(logs);
      if (match) {
        clearTimeout(timeout);
        resolve({ child, matched: match[1] ?? match[0] });
      }
    }
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`进程提前退出 (${code})：` + (sanitizeDiagnosticText(logs, 300) ?? '无输出')));
    });
  });
}

async function stopChildren(children) {
  const list = children.splice(0, children.length);
  await Promise.all(list.map(async (child) => {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }));
}

async function readSseUntilComplete(response) {
  assert.ok(response.ok, `SSE 请求失败 HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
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
    await reader.cancel();
  }
}

async function apiJson(baseUrl, route, body, init = {}) {
  const headers = new Headers(init.headers);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(baseUrl + '/api' + route, {
    method: body === undefined ? 'GET' : 'POST',
    ...init,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  assert.ok(response.ok, `${route} HTTP ${response.status}: ${sanitizeDiagnosticText(text, 200)}`);
  return JSON.parse(text);
}

async function main() {
  if (!existsSync(apiEntry) || !existsSync(workerEntry)) {
    throw new Error('缺少构建产物，请先执行 npm.cmd run build（或 npm run build）');
  }

  const adminDbUrl = process.env.TEST_DATABASE_URL ?? DEFAULT_ADMIN_DB;
  const redisUrl = process.env.TEST_REDIS_URL ?? DEFAULT_REDIS_URL;
  const dbTarget = assertSafeTarget(adminDbUrl, 'PostgreSQL');
  assertSafeTarget(redisUrl, 'Redis');

  const dbName = 'deploy_verify_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const isolatedDbUrl = new URL(dbTarget.href);
  isolatedDbUrl.pathname = '/' + dbName;
  const blobDir = await mkdtemp(join(tmpdir(), 'studio-deploy-verify-'));
  const adminPool = createDbPool(adminDbUrl);
  const children = [];
  let dbCreated = false;
  const startedAt = Date.now();
  const timings = {};

  const serviceEnv = {
    ...process.env,
    REGION: 'cn',
    APP_MODE: 'local',
    USE_MOCK_ENGINES: 'true',
    API_HOST: '127.0.0.1',
    API_PORT: '0',
    DATABASE_URL: isolatedDbUrl.href,
    REDIS_URL: redisUrl,
    BLOB_STORE_DIR: blobDir,
    BULLMQ_PREFIX: dbName,
  };

  try {
    await adminPool.query(`create database "${dbName}"`);
    dbCreated = true;

    // 1. 首次启动 API + Worker
    const tBoot1 = Date.now();
    const api1 = await startProcess(apiEntry, /STUDIO_API_URL=(http:\/\/[^\s]+)\r?\n/, serviceEnv, children);
    await startProcess(workerEntry, /"transport":"bullmq"}/, serviceEnv, children);
    const health1 = await apiJson(api1.matched, '/health');
    assert.deepEqual(health1, { ok: true, region: 'cn', mode: 'local', db: 'ok', redis: 'ok' });
    timings.bootMs = Date.now() - tBoot1;

    // 2. 创建示例作品 → 拆镜 → 报价 → 生成（SSE）→ 诊断校验
    const tFlow = Date.now();
    const created = await apiJson(api1.matched, '/productions', {
      title: 'F08 独立部署演示短片',
      targetDurationSeconds: 8,
      aspectRatio: '16:9',
    });
    const prodId = created.production.id;
    const episodeId = created.episode.id;
    const canvasId = created.canvas.id;
    const split = await apiJson(api1.matched, `/productions/${prodId}/split`, {
      storyText: '暴雨夜里邮差在站台灯下拆开信封，远处列车鸣笛进站。',
      targetDurationSeconds: 8,
    });
    const keyframe = split.nodes.find((node) => node.slotRole === 'keyframe');
    assert.ok(keyframe, '拆镜结果缺少 keyframe 节点');

    const estimateRaw = await apiJson(api1.matched, '/runs/estimate', {
      canvasId,
      scopeNodeIds: [keyframe.id],
    });
    assert.doesNotMatch(JSON.stringify(estimateRaw), /costMicros|cost_micros/);
    const estimate = runEstimateSchema.parse(estimateRaw);

    const runReceipt = await apiJson(api1.matched, '/runs', {
      canvasId,
      scopeNodeIds: [keyframe.id],
      quoteDigest: estimate.quoteDigest,
      clientToken: randomUUID(),
    });
    const runId = runReceipt.run.id;
    const sseRes = await fetch(api1.matched + `/api/runs/${runId}/events`, { signal: AbortSignal.timeout(30_000) });
    const events = await readSseUntilComplete(sseRes);
    assert.equal(events.at(-1)?.status, 'succeeded');

    const runsBefore = productionRunsResponseSchema.parse(await apiJson(api1.matched, `/productions/${prodId}/runs?limit=5`));
    const diagBeforeRaw = await apiJson(api1.matched, `/runs/${runId}/diagnostics`);
    assert.doesNotMatch(JSON.stringify(diagBeforeRaw), /costMicros|cost_micros|idemKey|postgres:\/\/|redis:\/\//);
    const diagBefore = runDiagnosticsSchema.parse(diagBeforeRaw);
    assert.equal(diagBefore.redacted, true);
    assert.equal(diagBefore.tasks[0]?.status, 'succeeded');
    const generatedArtifactId = diagBefore.tasks[0]?.artifact?.artifactId;
    assert.ok(generatedArtifactId, '生成任务缺少 artifactId');
    timings.generateFlowMs = Date.now() - tFlow;

    // 3. 导出 MP4 + FCPXML + SRT 并用 ffprobe 验证音视频与 GB 45438-2025 标识
    const tExport = Date.now();
    const exportReq = await apiJson(api1.matched, `/productions/${prodId}/export`, {
      episodeId,
      mode: 'animatic',
      format: 'mp4_bundle',
    });
    let exportJob = exportJobSchema.parse(exportReq.exportJob);
    for (let i = 0; i < 120 && ['queued', 'running'].includes(exportJob.status); i += 1) {
      await wait(250);
      exportJob = exportJobSchema.parse(await apiJson(api1.matched, `/exports/${exportJob.exportId}`));
    }
    assert.equal(exportJob.status, 'succeeded', exportJob.errorMessage ?? '导出未成功');
    const mp4Res = await fetch(api1.matched + exportJob.mp4Url, { signal: AbortSignal.timeout(30_000) });
    assert.equal(mp4Res.status, 200);
    const mp4Bytes = Buffer.from(await mp4Res.arrayBuffer());
    const mp4Path = join(blobDir, 'verify-export.mp4');
    await writeFile(mp4Path, mp4Bytes);
    const probeOut = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_format', '-show_streams', '-of', 'json', mp4Path,
    ]);
    const probe = JSON.parse(probeOut.stdout);
    const videoStream = probe.streams.find((stream) => stream.codec_type === 'video');
    assert.ok(videoStream, '导出 MP4 缺少视频流');
    assert.match(probe.format?.tags?.comment ?? '', /GB 45438-2025/);
    const aigcMeta = JSON.parse(probe.format?.tags?.AIGC ?? '{}');
    assert.ok(aigcMeta.AIGC?.ProduceID, '导出 MP4 缺少隐式 AIGC ProduceID');
    const fcpxmlRes = await fetch(api1.matched + exportJob.fcpxmlUrl, { signal: AbortSignal.timeout(15_000) });
    assert.equal(fcpxmlRes.status, 200);
    assert.match(await fcpxmlRes.text(), /<fcpxml version="1\.10">/);
    timings.exportMs = Date.now() - tExport;

    // 4. 全进程停止并冷重启（保留同一隔离 DB 与同一 Blob 目录）
    const tRestart = Date.now();
    await stopChildren(children);
    const api2 = await startProcess(apiEntry, /STUDIO_API_URL=(http:\/\/[^\s]+)\r?\n/, serviceEnv, children);
    await startProcess(workerEntry, /"transport":"bullmq"}/, serviceEnv, children);
    const health2 = await apiJson(api2.matched, '/health');
    assert.deepEqual(health2, { ok: true, region: 'cn', mode: 'local', db: 'ok', redis: 'ok' });

    // 5. 重启恢复验证：作品、节点产物、任务历史、脱敏诊断与导出件 HTTP 206 Range 全部可读
    const recoveredDetail = await apiJson(api2.matched, `/productions/${prodId}`);
    const recoveredNode = recoveredDetail.nodes.find((node) => node.id === keyframe.id);
    assert.equal(recoveredNode?.state.primaryArtifactId, generatedArtifactId);
    assert.equal(recoveredNode?.state.status, 'ready');

    const runsAfter = productionRunsResponseSchema.parse(await apiJson(api2.matched, `/productions/${prodId}/runs?limit=5`));
    assert.equal(runsAfter.runs.length, runsBefore.runs.length);
    assert.equal(runsAfter.runs[0]?.runId, runId);

    const diagAfter = runDiagnosticsSchema.parse(await apiJson(api2.matched, `/runs/${runId}/diagnostics`));
    assert.equal(diagAfter.tasks[0]?.artifact?.artifactId, generatedArtifactId);
    assert.equal(diagAfter.billingSummary.settledPoints, diagBefore.billingSummary.settledPoints);

    const rangeRes = await fetch(api2.matched + exportJob.mp4Url, {
      headers: { Range: 'bytes=0-31' },
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 32);
    timings.restartRecoverMs = Date.now() - tRestart;

    const summary = {
      schemaVersion: 'f08-deploy-verify/v1',
      ok: true,
      redacted: true,
      environment: {
        node: process.version,
        platform: process.platform,
        region: 'cn',
        appMode: 'local',
        useMockEngines: true,
      },
      checks: {
        initialHealth: true,
        splitShotCount: split.shots.length,
        quoteTotalPoints: estimate.totalPoints,
        sseEventsCount: events.length,
        runFinalStatus: events.at(-1)?.status,
        diagnosticsRedacted: diagAfter.redacted,
        exportStatus: exportJob.status,
        exportResolution: `${videoStream.width}x${videoStream.height}`,
        exportDurationSeconds: Number(Number(probe.format.duration).toFixed(2)),
        explicitAndImplicitAigcLabel: true,
        restartRecoveryArtifactMatch: true,
        restartRecoveryRange206: true,
      },
      timingsMs: {
        ...timings,
        totalMs: Date.now() - startedAt,
      },
      verifiedAt: new Date().toISOString(),
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await stopChildren(children);
    try {
      if (dbCreated) await adminPool.query(`drop database "${dbName}" with (force)`);
      const redis = new Redis(redisUrl, { connectTimeout: 1500, maxRetriesPerRequest: 0, retryStrategy: () => null });
      try {
        let cursor = '0';
        do {
          const [next, keys] = await redis.scan(cursor, 'MATCH', dbName + ':*');
          if (keys.length) await redis.unlink(...keys);
          cursor = next;
        } while (cursor !== '0');
      } finally {
        redis.disconnect();
      }
    } finally {
      await adminPool.end();
      await rm(blobDir, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error('DEPLOY_VERIFY_FAILED:', sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 300));
  process.exitCode = 1;
});
