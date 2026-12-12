import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CN_LAUNCH_CAPABILITIES, MockVendorAdapter, createSeedream55Adapter, createZhipuAdapters,
} from '@ai-drama-studio/adapters-engine';
import type { GenerationRequest, VendorAdapter } from '@ai-drama-studio/adapters-engine';
import { LocalFsBlobStore, createCnPorts, createGlobalPorts } from '@ai-drama-studio/adapters-region';
import { readRuntimeProfile } from '@ai-drama-studio/contracts';
import type { ExecutionScope, Shot, ShotBudget } from '@ai-drama-studio/contracts';
import { createBlobReferenceResolver } from './reference-images.ts';

const runFile = promisify(execFile);
export const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:15432/ai_drama_studio';
export const DEFAULT_REDIS_URL = 'redis://127.0.0.1:16379';
export const SPLIT_ENGINE = 'cn.zhipu.glm-5-3-flash';
export const KEYFRAME_ENGINE = 'cn.zhipu.cogview-3-flash';
export const MOTION_ENGINE = 'cn.zhipu.cogvideox-flash';

export type RunWork = { scope: ExecutionScope; runId: string };
export type ExportWork = {
  scope: ExecutionScope; episodeId: string; exportId: string;
  mode: 'animatic' | 'render'; createdAt: string;
};
export type ExportDownloads = { mp4Url: string; fcpxmlUrl: string; srtUrl: string };

export function hashKey(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function runChannel(runId: string) {
  return 'studio:run:' + runId;
}

export function mockShots(story: string, budget?: ShotBudget): Pick<Shot,
  'title' | 'script' | 'storyboard' | 'dialogue' | 'shotSize' | 'shotAngle' | 'durationSeconds'>[] {
  const count = budget?.minShots ?? 1;
  const sentences = story.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? [story];
  const units = sentences.length >= count ? sentences : Array.from(story);
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor(index * units.length / count);
    const end = Math.floor((index + 1) * units.length / count);
    const scene = units.slice(start, Math.max(start + 1, end)).join('').trim() || story;
    const beat = index === 0 ? '建立场景' : index === count - 1 ? '收束动作' : '跟进动作';
    return {
      title: '镜头 ' + (index + 1) + ' · ' + beat, script: scene, storyboard: beat + '：' + scene,
      dialogue: '', shotSize: index === 0 ? 'wide' : 'medium', shotAngle: 'eye_level', durationSeconds: 4,
    };
  });
}

export async function mockMedia(mediaKind: 'image' | 'video', aspectRatio?: string) {
  const dimensions: Readonly<Record<string, string>> = {
    '1:1': '320x320', '4:3': '320x240', '3:4': '240x320', '16:9': '320x180', '9:16': '180x320',
  };
  const size = dimensions[aspectRatio ?? '16:9'] ?? '320x180';
  const format = mediaKind === 'image'
    ? ['-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe']
    : ['-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4'];
  const { stdout } = await runFile('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=' + size + ':r=30', ...format, 'pipe:1',
  ], { encoding: 'buffer', windowsHide: true, timeout: 30_000 });
  return stdout;
}

export function createStudioConfig(env: NodeJS.ProcessEnv = process.env) {
  const profile = readRuntimeProfile(env);
  const blobRoot = env.BLOB_STORE_DIR ?? env.BLOB_ROOT ?? fileURLToPath(new URL('../../../.local-blobs', import.meta.url));
  const blobStore = new LocalFsBlobStore(blobRoot);
  const mock = env.USE_MOCK_ENGINES === 'true' || env.MOCK_VENDOR === '1';
  const adapters: VendorAdapter[] = [];
  if (profile.region === 'cn') {
    const outputStore = blobStore;
    const resolveReference = createBlobReferenceResolver(blobStore);
    const zhipuKey = env.ZHIPU_API_KEY?.trim() || env.BIGMODEL_API_KEY?.trim();
    if (!mock && zhipuKey) {
      const { image, video, text } = createZhipuAdapters({ apiKey: zhipuKey, outputStore, resolveReference });
      adapters.push(text, image, video);
    }
    if (!mock && env.ARK_API_KEY?.trim()) {
      adapters.push(createSeedream55Adapter({
        apiKey: env.ARK_API_KEY, outputStore, resolveReference, ...(env.ARK_MODEL && { model: env.ARK_MODEL }),
      }));
    }
    const registered = new Set(adapters.map(({ capability }) => capability.engineId));
    for (const capability of CN_LAUNCH_CAPABILITIES) {
      if (registered.has(capability.engineId)) continue;
      adapters.push(new MockVendorAdapter(capability, outputStore, (request: GenerationRequest) => {
        if (capability.mediaKind === 'text') {
          return Buffer.from(JSON.stringify({ shots: mockShots(request.params.prompt ?? '', request.shotBudget) }));
        }
        return mockMedia(capability.mediaKind, request.params.aspectRatio);
      }));
    }
  }
  const ports = profile.region === 'cn' ? createCnPorts(adapters, {
    requireExternalReview: profile.mode === 'production',
    ...(env.AIGC_CONTENT_PRODUCER && { contentProducer: env.AIGC_CONTENT_PRODUCER }),
  }) : createGlobalPorts();
  return {
    profile, ports, blobStore, blobRoot,
    databaseUrl: env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    redisUrl: env.REDIS_URL ?? DEFAULT_REDIS_URL,
    queuePrefix: env.BULLMQ_PREFIX ?? 'bull',
  };
}
