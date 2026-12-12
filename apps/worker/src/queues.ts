import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
export type { ExportJob, ExportResult, GenerationJob } from './handlers.ts';

export const GENERATION_QUEUE = 'studio-generation';
export const EXPORT_QUEUE = 'studio-export';
export const QUEUES = [GENERATION_QUEUE, EXPORT_QUEUE] as const;

export function createWorkerRuntime<Generation, Export, Generated, Exported>(options: {
  handlers: {
    generation(job: Generation): Promise<Generated>;
    export(job: Export): Promise<Exported>;
    onGenerationFailed?(job: Generation, error: Error): Promise<void>;
  };
  redisUrl?: string;
  prefix?: string;
  onError?: (error: Error) => void;
}) {
  const { handlers, redisUrl, prefix = 'bull', onError = (error) => console.error(error.message) } = options;
  if (!redisUrl) return { handlers, ready: async () => {}, close: async () => {} };

  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  connection.on('error', onError);
  const generation = new Worker<Generation, Generated>(GENERATION_QUEUE, (job) => handlers.generation(job.data), { connection, prefix });
  const exporter = new Worker<Export, Exported>(EXPORT_QUEUE, (job) => handlers.export(job.data), { connection, prefix });
  if (handlers.onGenerationFailed) {
    const settleFailed = handlers.onGenerationFailed;
    generation.on('failed', (job, error) => {
      if (!job) return;
      const maxAttempts = job.opts.attempts ?? 1;
      if (job.attemptsMade < maxAttempts) return;
      void settleFailed(job.data, error).catch((err: unknown) => {
        onError(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }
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
