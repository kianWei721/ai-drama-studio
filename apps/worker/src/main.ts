import { bootstrapSchema, createDb, createDbPool } from '@ai-drama-studio/db';
import { Redis } from 'ioredis';
import { createPersistentHandlers } from './persistence.ts';
import { QUEUES, createWorkerRuntime } from './queues.ts';
import { createStudioConfig } from './studio-config.ts';

const config = createStudioConfig();
const pool = createDbPool(config.databaseUrl);
const redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
redis.on('error', (error) => console.error(error.message));
try {
  await bootstrapSchema(pool);
} catch (error) {
  await pool.end();
  redis.disconnect();
  throw error;
}
const watermarkFontPath = process.env.FFMPEG_WATERMARK_FONT;
const handlers = createPersistentHandlers({
  db: createDb(pool), redis, config, ...(watermarkFontPath && { watermarkFontPath }),
});
const runtime = createWorkerRuntime({ handlers, redisUrl: config.redisUrl, prefix: config.queuePrefix });
let closing: Promise<void> | undefined;
function close() {
  closing ??= runtime.close().finally(async () => {
    redis.disconnect();
    await pool.end();
  });
  void closing.catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
await runtime.ready();
console.info(JSON.stringify({ ...config.profile, queues: QUEUES, transport: 'bullmq' }));
