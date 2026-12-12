import type { ExecutionScope, MediaKind } from '@ai-drama-studio/contracts';
import type { GeneratedOutput, GenerationRequest } from '@ai-drama-studio/adapters-engine';
import type { ComplianceDecision, LabelOutput, RegionPorts } from '@ai-drama-studio/adapters-region';

export const QUEUES = ['generation', 'export'] as const;

export type GenerationJob = GenerationRequest & { mediaKind: MediaKind };

export type ExportJob = {
  scope: ExecutionScope;
  idemKey: string;
  inputStorageKeys: readonly string[];
  format: 'mp4' | 'webm';
};

export interface FfmpegExporter {
  render(job: ExportJob): Promise<GeneratedOutput>;
}

function requireApproval(decision: ComplianceDecision): void {
  if (decision.status !== 'approved') throw new Error(decision.reason);
}

export function createQueueHandlers(ports: RegionPorts, ffmpeg: FfmpegExporter) {
  function assertRegion(scope: ExecutionScope) {
    if (scope.region !== ports.region) throw new Error('作业区域与 Worker 区域不匹配');
  }

  async function reviewAndLabel(scope: ExecutionScope, output: GeneratedOutput): Promise<LabelOutput> {
    requireApproval(await ports.compliancePipeline.reviewOutput(scope, output));
    const labelled = await ports.contentLabeler.labelOutput(scope, output);
    if (labelled.standard !== ports.contentLabeler.standard ||
        (ports.region === 'cn' && (!labelled.explicit || !labelled.implicit))) {
      throw new Error('产物标识不完整');
    }
    return labelled;
  }

  return {
    async generation(job: GenerationJob): Promise<LabelOutput> {
      assertRegion(job.scope);
      requireApproval(ports.compliancePipeline.precheckInput(job));
      const adapter = ports.vendorAdapterRegistry.resolve(job.engineRef, job.mediaKind);
      if (!adapter) throw new Error('当前区域缺少适用的引擎适配器');
      const output = await adapter.generate(job);
      if (output.mediaKind !== job.mediaKind) throw new Error('生成产物与作业媒体类型不匹配');
      return reviewAndLabel(job.scope, output);
    },
    async export(job: ExportJob): Promise<LabelOutput> {
      assertRegion(job.scope);
      if (job.inputStorageKeys.length === 0) throw new Error('导出至少需要一个输入产物');
      const output = await ffmpeg.render(job);
      // 转码可能丢弃产物内嵌标识，因此对最终文件执行复审和标识。
      return reviewAndLabel(job.scope, output);
    },
  };
}
