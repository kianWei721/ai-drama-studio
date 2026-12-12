import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineCapability } from '@ai-drama-studio/contracts';
import { CN_LAUNCH_CAPABILITIES, EngineRegistry } from '../src/index.ts';

const overseas: EngineCapability = {
  engineId: 'global.test.image', regions: ['global'], kind: 'image', maxReferenceCount: 0,
  pricing: { currency: 'USD', computePoints: 5, costMicros: 10, referenceSurcharge: [] },
};

test('首发目录声明四个国内能力，图像、视频和拆镜数量匹配', () => {
  const catalog = new EngineRegistry(CN_LAUNCH_CAPABILITIES);
  assert.deepEqual(catalog.list('cn', 'image').map(({ engineId }) => engineId), [
    'cn.volc.seedream-4-0', 'cn.volc.seedream-5-0-pro',
  ]);
  assert.equal(catalog.list('cn', 'video')[0]?.engineId, 'cn.volc.seedance-2-5-flash');
  assert.equal(catalog.list('cn', 'text')[0]?.engineId, 'cn.volc.doubao-seed-2-1-pro');
  assert.equal(catalog.list('cn').length, 4);
  assert.deepEqual(catalog.list('global'), []);
});

test('区域与节点种类双重匹配，找不到候选时直接返回空', () => {
  const catalog = new EngineRegistry([...CN_LAUNCH_CAPABILITIES, overseas]);
  const requested = { engineId: overseas.engineId };
  assert.equal(catalog.resolve('cn', requested, 'image'), undefined);
  assert.equal(catalog.resolve('global', requested, 'video'), undefined);
  assert.equal(catalog.resolve('global', { engineId: 'cn.volc.seedream-4-0' }), undefined);
  assert.equal(catalog.resolve('cn', { engineId: 'cn.test.missing' }), undefined);
  assert.deepEqual(catalog.resolve('global', requested, 'image'), overseas);
  assert.deepEqual(catalog.list('global'), [overseas]);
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
