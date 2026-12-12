import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MAX_INLINE_REFERENCE_BYTES } from '@ai-drama-studio/adapters-engine';
import type { ReferenceResolver } from '@ai-drama-studio/adapters-engine';
import { blobDigest, detectBlobMediaType } from '@ai-drama-studio/adapters-region';
import type { BlobStore } from '@ai-drama-studio/adapters-region';

const runFile = promisify(execFile);

export function createBlobReferenceResolver(blobStore: BlobStore): ReferenceResolver {
  return async (request, artifactId) => {
    const keys = request.referenceStorageKeys;
    const key = keys && Object.hasOwn(keys, artifactId) ? keys[artifactId] : undefined;
    if (!key) throw new Error('作业未提供该参考图产物的存储键');
    const data = await blobStore.get(blobDigest(key));
    const mediaType = detectBlobMediaType(data);
    const extension = mediaType === 'image/png' ? 'png' : mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/webp' ? 'webp' : undefined;
    if (!extension) throw new Error('参考图不是可用的图像格式');
    if (data.byteLength < MAX_INLINE_REFERENCE_BYTES) return { data, mediaType };

    const directory = await mkdtemp(join(tmpdir(), 'studio-reference-'));
    try {
      const source = `reference.${extension}`;
      await writeFile(join(directory, source), data);
      await runFile('ffmpeg', [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'image2', '-pattern_type', 'none',
        '-i', source, '-vf', "scale='min(iw,640)':'min(ih,640)':force_original_aspect_ratio=decrease",
        '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '7', '-update', '1', 'reference-small.jpg',
      ], { cwd: directory, windowsHide: true, timeout: 30_000 });
      const reduced = await readFile(join(directory, 'reference-small.jpg'));
      if (reduced.byteLength >= MAX_INLINE_REFERENCE_BYTES) throw new Error('压缩后的参考图仍超过内联上限');
      return { data: reduced, mediaType: 'image/jpeg' };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}
