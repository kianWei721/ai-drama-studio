import { isDeepStrictEqual } from 'node:util';
import { engineCapabilitySchema } from '@ai-drama-studio/contracts';
import type {
  CanonicalParams, EngineCapability, EngineRef, ExecutionScope, MediaKind, RegionCode, ShotBudget,
} from '@ai-drama-studio/contracts';

export type GenerationRequest = {
  scope: ExecutionScope;
  engineRef: EngineRef;
  idemKey: string;
  params: CanonicalParams;
  shotBudget?: ShotBudget;
  referenceStorageKeys?: Readonly<Record<string, string>>;
};

export type GeneratedOutput = { storageKey: string; mediaKind: MediaKind; mediaType: string };

export type TextAnalysisRequest = {
  scope: Pick<ExecutionScope, 'tenantId' | 'region'>;
  engineRef: EngineRef;
  templateVersion: string;
  systemPrompt: string;
  userPrompt: string;
};

export type TextAnalysisResult = {
  rawText: string;
  engineId: string;
  latencyMs: number;
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
  };
};

export interface VendorAdapter {
  readonly capability: EngineCapability;
  generate(request: GenerationRequest): Promise<GeneratedOutput>;
  analyzeText?(request: TextAnalysisRequest): Promise<TextAnalysisResult>;
}

export interface VendorAdapterRegistry {
  list(mediaKind?: MediaKind): readonly EngineCapability[];
  resolve(engineRef: EngineRef, mediaKind: MediaKind): VendorAdapter | undefined;
}

export class RegionRoutingError extends Error {
  override name = 'RegionRoutingError';
}

export class EngineRegistry {
  private readonly byId = new Map<string, EngineCapability>();

  constructor(capabilities: readonly EngineCapability[]) {
    for (const declaration of capabilities) {
      const capability = engineCapabilitySchema.parse(declaration);
      if (this.byId.has(capability.engineId)) throw new Error(`重复引擎标识 ${capability.engineId}`);
      this.byId.set(capability.engineId, capability);
    }
  }

  list(region: RegionCode, mediaKind?: MediaKind): EngineCapability[] {
    return [...this.byId.values()]
      .filter((capability) => this.supports(capability, region, mediaKind))
      .map((capability) => structuredClone(capability));
  }

  resolve(region: RegionCode, engineRef: EngineRef, mediaKind?: MediaKind): EngineCapability | undefined {
    const capability = this.byId.get(engineRef.engineId);
    return capability && this.supports(capability, region, mediaKind) ? structuredClone(capability) : undefined;
  }

  private supports(capability: EngineCapability, region: RegionCode, mediaKind?: MediaKind): boolean {
    return capability.regions.includes(region) && (mediaKind === undefined || capability.mediaKind === mediaKind);
  }
}

export function scopedRegistry(
  region: RegionCode,
  capabilities: readonly EngineCapability[],
  adapters: readonly VendorAdapter[],
  options: { rejectUnavailable?: boolean } = {},
): VendorAdapterRegistry {
  const catalog = new EngineRegistry(capabilities);
  const registered = new Map<string, VendorAdapter>();

  for (const adapter of adapters) {
    const configured = engineCapabilitySchema.parse(adapter.capability);
    const { engineId } = configured;
    const canonical = catalog.resolve(region, { engineId });
    if (!canonical) continue;

    // 区域列表的顺序不影响能力匹配，其他字段以目录为准。
    if (!isDeepStrictEqual(
      { ...configured, regions: [...configured.regions].sort() },
      { ...canonical, regions: [...canonical.regions].sort() },
    )) {
      throw new Error(`引擎适配器与目录能力不一致 ${engineId}`);
    }
    if (registered.has(engineId)) throw new Error(`重复引擎适配器 ${engineId}`);
    registered.set(engineId, adapter);
  }

  return {
    list: (mediaKind) => catalog.list(region, mediaKind),
    resolve(engineRef, mediaKind) {
      const { engineId } = engineRef;
      const capability = catalog.resolve(region, engineRef, mediaKind);
      const adapter = registered.get(engineId);
      if (!capability || !adapter) {
        if (options.rejectUnavailable) throw new RegionRoutingError('当前区域缺少适用的引擎适配器');
        return undefined;
      }

      return {
        capability,
        generate(request) {
          if (request.scope.region !== region || request.engineRef.engineId !== engineId) {
            throw new RegionRoutingError('生成请求与区域路由不匹配');
          }
          return adapter.generate(request);
        },
        ...(adapter.analyzeText ? {
          async analyzeText(request: TextAnalysisRequest) {
            if (request.scope.region !== region || request.engineRef.engineId !== engineId) {
              throw new RegionRoutingError('分析请求与区域路由不匹配');
            }
            return adapter.analyzeText!(request);
          },
        } : {}),
      };
    },
  };
}

export const CN_LAUNCH_CAPABILITIES = [
  {
    engineId: 'cn.volc.seedream-4-0', regions: ['cn'], mediaKind: 'image', maxReferenceCount: 8,
    // 费用为本地估算样例，正式接入时由供应商报价和业务定价替换。
    pricing: {
      currency: 'CNY', computePoints: 10, costMicros: 100_000,
      referenceSurcharge: [
        { upTo: 4, computePoints: 3, costMicros: 30_000 },
        { upTo: 8, computePoints: 6, costMicros: 60_000 },
      ],
    },
  },
  {
    engineId: 'cn.volc.seedream-5-0-pro', regions: ['cn'], mediaKind: 'image', maxReferenceCount: 8,
    pricing: {
      currency: 'CNY', computePoints: 20, costMicros: 200_000,
      referenceSurcharge: [
        { upTo: 4, computePoints: 5, costMicros: 50_000 },
        { upTo: 8, computePoints: 10, costMicros: 100_000 },
      ],
    },
  },
  {
    engineId: 'cn.volc.seedance-2-5-flash', regions: ['cn'], mediaKind: 'video', maxReferenceCount: 4,
    pricing: {
      currency: 'CNY', computePoints: 60, costMicros: 600_000,
      referenceSurcharge: [
        { upTo: 2, computePoints: 10, costMicros: 100_000 },
        { upTo: 4, computePoints: 20, costMicros: 200_000 },
      ],
    },
  },
  {
    engineId: 'cn.volc.doubao-seed-2-1-pro', regions: ['cn'], mediaKind: 'text', maxReferenceCount: 0,
    pricing: { currency: 'CNY', computePoints: 2, costMicros: 20_000, referenceSurcharge: [] },
  },
  {
    engineId: 'cn.zhipu.glm-5-3-flash', regions: ['cn'], mediaKind: 'text', maxReferenceCount: 0,
    pricing: { currency: 'CNY', computePoints: 0, costMicros: 0, referenceSurcharge: [] },
  },
  {
    engineId: 'cn.zhipu.cogview-3-flash', regions: ['cn'], mediaKind: 'image', maxReferenceCount: 0,
    pricing: { currency: 'CNY', computePoints: 0, costMicros: 0, referenceSurcharge: [] },
  },
  {
    engineId: 'cn.zhipu.cogvideox-flash', regions: ['cn'], mediaKind: 'video', maxReferenceCount: 1,
    pricing: { currency: 'CNY', computePoints: 0, costMicros: 0, referenceSurcharge: [] },
  },
  {
    engineId: 'cn.volc.seedream-5-5', regions: ['cn'], mediaKind: 'image', maxReferenceCount: 4,
    // 采用国内目录的本地估算口径，联调时由业务定价替换。
    pricing: {
      currency: 'CNY', computePoints: 20, costMicros: 200_000,
      referenceSurcharge: [{ upTo: 4, computePoints: 5, costMicros: 50_000 }],
    },
  },
  {
    // 阶段 ⑤-B（F45）：CN 语音目录占位；真实 HTTP 语音适配器待供应商采购与密钥配置，当前仅支持本地 Mock 验收。
    engineId: 'cn.volc.tts-1-0', regions: ['cn'], mediaKind: 'audio', maxReferenceCount: 0,
    pricing: { currency: 'CNY', computePoints: 2, costMicros: 20_000, referenceSurcharge: [] },
  },
] satisfies EngineCapability[];

export * from './http.ts';
export * from './zhipu/index.ts';
export * from './volc/index.ts';
export * from './mock/index.ts';
