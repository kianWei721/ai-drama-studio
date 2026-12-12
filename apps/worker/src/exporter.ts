import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ASPECT_RATIO_DIMENSIONS } from '@ai-drama-studio/contracts';
import type { AspectRatio } from '@ai-drama-studio/contracts';
import type { BlobInfo, BlobStore } from '@ai-drama-studio/adapters-region';

const execFileAsync = promisify(execFile);
const FRAME_RATE = 30;

export function dimensionsForAspectRatio(aspectRatio: AspectRatio = '16:9') {
  return ASPECT_RATIO_DIMENSIONS[aspectRatio] ?? ASPECT_RATIO_DIMENSIONS['16:9'];
}

export type ClipTiming = {
  durationSeconds: number;
  subtitle?: string;
  dialogue?: string;
};

export type ExportClip = ClipTiming & {
  shotNumber: number;
  sourcePath: string;
  mediaKind: 'image' | 'video';
  title?: string;
  hasAudio?: boolean;
};

export type Mp4Bundle = {
  mp4: BlobInfo;
  srt: BlobInfo;
  fcpxml: BlobInfo;
  media: Array<BlobInfo & { path: string }>;
};

function timeline<T extends ClipTiming>(clips: readonly T[]) {
  let offset = 0;
  return clips.map((clip) => {
    const frames = Math.round(clip.durationSeconds * FRAME_RATE);
    if (!Number.isFinite(clip.durationSeconds) || frames < 1 || clip.durationSeconds > 120) {
      throw new Error('镜头时长必须介于一帧与 120 秒之间');
    }
    const entry = { clip, frames, offset };
    offset += frames;
    return entry;
  });
}

function srtTime(frames: number) {
  const millis = Math.round(frames * 1000 / FRAME_RATE);
  const fields = [Math.floor(millis / 3_600_000), Math.floor(millis / 60_000) % 60, Math.floor(millis / 1000) % 60];
  return `${fields.map((value) => String(value).padStart(2, '0')).join(':')},${String(millis % 1000).padStart(3, '0')}`;
}

export function generateSrt(clips: readonly ClipTiming[]): string {
  const cues: string[] = [];
  for (const { clip, frames, offset } of timeline(clips)) {
    const text = (clip.subtitle?.trim() || clip.dialogue?.trim() || '')
      .split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean).join('\r\n');
    if (text) cues.push(`${cues.length + 1}\r\n${srtTime(offset)} --> ${srtTime(offset + frames)}\r\n${text}\r\n`);
  }
  // 无字幕时保留 UTF-8 字节序标记，生成可下载的空字幕文件。
  return cues.length === 0 ? '\uFEFF' : cues.join('\r\n');
}

const xmlEscapes: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  '\r': '&#13;', '\n': '&#10;', '\t': '&#9;',
};

function xml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '\uFFFD')
    .replace(/[&<>"'\r\n\t]/g, (character) => xmlEscapes[character]!);
}

function fcpxmlTime(frames: number) {
  return frames % FRAME_RATE === 0 ? `${frames / FRAME_RATE}s` : `${frames}/${FRAME_RATE}s`;
}

export function generateFcpxml(
  projectTitle: string,
  clips: readonly ExportClip[],
  sharedSourcePath?: string,
  aspectRatio: AspectRatio = '16:9',
): string {
  if (!clips.length) throw new Error('导出至少需要一个输入产物');
  const { width, height } = dimensionsForAspectRatio(aspectRatio);
  const formatNameAttr = width === 1280 && height === 720 ? ' name="FFVideoFormat720p30"' : '';
  const entries = timeline(clips);
  const resources: string[] = [];
  const spine: string[] = [];
  const last = entries.at(-1)!;
  if (sharedSourcePath) {
    const duration = fcpxmlTime(last.offset + last.frames);
    resources.push(
      '    <asset id="r2" name="' + xml(projectTitle) + '" start="0s" duration="' + duration +
      '" format="r1" hasVideo="1" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000">\n' +
      '      <media-rep kind="original-media" src="' + xml(sharedSourcePath) + '"/>\n    </asset>',
    );
  }
  for (const [index, { clip, offset, frames }] of entries.entries()) {
    if (!Number.isSafeInteger(clip.shotNumber) || clip.shotNumber < 1) throw new Error('镜号必须为正整数');
    if (sharedSourcePath) {
      const start = fcpxmlTime(offset);
      const name = xml('镜头 ' + String(clip.shotNumber).padStart(3, '0') + (clip.title ? ' · ' + clip.title : ''));
      spine.push('          <asset-clip ref="r2" name="' + name + '" offset="' + start + '" start="' + start +
        '" duration="' + fcpxmlTime(frames) + '"/>');
      continue;
    }
    const id = `r${index + 2}`;
    const name = xml(`镜头 ${String(clip.shotNumber).padStart(3, '0')}${clip.title ? ` · ${clip.title}` : ''}`);
    const source = isAbsolute(clip.sourcePath) ? pathToFileURL(clip.sourcePath).href : clip.sourcePath;
    const duration = fcpxmlTime(frames);
    const audio = clip.hasAudio ? 'hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000"' : 'hasAudio="0"';
    resources.push(
      `    <asset id="${id}" name="${name}" start="0s" duration="${clip.mediaKind === 'image' ? '0s' : duration}" format="r1" hasVideo="1" ${audio}>\n` +
      `      <media-rep kind="original-media" src="${xml(source)}"/>\n    </asset>`,
    );
    spine.push(`          <asset-clip ref="${id}" name="${name}" offset="${fcpxmlTime(offset)}" start="0s" duration="${duration}"/>`);
  }
  const title = xml(projectTitle);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.10">',
    '  <resources>',
    `    <format id="r1"${formatNameAttr} frameDuration="1/${FRAME_RATE}s" width="${width}" height="${height}" colorSpace="1-1-1 (Rec. 709)"/>`,
    ...resources,
    '  </resources>',
    `  <event name="${title}">`,
    `    <project name="${title}">`,
    `      <sequence format="r1" duration="${fcpxmlTime(last.offset + last.frames)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    '        <spine>',
    ...spine,
    '        </spine>',
    '      </sequence>',
    '    </project>',
    '  </event>',
    '</fcpxml>',
    '',
  ].join('\n');
}

async function ffmpeg(cwd: string, args: readonly string[]) {
  await execFileAsync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args],
    { cwd, windowsHide: true, timeout: 180_000 });
}

async function hasAudio(sourcePath: string) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-select_streams', 'a:0',
    '-show_entries', 'stream=index', '-of', 'csv=p=0', sourcePath,
  ], { windowsHide: true, timeout: 30_000 });
  return stdout.trim().length > 0;
}

async function prepareWatermark(directory: string, text: string, fontPath?: string) {
  if (!text.trim() || /[\r\n\u0000]/.test(text)) throw new Error('显式标识需要单行非空文案');
  await writeFile(join(directory, 'watermark.txt'), text, 'utf8');
  const candidates = fontPath ? [fontPath] : [
    ...(process.env.WINDIR ? [join(process.env.WINDIR, 'Fonts', 'msyh.ttc')] : []),
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/System/Library/Fonts/PingFang.ttc',
  ];
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) {
      await copyFile(candidate, join(directory, 'watermark-font.ttf'));
      return 'fontfile=watermark-font.ttf:';
    }
  }
  if (fontPath || /[^\x20-\x7E]/.test(text)) throw new Error('请配置支持水印字符的 FFMPEG_WATERMARK_FONT');
  return '';
}

type ExportOptions = {
  clips: readonly ExportClip[];
  outputDir: string;
  projectTitle?: string;
  aspectRatio?: AspectRatio;
  watermarkText: string;
  metadata?: Readonly<Record<string, string>>;
  watermarkFontPath?: string;
  sharedEditorialSource?: boolean;
  blobStore: BlobStore;
};

export async function exportMp4Bundle(options: ExportOptions): Promise<Mp4Bundle> {
  const outputDir = resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });
  const workingDir = await mkdtemp(join(outputDir, '.render-'));
  try {
    const bundle = await renderBundle(options, workingDir);
    await mkdir(join(outputDir, 'media'), { recursive: true });
    for (const path of [...bundle.media.map((item) => item.path), 'output.mp4', 'output.srt', 'output.fcpxml']) {
      await rename(join(workingDir, path), join(outputDir, path));
    }
    return bundle;
  } finally {
    await rm(workingDir, { recursive: true, force: true });
  }
}

async function renderBundle(options: ExportOptions, workingDir: string): Promise<Mp4Bundle> {
  const { clips, blobStore, watermarkText } = options;
  if (!clips.length) throw new Error('导出至少需要一个输入产物');
  const aspectRatio: AspectRatio = options.aspectRatio ?? '16:9';
  const { width, height } = dimensionsForAspectRatio(aspectRatio);
  const watermarkFontSize = Math.max(24, Math.round(Math.min(width, height) * 0.075));
  const entries = timeline(clips);
  await mkdir(join(workingDir, 'media'));
  const font = await prepareWatermark(workingDir, watermarkText, options.watermarkFontPath);
  const watermarkFilter = `drawtext=${font}textfile=watermark.txt:expansion=none:x=24:y=24:fontsize=${watermarkFontSize}:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=8`;
  const videoFilter = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    `fps=${FRAME_RATE}`, 'setsar=1', 'tpad=stop_mode=clone:stop=-1',
    watermarkFilter,
  ].join(',');

  const media: Mp4Bundle['media'] = [];
  const editorialClips: ExportClip[] = [];
  const concat: string[] = ['ffconcat version 1.0'];
  for (const [index, { clip, frames }] of entries.entries()) {
    const path = `media/shot-${String(index + 1).padStart(3, '0')}.mp4`;
    const sourcePath = resolve(clip.sourcePath);
    const video = clip.mediaKind === 'video';
    const audio = video && await hasAudio(sourcePath);
    const duration = (frames / FRAME_RATE).toFixed(9);
    // Animatic 静态首帧先放大再执行缓慢 Ken Burns 推进运镜，消除像素抖动并提升预演节奏感。
    const step = (0.08 / Math.max(frames, 1)).toFixed(6);
    const imageFilter = [
      `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`,
      `pad=${width * 2}:${height * 2}:(ow-iw)/2:(oh-ih)/2`,
      `zoompan=z='min(zoom+${step},1.08)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${width}x${height}:fps=${FRAME_RATE}`,
      'setsar=1',
      watermarkFilter,
    ].join(',');
    const clipFilter = video ? videoFilter : imageFilter;
    await ffmpeg(workingDir, [
      '-protocol_whitelist', 'file', ...(video ? ['-f', 'mov'] : ['-f', 'image2', '-pattern_type', 'none']),
      '-i', sourcePath,
      ...(audio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
      '-map', '0:v:0', '-map', audio ? '0:a:0' : '1:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
      '-vf', clipFilter, '-af', 'apad', '-t', duration, '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', path,
    ]);
    concat.push(`file ${path}`, `duration ${duration}`);
    editorialClips.push({ ...clip, sourcePath: `./${path}`, mediaKind: 'video', hasAudio: true });
    media.push({ ...await blobStore.put(await readFile(join(workingDir, path))), path });
  }

  await writeFile(join(workingDir, 'clips.ffconcat'), concat.join('\n') + '\n', 'utf8');
  const metadata = { title: watermarkText, comment: `${watermarkText} · GB 45438-2025`, ...options.metadata };
  await ffmpeg(workingDir, [
    '-f', 'concat', '-safe', '1', '-protocol_whitelist', 'file', '-i', 'clips.ffconcat',
    '-map_metadata', '-1', '-c', 'copy',
    ...Object.entries(metadata).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]),
    '-movflags', '+faststart+use_metadata_tags', 'output.mp4',
  ]);

  const srt = Buffer.from(generateSrt(clips), 'utf8');
  const fcpxml = Buffer.from(generateFcpxml(options.projectTitle ?? '导出工程', editorialClips,
    options.sharedEditorialSource ? './output.mp4' : undefined, aspectRatio), 'utf8');
  await writeFile(join(workingDir, 'output.srt'), srt);
  await writeFile(join(workingDir, 'output.fcpxml'), fcpxml);
  return {
    mp4: await blobStore.put(await readFile(join(workingDir, 'output.mp4'))),
    srt: await blobStore.put(srt),
    fcpxml: await blobStore.put(fcpxml),
    media,
  };
}
