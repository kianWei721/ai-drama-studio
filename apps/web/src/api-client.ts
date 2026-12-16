import {
  agentAuditHealthSchema, agentAuditRecordViewSchema, agentCanvasContextSchema,
  agentPreviewResponseSchema, agentProposalViewSchema, agentToolMetadataSchema,
  artifactDerivativesResponseSchema, artifactReviewViewSchema, assetImpactResponseSchema,
  candidateListItemSchema, canvasCommandsPreviewSchema, canvasGroupSchema,
  compareCandidatesResponseSchema, completeUploadResponseSchema, deletedAssetsResponseSchema,
  engineStatusResponseSchema, nodeVersionsResponseSchema, productionArtifactReviewsResponseSchema,
  productionAssetReferencesResponseSchema, productionEpisodeMetricsResponseSchema,
  productionModelComparisonResponseSchema, productionRunsResponseSchema,
  productionShotMetricsResponseSchema, publicEngineCapabilitySchema,
  publicScriptAnalysisRecordSchema, reviewDecisionViewSchema, runDiagnosticsSchema,
  runEstimateSchema, runProgressEventSchema, runStatusSchema, scriptRevisionViewSchema,
  uploadChunkResponseSchema, uploadSessionViewSchema,
} from '@ai-drama-studio/contracts';
import type {
  AgentAuditHealth, AgentAuditRecordView, AgentCanvasContext, AgentPlanRequest,
  AgentPreviewResponse, AgentProposalView, AgentToolMetadata, ArtifactDerivativesResponse,
  ArtifactReviewView, AspectRatio, AssetImpactKind, AssetImpactResponse, Binding, BlobVariant,
  CandidateListItem, CandidateStatus, CanonicalParams, CanvasCommandsPreview, CanvasCommandsRequest,
  CanvasGroup, CompareCandidatesResponse, CompleteUploadResponse, CreateRunRequest,
  CreateUploadSessionRequest, DeletedAssetsResponse, DirectorPresetId, EngineRef,
  EngineStatusResponse, ExportJob, ExportRequest, MediaDerivativeKind, MediaKind,
  NodeVersionsResponse, ProductionArtifactReviewsResponse, ProductionAssetReferencesResponse,
  ProductionEpisodeMetricsResponse, ProductionModelComparisonResponse, ProductionRunsResponse,
  ProductionShotMetricsResponse, PromotionMeta, PublicEngineCapability, PublicScriptAnalysisRecord,
  RegionCode, ReviewDecisionKind, ReviewDecisionOverride, ReviewDecisionView, ReviewTargetKind,
  RunDiagnostics, RunEstimate, RunProgressEvent, RunStatus, ScriptRevisionView, Shot, ShotAngle,
  ShotBudget, ShotSize, SplitStoryRequest, SubmitArtifactReviewRequest, TaskStatus,
  UploadChunkRequest, UploadChunkResponse, UploadSessionView,
} from '@ai-drama-studio/contracts';
import type { CanvasNode, MergedCandidateAnalysisView } from '@ai-drama-studio/domain';
import { reconnectDelayMs } from './run-progress.ts';



function resolveBase(configured: unknown): string {
  if (typeof configured === 'string' && configured.trim()) return configured.trim().replace(/\/+$/, '');
  return '/api';
}

export const apiBaseUrl = resolveBase(import.meta.env.VITE_API_BASE_URL);

export class ApiError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    message: string,
    code = 'http_error',
    retryable = false,
    status = 0,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.details = details;
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  idempotencyKey?: string;
  timeoutMs?: number;
};

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toApiError(payload: unknown, status: number): ApiError {
  if (payload && typeof payload === 'object') {
    const body = payload as Record<string, unknown>;
    const message = typeof body.message === 'string' ? body.message : `请求失败（HTTP ${status}）`;
    const code = typeof body.code === 'string' ? body.code : `http_${status}`;
    const retryable = typeof body.retryable === 'boolean' ? body.retryable : status >= 500;
    const details = body.details && typeof body.details === 'object' && !Array.isArray(body.details)
      ? (body.details as Record<string, unknown>)
      : undefined;
    return new ApiError(message, code, retryable, status, details);
  }
  if (typeof payload === 'string' && payload.trim()) {
    return new ApiError(payload.trim().slice(0, 200), `http_${status}`, status >= 500, status);
  }
  return new ApiError(`请求失败（HTTP ${status}）`, `http_${status}`, status >= 500, status);
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  const headers = new Headers({ accept: 'application/json', 'x-studio-client': 'web' });
  if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey);
  if (options.body !== undefined) headers.set('content-type', 'application/json');

  try {
    const response = await fetch(`${apiBaseUrl}${path}`, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers,
      signal: controller.signal,
      body: options.body === undefined ? null : JSON.stringify(options.body),
    });
    const text = await response.text();
    const payload: unknown = text ? safeJson(text) : null;
    if (!response.ok) throw toApiError(payload, response.status);
    if (!payload || typeof payload !== 'object') {
      throw new ApiError('后端返回了无效的接口响应', 'invalid_response');
    }
    return payload as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError('请求超时，请确认本地后端已启动', 'timeout', true);
    }
    throw new ApiError(error instanceof Error ? error.message : '网络请求失败', 'network_error', true);
  } finally {
    window.clearTimeout(timer);
  }
}

export type HealthInfo = {
  ok: boolean;
  region: RegionCode;
  mode: 'local' | 'production';
  db: string | null;
  redis: string | null;
};

export async function checkHealth(): Promise<HealthInfo> {
  const raw = await request<Record<string, unknown>>('/health', { timeoutMs: 2_500 });
  const ok = raw.ok === true || raw.status === 'ok';
  if (!ok) throw new ApiError('后端健康检查未通过', 'unhealthy', true);
  return {
    ok: true,
    region: raw.region === 'global' ? 'global' : 'cn',
    mode: raw.mode === 'production' ? 'production' : 'local',
    db: typeof raw.db === 'string' ? raw.db : null,
    redis: typeof raw.redis === 'string' ? raw.redis : null,
  };
}

export async function listEngines(mediaKind?: MediaKind): Promise<PublicEngineCapability[]> {
  const query = mediaKind ? `?mediaKind=${encodeURIComponent(mediaKind)}` : '';
  const response = await request<unknown>(`/engines${query}`, { timeoutMs: 2_500 });
  const result = publicEngineCapabilitySchema.array().safeParse(response);
  if (!result.success) throw new ApiError('后端引擎列表不符合契约', 'invalid_response');
  return result.data;
}

export type ProductionSummary = { id: string; title: string };
export type EpisodeSummary = {
  id: string;
  productionId?: string;
  title?: string;
  targetDurationSeconds?: number;
  aspectRatio?: AspectRatio;
};
export type CanvasSummary = { id: string; productionId?: string; episodeId?: string; rev?: number };
export type ProductionBundle = { production: ProductionSummary; episode: EpisodeSummary; canvas: CanvasSummary };

export type CreateProductionInput = {
  title: string;
  targetDurationSeconds?: number;
  aspectRatio?: NonNullable<CanonicalParams['aspectRatio']>;
};

export function createProduction(body: CreateProductionInput): Promise<ProductionBundle> {
  return request<ProductionBundle>('/productions', { method: 'POST', body });
}

export type ProductionDetail = {
  artifacts: Record<string, { artifactId: string; blobDigest: string }>;
  casts: (BindShotCastInput & { shotId: string })[];
  activeRun: { runId: string; scopeNodeIds: string[]; status: RunStatus; demo: false } | null;
  production: ProductionSummary;
  episode: EpisodeSummary;
  shots: Shot[];
  canvas: CanvasSummary;
  canvasRev?: number;
  nodes: CanvasNode[];
  bindings: Binding[];
  groups?: CanvasGroup[];
};

export function getProduction(id: string): Promise<ProductionDetail> {
  return request<ProductionDetail>(`/productions/${encodeURIComponent(id)}`);
}

export type SplitStoryResponse = {
  budget: ShotBudget;
  shots: Shot[];
  canvasRev?: number;
  nodes: CanvasNode[];
  bindings: Binding[];
  groups?: CanvasGroup[];
};

export type CanvasCommandsResponse = {
  dryRun: boolean;
  canvasRev: number;
  preview: CanvasCommandsPreview;
  nodes?: CanvasNode[];
  bindings?: Binding[];
  groups?: CanvasGroup[];
};

export async function applyCanvasCommands(
  canvasId: string,
  body: CanvasCommandsRequest,
): Promise<CanvasCommandsResponse> {
  const res = await request<CanvasCommandsResponse>(
    `/canvases/${encodeURIComponent(canvasId)}/commands`,
    { method: 'POST', body },
  );
  return {
    ...res,
    preview: canvasCommandsPreviewSchema.parse(res.preview),
    ...(res.groups ? { groups: canvasGroupSchema.array().parse(res.groups) } : {}),
  };
}

export function splitStory(productionId: string, body: SplitStoryRequest): Promise<SplitStoryResponse> {
  return request<SplitStoryResponse>(`/productions/${encodeURIComponent(productionId)}/split`, {
    method: 'POST', body, timeoutMs: 90_000,
  });
}

export type PatchNodeParamsInput = { canvasId: string; params: CanonicalParams; engineRef?: EngineRef; pinned?: boolean };
export type NodeResponse = { node: CanvasNode };

export function patchNodeParams(nodeId: string, body: PatchNodeParamsInput): Promise<NodeResponse> {
  return request<NodeResponse>(`/nodes/${encodeURIComponent(nodeId)}/params`, { method: 'PATCH', body });
}

export type SetShotPrimaryInput = { nodeId: string; artifactId: string | null };
export type ShotResponse = { shot: Shot };

export function setShotPrimary(shotId: string, body: SetShotPrimaryInput): Promise<ShotResponse> {
  return request<ShotResponse>(`/shots/${encodeURIComponent(shotId)}/primary`, { method: 'POST', body });
}

export type EstimateRunInput = { canvasId: string; scopeNodeIds: string[] };

export async function estimateRun(body: EstimateRunInput): Promise<RunEstimate> {
  const response = await request<unknown>('/runs/estimate', { method: 'POST', body });
  const result = runEstimateSchema.safeParse(response);
  if (!result.success) throw new ApiError('后端报价不符合契约', 'invalid_response');
  return result.data;
}

export type CreateRunTaskSummary = { id: string; nodeId: string; status: TaskStatus; progress: number };
export type CreateRunResponse = { run: { id: string; status: RunStatus }; tasks: readonly CreateRunTaskSummary[] };

export async function createRun(body: CreateRunRequest): Promise<CreateRunResponse> {
  const normalized = { canvasId: body.canvasId, clientToken: body.clientToken, scopeNodeIds: [...body.scopeNodeIds].sort() };
  const digest = await globalThis.crypto?.subtle?.digest('SHA-256', new TextEncoder().encode(JSON.stringify(normalized)));
  const idempotencyKey = digest
    ? Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    : undefined;
  return request<CreateRunResponse>('/runs', {
    method: 'POST', body: { ...normalized, quoteDigest: body.quoteDigest }, ...(idempotencyKey && { idempotencyKey }),
  });
}

const SSE_CONNECT_TIMEOUT_MS = 10_000;
const SSE_HEARTBEAT_TIMEOUT_MS = 35_000;
const MAX_SEEN_EVENT_IDS = 512;

export function subscribeRunEvents(
  runId: string,
  onEvent: (event: RunProgressEvent) => void,
  onDisconnect: (error: unknown) => void,
): () => void {
  const outer = new AbortController();
  let attemptController: AbortController | null = null;
  let lastEventId = '';
  const seenEventIds = new Set<string>();
  let retries = 0;
  let retryTimer: number | undefined;

  function rememberEventId(id: string) {
    if (seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }
    seenEventIds.add(id);
  }

  async function connect() {
    const local = new AbortController();
    attemptController = local;
    const abortLocal = () => local.abort();
    outer.signal.addEventListener('abort', abortLocal, { once: true });
    let idleTimer: number | undefined;
    let timedOut = false;
    const armTimeout = (ms: number) => {
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        timedOut = true;
        local.abort();
      }, ms);
    };
    try {
      const headers = new Headers({ accept: 'text/event-stream', 'x-studio-client': 'web' });
      if (lastEventId) headers.set('Last-Event-ID', lastEventId);
      armTimeout(SSE_CONNECT_TIMEOUT_MS);
      const response = await fetch(`${apiBaseUrl}/runs/${encodeURIComponent(runId)}/events`, {
        credentials: 'include', headers, signal: local.signal,
      });
      if (!response.ok) throw toApiError(safeJson(await response.text()), response.status);
      if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        throw new ApiError('后端未返回生成进度事件流', 'invalid_event_stream');
      }
      retries = 0;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let data: string[] = [];
      let eventId: string | undefined;
      try {
        while (!local.signal.aborted && !outer.signal.aborted) {
          armTimeout(SSE_HEARTBEAT_TIMEOUT_MS);
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          // 事件与 UTF-8 字符均可能跨网络分块，收到空行后才分发事件。
          let end: number;
          while (!outer.signal.aborted && (end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end).replace(/\r$/, '');
            buffer = buffer.slice(end + 1);
            if (line.startsWith('id:') && !line.includes('\0')) eventId = line.slice(3).replace(/^ /, '');
            if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
            if (line !== '') continue;
            const duplicate = !!eventId && seenEventIds.has(eventId);
            if (eventId) {
              lastEventId = eventId;
              rememberEventId(eventId);
            }
            eventId = undefined;
            const message = data.join('\n');
            data = [];
            if (!message || duplicate) continue;
            const parsed = runProgressEventSchema.safeParse(safeJson(message));
            if (!parsed.success || parsed.data.runId !== runId) continue;
            retries = 0;
            onEvent(parsed.data);
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (timedOut && !outer.signal.aborted) {
        throw new ApiError('生成进度连接心跳超时', 'event_stream_timeout', true);
      }
      if (!outer.signal.aborted) throw new ApiError('生成进度连接已断开', 'event_stream_closed', true);
    } catch (error) {
      if (timedOut && !outer.signal.aborted) {
        throw new ApiError('生成进度连接超时', 'event_stream_timeout', true);
      }
      throw error;
    } finally {
      window.clearTimeout(idleTimer);
      outer.signal.removeEventListener('abort', abortLocal);
      if (attemptController === local) attemptController = null;
    }
  }

  function start() {
    void connect().catch((error: unknown) => {
      if (outer.signal.aborted) return;
      if ((error instanceof ApiError && !error.retryable) || retries >= 3) {
        onDisconnect(error);
        return;
      }
      const delay = reconnectDelayMs(retries);
      retries += 1;
      retryTimer = window.setTimeout(start, delay);
    });
  }

  start();
  return () => {
    window.clearTimeout(retryTimer);
    attemptController?.abort();
    outer.abort();
  };
}

export type CreateExportResponse = { exportJob: ExportJob };

export function createExport(productionId: string, body: ExportRequest): Promise<CreateExportResponse> {
  return request<CreateExportResponse>(`/productions/${encodeURIComponent(productionId)}/export`, { method: 'POST', body });
}

export type ExportStatusResponse = Pick<ExportJob, 'exportId' | 'status' | 'mp4Url' | 'fcpxmlUrl' | 'srtUrl' | 'errorMessage'> & {
  error?: string | { message: string };
};

export function getExport(exportId: string): Promise<ExportStatusResponse> {
  return request<ExportStatusResponse>(`/exports/${encodeURIComponent(exportId)}`);
}

export function blobUrl(
  digest: string,
  productionId?: string | null,
  variant: BlobVariant = 'original',
): string {
  const query = variant !== 'original' ? `?variant=${encodeURIComponent(variant)}` : '';
  if (productionId) {
    return `${apiBaseUrl}/productions/${encodeURIComponent(productionId)}/blobs/${encodeURIComponent(digest)}${query}`;
  }
  return `${apiBaseUrl}/blobs/${encodeURIComponent(digest)}${query}`;
}

export type DirectorPresetInfo = {
  id: DirectorPresetId;
  label: string;
  summary: string;
  craftPrompt: string;
};

export type CharacterVariantItem = {
  id: string;
  characterId: string;
  name: string;
  description: string;
  referenceArtifactIds: string[];
};

export type CharacterItem = {
  id: string;
  productionId: string;
  name: string;
  description: string;
  variants: CharacterVariantItem[];
};

export type LookItem = {
  id: string;
  productionId: string;
  name: string;
  description: string;
  palette: string;
  lighting: string;
};

export type PlaceItem = {
  id: string;
  productionId: string;
  name: string;
  description: string;
  referenceArtifactIds: string[];
};

export type PropItem = {
  id: string;
  productionId: string;
  name: string;
  description: string;
  referenceArtifactIds: string[];
};

export type ProductionAssetsBundle = {
  characters: CharacterItem[];
  looks: LookItem[];
  places: PlaceItem[];
  props: PropItem[];
  artifactUrls: Record<string, string>;
};

export type UploadedBlobResponse = {
  artifactId: string;
  digest: string;
  mediaType: string;
  bytes: number;
  url: string;
};

export type UpdateShotInput = {
  title?: string;
  script?: string;
  storyboard?: string;
  dialogue?: string;
  shotSize?: ShotSize;
  shotAngle?: ShotAngle;
  durationSeconds?: number;
};

export type UpdateShotResponse = {
  shot: Shot;
  nodes: CanvasNode[];
};

export type BindShotCastInput = {
  variantIds: string[];
  lookId?: string | null;
  placeId?: string | null;
  propIds?: string[];
  presetId?: DirectorPresetId | null;
};

export type BindShotCastResponse = {
  shotId: string;
  referenceArtifactIds: string[];
  engineSwitchedTo: string | null;
  warning: string | null;
  prompts: { image: string; video: string };
  nodes: CanvasNode[];
};

export function listDirectorPresets(): Promise<{ presets: DirectorPresetInfo[] }> {
  return request<{ presets: DirectorPresetInfo[] }>('/director-presets');
}

export function listProductionAssets(productionId: string): Promise<ProductionAssetsBundle> {
  return request<ProductionAssetsBundle>(`/productions/${encodeURIComponent(productionId)}/assets`);
}

export function uploadReferenceImage(
  productionId: string,
  dataBase64: string,
): Promise<UploadedBlobResponse> {
  return request<UploadedBlobResponse>('/blobs/upload', {
    method: 'POST',
    body: { productionId, dataBase64 },
    timeoutMs: 30_000,
  });
}

export function createCharacter(
  productionId: string,
  body: { name: string; description: string },
): Promise<{ character: CharacterItem }> {
  return request<{ character: CharacterItem }>(`/productions/${encodeURIComponent(productionId)}/characters`, {
    method: 'POST',
    body,
  });
}

export function deleteCharacter(
  characterId: string,
  force = false,
): Promise<{ deleted: true; id: string; detachedShotIds?: string[] }> {
  const suffix = force ? '?force=true' : '';
  return request<{ deleted: true; id: string; detachedShotIds?: string[] }>(
    `/characters/${encodeURIComponent(characterId)}${suffix}`,
    { method: 'DELETE' },
  );
}

export function createCharacterVariant(
  characterId: string,
  body: { name: string; description: string; referenceArtifactIds: string[] },
): Promise<{ variant: CharacterVariantItem }> {
  return request<{ variant: CharacterVariantItem }>(`/characters/${encodeURIComponent(characterId)}/variants`, {
    method: 'POST',
    body,
  });
}

export function createLook(
  productionId: string,
  body: { name: string; description: string; palette: string; lighting: string },
): Promise<{ look: LookItem }> {
  return request<{ look: LookItem }>(`/productions/${encodeURIComponent(productionId)}/looks`, {
    method: 'POST',
    body,
  });
}

export function updateShot(shotId: string, body: UpdateShotInput): Promise<UpdateShotResponse> {
  return request<UpdateShotResponse>(`/shots/${encodeURIComponent(shotId)}`, {
    method: 'PATCH',
    body,
  });
}

export async function listProductionRuns(
  productionId: string,
  options: { status?: RunStatus; limit?: number } = {},
): Promise<ProductionRunsResponse> {
  const params = new URLSearchParams();
  if (options.status) params.set('status', options.status);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  const query = params.size ? `?${params.toString()}` : '';
  const response = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/runs${query}`);
  const result = productionRunsResponseSchema.safeParse(response);
  if (!result.success) throw new ApiError('后端任务列表不符合契约', 'invalid_response');
  return result.data;
}

export async function getRunDiagnostics(runId: string): Promise<RunDiagnostics> {
  const response = await request<unknown>(`/runs/${encodeURIComponent(runId)}/diagnostics`);
  const result = runDiagnosticsSchema.safeParse(response);
  if (!result.success) throw new ApiError('后端诊断记录不符合契约', 'invalid_response');
  return result.data;
}

export function bindShotCast(shotId: string, body: BindShotCastInput): Promise<BindShotCastResponse> {
  return request<BindShotCastResponse>(`/shots/${encodeURIComponent(shotId)}/cast`, {
    method: 'POST',
    body,
  });
}

// --- 阶段二：选题分析与人工立项客户端（F09–F15） ---

export type CandidateRevisionMeta = {
  rev: number;
  contentDigest: string;
  targetDurationSeconds: number;
  aspectRatio: AspectRatio;
  promotedProductionId: string | null;
  promotionMeta: PromotionMeta | null;
  createdAt: string;
};

export type CandidateDetailResponse = {
  candidate: {
    id: string;
    title: string;
    rev: number;
    status: CandidateStatus;
    activeAnalysisId: string | null;
    dirty: boolean;
    createdAt: string;
    updatedAt: string;
  };
  revision: ScriptRevisionView;
  revisions: CandidateRevisionMeta[];
  activeAnalysis: PublicScriptAnalysisRecord | null;
  merged: MergedCandidateAnalysisView;
  decisions: ReviewDecisionView[];
};

export type AnalyzeCandidateResponse = {
  accepted: boolean;
  activeAnalysisId: string | null;
  analysis: PublicScriptAnalysisRecord;
};

export type PromoteCandidateResponse = {
  reused: boolean;
  production: { id: string; title: string };
  episode: { id: string; title: string; aspectRatio?: AspectRatio };
  canvas: { id: string; productionId: string; episodeId: string };
  promotionMeta: PromotionMeta | null;
};

export async function listCandidates(): Promise<CandidateListItem[]> {
  const res = await request<{ candidates: unknown[] }>('/candidates');
  const parsed = candidateListItemSchema.array().safeParse(res.candidates);
  if (!parsed.success) throw new ApiError('后端候选列表不符合契约', 'invalid_response');
  return parsed.data;
}

export async function createCandidate(body: {
  title: string;
  content: string;
  targetDurationSeconds: number;
  aspectRatio: AspectRatio;
}): Promise<{ candidate: { id: string; title: string; rev: number }; revision: ScriptRevisionView }> {
  const res = await request<{ candidate: { id: string; title: string; rev: number }; revision: unknown }>(
    '/candidates',
    { method: 'POST', body },
  );
  return { candidate: res.candidate, revision: scriptRevisionViewSchema.parse(res.revision) };
}

export async function getCandidateDetail(candidateId: string, rev?: number): Promise<CandidateDetailResponse> {
  const suffix = rev !== undefined ? `?rev=${encodeURIComponent(String(rev))}` : '';
  const res = await request<CandidateDetailResponse>(`/candidates/${encodeURIComponent(candidateId)}${suffix}`);
  return {
    ...res,
    revision: scriptRevisionViewSchema.parse(res.revision),
    activeAnalysis: res.activeAnalysis ? publicScriptAnalysisRecordSchema.parse(res.activeAnalysis) : null,
    decisions: reviewDecisionViewSchema.array().parse(res.decisions),
  };
}

export async function addCandidateRevision(
  candidateId: string,
  body: { content: string; targetDurationSeconds?: number; aspectRatio?: AspectRatio },
): Promise<{ created: boolean; candidate: { id: string; rev: number }; revision: ScriptRevisionView }> {
  const res = await request<{ created: boolean; candidate: { id: string; rev: number }; revision: unknown }>(
    `/candidates/${encodeURIComponent(candidateId)}/revisions`,
    { method: 'POST', body },
  );
  return { created: res.created, candidate: res.candidate, revision: scriptRevisionViewSchema.parse(res.revision) };
}

export async function analyzeCandidate(
  candidateId: string,
  body: { sourceRev?: number; engineRef?: EngineRef } = {},
): Promise<AnalyzeCandidateResponse> {
  const res = await request<{ accepted: boolean; activeAnalysisId: string | null; analysis: unknown }>(
    `/candidates/${encodeURIComponent(candidateId)}/analyze`,
    { method: 'POST', body, timeoutMs: 45_000 },
  );
  return {
    accepted: res.accepted,
    activeAnalysisId: res.activeAnalysisId,
    analysis: publicScriptAnalysisRecordSchema.parse(res.analysis),
  };
}

export async function listCandidateAnalyses(
  candidateId: string,
): Promise<{ candidateId: string; activeAnalysisId: string | null; analyses: PublicScriptAnalysisRecord[] }> {
  const res = await request<{ candidateId: string; activeAnalysisId: string | null; analyses: unknown[] }>(
    `/candidates/${encodeURIComponent(candidateId)}/analyses`,
  );
  return {
    candidateId: res.candidateId,
    activeAnalysisId: res.activeAnalysisId,
    analyses: publicScriptAnalysisRecordSchema.array().parse(res.analyses),
  };
}

export async function compareCandidates(ids: readonly string[]): Promise<CompareCandidatesResponse> {
  const res = await request<unknown>(`/candidates/compare?ids=${encodeURIComponent(ids.join(','))}`);
  const parsed = compareCandidatesResponseSchema.safeParse(res);
  if (!parsed.success) throw new ApiError('后端选题对比响应不符合契约', 'invalid_response');
  return parsed.data;
}

export async function submitCandidateDecision(
  candidateId: string,
  body: {
    targetKind: ReviewTargetKind;
    targetKey: string;
    decision: ReviewDecisionKind;
    sourceAnalysisId?: string | null;
    overridePayload?: ReviewDecisionOverride | null;
    reason: string;
  },
): Promise<{ decision: ReviewDecisionView; merged: MergedCandidateAnalysisView }> {
  const res = await request<{ decision: unknown; merged: MergedCandidateAnalysisView }>(
    `/candidates/${encodeURIComponent(candidateId)}/decisions`,
    { method: 'POST', body },
  );
  return { decision: reviewDecisionViewSchema.parse(res.decision), merged: res.merged };
}

export function promoteCandidate(
  candidateId: string,
  body: {
    sourceRev?: number;
    title?: string;
    targetDurationSeconds?: number;
    aspectRatio?: AspectRatio;
    importAssets?: boolean;
  } = {},
): Promise<PromoteCandidateResponse> {
  return request<PromoteCandidateResponse>(
    `/candidates/${encodeURIComponent(candidateId)}/promote`,
    { method: 'POST', body, timeoutMs: 60_000 },
  );
}

// 阶段 ④ · 受控画布 Agent 与业务工具（F29–F36）
export async function listAgentTools(): Promise<{ tools: AgentToolMetadata[] }> {
  const res = await request<{ tools: unknown[] }>('/agent/tools');
  return { tools: agentToolMetadataSchema.array().parse(res.tools) };
}

export async function getAgentAuditHealth(): Promise<AgentAuditHealth> {
  const res = await request<unknown>('/agent/audit/health');
  return agentAuditHealthSchema.parse(res);
}

export async function setAgentAuditFault(unavailable: boolean, reason?: string): Promise<AgentAuditHealth> {
  const res = await request<unknown>('/agent/audit/fault', {
    method: 'POST',
    body: { unavailable, ...(reason ? { reason } : {}) },
  });
  return agentAuditHealthSchema.parse(res);
}

export async function listAgentAuditLogs(params: {
  canvasId?: string;
  proposalId?: string;
  limit?: number;
} = {}): Promise<{ logs: AgentAuditRecordView[] }> {
  const qs = new URLSearchParams();
  if (params.canvasId) qs.set('canvasId', params.canvasId);
  if (params.proposalId) qs.set('proposalId', params.proposalId);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await request<{ logs: unknown[] }>(`/agent/audit${suffix}`);
  return { logs: agentAuditRecordViewSchema.array().parse(res.logs) };
}

export async function getAgentCanvasContext(canvasId: string): Promise<AgentCanvasContext> {
  const res = await request<unknown>(`/agent/canvases/${encodeURIComponent(canvasId)}/context`);
  return agentCanvasContextSchema.parse(res);
}

export async function previewAgentPlan(
  canvasId: string,
  body: AgentPlanRequest,
): Promise<AgentPreviewResponse> {
  const res = await request<unknown>(`/agent/canvases/${encodeURIComponent(canvasId)}/preview`, {
    method: 'POST',
    body,
    timeoutMs: 30_000,
  });
  return agentPreviewResponseSchema.parse(res);
}

export async function createAgentProposal(
  canvasId: string,
  body: AgentPlanRequest,
): Promise<{ proposal: AgentProposalView }> {
  const res = await request<{ proposal: unknown }>('/agent/proposals', {
    method: 'POST',
    body: { canvasId, ...body },
    timeoutMs: 30_000,
  });
  return { proposal: agentProposalViewSchema.parse(res.proposal) };
}

export async function listAgentProposals(canvasId: string): Promise<{ proposals: AgentProposalView[] }> {
  const res = await request<{ proposals: unknown[] }>(`/agent/proposals?canvasId=${encodeURIComponent(canvasId)}`);
  return { proposals: agentProposalViewSchema.array().parse(res.proposals) };
}

export async function rejectAgentProposal(
  proposalId: string,
  reason?: string,
): Promise<{ proposal: AgentProposalView }> {
  const res = await request<{ proposal: unknown }>(`/agent/proposals/${encodeURIComponent(proposalId)}/reject`, {
    method: 'POST',
    body: reason ? { reason } : {},
  });
  return { proposal: agentProposalViewSchema.parse(res.proposal) };
}

export async function confirmAgentStructure(
  proposalId: string,
  confirmToken: string,
): Promise<{
  replayed: boolean;
  proposal: AgentProposalView;
  canvasRev: number;
  nodes: CanvasNode[];
  bindings: Binding[];
  groups: CanvasGroup[];
}> {
  const res = await request<{
    replayed: boolean;
    proposal: unknown;
    canvasRev: number;
    nodes: CanvasNode[];
    bindings: Binding[];
    groups: unknown[];
  }>(`/agent/proposals/${encodeURIComponent(proposalId)}/confirm-structure`, {
    method: 'POST',
    body: { confirmToken },
    timeoutMs: 20_000,
  });
  return {
    replayed: res.replayed,
    proposal: agentProposalViewSchema.parse(res.proposal),
    canvasRev: res.canvasRev,
    nodes: res.nodes,
    bindings: res.bindings,
    groups: canvasGroupSchema.array().parse(res.groups),
  };
}

export async function confirmAgentExecution(
  proposalId: string,
  body: { confirmToken: string; expectedQuoteDigest: string; maxAcceptedPoints: number },
): Promise<{
  replayed: boolean;
  proposal: AgentProposalView;
  run: { id: string; status: RunStatus };
}> {
  const res = await request<{
    replayed: boolean;
    proposal: unknown;
    run: { id: string; status: RunStatus };
  }>(`/agent/proposals/${encodeURIComponent(proposalId)}/confirm-execution`, {
    method: 'POST',
    body,
    timeoutMs: 20_000,
  });
  return {
    replayed: res.replayed,
    proposal: agentProposalViewSchema.parse(res.proposal),
    run: { id: res.run.id, status: runStatusSchema.parse(res.run.status) },
  };
}

export async function recoverAgentBatch(
  proposalId: string,
  body: {
    mode: 'reconcile' | 'retry_failed';
    confirmToken?: string;
    expectedQuoteDigest?: string;
    maxAcceptedPoints?: number;
  },
): Promise<{
  mode: 'reconcile' | 'retry_failed';
  proposal: AgentProposalView;
  requeuedRunId?: string | null;
  retryQuote?: RunEstimate | null;
  run?: { id: string; status: RunStatus };
  retriedNodeIds?: string[];
}> {
  const res = await request<{
    mode: 'reconcile' | 'retry_failed';
    proposal: unknown;
    requeuedRunId?: string | null;
    retryQuote?: unknown;
    run?: { id: string; status: RunStatus };
    retriedNodeIds?: string[];
  }>(`/agent/proposals/${encodeURIComponent(proposalId)}/recover`, {
    method: 'POST',
    body,
    timeoutMs: 25_000,
  });
  return {
    mode: res.mode,
    proposal: agentProposalViewSchema.parse(res.proposal),
    ...(res.requeuedRunId !== undefined ? { requeuedRunId: res.requeuedRunId } : {}),
    ...(res.retryQuote !== undefined ? { retryQuote: res.retryQuote ? runEstimateSchema.parse(res.retryQuote) : null } : {}),
    ...(res.run ? { run: res.run } : {}),
    ...(res.retriedNodeIds ? { retriedNodeIds: res.retriedNodeIds } : {}),
  };
}

export async function listProductionArtifactReviews(
  productionId: string,
): Promise<ProductionArtifactReviewsResponse> {
  const res = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/artifacts/reviews`);
  return productionArtifactReviewsResponseSchema.parse(res);
}

export async function submitProductionArtifactReview(
  productionId: string,
  artifactId: string,
  body: SubmitArtifactReviewRequest,
): Promise<ArtifactReviewView> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/artifacts/${encodeURIComponent(artifactId)}/review`,
    { method: 'POST', body },
  );
  return artifactReviewViewSchema.parse(res);
}

export async function getProductionShotMetrics(
  productionId: string,
): Promise<ProductionShotMetricsResponse> {
  const res = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/metrics/shots`);
  return productionShotMetricsResponseSchema.parse(res);
}

export async function getProductionEpisodeMetrics(
  productionId: string,
): Promise<ProductionEpisodeMetricsResponse> {
  const res = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/metrics/episodes`);
  return productionEpisodeMetricsResponseSchema.parse(res);
}

export async function getProductionModelComparison(
  productionId: string,
): Promise<ProductionModelComparisonResponse> {
  const res = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/metrics/models`);
  return productionModelComparisonResponseSchema.parse(res);
}

// 阶段 ⑤-B：分片上传、派生媒体、资产引用追溯与供应商适配实态
export async function createUploadSession(
  productionId: string,
  body: CreateUploadSessionRequest,
): Promise<UploadSessionView> {
  const res = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/uploads`, {
    method: 'POST',
    body,
  });
  return uploadSessionViewSchema.parse(res);
}

export async function getUploadSession(
  productionId: string,
  uploadId: string,
): Promise<UploadSessionView> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/uploads/${encodeURIComponent(uploadId)}`,
  );
  return uploadSessionViewSchema.parse(res);
}

export async function uploadSessionChunk(
  productionId: string,
  uploadId: string,
  chunkIndex: number,
  body: UploadChunkRequest,
): Promise<UploadChunkResponse> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/uploads/${encodeURIComponent(uploadId)}/chunks/${chunkIndex}`,
    { method: 'PUT', body, timeoutMs: 30_000 },
  );
  return uploadChunkResponseSchema.parse(res);
}

export async function completeUploadSession(
  productionId: string,
  uploadId: string,
): Promise<CompleteUploadResponse> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/uploads/${encodeURIComponent(uploadId)}/complete`,
    { method: 'POST', timeoutMs: 60_000 },
  );
  return completeUploadResponseSchema.parse(res);
}

export async function abortUploadSession(
  productionId: string,
  uploadId: string,
): Promise<{ aborted: true; uploadId: string }> {
  return request<{ aborted: true; uploadId: string }>(
    `/productions/${encodeURIComponent(productionId)}/uploads/${encodeURIComponent(uploadId)}`,
    { method: 'DELETE' },
  );
}

export async function listArtifactDerivatives(
  productionId: string,
  artifactId: string,
): Promise<ArtifactDerivativesResponse> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/artifacts/${encodeURIComponent(artifactId)}/derivatives`,
  );
  return artifactDerivativesResponseSchema.parse(res);
}

export async function retryArtifactDerivatives(
  productionId: string,
  artifactId: string,
  kinds?: readonly MediaDerivativeKind[],
): Promise<ArtifactDerivativesResponse> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/artifacts/${encodeURIComponent(artifactId)}/derivatives/retry`,
    { method: 'POST', ...(kinds ? { body: { kinds } } : {}) },
  );
  return artifactDerivativesResponseSchema.parse(res);
}

export async function listProductionAssetReferences(
  productionId: string,
): Promise<ProductionAssetReferencesResponse> {
  const res = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/assets/references`);
  return productionAssetReferencesResponseSchema.parse(res);
}

export async function getAssetImpact(
  productionId: string,
  assetKind: AssetImpactKind,
  assetId: string,
): Promise<AssetImpactResponse> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/assets/${encodeURIComponent(assetKind)}/${encodeURIComponent(assetId)}/impact`,
  );
  return assetImpactResponseSchema.parse(res);
}

export async function listNodeVersions(
  productionId: string,
  nodeId: string,
): Promise<NodeVersionsResponse> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/nodes/${encodeURIComponent(nodeId)}/versions`,
  );
  return nodeVersionsResponseSchema.parse(res);
}

export async function restoreNodeVersion(
  productionId: string,
  nodeId: string,
  artifactId: string,
  syncShotPrimary = false,
): Promise<NodeVersionsResponse> {
  const res = await request<unknown>(
    `/productions/${encodeURIComponent(productionId)}/nodes/${encodeURIComponent(nodeId)}/versions/${encodeURIComponent(artifactId)}/restore`,
    { method: 'POST', body: { syncShotPrimary } },
  );
  return nodeVersionsResponseSchema.parse(res);
}

export async function listDeletedAssets(productionId: string): Promise<DeletedAssetsResponse> {
  const res = await request<unknown>(`/productions/${encodeURIComponent(productionId)}/assets/deleted`);
  return deletedAssetsResponseSchema.parse(res);
}

export async function restoreDeletedCharacter(
  productionId: string,
  characterId: string,
): Promise<{ restored: true; character: { id: string; productionId: string; name: string; description: string } }> {
  return request(`/productions/${encodeURIComponent(productionId)}/assets/characters/${encodeURIComponent(characterId)}/restore`, {
    method: 'POST',
  });
}

export async function getEngineStatus(): Promise<EngineStatusResponse> {
  const res = await request<unknown>('/engines/status');
  return engineStatusResponseSchema.parse(res);
}
