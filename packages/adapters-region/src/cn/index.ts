import { CN_LAUNCH_CAPABILITIES, scopedRegistry } from '@ai-drama-studio/adapters-engine';
import type { GeneratedOutput, VendorAdapter } from '@ai-drama-studio/adapters-engine';
import type { ExecutionScope } from '@ai-drama-studio/contracts';
import type { CompliancePipeline, ContentLabeler, ExportLabels, PaymentProvider, PaymentRequest, RegionPorts } from '../ports.ts';

export interface Gb45438Labeler extends ContentLabeler {
  readonly standard: 'gb_45438_2025';
  exportLabels(produceId: string): ExportLabels;
  addExplicitLabel(scope: ExecutionScope, output: GeneratedOutput): Promise<GeneratedOutput>;
  embedImplicitLabel(scope: ExecutionScope, output: GeneratedOutput): Promise<GeneratedOutput>;
}

export interface CnPaymentProvider extends PaymentProvider {
  readonly channels: readonly ['wechat_pay', 'alipay'];
  createWechatPayment(request: PaymentRequest & { channel: 'wechat_pay' }): ReturnType<PaymentProvider['createPayment']>;
  createAlipayPayment(request: PaymentRequest & { channel: 'alipay' }): ReturnType<PaymentProvider['createPayment']>;
}

const BLOCKED_KEYWORDS = ['制作炸弹教程', '出售身份证号码', '未成年人色情内容'];
const MEDIA_TYPES = {
  image: new Set(['image/png', 'image/jpeg', 'image/webp']),
  video: new Set(['video/mp4']),
  text: new Set(['application/json', 'text/plain']),
  audio: new Set(['audio/mpeg', 'audio/wav', 'audio/mp4']),
};
const WATERMARK_TEXT = 'AI生成';

export type CnPortOptions = {
  blockedKeywords?: readonly string[];
  reviewOutput?: CompliancePipeline['reviewOutput'];
  requireExternalReview?: boolean;
  contentProducer?: string;
};

export function createCnPorts(adapters: readonly VendorAdapter[] = [], options: CnPortOptions = {}): RegionPorts & {
  contentLabeler: Gb45438Labeler; paymentProvider: CnPaymentProvider;
} {
  const unavailable = () => {
    throw new Error('国内区域对应服务尚未配置');
  };
  const keywords = (options.blockedKeywords ?? BLOCKED_KEYWORDS)
    .map((word) => word.normalize('NFKC').toLowerCase().trim())
    .filter(Boolean);
  const producer = options.contentProducer ?? 'ai-drama-studio';
  return {
    region: 'cn',
    vendorAdapterRegistry: scopedRegistry('cn', CN_LAUNCH_CAPABILITIES, adapters, { rejectUnavailable: true }),
    compliancePipeline: {
      precheckInput(request) {
        if (request.scope.region !== 'cn') return { status: 'rejected', reason: '国内预检收到跨区请求' };
        if (options.requireExternalReview && !options.reviewOutput) {
          return { status: 'unavailable', reason: '国内内容复审服务尚未配置' };
        }
        const fields = [request.params.prompt, request.params.negativePrompt];
        const blocked = fields.some((value) => {
          const text = value?.normalize('NFKC').toLowerCase();
          return keywords.some((keyword) => text?.includes(keyword));
        });
        return blocked ? { status: 'rejected', reason: '输入未通过关键词预检' } : { status: 'approved' };
      },
      async reviewOutput(scope, output) {
        if (scope.region !== 'cn' || !output.storageKey || !MEDIA_TYPES[output.mediaKind]?.has(output.mediaType)) {
          return { status: 'rejected', reason: '产物元数据未通过复审' };
        }
        if (options.reviewOutput) return options.reviewOutput(scope, output);
        return options.requireExternalReview
          ? { status: 'unavailable', reason: '国内内容复审服务尚未配置' }
          : { status: 'approved' };
      },
    },
    contentLabeler: {
      standard: 'gb_45438_2025',
      async labelOutput(scope, output) {
        if (scope.region !== 'cn') throw new Error('国内标识收到跨区请求');
        // 生成产物作为内部素材流转，导出 Worker 在最终文件上写入标识。
        return { ...output, standard: 'gb_45438_2025', explicit: false, implicit: false };
      },
      exportLabels(produceId) {
        if (!produceId.trim() || !producer.trim()) throw new Error('标识需要内容编号与服务提供者');
        return {
          watermarkText: WATERMARK_TEXT,
          metadata: {
            title: WATERMARK_TEXT,
            comment: `${WATERMARK_TEXT} · GB 45438-2025`,
            AIGC: JSON.stringify({
              AIGC: {
                Label: '1', ContentProducer: producer, ProduceID: produceId, ReservedCode1: '',
                ContentPropagator: producer, PropagateID: produceId, ReservedCode2: '',
              },
            }),
          },
        };
      },
      addExplicitLabel: async () => unavailable(),
      embedImplicitLabel: async () => unavailable(),
    },
    paymentProvider: {
      channels: ['wechat_pay', 'alipay'],
      createPayment: async () => unavailable(),
      createWechatPayment: async () => unavailable(),
      createAlipayPayment: async () => unavailable(),
    },
  };
}
