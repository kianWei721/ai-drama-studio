import type { MediaKind, VendorErrorCode } from '@ai-drama-studio/contracts';

export interface VendorEngineLimits {
  maxConcurrent: number;
  rateLimitPerMinute: number;
  timeoutMs: number;
}

export interface ClassifiedVendorError {
  code: VendorErrorCode;
  retryable: boolean;
  reason: string;
}

const DEFAULT_LIMITS_BY_MEDIA: Readonly<Record<MediaKind, VendorEngineLimits>> = {
  text: { maxConcurrent: 4, rateLimitPerMinute: 60, timeoutMs: 45_000 },
  image: { maxConcurrent: 3, rateLimitPerMinute: 30, timeoutMs: 90_000 },
  video: { maxConcurrent: 2, rateLimitPerMinute: 12, timeoutMs: 240_000 },
  audio: { maxConcurrent: 4, rateLimitPerMinute: 45, timeoutMs: 60_000 },
};

export function defaultVendorLimitsFor(
  mediaKind: MediaKind,
  overrides?: Partial<VendorEngineLimits>,
): VendorEngineLimits {
  const base = DEFAULT_LIMITS_BY_MEDIA[mediaKind];
  return {
    maxConcurrent: clampInt(overrides?.maxConcurrent ?? base.maxConcurrent, 1, 100),
    rateLimitPerMinute: clampInt(overrides?.rateLimitPerMinute ?? base.rateLimitPerMinute, 1, 10_000),
    timeoutMs: clampInt(overrides?.timeoutMs ?? base.timeoutMs, 1_000, 600_000),
  };
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * 归一化队列调度优先级（1 最高紧急交互，5 默认常规，20 最低批处理）。
 */
export function normalizeTaskPriority(priority?: number | null): number {
  if (priority === undefined || priority === null || !Number.isFinite(priority)) return 5;
  return clampInt(priority, 1, 20);
}

/**
 * 确定性供应商失败分类器（F45）：
 * 区分可重试（限流/超时/上游短暂不可用）与不可重试（合规拦截/鉴权失败/缺区适配器/版本漂移/无效参数）。
 */
export function classifyVendorFailure(error: unknown): ClassifiedVendorError {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  const lower = message.toLowerCase();
  const status = typeof (error as { status?: unknown } | null)?.status === 'number'
    ? (error as { status: number }).status
    : undefined;
  const explicitCode = typeof (error as { code?: unknown } | null)?.code === 'string'
    ? (error as { code: string }).code
    : undefined;

  if (
    explicitCode === 'rate_limited' || status === 429
    || /\b429\b/.test(lower) || lower.includes('rate limit') || lower.includes('限流')
  ) {
    return { code: 'rate_limited', retryable: true, reason: '供应商限流或并发配额已满' };
  }
  if (
    explicitCode === 'timeout' || name === 'AbortError' || name === 'TimeoutError'
    || lower.includes('timeout') || lower.includes('timed out') || lower.includes('超时')
  ) {
    return { code: 'timeout', retryable: true, reason: '供应商请求超时' };
  }
  if (
    explicitCode === 'region_unavailable' || name === 'RegionRoutingError'
    || lower.includes('区域缺少适用的引擎适配器') || lower.includes('区域路由')
  ) {
    return { code: 'region_unavailable', retryable: false, reason: '当前区域缺少可用适配器（默认 Fail-Closed，禁止跨区降级）' };
  }
  if (
    explicitCode === 'precheck_failed'
    || lower.includes('预检') || lower.includes('复审') || lower.includes('审核') || lower.includes('合规') || lower.includes('违规')
  ) {
    return { code: 'precheck_failed', retryable: false, reason: '输入预检或产物复审未通过' };
  }
  if (
    explicitCode === 'auth_failed' || status === 401 || status === 403
    || lower.includes('unauthorized') || lower.includes('invalid api key') || lower.includes('密钥')
  ) {
    return { code: 'auth_failed', retryable: false, reason: '供应商鉴权失败或密钥无效' };
  }
  if (explicitCode === 'stale_revision' || lower.includes('锁定') || lower.includes('版本已变化')) {
    return { code: 'stale_revision', retryable: false, reason: '节点已锁定或修订版本已变化' };
  }
  if (explicitCode === 'invalid_reference' || lower.includes('参考图')) {
    return { code: 'invalid_reference', retryable: false, reason: '参考图无效或越权' };
  }
  if (explicitCode === 'invalid_request' || status === 400 || status === 422 || lower.includes('参数')) {
    return { code: 'invalid_request', retryable: false, reason: '供应商拒绝非法请求参数' };
  }
  if (
    explicitCode === 'upstream_down'
    || (status !== undefined && status >= 500)
    || /\b(?:502|503|504)\b/.test(lower)
    || lower.includes('econnreset') || lower.includes('econnrefused') || lower.includes('不可用')
  ) {
    return { code: 'upstream_down', retryable: true, reason: '上游供应商服务暂时不可用' };
  }
  return { code: 'job_failed', retryable: false, reason: '生成任务执行失败' };
}

/**
 * 计算分片上传指定索引分片的精确期望字节数（F42）。
 */
export function expectedChunkByteLength(totalBytes: number, chunkSize: number, chunkIndex: number): number {
  const totalChunks = Math.ceil(totalBytes / chunkSize);
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new RangeError('分片索引越界');
  }
  if (chunkIndex < totalChunks - 1) return chunkSize;
  const remainder = totalBytes - chunkSize * (totalChunks - 1);
  return remainder;
}

/**
 * 计算缺失分片索引列表（升序）。
 */
export function computeMissingChunkIndices(totalChunks: number, receivedChunks: readonly number[]): number[] {
  const received = new Set(receivedChunks);
  const missing: number[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    if (!received.has(i)) missing.push(i);
  }
  return missing;
}
