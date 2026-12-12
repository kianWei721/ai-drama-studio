import { scopedRegistry } from '@ai-drama-studio/adapters-engine';
import type { GeneratedOutput, VendorAdapter } from '@ai-drama-studio/adapters-engine';
import type { ExecutionScope } from '@ai-drama-studio/contracts';
import type { CompliancePipeline, ContentLabeler, PaymentProvider, PaymentRequest, RegionPorts } from '../ports.ts';

export interface GdprCompliancePipeline extends CompliancePipeline {
  cascadeEraseSubject(request: { tenantId: string; subjectId: string; requestId: string }): Promise<void>;
}

export interface C2paLabeler extends ContentLabeler {
  readonly standard: 'c2pa';
  attachManifest(scope: ExecutionScope, output: GeneratedOutput): Promise<GeneratedOutput>;
}

export interface GlobalPaymentProvider extends PaymentProvider {
  readonly channels: readonly ['merchant_of_record', 'stripe'];
  createMorPayment(request: PaymentRequest & { channel: 'merchant_of_record' }): ReturnType<PaymentProvider['createPayment']>;
  createStripePayment(request: PaymentRequest & { channel: 'stripe' }): ReturnType<PaymentProvider['createPayment']>;
}

export function createGlobalPorts(adapters: readonly VendorAdapter[] = []): RegionPorts & {
  compliancePipeline: GdprCompliancePipeline; contentLabeler: C2paLabeler; paymentProvider: GlobalPaymentProvider;
} {
  const unavailable = () => {
    throw new Error('全球区域对应服务尚未配置');
  };
  return {
    region: 'global',
    vendorAdapterRegistry: scopedRegistry('global', adapters.map((adapter) => adapter.capability), adapters, { rejectUnavailable: true }),
    compliancePipeline: {
      precheckInput: () => ({ status: 'unavailable', reason: '全球输入预检尚未配置' }),
      reviewOutput: async () => ({ status: 'unavailable', reason: '全球输出复审尚未配置' }),
      cascadeEraseSubject: async () => unavailable(),
    },
    contentLabeler: {
      standard: 'c2pa',
      labelOutput: async () => unavailable(),
      attachManifest: async () => unavailable(),
    },
    paymentProvider: {
      channels: ['merchant_of_record', 'stripe'],
      createPayment: async () => unavailable(),
      createMorPayment: async () => unavailable(),
      createStripePayment: async () => unavailable(),
    },
  };
}
