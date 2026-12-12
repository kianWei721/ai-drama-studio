import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AspectRatio, ExecutionScope, MediaKind } from '@ai-drama-studio/contracts';
import type { GeneratedOutput, GenerationRequest } from '@ai-drama-studio/adapters-engine';
import { blobDigest, detectBlobMediaType } from '@ai-drama-studio/adapters-region';
import type { BlobStore, ComplianceDecision, LabelOutput, RegionPorts } from '@ai-drama-studio/adapters-region';
import { exportMp4Bundle } from './exporter.ts';
import type { ExportClip, Mp4Bundle } from './exporter.ts';

export type GenerationJob = GenerationRequest & { mediaKind: MediaKind };
export type ExportJob = {
  scope: ExecutionScope;
  idemKey: string;
  projectTitle: string;
  mode: 'animatic' | 'render';
  aspectRatio?: AspectRatio;
  clips: readonly (Omit<ExportClip, 'sourcePath' | 'hasAudio'> & { storageKey: string })[];
  format: 'mp4_bundle';
};

export type ExportResult = LabelOutput & Mp4Bundle;

function requireApproval(decision: ComplianceDecision): void {
  if (decision.status !== 'approved') throw new Error(decision.reason);
}

const extensions = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
} as const;

export function createQueueHandlers(ports: RegionPorts, options: {
  blobStore: BlobStore;
  render?: typeof exportMp4Bundle;
  watermarkFontPath?: string;
  sharedEditorialSource?: boolean;
}) {
  function assertRegion(scope: ExecutionScope) {
    if (scope.region !== ports.region) throw new Error('作业区域与 Worker 区域不匹配');
  }

  return {
    async generation(job: GenerationJob): Promise<LabelOutput> {
      assertRegion(job.scope);
      requireApproval(ports.compliancePipeline.precheckInput(job));
      const adapter = ports.vendorAdapterRegistry.resolve(job.engineRef, job.mediaKind);
      if (!adapter) throw new Error('当前区域缺少适用的引擎适配器');
      const output = await adapter.generate(job);
      if (output.mediaKind !== job.mediaKind) throw new Error('生成产物与作业媒体类型不匹配');
      requireApproval(await ports.compliancePipeline.reviewOutput(job.scope, output));
      return ports.contentLabeler.labelOutput(job.scope, output);
    },
    async export(job: ExportJob): Promise<ExportResult> {
      assertRegion(job.scope);
      if (job.format !== 'mp4_bundle' || !['animatic', 'render'].includes(job.mode)) {
        throw new Error('导出模式或格式不受支持');
      }
      if (!job.clips.length) throw new Error('导出至少需要一个输入产物');
      const labels = ports.contentLabeler.exportLabels?.(job.idemKey);
      if (!labels) throw new Error('当前区域缺少导出标识配置');
      const directory = await mkdtemp(join(tmpdir(), 'studio-export-'));
      try {
        const clips: ExportClip[] = [];
        for (const [index, input] of job.clips.entries()) {
          if (job.mode === 'render' && input.mediaKind !== 'video') throw new Error('成片导出需要视频素材');
          const bytes = await options.blobStore.get(blobDigest(input.storageKey));
          const mediaType = detectBlobMediaType(bytes);
          const extension = extensions[mediaType as keyof typeof extensions];
          if (!extension || !mediaType.startsWith(`${input.mediaKind}/`)) throw new Error('导入素材与声明类型不匹配');
          requireApproval(await ports.compliancePipeline.reviewOutput(job.scope, { ...input, mediaType }));
          const sourcePath = join(directory, `input-${index}.${extension}`);
          await writeFile(sourcePath, bytes);
          clips.push({ ...input, sourcePath });
        }
        const bundle = await (options.render ?? exportMp4Bundle)({
          ...labels,
          projectTitle: job.projectTitle,
          clips,
          outputDir: directory,
          blobStore: options.blobStore,
          ...(job.aspectRatio ? { aspectRatio: job.aspectRatio } : {}),
          ...(options.sharedEditorialSource && { sharedEditorialSource: true }),
          ...(options.watermarkFontPath ? { watermarkFontPath: options.watermarkFontPath } : {}),
        });
        const output: GeneratedOutput = {
          storageKey: bundle.mp4.storageKey, mediaKind: 'video', mediaType: bundle.mp4.mediaType,
        };
        requireApproval(await ports.compliancePipeline.reviewOutput(job.scope, output));
        return { ...bundle, ...output, standard: ports.contentLabeler.standard, explicit: true, implicit: true };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
