import { CN_LAUNCH_CAPABILITIES } from '@ai-drama-studio/adapters-engine';
import type { GeneratedOutput, VendorAdapter } from '@ai-drama-studio/adapters-engine';
import type { ExecutionScope } from '@ai-drama-studio/contracts';
import type { ContentLabeler, PaymentProvider, PaymentRequest, RegionPorts } from '../ports.ts';
import { scopedRegistry } from '../scoped-registry.ts';

export interface Gb45438Labeler extends ContentLabeler {
  readonly standard: 'gb_45438_2025';
  addExplicitLabel(scope: ExecutionScope, output: GeneratedOutput): Promise<GeneratedOutput>;
  embedImplicitLabel(scope: ExecutionScope, output: GeneratedOutput): Promise<GeneratedOutput>;
}

export interface CnPaymentProvider extends PaymentProvider {
  readonly channels: readonly ['wechat_pay', 'alipay'];
  createWechatPayment(request: PaymentRequest & { channel: 'wechat_pay' }): ReturnType<PaymentProvider['createPayment']>;
  createAlipayPayment(request: PaymentRequest & { channel: 'alipay' }): ReturnType<PaymentProvider['createPayment']>;
}

export function createCnPorts(adapters: readonly VendorAdapter[] = []): RegionPorts & {
  contentLabeler: Gb45438Labeler; paymentProvider: CnPaymentProvider;
} {
  const unavailable = () => {
    throw new Error('国内区域对应服务尚未配置');
  };
  return {
    region: 'cn',
    vendorAdapterRegistry: scopedRegistry('cn', CN_LAUNCH_CAPABILITIES, adapters),
    compliancePipeline: {
      precheckInput: () => ({ status: 'unavailable', reason: '国内输入预检尚未配置' }),
      reviewOutput: async () => ({ status: 'unavailable', reason: '国内输出复审尚未配置' }),
    },
    contentLabeler: {
      standard: 'gb_45438_2025',
      labelOutput: async () => unavailable(),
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
