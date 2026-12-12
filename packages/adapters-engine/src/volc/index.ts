import type { VendorAdapter } from '../index.ts';
import { cnCapability, firstResult, getReferences, validateRequest, vendorHttp } from '../http.ts';
import type { VendorHttpOptions } from '../http.ts';

const BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
export const SEEDREAM_55_SIZE = {
  '1:1': '2048x2048',
  '4:3': '2304x1728',
  '3:4': '1728x2304',
  '16:9': '2560x1440',
  '9:16': '1440x2560',
} as const;

export function createSeedream55Adapter(options: VendorHttpOptions & { model?: string }): VendorAdapter {
  const capability = cnCapability('cn.volc.seedream-5-5');
  const http = vendorHttp(options, BASE_URL);
  return {
    capability,
    async generate(request) {
      const { prompt, aspectRatio = '1:1' } = validateRequest(request, capability);
      if (!prompt) throw new Error('图像生成需要提示词');
      const references = await getReferences(options, request);
      // 显式组装供应商白名单，CanonicalParams 校验会拒绝废弃字段。
      const result = await http.json('images/generations', {
        model: options.model ?? 'doubao-seedream-5-5-261028',
        prompt,
        size: SEEDREAM_55_SIZE[aspectRatio],
        response_format: 'url',
        watermark: true,
        ...(references.length ? { image: references.length === 1 ? references[0] : references } : {}),
      });
      const url = firstResult(result, 'data')?.url;
      if (typeof url !== 'string') throw new Error('火山图像生成未返回下载地址');
      return http.saveMedia(url, 'image');
    },
  };
}
