import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { ExportJob, ExportResult, GenerationJob, createQueueHandlers } from './handlers.ts';
import type { LabelOutput } from '@ai-drama-studio/adapters-region';

export type { ExportJob, ExportResult, GenerationJob } from './handlers.ts';

export const GENERATION_QUEUE = 'studio-generation';
export const EXPORT_QUEUE = 'studio-export';
export const QUEUES = [GENERATION_QUEUE, EXPORT_QUEUE] as const;

export function createWorkerRuntime(options: {
  handlers: ReturnType<typeof createQueueHandlers>;
  redisUrl?: string;
  onError?: (error: Error) => void;
}) {
  const { handlers, redisUrl, onError = (error) => console.error(error.message) } = options;
  if (!redisUrl) return { handlers, ready: async () => {}, close: async () => {} };

  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  connection.on('error', onError);
  const generation = new Worker<GenerationJob, LabelOutput>(GENERATION_QUEUE, (job) => handlers.generation(job.data), { connection });
  const exporter = new Worker<ExportJob, ExportResult>(EXPORT_QUEUE, (job) => handlers.export(job.data), { connection });
  const workers = [generation, exporter];
  for (const worker of workers) worker.on('error', onError);

  return {
    handlers,
    async ready() { await Promise.all(workers.map((worker) => worker.waitUntilReady())); },
    async close() {
      try {
        await Promise.all(workers.map((worker) => worker.close()));
      } finally {
        connection.disconnect();
      }
    },
  };
}
