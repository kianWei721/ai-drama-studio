import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

export type BlobInfo = { digest: string; storageKey: string; mediaType: string; bytes: number };

export interface BlobStore {
  put(bytes: Uint8Array): Promise<BlobInfo>;
  putFile?(sourceFilePath: string): Promise<BlobInfo>;
  get(digest: string): Promise<Uint8Array>;
  exists(digest: string): Promise<boolean>;
}

const digestPattern = /^[0-9a-f]{64}$/;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);

function decodeUtf8Prefix(bytes: Uint8Array, limit: number): string {
  let end = Math.min(bytes.byteLength, limit);
  if (end < bytes.byteLength && end > 0) {
    // 截断落在 UTF-8 多字节字符中间时回退到完整字符边界，避免产生伪替换符 U+FFFD。
    let lead = end - 1;
    while (lead > 0 && (bytes[lead]! & 0xc0) === 0x80) lead -= 1;
    const first = bytes[lead]!;
    const expected = (first & 0x80) === 0 ? 1
      : (first & 0xe0) === 0xc0 ? 2
      : (first & 0xf0) === 0xe0 ? 3
      : (first & 0xf8) === 0xf0 ? 4 : 1;
    if (lead + expected > end) end = lead;
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, end).toString('utf8');
}

export function detectBlobMediaType(bytes: Uint8Array): string {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024));
  if (header.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (header.subarray(0, 3).equals(jpegSignature)) return 'image/jpeg';
  if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WAVE') return 'audio/wav';
  if (
    header.toString('latin1', 0, 3) === 'ID3'
    || (header.length >= 2 && header[0] === 0xff && (header[1]! & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg';
  }
  if (header.length >= 12 && header.toString('latin1', 4, 8) === 'ftyp') {
    const brand = header.toString('latin1', 8, 12);
    if (['M4A ', 'M4B ', 'M4P '].includes(brand)) return 'audio/mp4';
    if (['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1', 'qt  '].includes(brand)) {
      return 'application/octet-stream';
    }
    return 'video/mp4';
  }
  const prefix = decodeUtf8Prefix(bytes, 1024);
  const value = prefix.trimStart();
  if (/^(?:<\?xml\s|<!DOCTYPE\s+|<[A-Za-z_][\w:.-]*[\s/>])/.test(value)) return 'application/xml';
  if (/^(?:\{|\[)/.test(value) && !value.includes('\uFFFD')) return 'application/json';
  if (prefix === '\uFEFF' || /^\d+\r?\n\d{2,}:\d{2}:\d{2},\d{3} --> \d{2,}:\d{2}:\d{2},\d{3}(?:\r?\n|$)/.test(value)) {
    return 'application/x-subrip';
  }
  return 'application/octet-stream';
}

export function blobDigest(storageKey: string): string {
  const digest = storageKey.includes('/') ? storageKey.slice(3) : storageKey;
  if (!digestPattern.test(digest) ||
      (storageKey !== digest && storageKey !== `${digest.slice(0, 2)}/${digest}`)) {
    throw new Error('Blob SHA-256 摘要无效');
  }
  return digest;
}

function absent(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export class LocalFsBlobStore implements BlobStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(digest: string): string {
    if (!digestPattern.test(digest)) throw new Error('Blob SHA-256 摘要无效');
    return join(this.root, digest.slice(0, 2), digest);
  }

  private async checkShard(path: string): Promise<void> {
    if (!(await lstat(dirname(path))).isDirectory()) throw new Error('Blob 分片不是普通目录');
  }

  async put(bytes: Uint8Array): Promise<BlobInfo> {
    // 先复制字节，避免调用方写盘期间修改输入缓冲区。
    const data = Buffer.from(bytes);
    const digest = createHash('sha256').update(data).digest('hex');
    const path = this.path(digest);
    const info = { digest, storageKey: `${digest.slice(0, 2)}/${digest}`, mediaType: detectBlobMediaType(data), bytes: data.length };
    if (await this.exists(digest)) return info;

    await mkdir(dirname(path), { recursive: true });
    await this.checkShard(path);
    const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
    await writeFile(temporary, data, { flag: 'wx' }).catch(async (error: unknown) => {
      if (!absent(error, 'EEXIST')) await unlink(temporary).catch(() => {});
      throw error;
    });
    try {
      // 仅在完整文件写入后发布摘要路径，并发写入同一摘要时保留首个副本。
      await link(temporary, path);
    } catch (error) {
      if (!absent(error, 'EEXIST') || !(await this.exists(digest))) throw error;
    } finally {
      await unlink(temporary);
    }
    return info;
  }

  /**
   * 流式将本地临时文件按 SHA-256 原子发布至内容寻址存储，避免大文件整份载入堆内存。
   */
  async putFile(sourceFilePath: string): Promise<BlobInfo> {
    const hash = createHash('sha256');
    const headChunks: Buffer[] = [];
    let headLen = 0;
    let totalBytes = 0;
    for await (const chunk of createReadStream(sourceFilePath)) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      totalBytes += buf.byteLength;
      if (headLen < 1024) {
        const take = Math.min(1024 - headLen, buf.byteLength);
        headChunks.push(buf.subarray(0, take));
        headLen += take;
      }
    }
    const digest = hash.digest('hex');
    const header = Buffer.concat(headChunks, headLen);
    const info: BlobInfo = {
      digest,
      storageKey: `${digest.slice(0, 2)}/${digest}`,
      mediaType: detectBlobMediaType(header),
      bytes: totalBytes,
    };
    if (await this.exists(digest)) return info;

    const targetPath = this.path(digest);
    await mkdir(dirname(targetPath), { recursive: true });
    await this.checkShard(targetPath);
    const temporary = join(dirname(targetPath), `.${randomUUID()}.tmp`);
    try {
      await pipeline(createReadStream(sourceFilePath), createWriteStream(temporary, { flags: 'wx' }));
      await link(temporary, targetPath);
    } catch (error) {
      if (!absent(error, 'EEXIST') || !(await this.exists(digest))) throw error;
    } finally {
      await unlink(temporary).catch(() => {});
    }
    return info;
  }

  async get(digest: string): Promise<Uint8Array> {
    const path = this.path(digest);
    await this.checkShard(path);
    if (!(await lstat(path)).isFile()) throw new Error('Blob 不是普通文件');
    return readFile(path);
  }

  async exists(digest: string): Promise<boolean> {
    const path = this.path(digest);
    try {
      await this.checkShard(path);
      if (!(await lstat(path)).isFile()) throw new Error('Blob 不是普通文件');
      return true;
    } catch (error) {
      if (absent(error, 'ENOENT')) return false;
      throw error;
    }
  }
}
