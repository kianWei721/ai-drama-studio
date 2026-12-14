import { and, isNull, lt, notInArray } from 'drizzle-orm';
import type { Queue } from 'bullmq';
import {
  ExecutionRepository, createRedisRunTokenStore, run,
} from '@ai-drama-studio/db';
import type { Db } from '@ai-drama-studio/db';
import { TERMINAL_RUN_STATUSES } from '@ai-drama-studio/contracts';
import type { Redis } from 'ioredis';
import { completedEvent, isRunComplete, taskEvent } from './persistence.ts';
import { hashKey, runChannel } from './studio-config.ts';
import type { RunWork } from './studio-config.ts';

// 对账孤儿执行（DB 已提交但队列作业缺失/已死亡），安全取消排队任务并幂等退款。
export async function reconcileOrphanRuns(options: {
  db: Db;
  redis: Redis;
  generationQueue: Queue<RunWork>;
  staleAfterMs?: number;
}) {
  const { db, redis, generationQueue, staleAfterMs = 10 * 60_000 } = options;
  const cutoff = new Date(Date.now() - staleAfterMs);
  const candidates = await db.select().from(run).where(and(
    isNull(run.deletedAt),
    notInArray(run.status, [...TERMINAL_RUN_STATUSES]),
    lt(run.updatedAt, cutoff),
  ));
  const tokens = createRedisRunTokenStore(redis);
  const reconciled: string[] = [];

  const unresolved: string[] = [];
  for (const candidate of candidates) {
    const job = await generationQueue.getJob(candidate.id);
    const state = job ? await job.getState() : null;
    if (state && !['failed', 'completed', 'unknown'].includes(state)) continue;
    const scope = { tenantId: candidate.tenantId, region: candidate.region };
    const result = await new ExecutionRepository(db, scope, tokens).cancelQueuedTasks(
      candidate.id,
      (taskId) => hashKey({ taskId, kind: 'refund' }),
    );
    if (!result) continue;
    try {
      for (const task of result.canceledTasks) {
        await redis.publish(runChannel(candidate.id), JSON.stringify(taskEvent(task)));
      }
      if (isRunComplete(result.run.status)) {
        await redis.publish(runChannel(candidate.id), JSON.stringify(completedEvent(result.run)));
      }
    } catch {
      // Redis 通知失败不中断其余孤儿任务的数据库对账退款。
    }
    if (isRunComplete(result.run.status)) reconciled.push(candidate.id);
    else unresolved.push(candidate.id);
  }
  return { scanned: candidates.length, reconciled, unresolved };
}
