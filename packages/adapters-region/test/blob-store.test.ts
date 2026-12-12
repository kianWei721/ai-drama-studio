import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalFsBlobStore, blobDigest, createCnPorts, detectBlobMediaType } from '../src/index.ts';

test('BlobStore 并发按 SHA-256 去重，完整读取并保留检测出的 MIME', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'blob-test-'));
  try {
    const store = new LocalFsBlobStore(directory);
    const bytes = Buffer.from('89504e470d0a1a0a00010203', 'hex');
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert.equal(await store.exists(digest), false);
    const metadata = await Promise.all(Array.from({ length: 12 }, () => store.put(bytes)));
    const shard = digest.slice(0, 2);
    assert.deepEqual(metadata[0], { digest, storageKey: `${shard}/${digest}`, mediaType: 'image/png', bytes: bytes.length });
    assert.ok(metadata.every((entry) => entry.digest === digest));
    assert.deepEqual(await readdir(join(directory, shard)), [digest]);
    assert.deepEqual(await store.get(digest), bytes);
    assert.equal(await store.exists(digest), true);
    assert.equal(blobDigest(metadata[0]!.storageKey), digest);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('BlobStore 从内容识别 PNG、JPEG、WebP、MP4、SRT 和 XML', () => {
  const fixtures = [
    [Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'],
    [Buffer.from('ffd8ffe00010', 'hex'), 'image/jpeg'],
    [Buffer.from('524946460400000057454250', 'hex'), 'image/webp'],
    [Buffer.from('000000186674797069736f6d', 'hex'), 'video/mp4'],
    [Buffer.from('1\r\n00:00:00,000 --> 00:00:01,000\r\n你好\r\n'), 'application/x-subrip'],
    [Buffer.from('\uFEFF<?xml version="1.0"?>\n<fcpxml/>'), 'application/xml'],
    [Buffer.from('<project/>'), 'application/xml'],
    [Buffer.from('{"shots":[]}'), 'application/json'],
    [Buffer.from('000000186674797061766966', 'hex'), 'application/octet-stream'],
    [Buffer.from('sample.png'), 'application/octet-stream'],
    // 超过 1024 字节且在边界处包含中文三字节 UTF-8 字符的 JSON，不应因前缀截断被误判。
    [Buffer.from(JSON.stringify({ shots: Array.from({ length: 12 }, (_, i) => ({ title: `第${i + 1}镜雨夜末班车侦探林砚` })) })), 'application/json'],
  ] as const;
  for (const [bytes, expected] of fixtures) assert.equal(detectBlobMediaType(bytes), expected);
});

test('BlobStore 严格拒绝路径穿越、错误分片前缀和非标准摘要', async () => {
  const store = new LocalFsBlobStore(tmpdir());
  const digest = 'a'.repeat(64);
  for (const key of ['../../outside', '..\\outside', `aa/${digest}`, digest.toUpperCase(), 'a'.repeat(63), `/${digest}`]) {
    await assert.rejects(store.get(key), /摘要无效/);
    await assert.rejects(store.exists(key), /摘要无效/);
  }
  assert.throws(() => blobDigest(`bb/${digest}`), /摘要无效/);
});

test('国内预检与元数据复审执行区域门禁，并生成导出标识参数', async () => {
  const ports = createCnPorts([], { blockedKeywords: ['测试词'], contentProducer: '制片服务' });
  assert.throws(() => ports.vendorAdapterRegistry.resolve({ engineId: 'global.test.image' }, 'image'), { name: 'RegionRoutingError' });
  const scope = { region: 'cn', tenantId: 't', productionId: 'p', canvasId: 'c' } as const;
  const request = { scope, engineRef: { engineId: 'cn.zhipu.cogview-3-flash' }, idemKey: 'task', params: { prompt: '测试词' } };
  assert.equal(ports.compliancePipeline.precheckInput(request).status, 'rejected');
  assert.equal(ports.compliancePipeline.precheckInput({ ...request, params: { prompt: '窗边' } }).status, 'approved');
  const output = { mediaKind: 'video', mediaType: 'video/mp4', storageKey: 'media' } as const;
  assert.equal((await ports.compliancePipeline.reviewOutput(scope, output)).status, 'approved');
  assert.equal((await ports.compliancePipeline.reviewOutput(scope, { ...output, mediaType: 'image/png' })).status, 'rejected');
  const production = createCnPorts([], { requireExternalReview: true }).compliancePipeline;
  assert.equal(production.precheckInput(request).status, 'unavailable');
  assert.equal((await production.reviewOutput(scope, output)).status, 'unavailable');
  const tags = ports.contentLabeler.exportLabels('export-id');
  assert.equal(tags.watermarkText, 'AI生成');
  assert.match(tags.metadata.comment!, /GB 45438-2025/);
  assert.equal(JSON.parse(tags.metadata.AIGC!).AIGC.ProduceID, 'export-id');
});
