import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { test } from 'node:test';
import { createStudioConfig, KEYFRAME_ENGINE, SPLIT_ENGINE } from '../src/studio-config.ts';

test('生产模式禁止启用模拟引擎，且缺连接串时拒绝静默回退默认本地口令', () => {
  assert.throws(() => createStudioConfig({
    REGION: 'cn', APP_MODE: 'production', USE_MOCK_ENGINES: 'true',
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db', REDIS_URL: 'redis://127.0.0.1:6379',
  }), /生产模式禁止启用模拟引擎/);

  assert.throws(() => createStudioConfig({
    REGION: 'cn', APP_MODE: 'production',
  }), /必须显式配置 DATABASE_URL 与 REDIS_URL/);
});

test('缺供应商密钥且未显式开启 mock 时遵循 fail-closed，不静默挂载模拟适配器', () => {
  const prodCfg = createStudioConfig({
    REGION: 'cn', APP_MODE: 'production',
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db', REDIS_URL: 'redis://127.0.0.1:6379',
  });
  assert.throws(() => prodCfg.ports.vendorAdapterRegistry.resolve({ engineId: SPLIT_ENGINE }, 'text'), /当前区域缺少适用的引擎适配器/);
  assert.throws(() => prodCfg.ports.vendorAdapterRegistry.resolve({ engineId: KEYFRAME_ENGINE }, 'image'), /当前区域缺少适用的引擎适配器/);

  const localCfg = createStudioConfig({ REGION: 'cn', APP_MODE: 'local', BLOB_STORE_DIR: '.custom-blobs' });
  assert.throws(() => localCfg.ports.vendorAdapterRegistry.resolve({ engineId: SPLIT_ENGINE }, 'text'), /当前区域缺少适用的引擎适配器/);
  assert.ok(isAbsolute(localCfg.blobRoot));
  assert.ok(localCfg.blobRoot.endsWith('.custom-blobs'));
});

test('本地模式显式开启 USE_MOCK_ENGINES=true 时正常注册模拟适配器', () => {
  const cfg = createStudioConfig({ REGION: 'cn', APP_MODE: 'local', USE_MOCK_ENGINES: 'true' });
  assert.ok(cfg.ports.vendorAdapterRegistry.resolve({ engineId: SPLIT_ENGINE }, 'text'));
  assert.ok(cfg.ports.vendorAdapterRegistry.resolve({ engineId: KEYFRAME_ENGINE }, 'image'));
});
