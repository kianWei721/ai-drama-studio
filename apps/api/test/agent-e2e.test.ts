import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import {
  AuthRepository, createDb, createDbPool, LOCAL_TENANT_ID,
  agentBatchItem, ledger, membership, nodeTask,
} from '@ai-drama-studio/db';
import {
  agentAuditHealthSchema, agentAuditRecordViewSchema, agentCanvasContextSchema,
  agentPreviewResponseSchema, agentProposalViewSchema, agentToolMetadataSchema,
  runStatusSchema,
} from '@ai-drama-studio/contracts';
import { DEFAULT_DATABASE_URL, DEFAULT_REDIS_URL, GENERATION_QUEUE, hashKey } from '@ai-drama-studio/worker';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const ONE_PX_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8X8AAAAASUVORK5CYII=';

async function startApi(env: NodeJS.ProcessEnv, children: ChildProcess[]) {
  const child = spawn(process.execPath, ['apps/api/dist/main.js'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  children.push(child);
  let logs = '';
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('API 启动超时：' + logs)), 20_000);
    const onData = (chunk: Buffer) => {
      logs = (logs + chunk.toString('utf8')).slice(-12_000);
      const match = /STUDIO_API_URL=(http:\/\/[^\s]+)\r?\n/.exec(logs);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`API 异常退出 ${code}：${logs}`)); });
  });
}

async function reqJson<T>(base: string, path: string, options: {
  method?: string;
  token?: string;
  body?: unknown;
} = {}): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
}

test('阶段 ④ 受控画布 Agent（F29–F36 & G01/G07/G08/G10/G13）全链路真实 DB/Redis 验收', { timeout: 90_000 }, async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL ?? DEFAULT_DATABASE_URL;
  const redisUrl = process.env.TEST_REDIS_URL ?? DEFAULT_REDIS_URL;
  const admin = createDbPool(databaseUrl);
  const name = 'studio_agent_' + randomUUID().replaceAll('-', '');
  const storage = await mkdtemp(join(tmpdir(), 'studio-agent-e2e-'));
  const children: ChildProcess[] = [];
  const url = new URL(databaseUrl);
  url.pathname = '/' + name;
  const pool = createDbPool(url.href);
  const redis = new Redis(redisUrl, { connectTimeout: 5_000, maxRetriesPerRequest: 0, retryStrategy: () => null });
  const queue = new Queue(GENERATION_QUEUE, { connection: redis, prefix: name });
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
    const base = await startApi(env, children);
    const db = createDb(pool);

    // 1. 准备作品、拆镜与 2 张参考图；锁定其中一个 keyframe 节点，保留另一个未锁定 keyframe 节点
    const createdProd = await reqJson<{
      production: { id: string };
      canvas: { id: string };
    }>(base, '/api/productions', {
      method: 'POST',
      body: { title: '受控助手验收片', targetDurationSeconds: 12, aspectRatio: '16:9' },
    });
    assert.equal(createdProd.status, 201);
    const prodId = createdProd.data.production.id;
    const canvasId = createdProd.data.canvas.id;

    const splitRes = await reqJson<{
      canvasRev: number;
      nodes: { id: string; slotRole?: string; title: string; params: Record<string, unknown>; state: { pinned: boolean; rev: number } }[];
    }>(base, `/api/productions/${prodId}/split`, {
      method: 'POST',
      body: { storyText: '雨夜站台上许意等待停运末班车。长椅上出现一封无署名信。隧道尽头亮起车灯。', targetDurationSeconds: 12 },
    });
    assert.equal(splitRes.status, 201);
    const keyframes = splitRes.data.nodes.filter((n) => n.slotRole === 'keyframe');
    assert.ok(keyframes.length >= 2, '至少应拆出 2 个关键帧节点');
    const [kfOpen, kfLocked] = keyframes as [typeof keyframes[number], typeof keyframes[number]];

    // 把两个关键帧切到有计费点数的引擎（cn.volc.seedream-4-0: 10 点），方便验证付费报价与防重复扣费
    const setEngineOpen = await reqJson(base, `/api/nodes/${kfOpen.id}/params`, {
      method: 'PATCH',
      body: { canvasId, params: { prompt: '首帧一原始提示词' }, engineRef: { engineId: 'cn.volc.seedream-4-0' } },
    });
    assert.equal(setEngineOpen.status, 200);
    const lockRes = await reqJson(base, `/api/nodes/${kfLocked.id}/params`, {
      method: 'PATCH',
      body: { canvasId, params: { prompt: '首帧二锁定内容' }, pinned: true },
    });
    assert.equal(lockRes.status, 200);

    const upload1 = await reqJson<{ artifactId: string }>(base, '/api/blobs/upload', {
      method: 'POST',
      body: { productionId: prodId, dataBase64: ONE_PX_PNG_BASE64 },
    });
    assert.equal(upload1.status, 201);
    const refArtifactId = upload1.data.artifactId;

    // 回归校验（P1 #7）：另一作品绑定的角色参考图不得暴露到当前作品上下文，也禁止跨作品引用
    const otherProd = await reqJson<{ production: { id: string } }>(base, '/api/productions', {
      method: 'POST',
      body: { title: '另一部隔离作品', targetDurationSeconds: 12, aspectRatio: '16:9' },
    });
    assert.equal(otherProd.status, 201);
    const otherUpload = await reqJson<{ artifactId: string }>(base, '/api/blobs/upload', {
      method: 'POST',
      body: { productionId: otherProd.data.production.id, dataBase64: ONE_PX_PNG_BASE64 },
    });
    assert.equal(otherUpload.status, 201);
    const otherChar = await reqJson<{ character: { id: string } }>(base, `/api/productions/${otherProd.data.production.id}/characters`, {
      method: 'POST',
      body: { name: '作品B专属角色', description: '隔离测试' },
    });
    assert.equal(otherChar.status, 201);
    const otherVar = await reqJson(base, `/api/characters/${otherChar.data.character.id}/variants`, {
      method: 'POST',
      body: { name: '默认造型', description: '隔离参考图', referenceArtifactIds: [otherUpload.data.artifactId] },
    });
    assert.equal(otherVar.status, 201);

    // 2. F30 工具注册表 + F31 未注册工具/非法参数/重复参考图/跨作品参考图拒绝
    const toolsRes = await reqJson<{ tools: unknown[] }>(base, '/api/agent/tools');
    assert.equal(toolsRes.status, 200);
    const parsedTools = agentToolMetadataSchema.array().parse(toolsRes.data.tools);
    assert.ok(parsedTools.some((t) => t.toolId === 'canvas.plan_replace_references'));

    const unregRes = await reqJson<{ code: string }>(base, `/api/agent/canvases/${canvasId}/preview`, {
      method: 'POST',
      body: { toolId: 'canvas.unknown_hacker_tool', toolInput: {} },
    });
    assert.equal(unregRes.status, 400);
    assert.equal(unregRes.data.code, 'unregistered_tool');

    const dupRefRes = await reqJson<{ code: string }>(base, `/api/agent/canvases/${canvasId}/preview`, {
      method: 'POST',
      body: {
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id], referenceArtifactIds: [refArtifactId, refArtifactId] },
      },
    });
    assert.equal(dupRefRes.status, 400);

    const crossProdRefRes = await reqJson<{ code: string }>(base, `/api/agent/canvases/${canvasId}/preview`, {
      method: 'POST',
      body: {
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id], referenceArtifactIds: [otherUpload.data.artifactId] },
      },
    });
    assert.equal(crossProdRefRes.status, 400);
    assert.equal(crossProdRefRes.data.code, 'invalid_reference');

    // 3. F29 读取上下文 + G08 跨租户隔离 & reviewer 权限边界
    const ctxRes = await reqJson(base, `/api/agent/canvases/${canvasId}/context`);
    assert.equal(ctxRes.status, 200);
    const ctx = agentCanvasContextSchema.parse(ctxRes.data);
    assert.equal(ctx.canvasId, canvasId);
    assert.equal(ctx.nodes.find((n) => n.id === kfLocked.id)?.state.pinned, true);
    assert.equal(ctx.availableReferenceAssets.some((a) => a.artifactId === otherUpload.data.artifactId), false);

    // 注册外部租户账号与本租户 editor/reviewer 账号
    const foreignReg = await reqJson<{ token: string }>(base, '/api/auth/register', {
      method: 'POST',
      body: { email: 'foreign@example.com', password: 'Password123!', displayName: '外部租户', tenantName: '外部工作区' },
    });
    assert.equal(foreignReg.status, 201);
    const foreignCtx = await reqJson<{ code: string }>(base, `/api/agent/canvases/${canvasId}/context`, {
      token: foreignReg.data.token,
    });
    assert.equal(foreignCtx.status, 404);
    assert.equal(foreignCtx.data.code, 'not_found');

    const authRepo = new AuthRepository(db, 'cn');
    const reviewerUser = await authRepo.registerUser({
      email: 'reviewer@example.com', password: 'Password123!', displayName: '审片员',
    });
    await db.insert(membership).values({
      tenantId: LOCAL_TENANT_ID, region: 'cn', userId: reviewerUser.user.id, role: 'reviewer',
    });
    const reviewerSession = await authRepo.createSession({ userId: reviewerUser.user.id, tenantId: LOCAL_TENANT_ID });

    // reviewer 可只读预览（零副作用），但禁止建提案、禁止查审计（决策 2A / 6A）
    const revPreview = await reqJson(base, `/api/agent/canvases/${canvasId}/preview`, {
      method: 'POST',
      token: reviewerSession.rawToken,
      body: {
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id, kfLocked.id], referenceArtifactIds: [refArtifactId], includeExecution: true },
      },
    });
    assert.equal(revPreview.status, 200);
    const parsedRevPreview = agentPreviewResponseSchema.parse(revPreview.data);
    assert.equal(parsedRevPreview.persisted, false);
    assert.deepEqual(parsedRevPreview.preview.skippedPinnedItems.map((i) => i.nodeId), [kfLocked.id]);
    assert.equal(parsedRevPreview.preview.estimatedPoints, 10);
    assert.equal(JSON.stringify(revPreview.data).includes('costMicros'), false);

    const revCreateDenied = await reqJson(base, '/api/agent/proposals', {
      method: 'POST',
      token: reviewerSession.rawToken,
      body: {
        canvasId,
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id], referenceArtifactIds: [refArtifactId] },
      },
    });
    assert.equal(revCreateDenied.status, 403);

    const revAuditDenied = await reqJson(base, `/api/agent/audit?canvasId=${canvasId}`, {
      token: reviewerSession.rawToken,
    });
    assert.equal(revAuditDenied.status, 403);

    // 4. F32/F33/D.2：创建提案 -> 取消（无写入）
    const pCancelRes = await reqJson<{ proposal: unknown }>(base, '/api/agent/proposals', {
      method: 'POST',
      body: {
        canvasId,
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id, kfLocked.id], referenceArtifactIds: [refArtifactId], includeExecution: true },
      },
    });
    assert.equal(pCancelRes.status, 201);
    const pCancel = agentProposalViewSchema.parse(pCancelRes.data.proposal);
    assert.equal(pCancel.status, 'pending_structure');
    assert.deepEqual(pCancel.preview.skippedPinnedItems.map((i) => i.nodeId), [kfLocked.id]);

    const rejectedRes = await reqJson<{ proposal: unknown }>(base, `/api/agent/proposals/${pCancel.id}/reject`, {
      method: 'POST',
      body: { reason: '演示取消提案' },
    });
    assert.equal(rejectedRes.status, 201);
    assert.equal(agentProposalViewSchema.parse(rejectedRes.data.proposal).status, 'rejected');

    // 确认取消后画布版本未变
    const ctxAfterCancel = agentCanvasContextSchema.parse((await reqJson(base, `/api/agent/canvases/${canvasId}/context`)).data);
    assert.equal(ctxAfterCancel.canvasRev, ctx.canvasRev);

    // 5. F34：提案后修改画布版本 -> 旧确认被拒 409 proposal_conflict
    const pStaleRes = await reqJson<{ proposal: unknown }>(base, '/api/agent/proposals', {
      method: 'POST',
      body: {
        canvasId,
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id, kfLocked.id], referenceArtifactIds: [refArtifactId], includeExecution: true },
      },
    });
    assert.equal(pStaleRes.status, 201);
    const pStale = agentProposalViewSchema.parse(pStaleRes.data.proposal);

    // 人工编辑递增 canvas.rev
    const manualBump = await reqJson<{ canvasRev: number }>(base, `/api/canvases/${canvasId}/commands`, {
      method: 'POST',
      body: {
        expectedCanvasRev: ctxAfterCancel.canvasRev,
        dryRun: false,
        commands: [{ type: 'move_nodes', moves: [{ nodeId: kfOpen.id, posX: 240, posY: 160 }] }],
      },
    });
    assert.equal(manualBump.status, 201);

    const staleConfirm = await reqJson<{ code: string }>(base, `/api/agent/proposals/${pStale.id}/confirm-structure`, {
      method: 'POST',
      body: { confirmToken: 'struct_stale_token_0001' },
    });
    assert.equal(staleConfirm.status, 409);
    assert.equal(staleConfirm.data.code, 'proposal_conflict');

    // 6. F34 权限变更：editor 创建提案后被降级为 reviewer -> 旧确认被拒 403
    const editorUser = await authRepo.registerUser({
      email: 'editor@example.com', password: 'Password123!', displayName: '剪辑师',
    });
    await db.insert(membership).values({
      tenantId: LOCAL_TENANT_ID, region: 'cn', userId: editorUser.user.id, role: 'editor',
    });
    const editorSession = await authRepo.createSession({ userId: editorUser.user.id, tenantId: LOCAL_TENANT_ID });
    const pEditorRes = await reqJson<{ proposal: unknown }>(base, '/api/agent/proposals', {
      method: 'POST',
      token: editorSession.rawToken,
      body: {
        canvasId,
        instruction: '批量替换参考输入并跳过锁定节点',
        selectedNodeIds: [kfOpen.id, kfLocked.id],
      },
    });
    assert.equal(pEditorRes.status, 201);
    const pEditor = agentProposalViewSchema.parse(pEditorRes.data.proposal);
    assert.equal(pEditor.plannerMode, 'llm_assisted');
    // 回归校验（P1 #3）：本地 owner（createdBy=null）创建的提案，非创建者 editor 不得越权确认
    const editorConfirmForeignProposal = await reqJson<{ code: string }>(
      base, `/api/agent/proposals/${pStale.id}/confirm-structure`,
      { method: 'POST', token: editorSession.rawToken, body: { confirmToken: 'struct_hijack_token_001' } },
    );
    assert.equal(editorConfirmForeignProposal.status, 403);
    assert.equal(editorConfirmForeignProposal.data.code, 'forbidden');

    // 降级为 reviewer
    await db.update(membership).set({ role: 'reviewer' }).where(and(
      eq(membership.tenantId, LOCAL_TENANT_ID),
      eq(membership.region, 'cn'),
      eq(membership.userId, editorUser.user.id),
    ));
    const demotedConfirm = await reqJson(base, `/api/agent/proposals/${pEditor.id}/confirm-structure`, {
      method: 'POST',
      token: editorSession.rawToken,
      body: { confirmToken: 'struct_demoted_token_001' },
    });
    assert.equal(demotedConfirm.status, 403);

    // 7. G13 审计不可用即熔断：停止 Agent 写入，保留只读预览与手工编辑
    const faultOn = await reqJson(base, '/api/agent/audit/fault', {
      method: 'POST',
      body: { unavailable: true, reason: 'E2E 模拟审计故障' },
    });
    assert.equal(faultOn.status, 201);
    assert.equal(agentAuditHealthSchema.parse(faultOn.data).available, false);

    const blockedProposal = await reqJson<{ code: string }>(base, '/api/agent/proposals', {
      method: 'POST',
      body: {
        canvasId,
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id, kfLocked.id], referenceArtifactIds: [refArtifactId] },
      },
    });
    assert.equal(blockedProposal.status, 503);
    assert.equal(blockedProposal.data.code, 'audit_unavailable');

    // 熔断期间预览仍然可用
    const degradedPreview = await reqJson(base, `/api/agent/canvases/${canvasId}/preview`, {
      method: 'POST',
      body: {
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id, kfLocked.id], referenceArtifactIds: [refArtifactId] },
      },
    });
    assert.equal(degradedPreview.status, 200);
    assert.equal(agentPreviewResponseSchema.parse(degradedPreview.data).auditAvailable, false);

    // 熔断期间手工编辑路径完全不受影响
    const manualDuringFault = await reqJson<{ canvasRev: number }>(base, `/api/canvases/${canvasId}/commands`, {
      method: 'POST',
      body: {
        expectedCanvasRev: manualBump.data.canvasRev,
        dryRun: false,
        commands: [{ type: 'move_nodes', moves: [{ nodeId: kfOpen.id, posX: 280, posY: 180 }] }],
      },
    });
    assert.equal(manualDuringFault.status, 201);

    // 恢复审计
    const faultOff = await reqJson(base, '/api/agent/audit/fault', {
      method: 'POST',
      body: { unavailable: false },
    });
    assert.equal(faultOff.status, 201);
    assert.equal(agentAuditHealthSchema.parse(faultOff.data).available, true);

    // 8. F33/F34 双阶段确认（结构变更确认 + 重复确认幂等 + 付费报价校验 + 付费生成确认 + 重复付费确认防重）
    const pMainRes = await reqJson<{ proposal: unknown }>(base, '/api/agent/proposals', {
      method: 'POST',
      body: {
        canvasId,
        toolId: 'canvas.plan_replace_references',
        toolInput: { targetNodeIds: [kfOpen.id, kfLocked.id], referenceArtifactIds: [refArtifactId], includeExecution: true },
      },
    });
    assert.equal(pMainRes.status, 201);
    const pMain = agentProposalViewSchema.parse(pMainRes.data.proposal);

    const structConfirm1 = await reqJson<{ replayed: boolean; canvasRev: number; proposal: unknown }>(
      base, `/api/agent/proposals/${pMain.id}/confirm-structure`,
      { method: 'POST', body: { confirmToken: 'struct_confirm_ok_0001' } },
    );
    assert.equal(structConfirm1.status, 201);
    assert.equal(structConfirm1.data.replayed, false);
    const afterStruct = agentProposalViewSchema.parse(structConfirm1.data.proposal);
    assert.equal(afterStruct.status, 'structure_applied');
    assert.ok(afterStruct.executionQuoteDigest, '结构落盘后必须基于最新状态计算正式报价摘要');
    assert.equal(afterStruct.executionPoints, 10);

    // 同令牌重复确认结构 -> 幂等回执且 canvasRev 不二次递增
    const structConfirmReplay = await reqJson<{ replayed: boolean; canvasRev: number }>(
      base, `/api/agent/proposals/${pMain.id}/confirm-structure`,
      { method: 'POST', body: { confirmToken: 'struct_confirm_ok_0001' } },
    );
    assert.equal(structConfirmReplay.status, 201);
    assert.equal(structConfirmReplay.data.replayed, true);
    assert.equal(structConfirmReplay.data.canvasRev, structConfirm1.data.canvasRev);

    // 不同令牌再次确认结构 -> 409
    const structConfirmDiff = await reqJson<{ code: string }>(
      base, `/api/agent/proposals/${pMain.id}/confirm-structure`,
      { method: 'POST', body: { confirmToken: 'struct_confirm_diff_002' } },
    );
    assert.equal(structConfirmDiff.status, 409);
    assert.equal(structConfirmDiff.data.code, 'proposal_already_consumed');

    // 阶段二：超报价上限或错误摘要必须被拒（G07）
    const execBadPoints = await reqJson<{ code: string }>(
      base, `/api/agent/proposals/${pMain.id}/confirm-execution`,
      {
        method: 'POST',
        body: {
          confirmToken: 'exec_bad_points_0001',
          expectedQuoteDigest: afterStruct.executionQuoteDigest!,
          maxAcceptedPoints: 5,
        },
      },
    );
    assert.equal(execBadPoints.status, 409);
    assert.equal(execBadPoints.data.code, 'quote_changed');

    // 阶段二：正式付费确认
    const execConfirm1 = await reqJson<{ replayed: boolean; proposal: unknown; run: { id: string } }>(
      base, `/api/agent/proposals/${pMain.id}/confirm-execution`,
      {
        method: 'POST',
        body: {
          confirmToken: 'exec_confirm_ok_0001',
          expectedQuoteDigest: afterStruct.executionQuoteDigest!,
          maxAcceptedPoints: afterStruct.executionPoints!,
        },
      },
    );
    assert.equal(execConfirm1.status, 201);
    assert.equal(execConfirm1.data.replayed, false);
    const runId = execConfirm1.data.run.id;

    // 阶段二重复确认同令牌 -> 幂等回执且返回真实 RunStatus、账本仅 1 条 reserve（G01、P1 #4）
    const execReplay = await reqJson<{ replayed: boolean; run: { id: string; status: string } }>(
      base, `/api/agent/proposals/${pMain.id}/confirm-execution`,
      {
        method: 'POST',
        body: {
          confirmToken: 'exec_confirm_ok_0001',
          expectedQuoteDigest: afterStruct.executionQuoteDigest!,
          maxAcceptedPoints: afterStruct.executionPoints!,
        },
      },
    );
    assert.equal(execReplay.status, 201);
    assert.equal(execReplay.data.replayed, true);
    assert.equal(execReplay.data.run.id, runId);
    assert.equal(runStatusSchema.safeParse(execReplay.data.run.status).success, true);

    const tasksOfRun = await db.select().from(nodeTask).where(eq(nodeTask.runId, runId));
    assert.equal(tasksOfRun.length, 1);
    const reserveRows = await db.select().from(ledger).where(and(
      eq(ledger.taskId, tasksOfRun[0]!.id),
      eq(ledger.kind, 'reserve'),
    ));
    assert.equal(reserveRows.length, 1, '重复付费确认严禁产生重复冻结流水（G01）');

    // 9. F36 失败恢复：模拟 BullMQ 残留 failed 死作业（未移除 Redis Key！）+ 标为 unknown -> reconcile 必须清理死作业并真实补投回 waiting（P0 #1）
    const existingJob = await queue.getJob(runId);
    assert.ok(existingJob);
    await existingJob.moveToFailed(new Error('模拟 Worker 崩溃残留死作业'), '0', false).catch(async () => {
      // 若作业尚在 waiting 状态不可直接 moveToFailed，先移除后以同 jobId 模拟缺失作业路径
      await existingJob.remove();
    });
    await db.update(agentBatchItem).set({ status: 'unknown', lastErrorCode: 'enqueue_failed' })
      .where(and(eq(agentBatchItem.proposalId, pMain.id), eq(agentBatchItem.phase, 'execution')));

    const retryBlocked = await reqJson<{ code: string }>(base, `/api/agent/proposals/${pMain.id}/recover`, {
      method: 'POST',
      body: { mode: 'retry_failed' },
    });
    assert.equal(retryBlocked.status, 409);
    assert.equal(retryBlocked.data.code, 'recovery_blocked');

    const reconcileRes = await reqJson<{ requeuedRunId: string | null; proposal: unknown }>(
      base, `/api/agent/proposals/${pMain.id}/recover`,
      { method: 'POST', body: { mode: 'reconcile' } },
    );
    assert.equal(reconcileRes.status, 201);
    assert.equal(reconcileRes.data.requeuedRunId, runId);
    const requeuedJob = await queue.getJob(runId);
    assert.ok(requeuedJob, '补投后 BullMQ 必须真实存在可执行作业');
    const requeuedState = await requeuedJob.getState();
    assert.ok(
      requeuedState === 'waiting' || requeuedState === 'prioritized',
      `死作业被替换后新作业必须处于 waiting/prioritized 态，实际为 ${requeuedState}`,
    );
    const reconciledProposal = agentProposalViewSchema.parse(reconcileRes.data.proposal);
    assert.equal(reconciledProposal.batchItems.find((i) => i.phase === 'execution')?.status, 'in_flight');
    const reserveRowsAfterRequeue = await db.select().from(ledger).where(and(
      eq(ledger.taskId, tasksOfRun[0]!.id),
      eq(ledger.kind, 'reserve'),
    ));
    assert.equal(reserveRowsAfterRequeue.length, 1, '补投原排队任务严禁二次扣费');

    // 10. 模拟已取消/退款任务 -> reconcile 识别 retryEligible -> retry_failed 仅重试失败项
    const cancelRun = await reqJson(base, `/api/runs/${runId}/cancel`, { method: 'POST' });
    assert.equal(cancelRun.status, 201);
    const reconcileAfterCancel = await reqJson<{ retryQuote: { quoteDigest: string; totalPoints: number } | null; proposal: unknown }>(
      base, `/api/agent/proposals/${pMain.id}/recover`,
      { method: 'POST', body: { mode: 'reconcile' } },
    );
    assert.equal(reconcileAfterCancel.status, 201);
    assert.ok(reconcileAfterCancel.data.retryQuote, '退款终态失败项应返回新重试报价');
    assert.equal(agentProposalViewSchema.parse(reconcileAfterCancel.data.proposal).status, 'failed');

    const retryOk = await reqJson<{ run: { id: string }; retriedNodeIds: string[] }>(
      base, `/api/agent/proposals/${pMain.id}/recover`,
      {
        method: 'POST',
        body: {
          mode: 'retry_failed',
          confirmToken: 'retry_after_refund_001',
          expectedQuoteDigest: reconcileAfterCancel.data.retryQuote!.quoteDigest,
          maxAcceptedPoints: reconcileAfterCancel.data.retryQuote!.totalPoints,
        },
      },
    );
    assert.equal(retryOk.status, 201);
    assert.deepEqual(retryOk.data.retriedNodeIds, [kfOpen.id]);
    assert.notEqual(retryOk.data.run.id, runId);

    // 11. F35/G10 审计追踪完整性与脱敏校验
    const auditRes = await reqJson<{ logs: unknown[] }>(base, `/api/agent/audit?canvasId=${canvasId}&limit=50`);
    assert.equal(auditRes.status, 200);
    const logs = agentAuditRecordViewSchema.array().parse(auditRes.data.logs);
    const kinds = new Set(logs.map((l) => l.eventKind));
    for (const expected of ['context_read', 'proposal_created', 'proposal_rejected', 'structure_conflict', 'structure_confirmed', 'execution_conflict', 'execution_confirmed', 'batch_recovered']) {
      assert.ok(kinds.has(expected as typeof logs[number]['eventKind']), `审计日志应包含事件 ${expected}`);
    }
    assert.equal(JSON.stringify(logs).includes('costMicros'), false);
    assert.equal(JSON.stringify(logs).includes('cost_micros'), false);
    // 校验 hashKey 工具引用干净
    assert.equal(hashKey('ok').length, 64);
  } finally {
    for (const child of children) child.kill();
    await queue.close().catch(() => {});
    redis.disconnect();
    await pool.end().catch(() => {});
    if (created) {
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`).catch(() => {});
      await admin.query(`drop database if exists "${name}"`).catch(() => {});
    }
    await admin.end().catch(() => {});
    await rm(storage, { recursive: true, force: true }).catch(() => {});
  }
});
