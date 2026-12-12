import type { RegionCode } from '@ai-drama-studio/contracts';
import { createCnPorts } from './cn/index.ts';
import { createGlobalPorts } from './global/index.ts';

export * from './ports.ts';
export * from './blob-store.ts';
export * from './cn/index.ts';
export * from './global/index.ts';

export function createRegionPorts(region: RegionCode) {
  return region === 'cn' ? createCnPorts() : createGlobalPorts();
}
