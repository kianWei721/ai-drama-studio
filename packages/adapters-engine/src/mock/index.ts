import type { EngineCapability } from '@ai-drama-studio/contracts';
import type { GenerationRequest, TextAnalysisRequest, TextAnalysisResult, VendorAdapter } from '../index.ts';
import { storeOutput, validateRequest } from '../http.ts';
import type { OutputStore } from '../http.ts';

export class MockVendorAdapter implements VendorAdapter {
  readonly capability: EngineCapability;
  private readonly outputStore: OutputStore;
  private readonly fixture: (request: GenerationRequest) => Uint8Array | Promise<Uint8Array>;
  private readonly analyzeFixture?: (request: TextAnalysisRequest) => TextAnalysisResult | Promise<TextAnalysisResult>;

  constructor(
    capability: EngineCapability,
    outputStore: OutputStore,
    fixture: (request: GenerationRequest) => Uint8Array | Promise<Uint8Array>,
    analyzeFixture?: (request: TextAnalysisRequest) => TextAnalysisResult | Promise<TextAnalysisResult>,
  ) {
    this.capability = capability;
    this.outputStore = outputStore;
    this.fixture = fixture;
    if (analyzeFixture) this.analyzeFixture = analyzeFixture;
  }

  async generate(request: GenerationRequest) {
    validateRequest(request, this.capability);
    return storeOutput(this.outputStore, await this.fixture(request), this.capability.mediaKind);
  }

  async analyzeText(request: TextAnalysisRequest): Promise<TextAnalysisResult> {
    if (!this.analyzeFixture) {
      throw new Error(`引擎 ${this.capability.engineId} 不支持文本分析`);
    }
    if (!this.capability.regions.includes(request.scope.region) || request.engineRef.engineId !== this.capability.engineId) {
      throw new Error('分析请求与模拟引擎路由不匹配');
    }
    return this.analyzeFixture(request);
  }
}
