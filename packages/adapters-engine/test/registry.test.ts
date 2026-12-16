import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineCapability } from '@ai-drama-studio/contracts';
import { CN_LAUNCH_CAPABILITIES, EngineRegistry, scopedRegistry } from '../src/index.ts';
import type { GenerationRequest, VendorAdapter } from '../src/index.ts';

const overseas: EngineCapability = {
  engineId: 'global.test.image', regions: ['global'], mediaKind: 'image', maxReferenceCount: 0,
  pricing: { currency: 'USD', computePoints: 5, costMicros: 10, referenceSurcharge: [] },
};

test('首发目录保留原有国内引擎并新增四个 M1 引擎', () => {
  const catalog = new EngineRegistry(CN_LAUNCH_CAPABILITIES);
  assert.deepEqual(catalog.list('cn', 'image').map(({ engineId }) => engineId), [
    'cn.volc.seedream-4-0', 'cn.volc.seedream-5-0-pro',
    'cn.zhipu.cogview-3-flash', 'cn.volc.seedream-5-5',
  ]);
  assert.equal(catalog.list('cn', 'video')[0]?.engineId, 'cn.volc.seedance-2-5-flash');
  assert.equal(catalog.list('cn', 'text')[0]?.engineId, 'cn.volc.doubao-seed-2-1-pro');
  assert.equal(catalog.list('cn').length, 9);
  assert.equal(catalog.list('cn', 'audio').length, 1);
  assert.equal(catalog.list('cn', 'audio')[0]?.engineId, 'cn.volc.tts-1-0');
  assert.deepEqual(catalog.list('global'), []);
});

test('区域与媒体类型双重匹配，找不到候选时直接返回空', () => {
  const catalog = new EngineRegistry([...CN_LAUNCH_CAPABILITIES, overseas]);
  const requested = { engineId: overseas.engineId };
  assert.equal(catalog.resolve('cn', requested, 'image'), undefined);
  assert.equal(catalog.resolve('global', requested, 'video'), undefined);
  assert.equal(catalog.resolve('global', { engineId: 'cn.volc.seedream-4-0' }), undefined);
  assert.equal(catalog.resolve('cn', { engineId: 'cn.test.missing' }), undefined);
  assert.deepEqual(catalog.resolve('global', requested, 'image'), overseas);
  assert.deepEqual(catalog.list('global'), [overseas]);
});

function adapterFor(capability: EngineCapability): VendorAdapter {
  return {
    capability,
    async generate() { return { storageKey: 'test', mediaKind: 'image', mediaType: 'image/png' }; },
  };
}

test('区域注册拒绝同引擎标识的异构能力和重复适配器', () => {
  const capability = CN_LAUNCH_CAPABILITIES[0]!;
  const mismatches: EngineCapability[] = [
    { ...capability, regions: ['global'] },
    { ...capability, mediaKind: 'video' },
    { ...capability, pricing: { ...capability.pricing, costMicros: capability.pricing.costMicros + 1 } },
  ];
  for (const mismatch of mismatches) {
    assert.throws(() => scopedRegistry('cn', CN_LAUNCH_CAPABILITIES, [adapterFor(mismatch)]), /目录能力不一致/);
  }
  assert.throws(() => scopedRegistry('cn', CN_LAUNCH_CAPABILITIES, [adapterFor(capability), adapterFor(capability)]), /重复引擎适配器/);
  const registry = scopedRegistry('cn', [...CN_LAUNCH_CAPABILITIES, overseas], [adapterFor(overseas)]);
  assert.equal(registry.resolve({ engineId: overseas.engineId }, 'image'), undefined);
});

test('区域注册返回目录快照，返回值与调用参数均不能改变路由边界', async () => {
  const capability: EngineCapability = { ...overseas, regions: ['global', 'cn'] };
  const adapter = adapterFor({ ...capability, regions: ['cn', 'global'] });
  const registry = scopedRegistry('global', [capability], [adapter]);
  const engineRef = { engineId: capability.engineId };
  const resolved = registry.resolve(engineRef, 'image');
  assert.ok(resolved);
  assert.deepEqual(resolved.capability, capability);
  assert.equal(registry.resolve(engineRef, 'video'), undefined);
  resolved.capability.engineId = 'global.test.changed';
  adapter.capability.pricing = { ...adapter.capability.pricing, costMicros: 999 };
  assert.deepEqual(registry.resolve(engineRef, 'image')?.capability, capability);
  const request: GenerationRequest = {
    scope: { tenantId: 'tenant', region: 'global', productionId: 'production', canvasId: 'canvas' },
    engineRef, idemKey: 'request', params: {},
  };
  assert.throws(() => resolved.generate({ ...request, scope: { ...request.scope, region: 'cn' } }), /区域路由不匹配/);
  assert.throws(() => resolved.generate({ ...request, engineRef: { engineId: resolved.capability.engineId } }), /区域路由不匹配/);
  assert.equal((await resolved.generate(request)).mediaKind, 'image');
});

test('空区域、重复引擎和未覆盖的计费档位均被拒绝', () => {
  assert.throws(() => new EngineRegistry([{ ...overseas, regions: [] }]));
  assert.throws(() => new EngineRegistry([overseas, overseas]));
  assert.throws(() => new EngineRegistry([{ ...overseas, maxReferenceCount: 3 }]));
});

test('调用方不能通过更改返回的区域列表改变路由', () => {
  const catalog = new EngineRegistry([overseas]);
  catalog.list('global')[0]?.regions.push('cn');
  assert.equal(catalog.resolve('cn', { engineId: overseas.engineId }), undefined);
});
