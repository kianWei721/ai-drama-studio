import { engineCapabilitySchema } from '@ai-drama-studio/contracts';
import type {
  CanonicalParams, EngineCapability, EngineRef, ExecutionScope, NodeKind, RegionCode,
} from '@ai-drama-studio/contracts';

export type GenerationRequest = {
  scope: ExecutionScope;
  engineRef: EngineRef;
  idemKey: string;
  params: CanonicalParams;
};

export type GeneratedOutput = { storageKey: string; mediaType: string };

export interface VendorAdapter {
  readonly capability: EngineCapability;
  generate(request: GenerationRequest): Promise<GeneratedOutput>;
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

  list(region: RegionCode, kind?: NodeKind): EngineCapability[] {
    return [...this.byId.values()]
      .filter((capability) => this.supports(capability, region, kind))
      .map((capability) => structuredClone(capability));
  }

  resolve(region: RegionCode, engineRef: EngineRef, kind?: NodeKind): EngineCapability | undefined {
    const capability = this.byId.get(engineRef.engineId);
    return capability && this.supports(capability, region, kind) ? structuredClone(capability) : undefined;
  }

  private supports(capability: EngineCapability, region: RegionCode, kind?: NodeKind): boolean {
    return capability.regions.includes(region) && (kind === undefined || capability.kind === kind);
  }
}

export const CN_LAUNCH_CAPABILITIES = [
  {
    engineId: 'cn.volc.seedream-4-0', regions: ['cn'], kind: 'image', maxReferenceCount: 8,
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
    engineId: 'cn.volc.seedream-5-0-pro', regions: ['cn'], kind: 'image', maxReferenceCount: 8,
    pricing: {
      currency: 'CNY', computePoints: 20, costMicros: 200_000,
      referenceSurcharge: [
        { upTo: 4, computePoints: 5, costMicros: 50_000 },
        { upTo: 8, computePoints: 10, costMicros: 100_000 },
      ],
    },
  },
  {
    engineId: 'cn.volc.seedance-2-5-flash', regions: ['cn'], kind: 'video', maxReferenceCount: 4,
    pricing: {
      currency: 'CNY', computePoints: 60, costMicros: 600_000,
      referenceSurcharge: [
        { upTo: 2, computePoints: 10, costMicros: 100_000 },
        { upTo: 4, computePoints: 20, costMicros: 200_000 },
      ],
    },
  },
  {
    engineId: 'cn.volc.doubao-seed-2-1-pro', regions: ['cn'], kind: 'text', maxReferenceCount: 0,
    pricing: { currency: 'CNY', computePoints: 2, costMicros: 20_000, referenceSurcharge: [] },
  },
] satisfies EngineCapability[];
