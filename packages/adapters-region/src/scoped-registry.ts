import { EngineRegistry } from '@ai-drama-studio/adapters-engine';
import type { VendorAdapter } from '@ai-drama-studio/adapters-engine';
import type { EngineCapability, RegionCode } from '@ai-drama-studio/contracts';
import type { VendorAdapterRegistry } from './ports.ts';

export function scopedRegistry(
  region: RegionCode,
  capabilities: readonly EngineCapability[],
  adapters: readonly VendorAdapter[],
): VendorAdapterRegistry {
  const catalog = new EngineRegistry(capabilities);
  const configured = new EngineRegistry(adapters.map((adapter) => adapter.capability));
  const byId = new Map(adapters.map((adapter) => [adapter.capability.engineId, adapter]));

  return {
    list: (kind) => catalog.list(region, kind),
    resolve(engineRef, kind) {
      if (!catalog.resolve(region, engineRef, kind) || !configured.resolve(region, engineRef, kind)) return undefined;
      const adapter = byId.get(engineRef.engineId);
      if (!adapter) return undefined;
      return {
        capability: adapter.capability,
        generate(request) {
          if (request.scope.region !== region || request.engineRef.engineId !== engineRef.engineId) {
            throw new Error('生成请求与区域路由不匹配');
          }
          return adapter.generate(request);
        },
      };
    },
  };
}
