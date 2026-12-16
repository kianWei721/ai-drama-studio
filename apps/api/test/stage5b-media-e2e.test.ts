import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import {
  createDb, createDbPool, mediaDerivative, nodeTask, uploadSession,
} from '@ai-drama-studio/db';
import {
  artifactDerivativesResponseSchema, assetImpactResponseSchema, cleanupExpiredUploadsResponseSchema,
  completeUploadResponseSchema, deletedAssetsResponseSchema, engineStatusResponseSchema,
  nodeVersionsResponseSchema, productionAssetReferencesResponseSchema, runEstimateSchema,
  runProgressEventSchema, uploadChunkResponseSchema, uploadSessionViewSchema,
} from '@ai-drama-studio/contracts';
import type { RunProgressEvent } from '@ai-drama-studio/contracts';
import { DEFAULT_DATABASE_URL, DEFAULT_REDIS_URL, mockMedia } from '@ai-drama-studio/worker';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sha256 = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex');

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
  body?: unknown;
} = {}): Promise<{ status: number; raw: string; data: T }> {
  const headers: Record<string, string> = { accept: 'application/json' };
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

test('阶段 ⑤-B（F42–F45）：分片续传、跨作品 404 鉴权、代理派生恢复、资产引用追溯与调度实态全链路验收', { timeout: 90_000 }, async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL ?? DEFAULT_DATABASE_URL;
  const redisUrl = process.env.TEST_REDIS_URL ?? DEFAULT_REDIS_URL;
  const admin = createDbPool(databaseUrl);
  const name = 'studio_s5b_' + randomUUID().replaceAll('-', '');
  const storage = await mkdtemp(join(tmpdir(), 'studio-s5b-e2e-'));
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

    // 1. 创建两部同租户作品 A / B 以验证跨作品 404 隔离（决策 6A）
    const prodARes = await reqJson<{ production: { id: string }; canvas: { id: string } }>(base, '/api/productions', {
      method: 'POST',
      body: { title: '阶段5B作品A', targetDurationSeconds: 12, aspectRatio: '16:9' },
    });
    assert.equal(prodARes.status, 201);
    const prodAId = prodARes.data.production.id;
    const canvasAId = prodARes.data.canvas.id;

    const prodBRes = await reqJson<{ production: { id: string }; canvas: { id: string } }>(base, '/api/productions', {
      method: 'POST',
      body: { title: '阶段5B作品B', targetDurationSeconds: 12, aspectRatio: '16:9' },
    });
    assert.equal(prodBRes.status, 201);
    const prodBId = prodBRes.data.production.id;

    // 2. F42：真实视频多片断网续传、重复片幂等、分片校验失败拦截、跨作品 404 与过期清理
    const sampleVideo = await mockMedia('video', '16:9');
    const chunkSize = Math.max(1_024, Math.ceil(sampleVideo.byteLength / 3));
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < sampleVideo.byteLength; offset += chunkSize) {
      chunks.push(sampleVideo.subarray(offset, Math.min(sampleVideo.byteLength, offset + chunkSize)));
    }
    assert.ok(chunks.length >= 2);

    const initUp = await reqJson<unknown>(base, `/api/productions/${prodAId}/uploads`, {
      method: 'POST',
      body: {
        filename: 'scene-01.mp4',
        mediaKind: 'video',
        declaredMediaType: 'video/mp4',
        totalBytes: sampleVideo.byteLength,
        chunkSize,
        expectedSha256: sha256(sampleVideo),
      },
    });
    assert.equal(initUp.status, 201);
    const session = uploadSessionViewSchema.parse(initUp.data);
    assert.equal(session.totalChunks, chunks.length);

    // 跨作品读取上传会话返回 404
    const crossSession = await reqJson(base, `/api/productions/${prodBId}/uploads/${session.uploadId}`);
    assert.equal(crossSession.status, 404);

    // 分片校验和错误被拒（400）
    const badChunk = await reqJson(base, `/api/productions/${prodAId}/uploads/${session.uploadId}/chunks/0`, {
      method: 'PUT',
      body: { dataBase64: chunks[0]!.toString('base64'), chunkSha256: '0'.repeat(64) },
    });
    assert.equal(badChunk.status, 400);

    // 乱序上传 0 与末片模拟断网续传
    const put0 = await reqJson<unknown>(base, `/api/productions/${prodAId}/uploads/${session.uploadId}/chunks/0`, {
      method: 'PUT',
      body: { dataBase64: chunks[0]!.toString('base64'), chunkSha256: sha256(chunks[0]!) },
    });
    assert.equal(put0.status, 200);
    assert.equal(uploadChunkResponseSchema.parse(put0.data).duplicate, false);

    // 重复片幂等
    const put0Dup = await reqJson<unknown>(base, `/api/productions/${prodAId}/uploads/${session.uploadId}/chunks/0`, {
      method: 'PUT',
      body: { dataBase64: chunks[0]!.toString('base64'), chunkSha256: sha256(chunks[0]!) },
    });
    assert.equal(put0Dup.status, 200);
    assert.equal(uploadChunkResponseSchema.parse(put0Dup.data).duplicate, true);

    // 缺片直接 complete 被拒（400）
    const prematureComplete = await reqJson(base, `/api/productions/${prodAId}/uploads/${session.uploadId}/complete`, {
      method: 'POST',
    });
    assert.equal(prematureComplete.status, 400);

    // 上传其余分片并完成合并
    for (let i = 1; i < chunks.length; i += 1) {
      const res = await reqJson<unknown>(base, `/api/productions/${prodAId}/uploads/${session.uploadId}/chunks/${i}`, {
        method: 'PUT',
        body: { dataBase64: chunks[i]!.toString('base64'), chunkSha256: sha256(chunks[i]!) },
      });
      assert.equal(res.status, 200);
    }
    const completedRes = await reqJson<unknown>(base, `/api/productions/${prodAId}/uploads/${session.uploadId}/complete`, {
      method: 'POST',
    });
    assert.equal(completedRes.status, 201);
    const uploadedVideo = completeUploadResponseSchema.parse(completedRes.data);
    assert.equal(uploadedVideo.digest, sha256(sampleVideo));
    assert.equal(uploadedVideo.mediaType, 'video/mp4');
    assert.ok(uploadedVideo.thumbnailUrl);
    assert.ok(uploadedVideo.proxyUrl);

    // F42 作品级资源鉴权：作品 A 可读原件/缩略图/代理，作品 B 访问返回 404；旧路由缺 productionId 返回 400
    const origResp = await fetch(`${base}${uploadedVideo.url}`);
    assert.equal(origResp.status, 200);
    assert.equal(origResp.headers.get('x-media-variant'), 'original');
    assert.equal(Buffer.from(await origResp.arrayBuffer()).byteLength, sampleVideo.byteLength);

    const thumbResp = await fetch(`${base}${uploadedVideo.thumbnailUrl!}`);
    assert.equal(thumbResp.status, 200);
    assert.equal(thumbResp.headers.get('x-media-variant'), 'thumbnail');
    assert.equal(thumbResp.headers.get('content-type'), 'image/png');

    const proxyResp = await fetch(`${base}${uploadedVideo.proxyUrl!}`);
    assert.equal(proxyResp.status, 200);
    assert.equal(proxyResp.headers.get('x-media-variant'), 'proxy');
    assert.equal(proxyResp.headers.get('content-type'), 'video/mp4');

    const crossBlob = await fetch(`${base}/api/productions/${prodBId}/blobs/${uploadedVideo.digest}`);
    assert.equal(crossBlob.status, 404);
    const missingProdLegacy = await fetch(`${base}/api/blobs/${uploadedVideo.digest}`);
    assert.equal(missingProdLegacy.status, 400);
    const crossLegacy = await fetch(`${base}/api/blobs/${uploadedVideo.digest}?productionId=${encodeURIComponent(prodBId)}`);
    assert.equal(crossLegacy.status, 404);

    // 过期上传会话清理
    const expUp = await reqJson<unknown>(base, `/api/productions/${prodAId}/uploads`, {
      method: 'POST',
      body: {
        filename: 'stale.png',
        mediaKind: 'image',
        declaredMediaType: 'image/png',
        totalBytes: 2_048,
        chunkSize: 1_024,
        expectedSha256: 'a'.repeat(64),
      },
    });
    const expSession = uploadSessionViewSchema.parse(expUp.data);
    await db.update(uploadSession)
      .set({ expiresAt: new Date(Date.now() - 5_000) })
      .where(eq(uploadSession.id, expSession.uploadId));
    const cleanupRes = await reqJson<unknown>(base, `/api/productions/${prodAId}/uploads/cleanup-expired`, {
      method: 'POST',
    });
    assert.equal(cleanupRes.status, 201);
    const cleaned = cleanupExpiredUploadsResponseSchema.parse(cleanupRes.data);
    assert.equal(cleaned.expiredCount, 1);
    assert.deepEqual(cleaned.cleanedSessionIds, [expSession.uploadId]);

    // 3. F43：模拟派生失败后可经 retry 接口恢复为 ready
    await db.update(mediaDerivative)
      .set({ status: 'failed', blobDigest: null, errorSummary: '注入编码失败' })
      .where(eq(mediaDerivative.sourceArtifactId, uploadedVideo.artifactId));
    const failedList = await reqJson<unknown>(base, `/api/productions/${prodAId}/artifacts/${uploadedVideo.artifactId}/derivatives`);
    assert.equal(failedList.status, 200);
    assert.ok(artifactDerivativesResponseSchema.parse(failedList.data).derivatives.every((d) => d.status === 'failed'));

    const retryRes = await reqJson<unknown>(base, `/api/productions/${prodAId}/artifacts/${uploadedVideo.artifactId}/derivatives/retry`, {
      method: 'POST',
    });
    assert.equal(retryRes.status, 201);
    const recovered = artifactDerivativesResponseSchema.parse(retryRes.data);
    assert.ok(recovered.derivatives.length === 2 && recovered.derivatives.every((d) => d.status === 'ready'));

    // 4. F44：资产跨镜引用追踪、删前影响预览、跨作品引用拦截、节点历史版本找回与软删角色恢复
    const splitA = await reqJson<{
      shots: { id: string }[];
      nodes: { id: string; sourceShotId: string | null; slotRole: string | null }[];
    }>(base, `/api/productions/${prodAId}/split`, {
      method: 'POST',
      body: { storyText: '雨夜站台钟声响起。林砚翻开旧笔记本。', targetDurationSeconds: 12 },
    });
    assert.equal(splitA.status, 201);
    const shotA1 = splitA.data.shots[0]!;
    const kfNode = splitA.data.nodes.find((n) => n.sourceShotId === shotA1.id && n.slotRole === 'keyframe')!;

    const sampleImg = await mockMedia('image', '16:9');
    const imgUpA = await reqJson<{ artifactId: string; digest: string }>(base, '/api/blobs/upload', {
      method: 'POST',
      body: { productionId: prodAId, dataBase64: sampleImg.toString('base64') },
    });
    assert.equal(imgUpA.status, 201);

    // 回归（P2 #8）：图片产物请求 proxy_video 派生被 400 拒绝
    const badRetry = await reqJson(base, `/api/productions/${prodAId}/artifacts/${imgUpA.data.artifactId}/derivatives/retry`, {
      method: 'POST',
      body: { kinds: ['proxy_video'] },
    });
    assert.equal(badRetry.status, 400);

    // 跨作品引用拦截：作品 B 试图通过资产库与 /canvases/:id/commands 引用作品 A 的上传图片均被拒绝
    const crossPlace = await reqJson(base, `/api/productions/${prodBId}/places`, {
      method: 'POST',
      body: { name: '非法越界场景', description: '不应允许', referenceArtifactIds: [imgUpA.data.artifactId] },
    });
    assert.equal(crossPlace.status, 400);
    const crossCmd = await reqJson(base, `/api/canvases/${prodBRes.data.canvas.id}/commands`, {
      method: 'POST',
      body: {
        expectedCanvasRev: 1,
        commands: [{
          type: 'create_node',
          kind: 'visual',
          intent: 'import',
          title: '越权引用节点',
          params: { referenceArtifactIds: [imgUpA.data.artifactId] },
        }],
      },
    });
    assert.equal(crossCmd.status, 400);

    const charA = await reqJson<{ character: { id: string } }>(base, `/api/productions/${prodAId}/characters`, {
      method: 'POST',
      body: { name: '林砚', description: '主角' },
    });
    assert.equal(charA.status, 201);
    const varA = await reqJson<{ variant: { id: string } }>(base, `/api/characters/${charA.data.character.id}/variants`, {
      method: 'POST',
      body: { name: '雨衣造型', description: '深色风衣', referenceArtifactIds: [imgUpA.data.artifactId] },
    });
    assert.equal(varA.status, 201);

    const castRes = await reqJson(base, `/api/shots/${shotA1.id}/cast`, {
      method: 'POST',
      body: { variantIds: [varA.data.variant.id], lookId: null, placeId: null, propIds: [], presetId: null },
    });
    assert.equal(castRes.status, 201);

    const refsRes = await reqJson<unknown>(base, `/api/productions/${prodAId}/assets/references`);
    assert.equal(refsRes.status, 200);
    const refs = productionAssetReferencesResponseSchema.parse(refsRes.data);
    const charRef = refs.items.find((i) => i.assetKind === 'character' && i.assetId === charA.data.character.id);
    assert.ok(charRef && charRef.usedByShots.some((s) => s.shotId === shotA1.id));

    const impactRes = await reqJson<unknown>(base, `/api/productions/${prodAId}/assets/character/${charA.data.character.id}/impact`);
    assert.equal(impactRes.status, 200);
    const impact = assetImpactResponseSchema.parse(impactRes.data);
    assert.equal(impact.canDeleteWithoutForce, false);
    assert.equal(impact.affectedShots[0]?.shotId, shotA1.id);

    // 强制删除角色后可查询并恢复
    const delChar = await reqJson(base, `/api/characters/${charA.data.character.id}?force=true`, { method: 'DELETE' });
    assert.equal(delChar.status, 200);
    const deletedList = await reqJson<unknown>(base, `/api/productions/${prodAId}/assets/deleted`);
    assert.equal(deletedList.status, 200);
    assert.equal(deletedAssetsResponseSchema.parse(deletedList.data).characters.length, 1);

    const restoreChar = await reqJson(base, `/api/productions/${prodAId}/assets/characters/${charA.data.character.id}/restore`, {
      method: 'POST',
    });
    assert.equal(restoreChar.status, 201);
    const deletedAfter = await reqJson<unknown>(base, `/api/productions/${prodAId}/assets/deleted`);
    assert.equal(deletedAssetsResponseSchema.parse(deletedAfter.data).characters.length, 0);

    // 5. F45 + F44：带 priority=2 生成两版关键帧并恢复历史版本 v1，同时核验 /api/engines/status
    const est1 = await reqJson<unknown>(base, '/api/runs/estimate', {
      method: 'POST',
      body: { canvasId: canvasAId, scopeNodeIds: [kfNode.id] },
    });
    const q1 = runEstimateSchema.parse(est1.data);
    const run1 = await reqJson<{ run: { id: string }; tasks: { id: string }[] }>(base, '/api/runs', {
      method: 'POST',
      body: {
        canvasId: canvasAId,
        scopeNodeIds: [kfNode.id],
        clientToken: `${name}-prio-1`,
        quoteDigest: q1.quoteDigest,
        priority: 2,
      },
    });
    assert.equal(run1.status, 201);
    const ev1 = await waitRunCompleted(base, run1.data.run.id);
    const artV1 = ev1.find((e) => e.eventType === 'task.updated' && e.status === 'succeeded')?.artifactId;
    assert.ok(artV1);
    const [taskRow1] = await db.select({ priority: nodeTask.priority }).from(nodeTask).where(eq(nodeTask.id, run1.data.tasks[0]!.id));
    assert.equal(taskRow1?.priority, 2);

    // 再生成 v2
    await reqJson(base, `/api/nodes/${encodeURIComponent(kfNode.id)}/params`, {
      method: 'PATCH',
      body: { canvasId: canvasAId, params: { prompt: '第二版雨夜站台构图' } },
    });
    const est2 = await reqJson<unknown>(base, '/api/runs/estimate', {
      method: 'POST',
      body: { canvasId: canvasAId, scopeNodeIds: [kfNode.id] },
    });
    const q2 = runEstimateSchema.parse(est2.data);
    const run2 = await reqJson<{ run: { id: string } }>(base, '/api/runs', {
      method: 'POST',
      body: {
        canvasId: canvasAId,
        scopeNodeIds: [kfNode.id],
        clientToken: `${name}-prio-2`,
        quoteDigest: q2.quoteDigest,
        priority: 9,
      },
    });
    assert.equal(run2.status, 201);
    const ev2 = await waitRunCompleted(base, run2.data.run.id);
    const artV2 = ev2.find((e) => e.eventType === 'task.updated' && e.status === 'succeeded')?.artifactId;
    assert.ok(artV2 && artV2 !== artV1);

    // 历史版本列表 + 无损恢复回 v1
    const verRes = await reqJson<unknown>(base, `/api/productions/${prodAId}/nodes/${encodeURIComponent(kfNode.id)}/versions`);
    assert.equal(verRes.status, 200);
    const vers = nodeVersionsResponseSchema.parse(verRes.data);
    assert.equal(vers.versions.length, 2);
    assert.equal(vers.versions.find((v) => v.artifactId === artV2)?.isNodePrimary, true);

    const restoreVer = await reqJson<unknown>(
      base,
      `/api/productions/${prodAId}/nodes/${encodeURIComponent(kfNode.id)}/versions/${artV1}/restore`,
      { method: 'POST', body: { syncShotPrimary: true } },
    );
    assert.equal(restoreVer.status, 201);
    const restoredVers = nodeVersionsResponseSchema.parse(restoreVer.data);
    assert.equal(restoredVers.versions.find((v) => v.artifactId === artV1)?.isNodePrimary, true);
    assert.equal(restoredVers.versions.find((v) => v.artifactId === artV1)?.isShotPrimary, true);
    assert.equal(restoredVers.versions.length, 2);

    // 回归（P0 #1）：锁定节点禁止恢复历史版本（409 pinned_node）
    await reqJson(base, `/api/nodes/${encodeURIComponent(kfNode.id)}/params`, {
      method: 'PATCH',
      body: { canvasId: canvasAId, params: {}, pinned: true },
    });
    const pinnedRestore = await reqJson(
      base,
      `/api/productions/${prodAId}/nodes/${encodeURIComponent(kfNode.id)}/versions/${artV2}/restore`,
      { method: 'POST', body: { syncShotPrimary: false } },
    );
    assert.equal(pinnedRestore.status, 409);

    // F45：供应商实态矩阵接口（含 CN TTS Mock 占位，不含密钥或 costMicros）
    const statusRes = await reqJson<unknown>(base, '/api/engines/status');
    assert.equal(statusRes.status, 200);
    assert.doesNotMatch(statusRes.raw, /costMicros|cost_micros|apiKey|API_KEY/i);
    const engineStatus = engineStatusResponseSchema.parse(statusRes.data);
    assert.equal(engineStatus.fallbackPolicy, 'fail_closed_no_cross_region');
    const tts = engineStatus.engines.find((e) => e.engineId === 'cn.volc.tts-1-0');
    assert.ok(tts);
    assert.equal(tts.mediaKind, 'audio');
    assert.equal(tts.mode, 'mock');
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
