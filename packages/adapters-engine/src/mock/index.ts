import type { EngineCapability } from '@ai-drama-studio/contracts';
import type { GenerationRequest, VendorAdapter } from '../index.ts';
import { storeOutput, validateRequest } from '../http.ts';
import type { OutputStore } from '../http.ts';

export class MockVendorAdapter implements VendorAdapter {
  readonly capability: EngineCapability;
  private readonly outputStore: OutputStore;
  private readonly fixture: (request: GenerationRequest) => Uint8Array | Promise<Uint8Array>;

  constructor(
    capability: EngineCapability,
    outputStore: OutputStore,
    fixture: (request: GenerationRequest) => Uint8Array | Promise<Uint8Array>,
  ) {
    this.capability = capability;
    this.outputStore = outputStore;
    this.fixture = fixture;
  }

  async generate(request: GenerationRequest) {
    validateRequest(request, this.capability);
    return storeOutput(this.outputStore, await this.fixture(request), this.capability.mediaKind);
  }
}
