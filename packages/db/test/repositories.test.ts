import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Redis } from 'ioredis';
import { and, eq } from 'drizzle-orm';
import { GraphCommandValidationError } from '@ai-drama-studio/domain';
import {
  AgentRepository, ArtifactReviewValidationError, AssetRepository, AuthRepository, bootstrapSchema,
  CanvasRevConflictError, createDb, createDbPool, createRedisRunTokenStore, ExecutionRepository,
  IntakeRepository, LedgerRepository, LOCAL_TENANT_ID, MediaRepository, MetricsRepository, PlanRepository, StageRepository,
  summarizeRunStatus, agentAuditLog, artifactReview, blob, costReconciliation, ledger, mediaDerivative,
  nodeTask, run, uploadSession,
} from '../src/index.ts';
import type { Db, RepositoryScope, RunSubmission, RunTokenStore } from '../src/index.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const scope = { tenantId: LOCAL_TENANT_ID, region: 'cn' } as const;
const other = { tenantId: '01J00000000000000000000002', region: 'global' } as const;
const engineRef = { engineId: 'logical.video.default' };
const idem = (value: string) => createHash('sha256').update(value).digest('hex');

describe('PostgreSQL 16 与 Redis 7 仓储集成', { skip: !databaseUrl && !redisUrl }, () => {
  const databaseName = 'm1_test_' + randomUUID().replaceAll('-', '');
  let admin: ReturnType<typeof createDbPool> | undefined;
  let pool: ReturnType<typeof createDbPool>;
  let redis: Redis | undefined;
  let db: Db;
  let tokens: RunTokenStore;
  let created = false;

  before(async () => {
    assert.ok(databaseUrl && redisUrl, '需要同时配置 TEST_DATABASE_URL 与 TEST_REDIS_URL');
    admin = createDbPool(databaseUrl);
    await admin.query(`create database "${databaseName}"`);
    created = true;
    const connection = new URL(databaseUrl);
    connection.pathname = '/' + databaseName;
    pool = createDbPool(connection.href);
    redis = new Redis(redisUrl, { connectTimeout: 5_000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    const adapter = createRedisRunTokenStore(redis);
    // 每次测试运行独立命名空间，允许复用本地 Redis。
    tokens = {
      setIfAbsent: (key, value, ttl) => adapter.setIfAbsent(`${databaseName}:${key}`, value, ttl),
      get: (key) => adapter.get(`${databaseName}:${key}`),
      delete: (key) => adapter.delete?.(`${databaseName}:${key}`) ?? Promise.resolve(),
    };
    assert.equal(await redis.ping(), 'PONG');
    await Promise.all([bootstrapSchema(pool), bootstrapSchema(pool), bootstrapSchema(pool)]);
    db = createDb(pool);
    const plan = new PlanRepository(db, scope);
    const tenants = await Promise.all([plan.upsertLocalTenant(), plan.upsertLocalTenant(), plan.upsertLocalTenant()]);
    assert.ok(tenants.every(({ tenantId }) => tenantId === LOCAL_TENANT_ID));
    await new PlanRepository(db, other).createTenant('另一单元');
  });

  after(async () => {
    redis?.disconnect();
    await pool?.end();
    if (admin) {
      try {
        if (created) await admin.query(`drop database "${databaseName}"`);
      } finally {
        await admin.end();
      }
    }
  });

  async function fixture(context: RepositoryScope, suffix: string) {
    const plan = new PlanRepository(db, context);
    const stage = new StageRepository(db, context);
    const execution = new ExecutionRepository(db, context, tokens);
    const billing = new LedgerRepository(db, context);
    const production = await plan.createProduction('本地试演');
    const episode = await plan.createEpisode({ productionId: production.id, title: '第一集', position: 0 });
    const [shot] = await plan.createShots(episode.id, [{
      title: '起景', durationMs: 4_001, position: 0, shotSize: 'wide', shotAngle: 'eye_level',
    }]);
    assert.ok(shot);
    const canvas = await stage.createCanvas({ productionId: production.id, title: '现场' });
    await stage.saveNodesAndBindings(canvas.id, [{
      id: 'input', kind: 'prose', intent: 'import', title: '文本',
    }, {
      id: 'render', sourceShotId: shot.id, slotRole: 'motion', kind: 'visual', intent: 'produce', title: '镜头', engineRef,
    }], [{ sourceNodeId: 'input', targetNodeId: 'render', inputSlot: 'prompt', position: 0 }]);
    const request: RunSubmission = {
      canvasId: canvas.id, scopeNodeIds: ['render'], clientToken: `test-client-${suffix}`,
      tasks: [{ nodeId: 'render', idemKey: idem(`render-${suffix}`) }],
    };
    return { plan, stage, execution, billing, production, episode, shot, canvas, request };
  }

  test('并发引导得到三十六张业务表，并启用指针外键、追加流水/审计触发器与全阶段仓储', async () => {
    const result = await pool.query<{ tablename: string }>("select tablename from pg_tables where schemaname = 'public' order by tablename");
    assert.deepEqual(result.rows.map(({ tablename }) => tablename), [
      'agent_audit_log', 'agent_batch_item', 'agent_proposal',
      'app_user', 'artifact', 'artifact_review', 'blob', 'canvas', 'canvas_group', 'character', 'character_variant',
      'cost_reconciliation', 'episode', 'ledger', 'look', 'media_derivative',
      'membership', 'node', 'node_binding', 'node_state', 'node_task', 'place', 'production', 'production_blob', 'prop', 'run',
      'script_analysis', 'script_candidate', 'script_review_decision', 'script_revision',
      'shot', 'shot_cast', 'shot_cast_item', 'tenant', 'upload_session', 'user_session',
    ]);
    assert.equal(Math.floor(Number((await pool.query('show server_version_num')).rows[0].server_version_num) / 10_000), 16);
    assert.match(await redis!.info('server'), /redis_version:7\./);
    await assert.rejects(pool.query('truncate ledger'), { code: '55000' });
    await assert.rejects(pool.query('update ledger set points = 0'), { code: '55000' });
    await assert.rejects(pool.query('delete from ledger'), { code: '55000' });

    const plan = new PlanRepository(db, scope);
    const assets = new AssetRepository(db, scope);
    const prod = await plan.createProduction('M2 角色圣经');
    const ep = await plan.createEpisode({ productionId: prod.id, title: '竖屏第1集', position: 0, aspectRatio: '9:16' });
    assert.equal(ep.aspectRatio, '9:16');
    const imported = await assets.createImportedArtifact({
      digest: idem('ref-portrait'), storageKey: `${idem('ref-portrait').slice(0, 2)}/${idem('ref-portrait')}`,
      mediaKind: 'image', mediaType: 'image/png',
    });
    const char = await assets.createCharacter(prod.id, { name: '林砚', description: '银色细框眼镜' });
    const variant = await assets.createCharacterVariant(char.id, {
      name: '深灰风衣', description: '长款风衣配黑高领', referenceArtifactIds: [imported.id],
    });
    const lk = await assets.createLook(prod.id, { name: '冷灰胶片', description: '写实摄影', palette: '冷灰', lighting: '侧逆光' });
    const pl = await assets.createPlace(prod.id, { name: '站台', description: '雨夜积水', referenceArtifactIds: [] });
    const pr = await assets.createProp(prod.id, { name: '信封', description: '牛皮纸', referenceArtifactIds: [] });
    assert.equal((await assets.listCharacters(prod.id)).length, 1);
    assert.deepEqual((await assets.listVariantsByIds([variant.id]))[0]?.referenceArtifactIds, [imported.id]);
    assert.equal((await assets.listLooks(prod.id))[0]?.id, lk.id);
    assert.equal((await assets.listPlaces(prod.id))[0]?.id, pl.id);
    assert.equal((await assets.listProps(prod.id))[0]?.id, pr.id);
    assert.equal((await new AssetRepository(db, other).listCharacters(prod.id)).length, 0);

    const project = await fixture(scope, 'invariants');
    assert.match(project.production.id, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    assert.equal((await project.plan.listShots(project.episode.id))[0]?.durationMs, 4_001);
    await assert.rejects(pool.query('update shot set primary_artifact_id = $1 where id = $2', ['missing', project.shot.id]),
      { code: '23503', constraint: 'shot_primary_artifact_fk' });
  });

  test('图保存拒绝非法组合和成环，锁定期间禁止参数覆盖，租户和区域都参与隔离', async () => {
    const project = await fixture(scope, 'graph');
    const { canvas, stage } = project;
    const wrongRegion = { ...scope, region: 'global' } as const;
    assert.equal(await new StageRepository(db, wrongRegion).getCanvas(canvas.id), undefined);
    assert.equal(await new PlanRepository(db, { tenantId: other.tenantId, region: scope.region }).getProduction(project.production.id), undefined);
    await assert.rejects(stage.saveNodesAndBindings(canvas.id, [{
      id: 'invalid', kind: 'frame', intent: 'produce', title: '非法',
    }], []), /非法/);
    await assert.rejects(stage.saveNodesAndBindings(canvas.id, [{
      id: 'rolled-back', kind: 'prose', intent: 'import', title: '事务回滚',
    }], [{ sourceNodeId: 'render', targetNodeId: 'input', inputSlot: 'prompt', position: 0 }]), /形成环/);
    assert.deepEqual((await stage.getCanvas(canvas.id))?.nodes.map(({ id }) => id).sort(), ['input', 'render']);
    const edited = await stage.updateNodeParams(canvas.id, 'render', { params: { durationSeconds: 4 } });
    assert.equal(edited.state.rev, 1);
    assert.equal(edited.state.dirty, true);
    await stage.updateNodeParams(canvas.id, 'render', { pinned: true });
    await assert.rejects(stage.updateNodeParams(canvas.id, 'render', { params: {}, pinned: false }), /已锁定/);
    await assert.rejects(project.execution.createRun(project.request), /已锁定/);
  });

  test('并发和连续重投命中三层幂等，任务、执行和冻结各一行', async () => {
    const { execution, request, billing } = await fixture(scope, 'idempotency');
    const reserve = { idemKey: idem('reserve-free'), computePoints: 0, currency: 'CNY', costMicros: 0n } as const;
    const submission = { ...request, tasks: [{ ...request.tasks[0]!, reserve }] };
    const [first, second, third] = await Promise.all(Array.from({ length: 3 }, () => execution.createRun(submission)));
    assert.ok(first && second && third && first.tasks[0]);
    assert.deepEqual(second, first);
    assert.deepEqual(third, first);
    assert.deepEqual(await execution.createRun({ ...submission, clientToken: 'new-client-token' }), first);
    await assert.rejects(execution.createRun({
      ...submission, clientToken: 'conflicting-client',
      tasks: [{ ...submission.tasks[0]!, reserve: { ...reserve, computePoints: -1 } }],
    }), /账本幂等键/);
    const taskId = first.tasks[0].id;
    const record = { ...reserve, kind: 'reserve', taskId } as const;
    const [a, b, c] = await Promise.all(Array.from({ length: 3 }, () => billing.recordLedgerEntry(record)));
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
    assert.deepEqual(await billing.recordLedgerEntry(record), a);
    const token = `${databaseName}:run:${idem(JSON.stringify(['cn', LOCAL_TENANT_ID, request.clientToken]))}`;
    assert.ok(await redis!.ttl(token) > 0);
    await assert.rejects(execution.createRun({ ...submission, tasks: [{ ...submission.tasks[0]!, idemKey: idem('new-task') }] }), /幂等令牌/);
    assert.equal((await db.select().from(nodeTask).where(eq(nodeTask.idemKey, submission.tasks[0]!.idemKey))).length, 1);
    assert.equal((await db.select().from(run).where(eq(run.canvasId, request.canvasId))).length, 1);
    assert.equal((await db.select().from(ledger).where(eq(ledger.idemKey, reserve.idemKey))).length, 1);
    await assert.rejects(billing.recordLedgerEntry({ ...record, computePoints: -0.5 }), RangeError);
  });

  test('余额不足回滚任务与执行，结算和退款使用同一冻结流水', async () => {
    const { execution, request, billing } = await fixture(scope, 'billing');
    const money = { currency: 'CNY', costMicros: 0n } as const;
    const submission = { ...request, tasks: [{
      ...request.tasks[0]!, reserve: { ...money, idemKey: idem('freeze'), computePoints: -8 },
    }] };
    await assert.rejects(execution.createRun(submission), /积分不足/);
    assert.equal((await db.select().from(run).where(eq(run.canvasId, request.canvasId))).length, 0);
    await billing.recordLedgerEntry({ ...money, kind: 'grant', idemKey: idem('grant'), computePoints: 10 });
    const { tasks: [task] } = await execution.createRun(submission);
    assert.ok(task);
    const settlement = {
      ...money, kind: 'settle', idemKey: idem('settle'), taskId: task.id, computePoints: 0, settledPoints: 5, costMicros: 900n,
    } as const;
    await assert.rejects(billing.recordLedgerEntry(settlement), /成功后才能结算/);
    await execution.updateTaskStatus(task.id, { status: 'succeeded', progress: 100 });
    await billing.recordLedgerEntry(settlement);
    await assert.rejects(billing.recordLedgerEntry({
      ...money, kind: 'refund', idemKey: idem('refund'), taskId: task.id, computePoints: 8,
    }), /未使用部分/);
    await billing.recordLedgerEntry({ ...money, kind: 'refund', idemKey: idem('refund'), taskId: task.id, computePoints: 3 });
    const entries = await db.select().from(ledger).where(eq(ledger.tenantId, scope.tenantId));
    assert.equal(entries.reduce((total, { computePoints }) => total + computePoints, 0), 5);
  });

  test('产物重投不重复加引用，相同摘要和幂等键在不同租户各自独立', async () => {
    const a = await fixture(scope, 'artifact');
    const b = await fixture(other, 'artifact');
    const [first, second] = await Promise.all([a.execution.createRun(a.request), b.execution.createRun(b.request)]);
    const taskA = first.tasks[0];
    const taskB = second.tasks[0];
    assert.ok(taskA && taskB);
    const blobDigest = idem('same-file');
    const output = { blobDigest, mediaKind: 'video', mediaType: 'video/mp4', storageKey: 'object/a', rev: 0, upstreamRevs: { input: 0 } } as const;
    await a.execution.updateTaskStatus(taskA.id, { status: 'running', progress: 25, vendorJobId: 'vendor:sample:1' });
    const [assetA, replay, assetB] = await Promise.all([
      a.execution.persistTaskOutput(taskA.id, output), a.execution.persistTaskOutput(taskA.id, output),
      b.execution.persistTaskOutput(taskB.id, { ...output, storageKey: 'object/b' }),
    ]);
    assert.equal(assetA.id, replay.id);
    assert.notEqual(assetA.id, assetB.id);
    const sameDigest = await db.select().from(blob).where(eq(blob.digest, blobDigest));
    assert.deepEqual(sameDigest.map(({ storageKey, refCount }) => [storageKey, refCount]).sort(), [['object/a', 1], ['object/b', 1]]);
    const node = (await a.stage.getCanvas(a.canvas.id))?.nodes.find(({ id }) => id === 'render');
    assert.deepEqual(node?.state.consumed, { rev: 1, upstreamRevs: { input: 0 } });
    assert.equal(node?.state.dirty, false);
    assert.equal(node?.state.primaryArtifactId, assetA.id);
    assert.equal((await a.execution.getTask(taskA.id))?.vendorJobId, 'vendor:sample:1');
    assert.equal((await db.select().from(run).where(and(eq(run.id, first.run.id), eq(run.status, 'succeeded')))).length, 1);
    await assert.rejects(a.plan.setShotPrimaryArtifact(a.shot.id, 'render', assetB.id), /不存在/);
    assert.equal((await a.plan.setShotPrimaryArtifact(a.shot.id, 'render', assetA.id)).primaryArtifactId, assetA.id);
    await a.stage.updateNodeParams(a.canvas.id, 'input', { params: { prompt: '修改' } });
    assert.equal((await a.stage.getCanvas(a.canvas.id))?.nodes.find(({ id }) => id === 'render')?.state.dirty, true);

    const newTask = await a.execution.createRun({
      ...a.request, clientToken: 'rerender-client', tasks: [{ nodeId: 'render', idemKey: idem('rerender') }],
    });
    await a.execution.persistTaskOutput(newTask.tasks[0]!.id, { ...output, rev: 1, upstreamRevs: { input: 1 } });
    assert.equal((await db.select().from(blob).where(and(eq(blob.digest, blobDigest), eq(blob.tenantId, scope.tenantId))))[0]?.refCount, 2);
  });

  test('M3 账号会话隔离、取消排队任务幂等退款、余额流水脱敏与 shot_cast 持久化', async () => {
    const authCn = new AuthRepository(db, 'cn');
    const authGlobal = new AuthRepository(db, 'global');
    const reg = await authCn.registerUser({
      email: 'Director@Example.COM',
      password: 'Password123!',
      displayName: '林导演',
      bonusPoints: 500,
    });
    const { rawToken } = await authCn.createSession({ userId: reg.user.id, tenantId: reg.tenant.tenantId });
    const principal = await authCn.resolveSession(rawToken);
    assert.equal(principal?.email, 'director@example.com');
    assert.equal(principal?.role, 'owner');
    assert.equal(await authGlobal.resolveSession(rawToken), null);
    assert.equal(await authCn.authenticate('director@example.com', 'WrongPass'), null);
    assert.equal(await authCn.authenticate('missing@example.com', 'Password123!'), null);

    const userScope: RepositoryScope = { tenantId: reg.tenant.tenantId, region: 'cn' };
    const billing = new LedgerRepository(db, userScope);
    assert.deepEqual(await billing.getBalanceSummary(), { currency: 'CNY', balance: 500, frozen: 0 });
    const publicLedger = await billing.listPublicEntries();
    assert.equal(publicLedger.length, 1);
    assert.equal('costMicros' in (publicLedger[0] as Record<string, unknown>), false);

    const env = await fixture(userScope, 'cancel-test');
    const created = await env.execution.createRun({
      ...env.request,
      tasks: [{
        nodeId: 'render',
        idemKey: idem('cancel-render'),
        reserve: { idemKey: idem('cancel-reserve'), currency: 'CNY', computePoints: -60, costMicros: 600_000n },
      }],
    });
    assert.deepEqual(await billing.getBalanceSummary(), { currency: 'CNY', balance: 440, frozen: 60 });
    const canceled = await env.execution.cancelQueuedTasks(created.run.id, (taskId) => idem(`refund:${taskId}`));
    assert.equal(canceled?.run.status, 'cancelled');
    assert.equal(canceled?.canceledTasks.length, 1);
    assert.deepEqual(await billing.getBalanceSummary(), { currency: 'CNY', balance: 500, frozen: 0 });
    const canceledAgain = await env.execution.cancelQueuedTasks(created.run.id, (taskId) => idem(`refund:${taskId}`));
    assert.equal(canceledAgain?.run.status, 'cancelled');
    assert.equal(canceledAgain?.canceledTasks.length, 0);
    assert.equal(canceledAgain?.changed, false);
    assert.equal(canceledAgain?.run.updatedAt.getTime(), canceled?.run.updatedAt.getTime());
    assert.equal(summarizeRunStatus(['succeeded', 'canceled']), 'cancelled');
    assert.equal(summarizeRunStatus(['succeeded', 'skipped']), 'partially_failed');

    const assets = new AssetRepository(db, userScope);
    const charRow = await assets.createCharacter(env.production.id, { name: '林晚', description: '红围巾' });
    const variant = await assets.createCharacterVariant(charRow.id, { name: '冬装', description: '大衣', referenceArtifactIds: [] });
    await assets.saveShotCast(env.shot.id, {
      variantIds: [variant.id], lookId: null, placeId: null, propIds: [], presetId: 'cinematic_close', promptDigest: idem('p'),
    });
    assert.deepEqual(await assets.findShotIdsUsingCharacter(charRow.id), [env.shot.id]);
    const loadedCast = await assets.getShotCast(env.shot.id);
    assert.deepEqual(loadedCast?.variantIds, [variant.id]);
    assert.equal(loadedCast?.presetId, 'cinematic_close');
  });

  test('F03 账本防互斥与 0 点任务防重复退款，创建失败回滚不污染 clientToken', async () => {
    const a = await fixture(scope, 'f03-ledger');
    // 1) 0 点免费任务成功并结算后，禁止用不同 idemKey 追加 refund(0) 或二次 settle(0)
    const freeRun = await a.execution.createRun({
      ...a.request,
      clientToken: 'f03-free-client',
      tasks: [{
        nodeId: 'render',
        idemKey: idem('f03-free-task'),
        reserve: { idemKey: idem('f03-free-reserve'), currency: 'CNY', computePoints: 0, costMicros: 0n },
      }],
    });
    const freeTaskId = freeRun.tasks[0]!.id;
    await a.execution.persistTaskOutput(freeTaskId, {
      blobDigest: idem('f03-free-blob'), storageKey: '00/' + idem('f03-free-blob'),
      mediaKind: 'image', mediaType: 'image/png', rev: 0, upstreamRevs: { input: 0 },
    });
    await a.billing.recordLedgerEntry({
      kind: 'settle', taskId: freeTaskId, idemKey: idem('f03-free-settle-1'),
      currency: 'CNY', computePoints: 0, settledPoints: 0, costMicros: 0n,
    });
    await assert.rejects(a.billing.recordLedgerEntry({
      kind: 'refund', taskId: freeTaskId, idemKey: idem('f03-free-refund-extra'),
      currency: 'CNY', computePoints: 0, costMicros: 0n,
    }), /全额结算/);
    await assert.rejects(a.billing.recordLedgerEntry({
      kind: 'settle', taskId: freeTaskId, idemKey: idem('f03-free-settle-extra'),
      currency: 'CNY', computePoints: 0, settledPoints: 0, costMicros: 0n,
    }), /已结算/);

    // 2) 付费任务失败退款后，禁止用不同 idemKey 二次退款或迟到结算
    const paidEnv = await fixture(scope, 'f03-paid');
    await paidEnv.billing.recordLedgerEntry({
      kind: 'grant', idemKey: idem('f03-grant'), currency: 'CNY', computePoints: 100, costMicros: 0n,
    });
    const paidRun = await paidEnv.execution.createRun({
      ...paidEnv.request,
      clientToken: 'f03-paid-client',
      tasks: [{
        nodeId: 'render',
        idemKey: idem('f03-paid-task'),
        reserve: { idemKey: idem('f03-paid-reserve'), currency: 'CNY', computePoints: -30, costMicros: 300_000n },
      }],
    });
    const paidTaskId = paidRun.tasks[0]!.id;
    await paidEnv.execution.updateTaskStatus(paidTaskId, { status: 'failed' });
    await paidEnv.billing.recordLedgerEntry({
      kind: 'refund', taskId: paidTaskId, idemKey: idem('f03-paid-refund-1'),
      currency: 'CNY', computePoints: 30, costMicros: 0n,
    });
    await assert.rejects(paidEnv.billing.recordLedgerEntry({
      kind: 'refund', taskId: paidTaskId, idemKey: idem('f03-paid-refund-2'),
      currency: 'CNY', computePoints: 30, costMicros: 0n,
    }), /禁止重复退款/);
    await assert.rejects(paidEnv.billing.recordLedgerEntry({
      kind: 'settle', taskId: paidTaskId, idemKey: idem('f03-paid-late-settle'),
      currency: 'CNY', computePoints: 0, settledPoints: 30, costMicros: 300_000n,
    }), /任务成功后才能结算/);

    // 3) 余额不足回滚时自动清理 Redis tokenKey，允许同一 clientToken 修正预算后成功提交
    const rollbackEnv = await fixture(scope, 'f03-rollback');
    const sharedToken = 'f03-reusable-token';
    await assert.rejects(rollbackEnv.execution.createRun({
      ...rollbackEnv.request,
      clientToken: sharedToken,
      tasks: [{
        nodeId: 'render',
        idemKey: idem('f03-overbudget'),
        reserve: { idemKey: idem('f03-overbudget-reserve'), currency: 'CNY', computePoints: -999_999, costMicros: 0n },
      }],
    }), /积分不足/);
    const recovered = await rollbackEnv.execution.createRun({
      ...rollbackEnv.request,
      clientToken: sharedToken,
      tasks: [{
        nodeId: 'render',
        idemKey: idem('f03-withinbudget'),
        reserve: { idemKey: idem('f03-withinbudget-reserve'), currency: 'CNY', computePoints: -10, costMicros: 100_000n },
      }],
    });
    assert.equal(recovered.tasks.length, 1);
  });

  test('阶段二 4 表仓储：跨租户隔离、循环外键、幂等升 rev、失败不覆盖与公开裁剪 costMicros', async () => {
    const intake = new IntakeRepository(db, scope);
    const otherIntake = new IntakeRepository(db, other);

    const { candidate, revision: rev1 } = await intake.createCandidate({
      title: '暴雨夜渡口急件',
      content: '第一行内容\r\n第二行内容，供精确偏移验证。',
      targetDurationMs: 60_000,
      aspectRatio: '16:9',
    });
    assert.equal(candidate.rev, 1);
    assert.equal(rev1.content, '第一行内容\n第二行内容，供精确偏移验证。');
    assert.equal(await otherIntake.getCandidate(candidate.id), undefined);

    // 相同内容与参数不升版（幂等）
    const unchanged = await intake.addRevision(candidate.id, {
      content: '第一行内容\n第二行内容，供精确偏移验证。',
      targetDurationMs: 60_000,
      aspectRatio: '16:9',
    });
    assert.equal(unchanged.created, false);
    assert.equal(unchanged.candidate.rev, 1);

    // 延迟循环外键 script_candidate_active_analysis_fk 拦截伪造分析 ID
    await assert.rejects(
      pool.query('update script_candidate set active_analysis_id = $1 where id = $2', ['nonexistent', candidate.id]),
      { code: '23503', constraint: 'script_candidate_active_analysis_fk' },
    );

    const validResult = {
      structure: [{
        key: 'opening' as const,
        summary: '测试开篇',
        evidenceStatus: 'supported' as const,
        missingReason: null,
        citations: [{ sourceRev: 1, quote: '第一行内容', startOffset: 0, endOffset: 5, ambiguous: false }],
        downgradedFrom: null,
        invalidCitationDetected: false,
      }],
      characters: [],
      places: [],
      rubric: [{
        dimension: 'opening_conflict' as const,
        rating: 'clear' as const,
        rationale: '明确',
        constraints: [],
        uncertainties: [],
        citations: [{ sourceRev: 1, quote: '第二行内容', startOffset: 6, endOffset: 11, ambiguous: false }],
        downgradedFrom: null,
        invalidCitationDetected: false,
      }],
    };

    const okRec = await intake.recordAnalysis({
      candidateId: candidate.id,
      sourceRev: 1,
      status: 'succeeded',
      engineId: 'cn.zhipu.glm-5-3-flash',
      templateVersion: 'intake_analysis.v1',
      latencyMs: 210,
      promptTokens: 120,
      completionTokens: 80,
      totalTokens: 200,
      currency: 'CNY',
      points: 0,
      costMicros: 50_000n,
      validationSummary: {
        schemaValid: true, totalCitations: 2, validCitations: 2, rejectedCitations: 0, downgradedClaims: 0, rejectedDetails: [],
      },
      result: validResult,
      errorSummary: null,
    });
    assert.equal(okRec.candidate.activeAnalysisId, okRec.analysis.id);
    assert.equal(okRec.candidate.status, 'analyzed');
    assert.equal('costMicros' in okRec.analysis, false);

    // 后续失败分析必须落盘留痕，且绝不覆盖 activeAnalysisId
    const failedRec = await intake.recordAnalysis({
      candidateId: candidate.id,
      sourceRev: 1,
      status: 'rejected_schema',
      engineId: 'cn.zhipu.glm-5-3-flash',
      templateVersion: 'intake_analysis.v1',
      latencyMs: 90,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      currency: 'CNY',
      points: 0,
      costMicros: 10_000n,
      validationSummary: {
        schemaValid: false, totalCitations: 0, validCitations: 0, rejectedCitations: 0, downgradedClaims: 0, rejectedDetails: [],
      },
      result: null,
      errorSummary: '结构校验失败',
    });
    assert.equal(failedRec.candidate.activeAnalysisId, okRec.analysis.id);
    const analyses = await intake.listPublicAnalyses(candidate.id);
    assert.equal(analyses.length, 2);
    assert.doesNotMatch(JSON.stringify(analyses), /costMicros|cost_micros/);
    assert.equal((await otherIntake.listPublicAnalyses(candidate.id)).length, 0);

    // 人工复核提交与更新同一目标项（软删旧决策、活跃表保持唯一）
    await intake.submitDecision({
      candidateId: candidate.id,
      targetKind: 'structure_item',
      targetKey: 'opening',
      decision: 'accept',
      sourceAnalysisId: okRec.analysis.id,
      sourceRev: 1,
      originalSnapshot: { summary: '测试开篇' },
      overridePayload: null,
      reason: '初审通过',
      decidedBy: null,
    });
    const editedDec = await intake.submitDecision({
      candidateId: candidate.id,
      targetKind: 'structure_item',
      targetKey: 'opening',
      decision: 'edit',
      sourceAnalysisId: okRec.analysis.id,
      sourceRev: 1,
      originalSnapshot: { summary: '测试开篇' },
      overridePayload: { summary: '人工精修开篇' },
      reason: '补充节奏说明',
      decidedBy: null,
    });
    const activeDecs = await intake.listActiveDecisions(candidate.id);
    assert.equal(activeDecs.length, 1);
    assert.equal(activeDecs[0]?.id, editedDec.id);

    // 文本修改后升 rev=2，且对 rev=2 成功后重跑 rev=1 不得把 activeAnalysisId 回退为旧版本
    const bumped = await intake.addRevision(candidate.id, { content: '全新第二版剧本内容，用于触发 dirty 标记。' });
    assert.equal(bumped.created, true);
    assert.equal(bumped.candidate.rev, 2);
    const rev2Ok = await intake.recordAnalysis({
      candidateId: candidate.id,
      sourceRev: 2,
      status: 'succeeded',
      engineId: 'cn.zhipu.glm-5-3-flash',
      templateVersion: 'intake_analysis.v1',
      latencyMs: 180,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      currency: 'CNY',
      points: 0,
      costMicros: 0n,
      validationSummary: {
        schemaValid: true, totalCitations: 1, validCitations: 1, rejectedCitations: 0, downgradedClaims: 0, rejectedDetails: [],
      },
      result: { ...validResult, structure: [{ ...validResult.structure[0]!, citations: [{ sourceRev: 2, quote: '全新第二版', startOffset: 0, endOffset: 5, ambiguous: false }] }] },
      errorSummary: null,
    });
    assert.equal(rev2Ok.candidate.activeAnalysisId, rev2Ok.analysis.id);
    const olderRevRec = await intake.recordAnalysis({
      candidateId: candidate.id,
      sourceRev: 1,
      status: 'succeeded',
      engineId: 'cn.zhipu.glm-5-3-flash',
      templateVersion: 'intake_analysis.v1',
      latencyMs: 120,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      currency: 'CNY',
      points: 0,
      costMicros: 0n,
      validationSummary: {
        schemaValid: true, totalCitations: 1, validCitations: 1, rejectedCitations: 0, downgradedClaims: 0, rejectedDetails: [],
      },
      result: validResult,
      errorSummary: null,
    });
    assert.equal(olderRevRec.candidate.activeAnalysisId, rev2Ok.analysis.id);
    const prod = await new PlanRepository(db, scope).createProduction('立项作品');
    const promoted = await intake.markRevisionPromoted(candidate.id, 2, prod.id, {
      sourceRev: 2,
      sourceAnalysisId: okRec.analysis.id,
      targetDurationSeconds: 60,
      rawShotCount: 15,
      rawDurationsSeconds: Array.from({ length: 15 }, () => 4),
      normalizedDurationsSeconds: Array.from({ length: 15 }, () => 4),
      importedCharacterCount: 0,
      importedPlaceCount: 0,
      promotedAt: new Date().toISOString(),
    });
    assert.equal(promoted.promotedProductionId, prod.id);
    assert.equal((await intake.getCandidate(candidate.id))?.status, 'promoted');
  });

  test('阶段三画布命令仓储：canvas.rev 乐观锁、自主节点、分组、删除恢复保留产物与跨租户隔离', async () => {
    const env = await fixture(scope, 'stage3-commands');
    const initial = await env.stage.getCanvas(env.canvas.id);
    assert.ok(initial);
    const rev0 = Number(initial.canvas.rev);

    // 1) dryRun 预览零写入且不推进 canvas.rev
    const previewRes = await env.stage.applyCanvasCommands(env.canvas.id, {
      expectedCanvasRev: rev0,
      dryRun: true,
      commands: [
        { type: 'create_node', nodeId: 'auto-1', kind: 'prose', intent: 'import', title: '自主节点', text: '备注', sourceShotId: env.shot.id, posX: 120, posY: 220 },
      ],
    });
    assert.equal(previewRes.dryRun, true);
    assert.equal(previewRes.canvasRev, rev0);
    assert.deepEqual(previewRes.preview.createdNodeIds, ['auto-1']);
    assert.equal((await env.stage.getCanvas(env.canvas.id))?.nodes.some((n) => n.id === 'auto-1'), false);

    // 2) 真实提交：建自主节点 + 建分组 + 连线
    const applyRes = await env.stage.applyCanvasCommands(env.canvas.id, {
      expectedCanvasRev: rev0,
      commands: [
        { type: 'create_node', nodeId: 'auto-1', kind: 'prose', intent: 'import', title: '自主镜头备注', text: '测试', sourceShotId: env.shot.id, posX: 120, posY: 220 },
        { type: 'create_group', groupId: 'grp-a', title: '测试分组', color: 'indigo', posX: 80, posY: 180, width: 300, height: 200, nodeIds: ['auto-1'] },
      ],
    });
    assert.equal(applyRes.canvasRev, rev0 + 1);

    // 3) 乐观锁冲突：传入旧 rev0 必须抛出 CanvasRevConflictError 并附 serverRev
    await assert.rejects(
      env.stage.applyCanvasCommands(env.canvas.id, {
        expectedCanvasRev: rev0,
        commands: [{ type: 'move_nodes', moves: [{ nodeId: 'auto-1', posX: 200, posY: 300 }] }],
      }),
      (err: unknown) => err instanceof CanvasRevConflictError && err.serverRev === rev0 + 1,
    );

    // 4) 删除自主节点后通过 restore_nodes 恢复并保持原有 node_state.rev 不重置
    const delRes = await env.stage.applyCanvasCommands(env.canvas.id, {
      expectedCanvasRev: rev0 + 1,
      commands: [{ type: 'delete_nodes', nodeIds: ['auto-1'] }],
    });
    assert.equal((await env.stage.getCanvas(env.canvas.id))?.nodes.some((n) => n.id === 'auto-1'), false);
    const restoreRes = await env.stage.applyCanvasCommands(env.canvas.id, {
      expectedCanvasRev: delRes.canvasRev,
      commands: [{ type: 'restore_nodes', nodes: [{ nodeId: 'auto-1', posX: 180, posY: 260, groupId: 'grp-a' }] }],
    });
    const afterRestore = await env.stage.getCanvas(env.canvas.id);
    const restoredNode = afterRestore?.nodes.find((n) => n.id === 'auto-1');
    assert.ok(restoredNode);
    assert.equal(restoredNode.posX, 180);
    assert.equal(restoredNode.groupId, 'grp-a');
    assert.equal(afterRestore?.groups[0]?.id, 'grp-a');

    // 5) 跨租户调用返回不存在（G08），且不同租户可使用相同 groupId（复合主键隔离 P0-1）
    await assert.rejects(
      new StageRepository(db, other).applyCanvasCommands(env.canvas.id, {
        expectedCanvasRev: restoreRes.canvasRev,
        commands: [{ type: 'delete_group', groupId: 'grp-a' }],
      }),
      /不存在/,
    );
    const otherEnv = await fixture(other, 'stage3-other-tenant-group');
    const otherInitial = await otherEnv.stage.getCanvas(otherEnv.canvas.id);
    const otherGrp = await otherEnv.stage.applyCanvasCommands(otherEnv.canvas.id, {
      expectedCanvasRev: Number(otherInitial!.canvas.rev),
      commands: [{ type: 'create_group', groupId: 'grp-a', title: '租户二同名分组', color: 'sage', posX: 0, posY: 0, width: 200, height: 150, nodeIds: [] }],
    });
    assert.equal(otherGrp.canvasRev, Number(otherInitial!.canvas.rev) + 1);

    // 6) 软删分组或自主节点后复用同 ID 必须在模拟期返回 409 而非撞主键 500（P0-1 / P1-3）
    const delGrpAndNode = await env.stage.applyCanvasCommands(env.canvas.id, {
      expectedCanvasRev: restoreRes.canvasRev,
      commands: [
        { type: 'delete_group', groupId: 'grp-a' },
        { type: 'delete_nodes', nodeIds: ['auto-1'] },
      ],
    });
    await assert.rejects(
      env.stage.applyCanvasCommands(env.canvas.id, {
        expectedCanvasRev: delGrpAndNode.canvasRev,
        dryRun: true,
        commands: [{ type: 'create_group', groupId: 'grp-a', title: '复用旧组', color: 'slate', posX: 0, posY: 0, width: 100, height: 100, nodeIds: [] }],
      }),
      (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'group_already_exists',
    );
    await assert.rejects(
      env.stage.applyCanvasCommands(env.canvas.id, {
        expectedCanvasRev: delGrpAndNode.canvasRev,
        dryRun: true,
        commands: [{ type: 'create_node', nodeId: 'auto-1', kind: 'prose', intent: 'import', title: '复用旧节点', text: '', posX: 0, posY: 0 }],
      }),
      (err: unknown) => err instanceof GraphCommandValidationError && err.code === 'node_already_exists',
    );

    // 7) 同批次组合命令差量落库：restore + update、delete_binding + create_binding、create + delete + restore（P0-2）
    const comboRes = await env.stage.applyCanvasCommands(env.canvas.id, {
      expectedCanvasRev: delGrpAndNode.canvasRev,
      commands: [
        { type: 'restore_nodes', nodes: [{ nodeId: 'auto-1', posX: 60, posY: 70 }] },
        { type: 'update_node', nodeId: 'auto-1', title: '恢复后即改标题', text: '恢复后新正文' },
        { type: 'create_node', nodeId: 'ephemeral-1', kind: 'prose', intent: 'import', title: '瞬态节点', text: 'ok', posX: 10, posY: 10 },
        { type: 'delete_nodes', nodeIds: ['ephemeral-1'] },
        { type: 'restore_nodes', nodes: [{ nodeId: 'ephemeral-1', posX: 33, posY: 44 }] },
        { type: 'create_binding', binding: { sourceNodeId: 'auto-1', targetNodeId: 'ephemeral-1', inputSlot: 'context', position: 0 } },
        { type: 'delete_binding', sourceNodeId: 'auto-1', targetNodeId: 'ephemeral-1', inputSlot: 'context' },
        { type: 'create_binding', binding: { sourceNodeId: 'auto-1', targetNodeId: 'ephemeral-1', inputSlot: 'context', position: 1 } },
      ],
    });
    const afterCombo = await env.stage.getCanvas(env.canvas.id);
    const updatedRestored = afterCombo?.nodes.find((n) => n.id === 'auto-1');
    assert.equal(updatedRestored?.title, '恢复后即改标题');
    assert.equal(updatedRestored?.text, '恢复后新正文');
    assert.equal(updatedRestored?.state.rev, 1);
    assert.equal(afterCombo?.nodes.find((n) => n.id === 'ephemeral-1')?.posX, 33);
    assert.ok(afterCombo?.bindings.some((b) => b.sourceNodeId === 'auto-1' && b.targetNodeId === 'ephemeral-1' && b.position === 1));

    // 同批删再重建已有绑定（改 position 与同 position）零 23505
    await env.stage.applyCanvasCommands(env.canvas.id, {
      expectedCanvasRev: comboRes.canvasRev,
      commands: [
        { type: 'delete_binding', sourceNodeId: 'auto-1', targetNodeId: 'ephemeral-1', inputSlot: 'context' },
        { type: 'create_binding', binding: { sourceNodeId: 'auto-1', targetNodeId: 'ephemeral-1', inputSlot: 'context', position: 2 } },
      ],
    });
    const afterRebind = await env.stage.getCanvas(env.canvas.id);
    assert.ok(afterRebind?.bindings.some((b) => b.sourceNodeId === 'auto-1' && b.targetNodeId === 'ephemeral-1' && b.position === 2));
  });

  test('阶段 ④ 受控 Agent 三表约束、只追加审计触发器与跨租户隔离', async () => {
    const env = await fixture(scope, 'stage4-db');
    const agentRepo = new AgentRepository(db, scope);
    const otherAgentRepo = new AgentRepository(db, other);

    assert.equal(await agentRepo.checkAuditInsertPrivilege(), true);

    const created = await agentRepo.createProposalWithInitialItem({
      productionId: env.production.id,
      canvasId: env.canvas.id,
      createdBy: null,
      createdRole: 'owner',
      toolId: 'canvas.plan_replace_references',
      toolVersion: '1.0.0',
      plannerMode: 'deterministic',
      userInstruction: '批量替换参考输入',
      summary: '批量替换 1 个节点的参考输入',
      baseCanvasRev: 1,
      baseStateDigest: idem('stage4-base-state'),
      commands: [],
      preview: {
        commandsPreview: {
          createdNodeIds: [], updatedNodeIds: [], deletedNodeIds: [], restoredNodeIds: [],
          createdBindings: [], removedBindings: [], movedNodeIds: [],
          createdGroupIds: [], updatedGroupIds: [], deletedGroupIds: [],
          affectedDownstreamNodeIds: [], skippedPinnedNodeIds: [],
        },
        skippedPinnedItems: [],
        executionScopeNodeIds: [],
        estimatedPoints: 0,
        estimateCurrency: 'CNY',
        estimatedItems: [],
        noOp: true,
        summary: '测试提案',
      },
      executionScopeNodeIds: [],
      estimatedPoints: 0,
      estimateCurrency: 'CNY',
      previewQuoteDigest: null,
      expiresAt: new Date(Date.now() + 600_000),
      structureBatchIdemKey: idem('stage4-struct-batch'),
    });
    assert.equal(created.items.length, 1);
    assert.equal(created.items[0]?.seq, 0);

    // 跨租户不可读取该提案
    assert.equal(await otherAgentRepo.getProposal(created.proposal.id), undefined);

    // 审计日志可记录不存在画布的越权拒绝，且强制脱敏剔除 costMicros
    const auditRow = await agentRepo.appendAuditLog({
      canvasId: 'non-existent-foreign-canvas',
      actorRole: 'editor',
      eventKind: 'tool_rejected',
      toolId: 'canvas.read_context',
      toolVersion: '1.0.0',
      outcome: 'rejected',
      errorCode: 'not_found',
      errorSummary: '越权拒绝 Bearer secret_token_value',
      payloadSummary: { costMicros: 999_000, apiKey: 'sk-1234567890', note: 'safe' },
    });
    assert.equal('costMicros' in auditRow.payloadSummaryJson, false);
    assert.equal('apiKey' in auditRow.payloadSummaryJson, false);
    assert.doesNotMatch(auditRow.errorSummary ?? '', /secret_token_value/);

    // 触发器 agent_audit_log_append_only 严禁 UPDATE / DELETE / TRUNCATE
    const isAppendOnlyErr = (err: unknown) => {
      const text = err instanceof Error
        ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ''}`
        : String(err);
      return /受控助手审计日志只允许追加/.test(text);
    };
    await assert.rejects(
      () => db.update(agentAuditLog).set({ outcome: 'allowed' }).where(eq(agentAuditLog.id, auditRow.id)),
      isAppendOnlyErr,
    );
    await assert.rejects(
      () => db.delete(agentAuditLog).where(eq(agentAuditLog.id, auditRow.id)),
      isAppendOnlyErr,
    );
    await assert.rejects(
      () => pool.query('TRUNCATE TABLE agent_audit_log'),
      isAppendOnlyErr,
    );
  });

  test('阶段 ⑤-A：artifact_review 返工链与历史留存、parent_artifact_id 自引用外键与 cost_reconciliation 不变式', async () => {
    const project = await fixture(scope, 'stage5a-metrics');
    const metricsRepo = new MetricsRepository(db, scope);
    const otherMetricsRepo = new MetricsRepository(db, other);

    // 1. 生成 v1
    const r1 = await project.execution.createRun({
      canvasId: project.canvas.id,
      scopeNodeIds: ['render'],
      clientToken: 'stage5a-run-1',
      tasks: [{
        nodeId: 'render',
        idemKey: idem('stage5a-task-1'),
        engineId: engineRef.engineId,
        mediaKind: 'video',
        taskKind: 'motion_video',
        difficultyTier: 'ref_0_1',
      }],
    });
    const t1 = r1.tasks[0]!;
    assert.equal(t1.engineId, engineRef.engineId);
    assert.equal(t1.taskKind, 'motion_video');
    const a1 = await project.execution.persistTaskOutput(t1.id, {
      blobDigest: idem('stage5a-blob-1'),
      storageKey: `s5/${idem('stage5a-blob-1')}`,
      mediaKind: 'video',
      mediaType: 'video/mp4',
      rev: 0,
      upstreamRevs: { input: 0 },
    });
    assert.equal(a1.parentArtifactId, null);

    // 2. 评审 v1：先 candidate 再 rework，保留历史且仅保留一条 is_current = true
    const rev1 = await metricsRepo.submitArtifactReview({
      productionId: project.production.id,
      artifactId: a1.id,
      decision: 'candidate',
      reworkNote: '初版候选',
      reviewedBy: 'reviewer@example.com',
    });
    assert.equal(rev1?.displayStatus, 'candidate');
    const rev2 = await metricsRepo.submitArtifactReview({
      productionId: project.production.id,
      artifactId: a1.id,
      decision: 'rework',
      reworkReason: 'model_defect',
      reworkNote: '画面闪烁',
      reviewedBy: 'reviewer@example.com',
    });
    assert.equal(rev2?.displayStatus, 'rework');
    assert.equal(rev2?.history.length, 2);
    assert.equal(rev2?.history.filter((h) => h.isCurrent).length, 1);

    // 跨租户与自替代拒绝
    assert.equal(await otherMetricsRepo.listProductionArtifactsWithReviews(project.production.id), null);
    await assert.rejects(
      () => metricsRepo.submitArtifactReview({
        productionId: project.production.id,
        artifactId: a1.id,
        decision: 'rework',
        reworkReason: 'manual_choice',
        reworkNote: '',
        supersededByArtifactId: a1.id,
      }),
      ArtifactReviewValidationError,
    );

    // 3. 重新生成 v2：自动回填 parent_artifact_id 与前驱 rework 的 superseded_by_artifact_id
    const r2 = await project.execution.createRun({
      canvasId: project.canvas.id,
      scopeNodeIds: ['render'],
      clientToken: 'stage5a-run-2',
      tasks: [{
        nodeId: 'render',
        idemKey: idem('stage5a-task-2'),
        engineId: engineRef.engineId,
        mediaKind: 'video',
        taskKind: 'motion_video',
        difficultyTier: 'ref_0_1',
      }],
    });
    const t2 = r2.tasks[0]!;
    const a2 = await project.execution.persistTaskOutput(t2.id, {
      blobDigest: idem('stage5a-blob-2'),
      storageKey: `s5/${idem('stage5a-blob-2')}`,
      mediaKind: 'video',
      mediaType: 'video/mp4',
      rev: 1,
      upstreamRevs: { input: 0 },
    });
    assert.equal(a2.parentArtifactId, a1.id);

    const listed = await metricsRepo.listProductionArtifactsWithReviews(project.production.id);
    const v1View = listed?.artifacts.find((a) => a.artifactId === a1.id);
    const v2View = listed?.artifacts.find((a) => a.artifactId === a2.id);
    assert.equal(v1View?.currentReview?.supersededByArtifactId, a2.id);
    assert.deepEqual(v1View?.successorArtifactIds, [a2.id]);
    assert.equal(v2View?.parentArtifactId, a1.id);

    // 数据库级约束：artifact_review 不允许绕过仓储插入第二条 current 或缺返工原因
    await assert.rejects(() => db.insert(artifactReview).values({
      ...scope,
      productionId: project.production.id,
      artifactId: a1.id,
      decision: 'adopted',
      isCurrent: true,
    }));
    await assert.rejects(() => db.insert(artifactReview).values({
      ...scope,
      productionId: project.production.id,
      artifactId: a2.id,
      decision: 'rework',
      reworkReason: null,
      isCurrent: true,
    }));

    // 4. cost_reconciliation 约束与对账保护
    const est = await metricsRepo.upsertTaskCostReconciliation({
      taskId: t1.id,
      currency: 'CNY',
      costSource: 'estimated',
      estimatedCostMicros: 20_000n,
    });
    assert.equal(est.costSource, 'estimated');
    assert.equal(est.actualCostMicros, null);

    // 禁止伪造未对账实付或双主体
    await assert.rejects(() => db.insert(costReconciliation).values({
      ...scope,
      taskId: t2.id,
      analysisId: null,
      currency: 'CNY',
      costSource: 'estimated',
      estimatedCostMicros: 10_000n,
      actualCostMicros: 9_000n,
    }));
    await assert.rejects(() => db.insert(costReconciliation).values({
      ...scope,
      taskId: null,
      analysisId: null,
      currency: 'CNY',
      costSource: 'estimated',
      estimatedCostMicros: 10_000n,
    }));

    // 核对实付后，后续估算回写不可覆盖已对账记录
    const reconciled = await metricsRepo.recordActualCostReconciliation({
      taskId: t1.id,
      actualCostMicros: 18_500n,
      vendorBillRef: 'BILL-TEST-001',
      reconciledBy: 'ops-tester',
    });
    assert.equal(reconciled.costSource, 'actual_reconciled');
    assert.equal(reconciled.actualCostMicros, 18_500n);
    const afterRetry = await metricsRepo.upsertTaskCostReconciliation({
      taskId: t1.id,
      currency: 'CNY',
      costSource: 'estimated',
      estimatedCostMicros: 99_999n,
    });
    assert.equal(afterRetry.costSource, 'actual_reconciled');
    assert.equal(afterRetry.actualCostMicros, 18_500n);

    // 无账本流水任务拒绝静默猜测币种，显式传 currency 方可对账
    await assert.rejects(
      () => metricsRepo.recordActualCostReconciliation({
        taskId: t2.id,
        actualCostMicros: 9_000n,
        vendorBillRef: 'BILL-TEST-002',
        reconciledBy: 'ops-tester',
      }),
      /显式指定/,
    );
    const t2Reconciled = await metricsRepo.recordActualCostReconciliation({
      taskId: t2.id,
      currency: 'USD',
      actualCostMicros: 9_000n,
      vendorBillRef: 'BILL-TEST-002',
      reconciledBy: 'ops-tester',
    });
    assert.equal(t2Reconciled.currency, 'USD');
    assert.equal(t2Reconciled.actualCostMicros, 9_000n);
  });

  test('阶段 ⑤-B：production_blob 作品隔离、upload_session 续传约束与 media_derivative 不变式', async () => {
    const plan = new PlanRepository(db, scope);
    const mediaRepo = new MediaRepository(db, scope);
    const prodA = await plan.createProduction('作品A-媒体隔离');
    const prodB = await plan.createProduction('作品B-媒体隔离');

    const digest = idem('stage5b-upload-file');
    const session = await mediaRepo.createUploadSession({
      productionId: prodA.id,
      filename: 'clip.mp4',
      mediaKind: 'video',
      declaredMediaType: 'video/mp4',
      totalBytes: 3_000,
      chunkSize: 1_024,
      totalChunks: 3,
      expectedSha256: digest,
      expiresAt: new Date(Date.now() + 60_000),
      createdBy: 'tester@example.com',
    });
    assert.ok(session);
    assert.equal(await mediaRepo.getUploadSession(prodB.id, session.id), null);

    const rec0 = await mediaRepo.recordReceivedChunk(prodA.id, session.id, 0);
    assert.equal(rec0?.duplicate, false);
    const rec0Dup = await mediaRepo.recordReceivedChunk(prodA.id, session.id, 0);
    assert.equal(rec0Dup?.duplicate, true);
    await mediaRepo.recordReceivedChunk(prodA.id, session.id, 1);
    await mediaRepo.recordReceivedChunk(prodA.id, session.id, 2);

    const completed = await mediaRepo.completeUploadSession({
      productionId: prodA.id,
      uploadId: session.id,
      digest,
      storageKey: `${digest.slice(0, 2)}/${digest}`,
      mediaKind: 'video',
      mediaType: 'video/mp4',
    });
    assert.ok(completed?.artifactId);
    // 作品 A 有权访问，作品 B 严格拒绝
    assert.equal(await mediaRepo.hasProductionBlobAccess(prodA.id, digest), true);
    assert.equal(await mediaRepo.hasProductionBlobAccess(prodB.id, digest), false);

    // media_derivative 先 failed 后恢复 ready，且 attemptCount 递增
    const failedDeriv = await mediaRepo.upsertMediaDerivative({
      productionId: prodA.id,
      sourceArtifactId: completed.artifactId,
      derivativeKind: 'thumbnail_image',
      status: 'failed',
      errorSummary: '首次编码超时',
    });
    assert.equal(failedDeriv.status, 'failed');
    assert.equal(failedDeriv.attemptCount, 1);

    const thumbDigest = idem('stage5b-thumb-png');
    const readyDeriv = await mediaRepo.upsertMediaDerivative({
      productionId: prodA.id,
      sourceArtifactId: completed.artifactId,
      derivativeKind: 'thumbnail_image',
      status: 'ready',
      blobDigest: thumbDigest,
      storageKey: `${thumbDigest.slice(0, 2)}/${thumbDigest}`,
      mediaType: 'image/png',
      width: 320,
      height: 180,
      bytes: 1_234,
    });
    assert.equal(readyDeriv.status, 'ready');
    assert.equal(readyDeriv.attemptCount, 2);
    const foundThumb = await mediaRepo.findReadyDerivativeDigest(prodA.id, digest, 'thumbnail_image');
    assert.equal(foundThumb?.blobDigest, thumbDigest);
    assert.equal(await mediaRepo.findReadyDerivativeDigest(prodB.id, digest, 'thumbnail_image'), null);

    // 数据库级约束：completed 缺 artifact_id 必拒；ready 缺 blob_digest 必拒
    await assert.rejects(() => db.insert(uploadSession).values({
      ...scope,
      productionId: prodA.id,
      filename: 'bad.png',
      mediaKind: 'image',
      declaredMediaType: 'image/png',
      totalBytes: 2_000,
      chunkSize: 1_024,
      totalChunks: 2,
      expectedSha256: idem('bad-completed'),
      status: 'completed',
      expiresAt: new Date(Date.now() + 60_000),
    }));
    await assert.rejects(() => db.insert(mediaDerivative).values({
      ...scope,
      productionId: prodA.id,
      sourceArtifactId: completed.artifactId,
      derivativeKind: 'proxy_video',
      status: 'ready',
      blobDigest: null,
      mediaType: 'video/mp4',
    }));
  });
});
