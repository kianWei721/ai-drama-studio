import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Queue, QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import { CN_LAUNCH_CAPABILITIES, MockVendorAdapter } from '@ai-drama-studio/adapters-engine';
import { LocalFsBlobStore, createCnPorts, detectBlobMediaType } from '@ai-drama-studio/adapters-region';
import type { ExportClip } from '../src/exporter.ts';
import { exportMp4Bundle, generateFcpxml, generateSrt } from '../src/exporter.ts';
import { createQueueHandlers } from '../src/handlers.ts';
import { createWorkerRuntime, EXPORT_QUEUE, GENERATION_QUEUE, UnrecoverableError } from '../src/queues.ts';
import type { ExportJob, ExportResult, GenerationJob } from '../src/queues.ts';
import { createBlobReferenceResolver } from '../src/reference-images.ts';

const run = promisify(execFile);
const scope = { region: 'cn', tenantId: 'tenant', productionId: 'production', canvasId: 'canvas' } as const;

test('FFmpeg 生成并拼接两段测试短片，ffprobe 验证时长、编码、音频及标签', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-media-test-'));
  try {
    const first = join(directory, "镜头 '一'.mp4");
    const second = join(directory, '镜头 & 二.mp4');
    await run('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
      '-t', '1', '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', first,
    ]);
    await run('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=120x160:r=25',
      '-t', '1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', second,
    ]);
    const clips: ExportClip[] = [
      { shotNumber: 3, title: '遇见<灯> & "影"', sourcePath: first, mediaKind: 'video', durationSeconds: 1, dialogue: '第一句' },
      { shotNumber: 7, sourcePath: second, mediaKind: 'video', durationSeconds: 1.2, subtitle: '第二句\n下一行' },
    ];
    const outputDir = join(directory, '成片 & 剪辑');
    const blobStore = new LocalFsBlobStore(join(directory, 'blobs'));
    const labeler = createCnPorts().contentLabeler;
    const bundle = await exportMp4Bundle({
      ...labeler.exportLabels('test-export'), clips, outputDir, blobStore, projectTitle: '窗边 & <初见>',
    });
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_name,codec_type,width,height,r_frame_rate:format=duration:format_tags',
      '-of', 'json', join(outputDir, 'output.mp4'),
    ]);
    const { streams, format } = JSON.parse(stdout);
    assert.ok(Math.abs(Number(format.duration) - 2.2) <= 0.05, `实际时长为 ${format.duration}`);
    const video = streams.find((stream: { codec_type: string }) => stream.codec_type === 'video');
    assert.deepEqual([video.codec_name, video.width, video.height, video.r_frame_rate], ['h264', 1280, 720, '30/1']);
    assert.ok(streams.some((stream: { codec_name: string }) => stream.codec_name === 'aac'));
    await run('ffmpeg', ['-v', 'error', '-xerror', '-i', join(outputDir, 'output.mp4'), '-f', 'null', '-']);
    assert.equal(format.tags.title, 'AI生成');
    assert.match(format.tags.comment, /GB 45438-2025/);
    assert.equal(JSON.parse(format.tags.AIGC).AIGC.ProduceID, 'test-export');

    const srt = await readFile(join(outputDir, 'output.srt'), 'utf8');
    assert.equal(srt, '1\r\n00:00:00,000 --> 00:00:01,000\r\n第一句\r\n\r\n2\r\n00:00:01,000 --> 00:00:02,200\r\n第二句\r\n下一行\r\n');
    const subtitleProbe = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name',
      '-of', 'csv=p=0', join(outputDir, 'output.srt')]);
    assert.equal(subtitleProbe.stdout.trim(), 'subrip');
    const fcpxml = await readFile(join(outputDir, 'output.fcpxml'), 'utf8');
    assert.match(fcpxml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">/);
    assert.match(fcpxml, /frameDuration="1\/30s"/);
    assert.match(fcpxml, /<sequence format="r1" duration="66\/30s"/);
    assert.match(fcpxml, /<asset-clip ref="r2" name="镜头 003 · 遇见&lt;灯&gt; &amp; &quot;影&quot;" offset="0s"/);
    assert.match(fcpxml, /<asset-clip ref="r3" name="镜头 007" offset="1s".*duration="36\/30s"/);
    assert.match(fcpxml, /<project name="窗边 &amp; &lt;初见&gt;">/);
    assert.match(fcpxml, /src="\.\/media\/shot-002.mp4"/);
    assert.deepEqual(await blobStore.get(bundle.mp4.digest), await readFile(join(outputDir, 'output.mp4')));
    assert.deepEqual(await blobStore.get(bundle.srt.digest), Buffer.from(srt));
    assert.deepEqual(await blobStore.get(bundle.fcpxml.digest), Buffer.from(fcpxml));
    assert.deepEqual(await blobStore.get(bundle.media[1]!.digest), await readFile(join(outputDir, bundle.media[1]!.path)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Worker 处理本地模拟生成与静帧 Animatic，支持内存或真实 Redis 队列', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-still-test-'));
  try {
    const png = join(directory, 'still.png');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=120x160', '-frames:v', '1', '-update', '1', png]);
    const store = new LocalFsBlobStore(join(directory, 'blobs'));
    const still = await readFile(png);
    const enlarged = await store.put(Buffer.concat([still, Buffer.alloc(2_100_000)]));
    const reference = await createBlobReferenceResolver(store)({
      scope, engineRef: { engineId: 'cn.zhipu.cogvideox-flash' }, idemKey: 'reference',
      params: { referenceArtifactIds: ['frame'] }, referenceStorageKeys: { frame: enlarged.storageKey },
    }, 'frame');
    assert.ok('data' in reference && reference.data.length < 300_000);
    assert.equal(detectBlobMediaType(reference.data), 'image/jpeg');
    const capability = CN_LAUNCH_CAPABILITIES.find(({ engineId }) => engineId === 'cn.zhipu.cogview-3-flash')!;
    const ports = createCnPorts([new MockVendorAdapter(capability, store, () => still)]);
    // 测试不消费开发工作台的任务，也不让开发进程领取测试作业。
    const prefix = 'studio_worker_' + randomUUID();
    const redisUrl = process.env.STUDIO_TEST_REDIS_URL;
    const worker = createWorkerRuntime({
      handlers: createQueueHandlers(ports, { blobStore: store }),
      ...(redisUrl ? { redisUrl, prefix } : {}),
    });
    const generation: GenerationJob = {
      scope, engineRef: { engineId: capability.engineId }, idemKey: 'generate', mediaKind: 'image', params: { prompt: '试拍' },
    };
    const exportJob = (storageKey: string): ExportJob => ({
      scope, idemKey: 'animatic', projectTitle: '试拍', mode: 'animatic', format: 'mp4_bundle',
      clips: [{ shotNumber: 1, mediaKind: 'image', storageKey, durationSeconds: 2 }],
    });
    let result: ExportResult;
    try {
      if (redisUrl) {
        const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
        const generationQueue = new Queue(GENERATION_QUEUE, { connection, prefix });
        const exportQueue = new Queue(EXPORT_QUEUE, { connection, prefix });
        const generationEvents = new QueueEvents(GENERATION_QUEUE, { connection, prefix });
        const exportEvents = new QueueEvents(EXPORT_QUEUE, { connection, prefix });
        try {
          await Promise.all([worker.ready(), generationEvents.waitUntilReady(), exportEvents.waitUntilReady()]);
          const queued = await generationQueue.add('generate', generation);
          const generated = await queued.waitUntilFinished(generationEvents, 10_000);
          const render = await exportQueue.add('render', exportJob(generated.storageKey));
          result = await render.waitUntilFinished(exportEvents, 10_000);
        } finally {
          await Promise.all([generationQueue.close(), exportQueue.close(), generationEvents.close(), exportEvents.close()]);
          connection.disconnect();
        }
      } else {
        const generated = await worker.handlers.generation(generation);
        const job = exportJob(generated.storageKey);
        await assert.rejects(worker.handlers.export({ ...job, scope: { ...scope, region: 'global' } }), /作业区域/);
        await assert.rejects(worker.handlers.export({ ...job, mode: 'render' }), /需要视频素材/);
        result = await worker.handlers.export(job);
      }
    } finally {
      await worker.close();
    }
    assert.equal(result.mediaType, 'video/mp4');
    assert.equal(result.explicit && result.implicit, true);
    assert.equal(result.srt.mediaType, 'application/x-subrip');
    assert.equal(result.fcpxml.mediaType, 'application/xml');
    const rendered = join(directory, 'animatic.mp4');
    await writeFile(rendered, await store.get(result.mp4.digest));
    const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=nb_frames', '-of', 'csv=p=0', rendered]);
    assert.equal(stdout.trim(), '60');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('字幕空镜头延长时间线且字幕连续编号，XML 转义属性与非法字符', () => {
  assert.equal(generateSrt([{ durationSeconds: 2 }, { durationSeconds: 1, dialogue: '对白' }]),
    '1\r\n00:00:02,000 --> 00:00:03,000\r\n对白\r\n');
  const xml = generateFcpxml("名\u0000 \uD800 🎬 '", [{
    mediaKind: 'image', shotNumber: 1, sourcePath: './a?x=y&z=1', durationSeconds: 1,
  }]);
  assert.match(xml, /名� � 🎬 &apos;/u);
  assert.match(xml, /a\?x=y&amp;z=1/);
  assert.throws(() => generateSrt([{ durationSeconds: Infinity }]), /镜头时长/);
});

test('9:16 竖屏短剧动态画幅导出：ffprobe 验证 720x1280 与 FCPXML 宽高', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-portrait-test-'));
  try {
    const png = join(directory, 'portrait.png');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=navy:s=360x640', '-frames:v', '1', '-update', '1', png]);
    const store = new LocalFsBlobStore(join(directory, 'blobs'));
    const labeler = createCnPorts().contentLabeler;
    const outputDir = join(directory, 'out');
    await exportMp4Bundle({
      ...labeler.exportLabels('portrait-export'),
      aspectRatio: '9:16',
      projectTitle: '竖屏短剧测试',
      clips: [{ shotNumber: 1, title: '竖屏开场', sourcePath: png, mediaKind: 'image', durationSeconds: 1.5, dialogue: '你好世界' }],
      outputDir,
      blobStore: store,
    });
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,nb_frames', '-of', 'json',
      join(outputDir, 'output.mp4'),
    ]);
    const stream = JSON.parse(stdout).streams[0];
    assert.equal(stream.width, 720);
    assert.equal(stream.height, 1280);
    assert.equal(stream.nb_frames, '45');
    const fcpxml = await readFile(join(outputDir, 'output.fcpxml'), 'utf8');
    assert.match(fcpxml, /width="720" height="1280"/);
    assert.doesNotMatch(fcpxml, /FFVideoFormat720p30/);
    const srt = await readFile(join(outputDir, 'output.srt'), 'utf8');
    assert.match(srt, /你好世界/);
    assert.doesNotMatch(srt, /竖屏开场/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('9:16 竖屏视频精渲模式导出：ffprobe 验证 720x1280 与音视频流', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-portrait-video-test-'));
  try {
    const clip = join(directory, 'portrait-clip.mp4');
    await run('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=purple:s=360x640:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
      '-t', '1.2', '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', clip,
    ]);
    const store = new LocalFsBlobStore(join(directory, 'blobs'));
    const labeler = createCnPorts().contentLabeler;
    const outputDir = join(directory, 'out');
    await exportMp4Bundle({
      ...labeler.exportLabels('portrait-render-export'),
      aspectRatio: '9:16',
      projectTitle: '竖屏视频精渲测试',
      clips: [{ shotNumber: 1, title: '竖屏视频镜', sourcePath: clip, mediaKind: 'video', durationSeconds: 1.2, dialogue: '风起于青萍之末' }],
      outputDir,
      blobStore: store,
    });
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_name,codec_type,width,height,r_frame_rate', '-of', 'json',
      join(outputDir, 'output.mp4'),
    ]);
    const streams = JSON.parse(stdout).streams as Array<{ codec_type: string; codec_name: string; width?: number; height?: number; r_frame_rate?: string }>;
    const video = streams.find((s) => s.codec_type === 'video');
    assert.deepEqual([video?.codec_name, video?.width, video?.height, video?.r_frame_rate], ['h264', 720, 1280, '30/1']);
    assert.ok(streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
    const srt = await readFile(join(outputDir, 'output.srt'), 'utf8');
    assert.match(srt, /风起于青萍之末/);
    assert.doesNotMatch(srt, /竖屏视频镜/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('UnrecoverableError 在未耗尽 attempts 时立即触发 onGenerationFailed 终态回调', {
  timeout: 20_000,
  skip: !process.env.TEST_REDIS_URL,
}, async () => {
  const redisUrl = process.env.TEST_REDIS_URL!;
  const prefix = 'unrecoverable_' + randomUUID();
  let failedCalls = 0;
  let capturedReason = '';
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue<{ id: string }>(GENERATION_QUEUE, { connection, prefix });
  const events = new QueueEvents(GENERATION_QUEUE, { connection, prefix });
  const runtime = createWorkerRuntime<{ id: string }, { id: string }, void, void>({
    redisUrl,
    prefix,
    handlers: {
      async generation() {
        throw new UnrecoverableError('不可恢复的供应商永久拒绝');
      },
      async export() {},
      async onGenerationFailed(_job, error) {
        failedCalls += 1;
        capturedReason = error.message;
      },
    },
  });
  try {
    await Promise.all([runtime.ready(), events.waitUntilReady()]);
    const job = await queue.add('gen', { id: 'job-1' }, { attempts: 3 });
    await assert.rejects(job.waitUntilFinished(events, 10_000));
  } finally {
    await runtime.close();
    await Promise.allSettled([queue.close(), events.close()]);
    connection.disconnect();
  }
  assert.equal(failedCalls, 1);
  assert.match(capturedReason, /不可恢复/);
});
