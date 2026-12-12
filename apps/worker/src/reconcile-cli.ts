import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { createDb, createDbPool } from '@ai-drama-studio/db';
import { createStudioConfig, GENERATION_QUEUE, reconcileOrphanRuns } from './index.ts';
import type { RunWork } from './index.ts';

// 手动对账只取消缺失或已终止作业的排队任务，在途任务保留给人工核验。
const config = createStudioConfig();
const pool = createDbPool(config.databaseUrl);
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
const generationQueue = new Queue<RunWork>(GENERATION_QUEUE, { connection: redis, prefix: config.queuePrefix });
try {
  const result = await reconcileOrphanRuns({ db: createDb(pool), redis, generationQueue });
  console.info(JSON.stringify(result));
  if (result.unresolved.length) process.exitCode = 2;
} finally {
  await generationQueue.close();
  redis.disconnect();
  await pool.end();
}
