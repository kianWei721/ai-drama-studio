import { setTimeout as wait } from 'node:timers/promises';
import { shotBudgetSchema, shotSchema } from '@ai-drama-studio/contracts';
import type { GenerationRequest, TextAnalysisRequest, TextAnalysisResult, VendorAdapter } from '../index.ts';
import {
  cnCapability, firstResult, getReferences, jsonRecord, storeOutput, validateRequest, vendorHttp, VendorHttpError,
} from '../http.ts';
import type { VendorHttpOptions } from '../http.ts';

const BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
const COGVIEW_SIZES = {
  '1:1': '1024x1024',
  '4:3': '1152x864',
  '3:4': '864x1152',
  '16:9': '1344x768',
  '9:16': '768x1344',
} as const;

const shotDraftSchema = shotSchema.pick({
  title: true, script: true, storyboard: true, dialogue: true, shotSize: true, shotAngle: true, durationSeconds: true,
});

export type ZhipuOptions = VendorHttpOptions & {
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
};

export function createZhipuAdapters(options: ZhipuOptions) {
  const http = vendorHttp(options, BASE_URL);
  const textCapability = cnCapability('cn.zhipu.glm-5-3-flash');
  const imageCapability = cnCapability('cn.zhipu.cogview-3-flash');
  const videoCapability = cnCapability('cn.zhipu.cogvideox-flash');

  function parseTokenCount(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
  }

  async function chatJson(systemPrompt: string, userPrompt: string): Promise<TextAnalysisResult> {
    const started = Date.now();
    let response: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await http.json('chat/completions', {
          model: 'glm-5.3-flash',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          response_format: { type: 'json_object' },
          stream: false,
        });
        break;
      } catch (error) {
        if (attempt === 0 && error instanceof VendorHttpError && error.retryable) {
          await wait(300);
          continue;
        }
        throw error;
      }
    }
    const content = jsonRecord(firstResult(response, 'choices')?.message)?.content;
    if (typeof content !== 'string') throw new Error('智谱文本模型未返回 JSON 文本');
    const usageRecord = jsonRecord(jsonRecord(response)?.usage);
    return {
      rawText: content,
      engineId: textCapability.engineId,
      latencyMs: Math.max(0, Date.now() - started),
      usage: {
        promptTokens: parseTokenCount(usageRecord?.prompt_tokens),
        completionTokens: parseTokenCount(usageRecord?.completion_tokens),
        totalTokens: parseTokenCount(usageRecord?.total_tokens),
      },
    };
  }

  async function splitStory(request: GenerationRequest) {
    const { prompt } = validateRequest(request, textCapability);
    if (!prompt) throw new Error('拆镜需要故事文本');
    const budget = request.shotBudget ? shotBudgetSchema.parse(request.shotBudget) : undefined;
    const budgetPrompt = budget
      ? `镜数须在 ${budget.minShots} 至 ${budget.maxShots} 之间。总时长目标为 ${budget.targetDurationMs / 1000} 秒，单镜 ${budget.minShotDurationMs / 1000} 至 ${budget.maxShotDurationMs / 1000} 秒，建议 ${budget.recommendedShotDurationMs / 1000} 秒。`
      : '生成 1 至 12 个镜头。';
    const chat = await chatJson([
      '将用户故事拆分成适合拍摄的镜头，按叙事顺序返回仅含 shots 数组的 JSON 对象。',
      '每个镜头包含 title（镜头标题）、script（动作与叙事）、storyboard（画面和镜头运动）、dialogue（对白，无对白填空串）。',
      `shotSize 从 ${shotDraftSchema.shape.shotSize.options.join('、')} 中选择。`,
      `shotAngle 从 ${shotDraftSchema.shape.shotAngle.options.join('、')} 中选择。`,
      'durationSeconds 为正整数秒数。', budgetPrompt,
    ].join('\n'), prompt);
    let decoded: unknown;
    try {
      decoded = JSON.parse(chat.rawText);
    } catch {
      throw new Error('智谱拆镜返回了无效 JSON');
    }
    const shots = jsonRecord(decoded)?.shots;
    if (!Array.isArray(shots) || shots.length < (budget?.minShots ?? 1) || shots.length > (budget?.maxShots ?? 12)) {
      throw new Error('拆镜结果未满足镜数预算');
    }
    const parsed = shotDraftSchema.array().safeParse(shots);
    if (!parsed.success) throw new Error('智谱拆镜结果字段不符合契约');
    return { shots: parsed.data };
  }

  const text: VendorAdapter = {
    capability: textCapability,
    async generate(request) {
      const result = await splitStory(request);
      return storeOutput(options.outputStore, Buffer.from(JSON.stringify(result)), 'text');
    },
    async analyzeText(request: TextAnalysisRequest) {
      if (!textCapability.regions.includes(request.scope.region) || request.engineRef.engineId !== textCapability.engineId) {
        throw new Error('文本分析请求与引擎路由不匹配');
      }
      return chatJson(request.systemPrompt, request.userPrompt);
    },
  };

  const image: VendorAdapter = {
    capability: imageCapability,
    async generate(request) {
      const { prompt, aspectRatio = '1:1' } = validateRequest(request, imageCapability);
      if (!prompt) throw new Error('图像生成需要提示词');
      const response = await http.json('images/generations', {
        model: 'cogview-3-flash', prompt, size: COGVIEW_SIZES[aspectRatio],
      });
      const url = firstResult(response, 'data')?.url;
      if (typeof url !== 'string') throw new Error('智谱图像生成未返回下载地址');
      return http.saveMedia(url, 'image');
    },
  };

  const video: VendorAdapter = {
    capability: videoCapability,
    async generate(request) {
      const { prompt, referenceArtifactIds } = validateRequest(request, videoCapability);
      if (referenceArtifactIds?.length !== 1) throw new Error('图生视频需要一张参考图');
      const [imageUrl] = await getReferences(options, request);
      const submitted = jsonRecord(await http.json('videos/generations', {
        model: 'cogvideox-flash',
        image_url: imageUrl,
        ...(prompt ? { prompt } : {}),
      }));
      const taskId = submitted?.id;
      if (typeof taskId !== 'string' || !taskId || taskId === '.' || taskId === '..') {
        throw new Error('智谱视频提交未返回有效任务号');
      }
      const timeout = AbortSignal.timeout(options.pollTimeoutMs ?? 10 * 60_000);
      let interval = options.pollIntervalMs ?? 3_000;
      try {
        while (!timeout.aborted) {
          await wait(interval, undefined, { signal: timeout });
          let result: unknown;
          try {
            result = await http.json(`async-result/${encodeURIComponent(taskId)}`, undefined, timeout);
            interval = options.pollIntervalMs ?? 3_000;
          } catch (error) {
            if (!(error instanceof VendorHttpError) || !error.retryable) throw error;
            interval = Math.min(Math.max(1_000, interval * 2), 15_000);
            continue;
          }
          switch (jsonRecord(result)?.task_status) {
            case 'PROCESSING':
            case 'QUEUED':
              continue;
            case 'SUCCESS': {
              const url = firstResult(result, 'video_result')?.url;
              if (typeof url !== 'string') throw new Error('智谱视频生成未返回下载地址');
              return http.saveMedia(url, 'video');
            }
            case 'FAIL':
            case 'FAILED':
              throw new Error('智谱视频生成失败');
            default:
              throw new Error('智谱视频返回了无法识别的任务状态');
          }
        }
      } catch (error) {
        if (!timeout.aborted) throw error;
      }
      throw new Error('智谱视频轮询超时');
    },
  };

  return { text, image, video, splitStory };
}
