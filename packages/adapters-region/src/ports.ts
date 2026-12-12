import type { ExecutionScope, LedgerEntry, RegionCode } from '@ai-drama-studio/contracts';
import type { GeneratedOutput, GenerationRequest, VendorAdapterRegistry } from '@ai-drama-studio/adapters-engine';

export type { VendorAdapterRegistry } from '@ai-drama-studio/adapters-engine';

export type ComplianceDecision =
  | { status: 'approved' }
  | { status: 'rejected' | 'unavailable'; reason: string };

export interface CompliancePipeline {
  precheckInput(request: GenerationRequest): ComplianceDecision;
  reviewOutput(scope: ExecutionScope, output: GeneratedOutput): Promise<ComplianceDecision>;
}

export type LabelStandard = 'gb_45438_2025' | 'c2pa';
export type LabelOutput = GeneratedOutput & { standard: LabelStandard; explicit: boolean; implicit: boolean };
export type ExportLabels = { watermarkText: string; metadata: Record<string, string> };

export interface ContentLabeler {
  readonly standard: LabelStandard;
  labelOutput(scope: ExecutionScope, output: GeneratedOutput): Promise<LabelOutput>;
  exportLabels?(produceId: string): ExportLabels;
}

export const PAYMENT_CHANNELS = ['wechat_pay', 'alipay', 'merchant_of_record', 'stripe'] as const;
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];

export type PaymentRequest = Pick<LedgerEntry, 'tenantId' | 'region' | 'idemKey' | 'currency' | 'costMicros'> & {
  channel: PaymentChannel;
};

export interface PaymentProvider {
  readonly channels: readonly PaymentChannel[];
  createPayment(request: PaymentRequest): Promise<{ paymentId: string; checkoutUrl: string }>;
}

export type RegionPorts = {
  region: RegionCode;
  vendorAdapterRegistry: VendorAdapterRegistry;
  compliancePipeline: CompliancePipeline;
  contentLabeler: ContentLabeler;
  paymentProvider: PaymentProvider;
};
