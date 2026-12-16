import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BlobStore } from '@ai-drama-studio/adapters-region';
import { MediaRepository } from '@ai-drama-studio/db';
import type { Db, MediaDerivativeRow, RepositoryScope } from '@ai-drama-studio/db';
import { sanitizeDiagnosticText } from '@ai-drama-studio/contracts';
import type { MediaDerivativeKind, MediaKind } from '@ai-drama-studio/contracts';

const runFile = promisify(execFile);

export interface GeneratedDerivativeFile {
  bytes: Buffer;
  mediaType: string;
  width: number | null;
  height: number | null;
}

function readPngDimensions(bytes: Buffer): { width: number | null; height: number | null } {
  if (bytes.byteLength >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  return { width: null, height: null };
}

function extensionForMedia(mediaKind: MediaKind, mediaType: string): string {
  if (mediaType === 'image/png') return 'png';
  if (mediaType === 'image/jpeg') return 'jpg';
  if (mediaType === 'image/webp') return 'webp';
  if (mediaType === 'video/mp4') return 'mp4';
  if (mediaType === 'audio/mp4') return 'm4a';
  if (mediaType === 'audio/wav') return 'wav';
  if (mediaType === 'audio/mpeg') return 'mp3';
  return mediaKind === 'video' ? 'mp4' : mediaKind === 'audio' ? 'm4a' : 'bin';
}

/**
 * F43：基于原始媒体生成缩略图（≤320px PNG）或预览代理视频（≤640px 轻量化 MP4）。
 * 导出管线严禁消费此派生媒体，仅用于编辑预览与画布缩略图。
 */
export async function generateMediaDerivative(
  sourceBytes: Uint8Array,
  mediaKind: MediaKind,
  mediaType: string,
  kind: MediaDerivativeKind,
): Promise<GeneratedDerivativeFile> {
  if (kind === 'thumbnail_image' && mediaKind !== 'image' && mediaKind !== 'video') {
    throw new Error('仅图像或视频支持生成缩略图');
  }
  if (kind === 'proxy_video' && mediaKind !== 'video') {
    throw new Error('仅视频支持生成预览代理视频');
  }

  const dir = await mkdtemp(join(tmpdir(), 'studio-proxy-'));
  try {
    const ext = extensionForMedia(mediaKind, mediaType);
    const inputPath = join(dir, `source.${ext}`);
    await writeFile(inputPath, sourceBytes);

    if (kind === 'thumbnail_image') {
      const { stdout } = await runFile('ffmpeg', [
        '-nostdin', '-v', 'error', '-y',
        '-i', inputPath,
        '-frames:v', '1',
        '-vf', "scale='min(320,iw)':-2",
        '-threads', '1',
        '-c:v', 'png',
        '-f', 'image2pipe',
        'pipe:1',
      ], { encoding: 'buffer', windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
      if (!stdout.byteLength) throw new Error('缩略图生成结果为空');
      const dims = readPngDimensions(stdout);
      return { bytes: stdout, mediaType: 'image/png', width: dims.width, height: dims.height };
    }

    const { stdout } = await runFile('ffmpeg', [
      '-nostdin', '-v', 'error', '-y',
      '-i', inputPath,
      '-vf', "scale='min(640,iw)':-2",
      '-c:v', 'libx264',
      '-crf', '30',
      '-preset', 'ultrafast',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '64k',
      '-movflags', '+frag_keyframe+empty_moov',
      '-f', 'mp4',
      'pipe:1',
    ], { encoding: 'buffer', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (!stdout.byteLength) throw new Error('代理视频生成结果为空');
    return { bytes: stdout, mediaType: 'video/mp4', width: null, height: null };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function derivativeKindsForMedia(mediaKind: MediaKind): MediaDerivativeKind[] {
  if (mediaKind === 'image') return ['thumbnail_image'];
  if (mediaKind === 'video') return ['thumbnail_image', 'proxy_video'];
  return [];
}

/**
 * 尽力派生并落库指定产物的缩略图/代理媒体；失败写入 media_derivative(status='failed') 供后续重试，不阻断主流程。
 */
export async function deriveAndStoreArtifactMedia(options: {
  db: Db;
  scope: RepositoryScope;
  productionId: string;
  artifactId: string;
  blobDigest: string;
  mediaKind: MediaKind;
  mediaType: string;
  blobStore: BlobStore;
  kinds?: readonly MediaDerivativeKind[];
  generator?: typeof generateMediaDerivative;
}): Promise<MediaDerivativeRow[]> {
  const kinds = options.kinds ?? derivativeKindsForMedia(options.mediaKind);
  if (!kinds.length) return [];

  const repo = new MediaRepository(options.db, options.scope);
  const generate = options.generator ?? generateMediaDerivative;
  let sourceBytes: Uint8Array | null = null;
  let loadError: string | null = null;
  try {
    sourceBytes = await options.blobStore.get(options.blobDigest);
  } catch (err) {
    loadError = sanitizeDiagnosticText(err instanceof Error ? err.message : '读取原始媒体失败') || '读取原始媒体失败';
  }

  const results: MediaDerivativeRow[] = [];
  for (const kind of kinds) {
    if (!sourceBytes) {
      results.push(await repo.upsertMediaDerivative({
        productionId: options.productionId,
        sourceArtifactId: options.artifactId,
        derivativeKind: kind,
        status: 'failed',
        errorSummary: loadError ?? '读取原始媒体失败',
      }));
      continue;
    }
    try {
      const generated = await generate(sourceBytes, options.mediaKind, options.mediaType, kind);
      const stored = await options.blobStore.put(generated.bytes);
      results.push(await repo.upsertMediaDerivative({
        productionId: options.productionId,
        sourceArtifactId: options.artifactId,
        derivativeKind: kind,
        status: 'ready',
        blobDigest: stored.digest,
        storageKey: stored.storageKey,
        mediaType: generated.mediaType,
        width: generated.width,
        height: generated.height,
        bytes: stored.bytes,
      }));
    } catch (err) {
      const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : '派生媒体生成失败') || '派生媒体生成失败';
      results.push(await repo.upsertMediaDerivative({
        productionId: options.productionId,
        sourceArtifactId: options.artifactId,
        derivativeKind: kind,
        status: 'failed',
        errorSummary: msg.slice(0, 500),
      }));
    }
  }
  return results;
}
