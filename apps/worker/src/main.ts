import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CN_LAUNCH_CAPABILITIES, MockVendorAdapter, createSeedream55Adapter, createZhipuAdapters,
} from '@ai-drama-studio/adapters-engine';
import type { VendorAdapter } from '@ai-drama-studio/adapters-engine';
import { LocalFsBlobStore, createCnPorts, createGlobalPorts } from '@ai-drama-studio/adapters-region';
import { readRuntimeProfile } from '@ai-drama-studio/contracts';
import { createQueueHandlers } from './handlers.ts';
import { QUEUES, createWorkerRuntime } from './queues.ts';
import { createBlobReferenceResolver } from './reference-images.ts';

const profile = readRuntimeProfile(process.env);
const blobStore = new LocalFsBlobStore(process.env.BLOB_ROOT ?? fileURLToPath(new URL('../../../.local-blobs', import.meta.url)));
const resolveReference = createBlobReferenceResolver(blobStore);
const mock = process.env.MOCK_VENDOR === '1';
if (mock && profile.mode !== 'local') throw new Error('模拟引擎仅可在本地模式使用');

const runFile = promisify(execFile);
function cnAdapters(): VendorAdapter[] {
  if (mock) {
    const capabilities = CN_LAUNCH_CAPABILITIES.filter(({ engineId }) => engineId.startsWith('cn.zhipu.'));
    return capabilities.map((capability) => new MockVendorAdapter(capability, blobStore, async (request) => {
      if (capability.mediaKind === 'text') {
        const count = request.shotBudget?.minShots ?? 1;
        const durationSeconds = Math.max(1, Math.round((request.shotBudget?.recommendedShotDurationMs ?? 4_000) / 1000));
        const shots = Array.from({ length: count }, (_, index) => ({
          title: `试拍镜头 ${index + 1}`, script: request.params.prompt ?? '', storyboard: '固定机位',
          dialogue: '', shotSize: 'medium', shotAngle: 'eye_level', durationSeconds,
        }));
        return Buffer.from(JSON.stringify({ shots }));
      }
      const args = capability.mediaKind === 'image'
        ? ['-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe']
        : ['-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4'];
      const { stdout } = await runFile('ffmpeg', [
        '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=320x180:r=30', ...args, 'pipe:1',
      ], { encoding: 'buffer', windowsHide: true, timeout: 30_000 });
      return stdout;
    }));
  }
  const adapters: VendorAdapter[] = [];
  const zhipuKey = process.env.ZHIPU_API_KEY ?? process.env.BIGMODEL_API_KEY;
  if (zhipuKey) {
    const { image, text, video } = createZhipuAdapters({ apiKey: zhipuKey, outputStore: blobStore, resolveReference });
    adapters.push(text, image, video);
  }
  if (process.env.ARK_API_KEY) {
    adapters.push(createSeedream55Adapter({
      apiKey: process.env.ARK_API_KEY, outputStore: blobStore, resolveReference,
      ...(process.env.ARK_MODEL ? { model: process.env.ARK_MODEL } : {}),
    }));
  }
  return adapters;
}

const ports = profile.region === 'cn'
  ? createCnPorts(cnAdapters(), {
    requireExternalReview: profile.mode === 'production',
    ...(process.env.AIGC_CONTENT_PRODUCER ? { contentProducer: process.env.AIGC_CONTENT_PRODUCER } : {}),
  })
  : createGlobalPorts();
const handlers = createQueueHandlers(ports, {
  blobStore,
  ...(process.env.FFMPEG_WATERMARK_FONT ? { watermarkFontPath: process.env.FFMPEG_WATERMARK_FONT } : {}),
});
const runtime = createWorkerRuntime({ handlers, redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379' });
function close() {
  void runtime.close().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
await runtime.ready();
console.info(JSON.stringify({ ...profile, queues: QUEUES, transport: 'bullmq' }));
