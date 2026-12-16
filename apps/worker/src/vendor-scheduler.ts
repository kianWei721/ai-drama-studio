import type { MediaKind, VendorErrorCode } from '@ai-drama-studio/contracts';
import {
  classifyVendorFailure, defaultVendorLimitsFor, normalizeTaskPriority,
} from '@ai-drama-studio/domain';
import type { ClassifiedVendorError, VendorEngineLimits } from '@ai-drama-studio/domain';

export class VendorScheduledError extends Error {
  readonly code: VendorErrorCode;
  readonly retryable: boolean;

  constructor(classified: ClassifiedVendorError, detail?: string) {
    super(detail ? `${classified.reason}：${detail}` : classified.reason);
    this.name = 'VendorScheduledError';
    this.code = classified.code;
    this.retryable = classified.retryable;
  }
}

interface Waiter {
  priority: number;
  seq: number;
  resolve: () => void;
}

interface EngineState {
  inFlight: number;
  waiters: Waiter[];
  timestamps: number[];
}

export interface VendorSchedulerOptions {
  defaultOverrides?: Partial<VendorEngineLimits>;
  limitsByEngine?: Readonly<Record<string, Partial<VendorEngineLimits>>>;
  now?: () => number;
}

/**
 * F45：供应商并发、滑动窗口限流、超时与优先级调度器。
 * 遵循默认 Fail-Closed：缺失本区适配器或触达限流直接返回确定性分类错误，绝不静默跨区降级。
 */
export class VendorScheduler {
  private readonly states = new Map<string, EngineState>();
  private readonly options: VendorSchedulerOptions;
  private waiterSeq = 0;

  constructor(options: VendorSchedulerOptions = {}) {
    this.options = options;
  }

  getLimits(engineId: string, mediaKind: MediaKind): VendorEngineLimits {
    const specific = this.options.limitsByEngine?.[engineId];
    return defaultVendorLimitsFor(mediaKind, {
      ...this.options.defaultOverrides,
      ...specific,
    });
  }

  private getState(engineId: string): EngineState {
    let state = this.states.get(engineId);
    if (!state) {
      state = { inFlight: 0, waiters: [], timestamps: [] };
      this.states.set(engineId, state);
    }
    return state;
  }

  private async acquireSlot(engineId: string, maxConcurrent: number, priority: number): Promise<void> {
    const state = this.getState(engineId);
    if (state.inFlight < maxConcurrent) {
      state.inFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiterSeq += 1;
      state.waiters.push({ priority, seq: this.waiterSeq, resolve });
      // 数值越小优先级越高（1 最优先，20 最低），同优先级 FIFO
      state.waiters.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    });
  }

  private releaseSlot(engineId: string): void {
    const state = this.getState(engineId);
    const next = state.waiters.shift();
    if (next) {
      next.resolve();
      return;
    }
    state.inFlight = Math.max(0, state.inFlight - 1);
  }

  private checkAndRecordRateLimit(engineId: string, rateLimitPerMinute: number): void {
    const now = (this.options.now ?? Date.now)();
    const cutoff = now - 60_000;
    const state = this.getState(engineId);
    while (state.timestamps.length > 0 && state.timestamps[0]! <= cutoff) {
      state.timestamps.shift();
    }
    if (state.timestamps.length >= rateLimitPerMinute) {
      throw new VendorScheduledError({
        code: 'rate_limited',
        retryable: true,
        reason: `引擎 ${engineId} 触达每分钟限流上限（${rateLimitPerMinute}/min）`,
      });
    }
    state.timestamps.push(now);
  }

  async schedule<T>(
    input: { engineId: string; mediaKind: MediaKind; priority?: number | null },
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const limits = this.getLimits(input.engineId, input.mediaKind);
    const priority = normalizeTaskPriority(input.priority);
    await this.acquireSlot(input.engineId, limits.maxConcurrent, priority);
    try {
      this.checkAndRecordRateLimit(input.engineId, limits.rateLimitPerMinute);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work(controller.signal),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new VendorScheduledError({
                code: 'timeout',
                retryable: true,
                reason: `引擎 ${input.engineId} 执行超过超时阈值（${limits.timeoutMs}ms）`,
              }));
            }, limits.timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } catch (error) {
      if (error instanceof VendorScheduledError) throw error;
      const classified = classifyVendorFailure(error);
      const rawMsg = error instanceof Error ? error.message : String(error ?? '');
      throw new VendorScheduledError(classified, rawMsg && rawMsg !== classified.reason ? rawMsg : undefined);
    } finally {
      this.releaseSlot(input.engineId);
    }
  }
}
