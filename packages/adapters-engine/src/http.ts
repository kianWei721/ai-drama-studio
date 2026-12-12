import { canonicalParamsSchema } from '@ai-drama-studio/contracts';
import type { EngineCapability, MediaKind } from '@ai-drama-studio/contracts';
import { CN_LAUNCH_CAPABILITIES, RegionRoutingError } from './index.ts';
import type { GeneratedOutput, GenerationRequest } from './index.ts';

export type ReferenceImage = { url: string } | { data: Uint8Array; mediaType: string };
export type ReferenceResolver = (request: GenerationRequest, artifactId: string) => Promise<ReferenceImage>;
export type OutputStore = {
  put(bytes: Uint8Array): Promise<Pick<GeneratedOutput, 'storageKey' | 'mediaType'>>;
};

export type VendorHttpOptions = {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  outputStore: OutputStore;
  resolveReference?: ReferenceResolver;
  requestTimeoutMs?: number;
};

export class VendorHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`引擎供应商返回 HTTP ${status}`);
    this.status = status;
  }

  get retryable() {
    return this.status === 429 || this.status >= 500;
  }
}

export function cnCapability(engineId: string): EngineCapability {
  const capability = CN_LAUNCH_CAPABILITIES.find((entry) => entry.engineId === engineId);
  if (!capability) throw new Error(`国内目录缺少引擎 ${engineId}`);
  return structuredClone(capability);
}

export function validateRequest(request: GenerationRequest, capability: EngineCapability) {
  if (request.engineRef.engineId !== capability.engineId || !capability.regions.includes(request.scope.region)) {
    throw new RegionRoutingError('生成请求与区域路由不匹配');
  }
  const params = canonicalParamsSchema.parse(request.params);
  if ((params.referenceArtifactIds?.length ?? 0) > capability.maxReferenceCount) {
    throw new Error('参考图数量超出引擎上限');
  }
  return params;
}

const imageMediaTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const MAX_INLINE_REFERENCE_BYTES = 300_000;

function referenceUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('参考图必须使用公网 HTTPS URL');
  return url.href;
}

export async function getReferences(options: VendorHttpOptions, request: GenerationRequest): Promise<string[]> {
  return Promise.all((request.params.referenceArtifactIds ?? []).map(async (artifactId) => {
    if (!options.resolveReference) throw new Error('参考图解析器尚未配置');
    const reference = await options.resolveReference(request, artifactId);
    if ('url' in reference) return referenceUrl(reference.url);
    if (!imageMediaTypes.has(reference.mediaType) || reference.data.length === 0 ||
        reference.data.length >= MAX_INLINE_REFERENCE_BYTES) {
      throw new Error('参考图内联前必须压缩到 300 KB 以下或使用公网 HTTPS URL');
    }
    return `data:${reference.mediaType};base64,${Buffer.from(reference.data).toString('base64')}`;
  }));
}

export function vendorHttp(options: VendorHttpOptions, defaultBaseUrl: string) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? defaultBaseUrl).replace(/\/+$/, '');
  const timeout = options.requestTimeoutMs ?? 30_000;
  return {
    async json(path: string, body?: object, signal?: AbortSignal): Promise<unknown> {
      const timeoutSignal = AbortSignal.timeout(timeout);
      const response = await fetchImpl(`${baseUrl}/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new VendorHttpError(response.status);
      }
      return response.json();
    },
    async saveMedia(url: string, mediaKind: 'image' | 'video'): Promise<GeneratedOutput> {
      const response = await fetchImpl(referenceUrl(url), {
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new VendorHttpError(response.status);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('供应商未返回媒体内容');
      const limit = mediaKind === 'image' ? 32 * 1024 ** 2 : 256 * 1024 ** 2;
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) {
          await reader.cancel();
          throw new Error('供应商媒体超出下载上限');
        }
        chunks.push(value);
      }
      const { storageKey, mediaType } = await options.outputStore.put(Buffer.concat(chunks, size));
      const valid = mediaKind === 'image' ? imageMediaTypes.has(mediaType) : mediaType === 'video/mp4';
      if (!valid) throw new Error('供应商媒体格式与引擎输出类型不匹配');
      return { storageKey, mediaType, mediaKind };
    },
  };
}

export function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function firstResult(value: unknown, key: string) {
  const list = jsonRecord(value)?.[key];
  return Array.isArray(list) ? jsonRecord(list[0]) : undefined;
}

export async function storeOutput(
  store: OutputStore, bytes: Uint8Array, mediaKind: MediaKind,
): Promise<GeneratedOutput> {
  const { storageKey, mediaType } = await store.put(bytes);
  return { storageKey, mediaType, mediaKind };
}
