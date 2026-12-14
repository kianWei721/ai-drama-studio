import type { RunTokenStore } from './execution-repository.ts';

type RedisTokenCommands = {
  set(key: string, value: string, expiry: 'EX', seconds: number, condition: 'NX'): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
  del?(key: string): Promise<unknown>;
};

export function createRedisRunTokenStore(redis: RedisTokenCommands): RunTokenStore {
  return {
    async setIfAbsent(key, value, ttlSeconds) {
      return await redis.set(key, value, 'EX', ttlSeconds, 'NX') === 'OK';
    },
    get: (key) => redis.get(key),
    async delete(key) {
      await redis.del?.(key);
    },
  };
}
