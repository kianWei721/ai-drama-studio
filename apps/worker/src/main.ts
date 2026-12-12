import { createRegionPorts } from '@ai-drama-studio/adapters-region';
import { readRuntimeProfile } from '@ai-drama-studio/contracts';
import { createQueueHandlers, QUEUES } from './handlers.ts';

export const profile = readRuntimeProfile(process.env);
export const handlers = createQueueHandlers(createRegionPorts(profile.region), {
  async render() {
    throw new Error('FFmpeg 导出适配器尚未配置');
  },
});

// 本地入口只装配处理器，后续由队列传输层注册和投递作业。
console.info(JSON.stringify({ ...profile, queues: QUEUES, transport: 'unconfigured' }));
