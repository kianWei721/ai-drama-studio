import { create } from 'zustand';
import { runStatusSchema, splitStoryRequestSchema } from '@ai-drama-studio/contracts';
import type {
  AspectRatio, Binding, CanonicalParams, DirectorPresetId, EngineRef, ExportJob, ExportRequest,
  MediaKind, MembershipRole, PublicEngineCapability, RegionCode, RunEstimate, RunProgressEvent, RunStatus,
  Shot, ShotSize, ShotSlotRole, ShotStatus, TaskStatus,
} from '@ai-drama-studio/contracts';
import {
  composeShotPrompt, computeDirty, DIRECTOR_PRESETS, projectShotToNodes,
} from '@ai-drama-studio/domain';
import {
  aggregateShotStatuses, mapTaskStatusToShotStatus, reconnectDelayMs,
  shouldAcceptClientTaskEvent, shouldApplyProductionRefresh,
} from './run-progress.ts';
import type { TaskProgressMark } from './run-progress.ts';
import type { BindShotCastInput } from './api-client.ts';
import type { CanvasNode, CastSubject } from '@ai-drama-studio/domain';
import {
  ApiError, bindShotCast, checkHealth, createCharacter, createCharacterVariant, createExport,
  createLook, createProduction, createRun, deleteCharacter, estimateRun,
  getExport, getProduction, listDirectorPresets, listEngines, listProductionAssets,
  patchNodeParams, request, setShotPrimary, splitStory, subscribeRunEvents, updateShot, uploadReferenceImage,
} from './api-client.ts';
import type {
  CharacterItem, DirectorPresetInfo, LookItem, UpdateShotInput,
} from './api-client.ts';

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function ulid(): string {
  let clock = Date.now();
  let timePart = '';
  for (let index = 0; index < 10; index += 1) {
    timePart = ULID_ALPHABET.charAt(clock % 32) + timePart;
    clock = Math.floor(clock / 32);
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  let randomPart = '';
  for (const byte of bytes) randomPart += ULID_ALPHABET.charAt(byte % 32);
  return timePart + randomPart;
}

export type ConnectionState = 'probing' | 'online' | 'demo';
export type NodeArtifact = { mediaKind?: string; artifactId: string | null; blobDigest: string | null };
export type ActiveRun = { runId: string; status: RunStatus; scopeNodeIds: string[]; demo: boolean };
export type ToastTone = 'info' | 'success' | 'error';
export type Toast = { id: number; message: string; tone: ToastTone };
export type ExportMode = ExportRequest['mode'];

export const SHOT_STATUS_LABELS: Record<ShotStatus, string> = {
  draft: '待生成', queued: '排队中', rendering: '生成中', ready: '已就绪', failed: '失败',
};

export function isRunInFlight(run: ActiveRun | null): boolean {
  return run !== null && (run.status === 'pending' || run.status === 'planning' || run.status === 'running' || run.status === 'paused');
}

export function isWorkspaceReadOnly(connection: ConnectionState, role: MembershipRole | null): boolean {
  return connection === 'online' && role !== 'owner' && role !== 'editor';
}

export function canRunNode(node: CanvasNode | undefined): boolean {
  return !!node && node.intent === 'produce' && !!node.engineRef && !node.state.pinned;
}

export function shotBudgetFor(targetDurationSeconds: number): { minShots: number; maxShots: number } {
  const minShots = Math.max(1, Math.round(targetDurationSeconds / 5));
  const maxShots = Math.max(minShots + 1, Math.round(targetDurationSeconds / (10 / 3)));
  return { minShots, maxShots };
}

export function mediaKindForNode(node: CanvasNode): MediaKind {
  if (node.slotRole === 'keyframe') return 'image';
  if (node.slotRole === 'motion') return 'video';
  if (node.slotRole === 'voice') return 'audio';
  if (node.kind === 'sound') return 'audio';
  if (node.kind === 'prose' || node.kind === 'script' || node.kind === 'note') return 'text';
  return 'image';
}

const DEFAULT_DIRECTOR_PRESETS: DirectorPresetInfo[] = Object.values(DIRECTOR_PRESETS);

const DEMO_ENGINES: PublicEngineCapability[] = [
  {
    engineId: 'cn.zhipu.glm-5-3-flash', regions: ['cn'], mediaKind: 'text', maxReferenceCount: 1,
    pricing: { currency: 'CNY', computePoints: 0, referenceSurcharge: [] },
  },
  {
    engineId: 'cn.zhipu.cogview-3-flash', regions: ['cn'], mediaKind: 'image', maxReferenceCount: 4,
    pricing: {
      currency: 'CNY', computePoints: 0,
      referenceSurcharge: [
        { upTo: 2, computePoints: 0 },
        { upTo: 4, computePoints: 0 },
      ],
    },
  },
  {
    engineId: 'cn.zhipu.cogvideox-flash', regions: ['cn'], mediaKind: 'video', maxReferenceCount: 2,
    pricing: {
      currency: 'CNY', computePoints: 0,
      referenceSurcharge: [{ upTo: 2, computePoints: 0 }],
    },
  },
];

const DEMO_SHOT_SIZES: ShotSize[] = ['wide', 'medium_close', 'medium', 'close'];
const DEMO_SHOT_ANGLES: Shot['shotAngle'][] = ['eye_level', 'low', 'high', 'over_shoulder'];

function demoShotSeeds(): Array<Pick<Shot, 'title' | 'script' | 'storyboard' | 'dialogue' | 'shotSize' | 'shotAngle' | 'durationSeconds'>> {
  return [
    {
      title: '雨后的站台',
      script: '夜雨刚停。许意在站台等一班已经停运的末车。',
      storyboard: '空站台，路灯在积水里拉出一条倒影。镜头沿铁轨缓慢推近。',
      dialogue: '广播：本站运营已经结束。',
      shotSize: 'wide', shotAngle: 'eye_level', durationSeconds: 5,
    },
    {
      title: '没有署名的信',
      script: '许意看到长椅上搁着一封没有署名的信。',
      storyboard: '俯拍深绿色长椅，牛皮纸信封边缘留着雨滴。',
      dialogue: '许意：这是谁留下的？',
      shotSize: 'close', shotAngle: 'birds_eye', durationSeconds: 4,
    },
    {
      title: '远处的灯',
      script: '隧道尽头亮起一盏灯，许意把信握在手里。',
      storyboard: '远处的光沿铁轨逼近，镜头切到人物侧脸。',
      dialogue: '',
      shotSize: 'medium', shotAngle: 'low', durationSeconds: 6,
    },
  ];
}

function demoBindingsFor(shots: readonly Shot[], nodes: readonly CanvasNode[]): Binding[] {
  return shots.flatMap((shot) => {
    const ids = new Map<ShotSlotRole, string>();
    for (const node of nodes) {
      if (node.sourceShotId === shot.id && node.slotRole) ids.set(node.slotRole, node.id);
    }
    const ports = [['script', 'keyframe', 'story'], ['keyframe', 'motion', 'image'], ['voice', 'motion', 'audio']] as const;
    return ports.flatMap(([source, target, inputSlot]) => {
      const sourceNodeId = ids.get(source);
      const targetNodeId = ids.get(target);
      return sourceNodeId && targetNodeId ? [{ sourceNodeId, targetNodeId, inputSlot, position: 0 }] : [];
    });
  });
}

function projectWorkspace(shots: readonly Shot[], engines: readonly PublicEngineCapability[]): { nodes: CanvasNode[]; bindings: Binding[] } {
  const keyframeEngine = engines.find((engine) => engine.mediaKind === 'image');
  const motionEngine = engines.find((engine) => engine.mediaKind === 'video');
  const engineRefs = {
    ...(keyframeEngine ? { keyframe: { engineId: keyframeEngine.engineId } } : {}),
    ...(motionEngine ? { motion: { engineId: motionEngine.engineId } } : {}),
  };
  const nodes = shots.reduce<CanvasNode[]>((acc, shot) => projectShotToNodes(shot, acc, engineRefs), []);
  return { nodes, bindings: demoBindingsFor(shots, nodes) };
}

// 服务端镜头只保存主产物选择，刷新时从可视节点恢复工作台状态。
function restoreShots(detail: { shots: Shot[]; nodes: CanvasNode[] }) {
  return aggregateShotStatuses(detail.shots, detail.nodes);
}

function updateShotStatus(shots: Shot[], nodes: readonly CanvasNode[]): Shot[] {
  return aggregateShotStatuses(shots, nodes);
}

function upstreamRevs(nodeId: string, nodes: readonly CanvasNode[], bindings: readonly Binding[]) {
  return Object.fromEntries(bindings.filter((binding) => binding.targetNodeId === nodeId)
    .flatMap(({ sourceNodeId }) => {
      const upstream = nodes.find((node) => node.id === sourceNodeId);
      return upstream ? [[sourceNodeId, upstream.state.rev] as const] : [];
    }));
}

function mergeNode(nodes: CanvasNode[], updated: CanvasNode): CanvasNode[] {
  return nodes.map((node) => (node.id === updated.id ? updated : node));
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return '请求失败，请稍后重试';
}

function splitStoryText(text: string, count: number): string[] {
  const trimmed = text.trim();
  const sentences = trimmed.split(/(?<=[。！？!?；;\n])/u).map((part) => part.trim()).filter(Boolean);
  const clauses = trimmed.split(/(?<=[。！？!?；;，,、\n])/u).map((part) => part.trim()).filter(Boolean);
  const units = clauses.length > sentences.length ? clauses : sentences;
  if (units.length >= count) {
    return Array.from({ length: count }, (_, index) => {
      const start = Math.floor((index * units.length) / count);
      const end = Math.max(start + 1, Math.floor(((index + 1) * units.length) / count));
      return units.slice(start, end).join('');
    });
  }
  return Array.from({ length: count }, (_, index) => {
    const first = units[index % units.length] ?? trimmed;
    const second = units[(index + 1) % units.length] ?? '';
    return second && second !== first ? `${first}${second}` : first;
  });
}

function distributeSeconds(totalSeconds: number, count: number): number[] {
  const base = Math.max(1, Math.floor(totalSeconds / count));
  const durations = new Array<number>(count).fill(base);
  let remainder = totalSeconds - base * count;
  for (let index = 0; remainder > 0; index = (index + 1) % count) {
    durations[index] = (durations[index] ?? base) + 1;
    remainder -= 1;
  }
  return durations;
}

function createDemoShots(episodeId: string): Shot[] {
  return demoShotSeeds().map((seed, index) => ({
    id: ulid(), episodeId, position: index, ...seed, status: 'draft' as const, primaryArtifactId: null,
  }));
}

const demoEpisodeId = ulid();
const demoCanvasId = ulid();
const demoProductionId = ulid();
const initialDemoShots = createDemoShots(demoEpisodeId);
const initialDemoWorkspace = projectWorkspace(initialDemoShots, DEMO_ENGINES);

type StudioState = {
  connection: ConnectionState;
  region: RegionCode | null;
  runtimeMode: 'local' | 'production' | null;
  role: MembershipRole | null;
  episodeAspectRatio: AspectRatio | null;
  view: 'intake' | 'story' | 'canvas';
  preview: 'animatic' | 'render';
  productionId: string | null;
  episodeId: string | null;
  canvasId: string | null;
  productionTitle: string;
  shots: Shot[];
  nodes: CanvasNode[];
  bindings: Binding[];
  engines: PublicEngineCapability[];
  selectedShotId: string | null;
  selectedNodeId: string | null;
  artifacts: Record<string, NodeArtifact>;
  directorPresets: DirectorPresetInfo[];
  characters: CharacterItem[];
  looks: LookItem[];
  artifactUrls: Record<string, string>;
  assetDrawerOpen: boolean;
  casts: Record<string, BindShotCastInput>;
  switchProduction(id: string): Promise<void>;
  estimate: RunEstimate | null;
  estimateScope: string[];
  estimateLabel: string;
  activeRun: ActiveRun | null;
  exportJob: ExportJob | null;
  toast: Toast | null;
  errorBanner: string | null;
  busy: boolean;
  busyLabel: string;
  bootstrap(): Promise<void>;
  reconnect(): Promise<void>;
  setView(view: 'intake' | 'story' | 'canvas'): void;
  setPreview(preview: 'animatic' | 'render'): void;
  selectShot(shotId: string): void;
  openCanvas(shotId: string): void;
  selectNode(nodeId: string | null): void;
  createAndSplitStory(title: string, storyText: string, targetDurationSeconds: number, aspectRatio: NonNullable<CanonicalParams['aspectRatio']>): Promise<void>;
  saveParams(nodeId: string, params: CanonicalParams): Promise<boolean>;
  selectNodeEngine(nodeId: string, engineId: string): Promise<void>;
  toggleNodePin(nodeId: string): Promise<void>;
  requestEstimate(scopeNodeIds: string[], label: string): Promise<void>;
  cancelEstimate(): void;
  confirmEstimate(): Promise<void>;
  promoteNodeToShotPrimary(shotId: string, nodeId: string): Promise<void>;
  triggerExport(mode: ExportMode): Promise<void>;
  refreshProduction(options?: { force?: boolean }): Promise<void>;
  applyCancelResult(runId: string, status: RunStatus): void;
  resumeRunTracking(runId: string, scopeNodeIds: string[], status: RunStatus): void;
  setAssetDrawerOpen(open: boolean): void;
  loadProductionAssets(productionId?: string): Promise<void>;
  uploadReferenceFile(file: File): Promise<{ artifactId: string; url: string } | null>;
  addCharacter(name: string, description: string): Promise<CharacterItem | null>;
  addCharacterVariant(
    characterId: string,
    name: string,
    description: string,
    referenceArtifactIds: string[],
  ): Promise<boolean>;
  removeCharacter(characterId: string, force?: boolean): Promise<'deleted' | 'in_use' | 'failed'>;
  setRole(role: MembershipRole | null): void;
  addLook(name: string, description: string, palette: string, lighting: string): Promise<LookItem | null>;
  editShot(shotId: string, patch: UpdateShotInput): Promise<boolean>;
  applyCastToShot(
    shotId: string,
    input: BindShotCastInput,
  ): Promise<boolean>;
  clearError(): void;
  showToast(message: string, tone?: ToastTone): void;
};

let bootStarted = false;
let demoRunTimers: number[] = [];
let demoExportTimers: number[] = [];
let exportPollTimer: number | null = null;
let refreshRetryTimer: number | null = null;
let refreshSeq = 0;
let sseClose: (() => void) | null = null;
let sseTaskMarks = new Map<string, TaskProgressMark>();
let sseWatchedRunId: string | null = null;
let sseOuterRetries = 0;
let toastSeed = 0;
let estimateClientToken: string | null = null;
let reconnectWorkspace: Pick<StudioState, 'productionId' | 'artifacts' | 'exportJob'> | null = null;

const clearedEstimate = { estimate: null, estimateScope: [], estimateLabel: '' };

function isBackendUnavailable(error: unknown): boolean {
  return error instanceof ApiError
    && (error.code === 'network_error' || error.code === 'http_500' || [502, 503, 504].includes(error.status));
}

function estimatePublicPoints(capability: PublicEngineCapability, referenceCount: number) {
  const { pricing } = capability;
  const surcharge = referenceCount >= 2
    ? pricing.referenceSurcharge.find(({ upTo }) => referenceCount <= upTo)
    : undefined;
  return {
    computePoints: pricing.computePoints + (surcharge?.computePoints ?? 0),
    currency: pricing.currency,
  };
}

function estimateLocally(nodes: readonly CanvasNode[], engines: readonly PublicEngineCapability[], scopeNodeIds: readonly string[]): RunEstimate {
  const items = scopeNodeIds.flatMap((nodeId) => {
    const node = nodes.find((entry) => entry.id === nodeId);
    if (!node) return [];
    const engineId = node.engineRef?.engineId ?? 'logical.generic.default';
    const capability = engines.find((engine) => engine.engineId === engineId);
    const referenceCount = node.params.referenceArtifactIds?.length ?? 0;
    if (!capability) return [{ nodeId, engineId, referenceCount, computePoints: 0, currency: 'CNY' as const }];
    const price = estimatePublicPoints(capability, referenceCount);
    return [{ nodeId, engineId, referenceCount, ...price }];
  });
  return {
    quoteDigest: '0'.repeat(64),
    currency: items[0]?.currency ?? 'CNY',
    totalPoints: items.reduce((sum, item) => sum + item.computePoints, 0),
    items,
  };
}

export const useStudioStore = create<StudioState>()((set, get) => {
  function showToast(message: string, tone: ToastTone = 'info') {
    toastSeed += 1;
    const id = toastSeed;
    set({ toast: { id, message, tone } });
    window.setTimeout(() => {
      if (get().toast?.id === id) set({ toast: null });
    }, 4_200);
  }

  function fail(error: unknown) {
    const { connection, productionId, artifacts, exportJob } = get();
    if (connection === 'online' && isBackendUnavailable(error)) {
      reconnectWorkspace = { productionId, artifacts, exportJob };
      clearTransient();
      set({
        connection: 'demo', region: 'cn', runtimeMode: 'local', role: null, episodeAspectRatio: '16:9', engines: DEMO_ENGINES,
        productionId: demoProductionId, episodeId: demoEpisodeId, canvasId: demoCanvasId,
        productionTitle: '末班车', shots: initialDemoShots, ...initialDemoWorkspace,
        selectedShotId: initialDemoShots[0]?.id ?? null, selectedNodeId: null,
        artifacts: {}, characters: [], looks: [], artifactUrls: {}, assetDrawerOpen: false,
        ...clearedEstimate, activeRun: null, exportJob: null, view: 'story',
        busy: false, busyLabel: '', errorBanner: '后端连接中断，已切换到本地演示。在线请求的结果请在重新连接后确认。',
      });
      return;
    }
    set({ busy: false, busyLabel: '', errorBanner: errorText(error) });
  }

  function canEditWorkspace(): boolean {
    const { connection, busy } = get();
    return connection !== 'probing' && !busy;
  }

  function requireCanvas(): boolean {
    if (get().canvasId) return true;
    showToast('请先创建作品并完成拆镜', 'error');
    return false;
  }

  function clearTransient() {
    demoRunTimers.forEach((timer) => window.clearTimeout(timer));
    demoRunTimers = [];
    demoExportTimers.forEach((timer) => window.clearTimeout(timer));
    demoExportTimers = [];
    sseClose?.();
    sseClose = null;
    sseWatchedRunId = null;
    sseTaskMarks = new Map();
    sseOuterRetries = 0;
    refreshSeq += 1;
    if (refreshRetryTimer !== null) {
      window.clearTimeout(refreshRetryTimer);
      refreshRetryTimer = null;
    }
    if (exportPollTimer !== null) {
      window.clearTimeout(exportPollTimer);
      exportPollTimer = null;
    }
  }

  async function updateNode(
    node: CanvasNode,
    edit: { params: CanonicalParams; engineRef?: EngineRef | undefined; pinned?: boolean },
    busyLabel: string,
    message: string,
  ): Promise<boolean> {
    const { canvasId, connection, activeRun } = get();
    if (!canEditWorkspace() || !canvasId || isRunInFlight(activeRun)) return false;
    set({ busy: true, busyLabel, errorBanner: null });
    try {
      const { params, engineRef, pinned } = edit;
      let updated: CanvasNode;
      if (connection === 'online') {
        ({ node: updated } = await patchNodeParams(node.id, {
          canvasId, params, ...(engineRef && { engineRef }), ...(pinned !== undefined && { pinned }),
        }));
      } else if (pinned !== undefined) {
        const dirty = node.state.dirty || computeDirty(node.state, upstreamRevs(node.id, get().nodes, get().bindings));
        updated = { ...node, state: { ...node.state, pinned, dirty } };
      } else {
        const state = node.state.pinned
          ? { ...node.state, dirty: true }
          : { ...node.state, rev: node.state.rev + 1, dirty: true, status: 'draft' as const };
        updated = { ...node, params, ...(engineRef && { engineRef }), state };
      }
      set((state) => {
        const nextNodes = mergeNode(state.nodes, updated);
        return {
          nodes: nextNodes,
          shots: updated.state.status === node.state.status
            ? state.shots
            : updateShotStatus(state.shots, nextNodes),
          ...clearedEstimate, busy: false, busyLabel: '',
        };
      });
      showToast(message, 'success');
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  }

  function markNodeStatus(nodeId: string, status: ShotStatus) {
    set((state) => {
      const nodes = state.nodes.map((node) =>
        node.id === nodeId ? { ...node, state: { ...node.state, status } } : node);
      return { nodes, shots: updateShotStatus(state.shots, nodes) };
    });
  }

  function finishDemoNode(nodeId: string) {
    const artifactId = ulid();
    set((state) => {
      const updated = state.nodes.map((node) => {
        if (node.id !== nodeId) return node;
        const rev = node.state.rev + 1;
        return {
          ...node,
          state: {
            ...node.state, rev, dirty: false, status: 'ready' as const,
            consumed: { rev, upstreamRevs: upstreamRevs(nodeId, state.nodes, state.bindings) }, primaryArtifactId: artifactId,
          },
        };
      });
      const downstreamIds = new Set(state.bindings.filter((binding) => binding.sourceNodeId === nodeId)
        .map((binding) => binding.targetNodeId));
      const nodes = updated.map((node) => downstreamIds.has(node.id)
        ? { ...node, state: { ...node.state, dirty: computeDirty(node.state, upstreamRevs(node.id, updated, state.bindings)) } }
        : node);
      return {
        nodes,
        shots: updateShotStatus(state.shots, nodes),
        artifacts: { ...state.artifacts, [nodeId]: { artifactId, blobDigest: null } },
      };
    });
  }

  function simulateDemoRun(scopeNodeIds: readonly string[]) {
    demoRunTimers.forEach((timer) => window.clearTimeout(timer));
    demoRunTimers = [];
    const runId = ulid();
    set({ activeRun: { runId, status: 'running', scopeNodeIds: [...scopeNodeIds], demo: true } });
    const step = 700;
    scopeNodeIds.forEach((nodeId, index) => {
      markNodeStatus(nodeId, 'queued');
      demoRunTimers.push(window.setTimeout(() => markNodeStatus(nodeId, 'rendering'), step * (1 + index * 2)));
      demoRunTimers.push(window.setTimeout(() => finishDemoNode(nodeId), step * (2 + index * 2)));
    });
    demoRunTimers.push(window.setTimeout(() => {
      set((state) => ({
        activeRun: state.activeRun?.runId === runId ? { ...state.activeRun, status: 'succeeded' } : state.activeRun,
      }));
      showToast('演示模式已完成模拟生成：连接后端后可产出真实文件', 'info');
    }, step * (scopeNodeIds.length * 2 + 2)));
  }

  function startDemoExport(job: ExportJob) {
    demoExportTimers.forEach((timer) => window.clearTimeout(timer));
    demoExportTimers = [];
    demoExportTimers.push(window.setTimeout(() => {
      if (get().exportJob?.exportId !== job.exportId) return;
      set({ exportJob: { ...job, status: 'running' } });
    }, 800));
    demoExportTimers.push(window.setTimeout(() => {
      if (get().exportJob?.exportId !== job.exportId) return;
      set({ exportJob: { ...job, status: 'succeeded' } });
      showToast('演示模式导出完成：未连接后端，没有真实文件产出', 'info');
    }, 2_400));
  }

  function startExportPolling(exportId: string) {
    let attempts = 0;
    const poll = async () => {
      const current = get().exportJob;
      if (current?.exportId !== exportId) return;
      attempts += 1;
      if (attempts > 150) {
        set({ errorBanner: '导出状态查询超时，请稍后重试或检查后端' });
        return;
      }
      try {
        const { error, ...result } = await getExport(exportId);
        if (get().exportJob?.exportId !== exportId) return;
        if (result.exportId !== exportId) throw new ApiError('后端返回了其他导出任务的状态', 'invalid_response');
        const job = { ...current, ...result, errorMessage: result.errorMessage ?? (typeof error === 'string' ? error : error?.message) };
        set({ exportJob: job });
        if (job.status === 'succeeded') {
          showToast('导出完成：MP4 / FCPXML / SRT 已就绪', 'success');
          return;
        }
        if (job.status === 'failed') {
          set({ errorBanner: job.errorMessage ?? '导出失败' });
          return;
        }
        exportPollTimer = window.setTimeout(() => void poll(), 2_000);
      } catch (error) {
        if (get().exportJob?.exportId !== exportId) return;
        if (isBackendUnavailable(error) && !get().busy && !isRunInFlight(get().activeRun)) {
          fail(error);
          return;
        }
        exportPollTimer = window.setTimeout(() => void poll(), 3_000);
      }
    };
    void poll();
  }

  function watchRun(runId: string) {
    if (sseWatchedRunId !== runId) {
      sseWatchedRunId = runId;
      sseTaskMarks = new Map();
      sseOuterRetries = 0;
    }
    sseClose?.();
    sseClose = subscribeRunEvents(runId, handleProgressEvent, error => {
      if (error instanceof ApiError && !error.retryable) {
        sseClose = null;
        set({ activeRun: null, errorBanner: '无法继续读取进度，请重新登录后打开该作品。' });
        if (error.status !== 401 && error.status !== 403) {
          void get().refreshProduction({ force: true });
        }
        return;
      }
      if (get().activeRun?.runId !== runId || !isRunInFlight(get().activeRun)) return;
      if (sseOuterRetries >= 8) {
        sseClose = null;
        set({ errorBanner: '生成进度重连多次失败，请检查网络或刷新页面核对服务端状态。' });
        void get().refreshProduction({ force: true });
        return;
      }
      const delay = reconnectDelayMs(sseOuterRetries);
      sseOuterRetries += 1;
      set({ errorBanner: '生成进度连接中断，正在重连，仍可取消排队任务。' });
      const timer = window.setTimeout(() => {
        if (get().activeRun?.runId === runId && isRunInFlight(get().activeRun)) watchRun(runId);
      }, delay);
      sseClose = () => window.clearTimeout(timer);
    });
  }

  function handleProgressEvent(event: RunProgressEvent) {
    const activeRun = get().activeRun;
    if (!activeRun || activeRun.runId !== event.runId || !isRunInFlight(activeRun)) return;
    sseOuterRetries = 0;
    if (event.eventType === 'run.completed') {
      const status = runStatusSchema.safeParse(event.status);
      if (!status.success || isRunInFlight({ ...activeRun, status: status.data })) return;
      sseClose?.();
      sseClose = null;
      const runStatus = status.data;
      set((state) => ({
        activeRun: state.activeRun?.runId === event.runId
          ? { ...state.activeRun, status: runStatus }
          : state.activeRun,
        ...(state.errorBanner?.includes('生成进度') ? { errorBanner: null } : {}),
      }));
      showToast(
        runStatus === 'succeeded' ? '本轮生成完成' : runStatus === 'cancelled' ? '已取消排队任务并退还冻结点数' : event.errorMessage ?? `本轮生成结束：${runStatus}`,
        runStatus === 'succeeded' ? 'success' : 'info',
      );
      void get().refreshProduction({ force: true });
      return;
    }
    if (!event.nodeId) return;
    if (get().errorBanner?.includes('生成进度')) {
      set({ errorBanner: null });
    }
    const taskKey = event.taskId ?? event.nodeId;
    const nextStatus = event.status as TaskStatus;
    const mark: TaskProgressMark = { status: nextStatus, timestamp: event.timestamp };
    if (!shouldAcceptClientTaskEvent(sseTaskMarks.get(taskKey), mark)) return;
    sseTaskMarks.set(taskKey, mark);

    const nodeId = event.nodeId;
    set((state) => {
      const node = state.nodes.find((entry) => entry.id === nodeId);
      if (!node) return state;
      const previous = state.artifacts[nodeId];
      const artifactId = event.artifactId ?? previous?.artifactId ?? node.state.primaryArtifactId;
      const blobDigest = event.blobDigest ?? (artifactId === previous?.artifactId ? previous.blobDigest : null);
      const shotStatus = mapTaskStatusToShotStatus(nextStatus, Boolean(artifactId));
      const updated = { ...node, state: { ...node.state, status: shotStatus, primaryArtifactId: artifactId } };
      const nextNodes = mergeNode(state.nodes, updated);
      return {
        nodes: nextNodes,
        shots: updateShotStatus(state.shots, nextNodes),
        artifacts: artifactId || blobDigest ? { ...state.artifacts, [nodeId]: { artifactId, blobDigest } } : state.artifacts,
        ...(state.errorBanner?.includes('生成进度') ? { errorBanner: null } : {}),
        ...(event.errorMessage && shotStatus === 'failed' ? { errorBanner: event.errorMessage } : {}),
      };
    });
  }

  return {
    casts: {},
    connection: 'probing',
    region: null,
    runtimeMode: null,
    role: null,
    episodeAspectRatio: '16:9',
    view: 'story',
    preview: 'animatic',
    productionId: demoProductionId,
    episodeId: demoEpisodeId,
    canvasId: demoCanvasId,
    productionTitle: '末班车',
    shots: initialDemoShots,
    nodes: initialDemoWorkspace.nodes,
    bindings: initialDemoWorkspace.bindings,
    engines: DEMO_ENGINES,
    selectedShotId: initialDemoShots[0]?.id ?? null,
    selectedNodeId: null,
    artifacts: {},
    directorPresets: DEFAULT_DIRECTOR_PRESETS,
    characters: [],
    looks: [],
    artifactUrls: {},
    assetDrawerOpen: false,
    ...clearedEstimate,
    activeRun: null,
    exportJob: null,
    toast: null,
    errorBanner: null,
    busy: false,
    busyLabel: '',

    bootstrap: async () => {
      if (bootStarted) return;
      bootStarted = true;
      try {
        const health = await checkHealth();
        const [engines, presetRes, me] = await Promise.all([
          listEngines(),
          listDirectorPresets().catch(() => ({ presets: DEFAULT_DIRECTOR_PRESETS })),
          request<{ role: MembershipRole | null }>('/auth/me', { timeoutMs: 2_500 }).catch(() => ({ role: null })),
        ]);
        const lastWorkspace = reconnectWorkspace ?? { productionId: sessionStorage.getItem('studio-production'), exportJob: null };
        const detail = lastWorkspace?.productionId ? await getProduction(lastWorkspace.productionId).catch((error: unknown) => {
          if (error instanceof ApiError && [401, 404].includes(error.status)) {
            sessionStorage.removeItem('studio-production');
            return null;
          }
          throw error;
        }) : null;
        const exportJob = detail ? lastWorkspace?.exportJob ?? null : null;
        const artifacts = detail?.artifacts ?? {};
        clearTransient();
        reconnectWorkspace = null;
        set({
          connection: 'online',
          region: health.region,
          runtimeMode: health.mode,
          role: me.role,
          engines,
          directorPresets: presetRes.presets.length ? presetRes.presets : DEFAULT_DIRECTOR_PRESETS,
          productionId: detail?.production.id ?? null,
          episodeId: detail?.episode.id ?? null,
          episodeAspectRatio: detail?.episode.aspectRatio ?? null,
          canvasId: detail?.canvas.id ?? null,
          productionTitle: detail?.production.title ?? '未命名作品',
          shots: detail ? restoreShots(detail) : [],
          nodes: detail?.nodes ?? [],
          bindings: detail?.bindings ?? [],
          selectedShotId: detail?.shots[0]?.id ?? null,
          selectedNodeId: null,
          artifacts,
          characters: [],
          looks: [],
          artifactUrls: {},
          assetDrawerOpen: false,
          ...clearedEstimate,
          casts: Object.fromEntries((detail?.casts ?? []).map(c => [c.shotId, c])),
          activeRun: detail?.activeRun ?? null,
          exportJob,
          errorBanner: null,
          busy: false,
          busyLabel: '',
        });
        if (exportJob?.status === 'queued' || exportJob?.status === 'running') startExportPolling(exportJob.exportId);
        if (detail?.activeRun) watchRun(detail.activeRun.runId);
        if (detail?.production.id) void get().loadProductionAssets(detail.production.id);
      } catch {
        set({
          connection: 'demo',
          region: 'cn',
          runtimeMode: 'local',
          role: null,
          engines: DEMO_ENGINES,
          errorBanner: null,
        });
        showToast('后端服务不可用，已启用本地演示模式', 'info');
      }
    },

    switchProduction: async (id) => {
      if (!canEditWorkspace() || isRunInFlight(get().activeRun)) return;
      reconnectWorkspace = { productionId: id, artifacts: {}, exportJob: null };
      await get().reconnect();
    },

    reconnect: async () => {
      if (!canEditWorkspace() || isRunInFlight(get().activeRun)) return;
      bootStarted = false;
      set({ connection: 'probing', role: null });
      await get().bootstrap();
    },

    setView: (view) => set({ view, assetDrawerOpen: false }),
    setPreview: (preview) => set({ preview }),
    selectShot: (shotId) => set({ selectedShotId: shotId, selectedNodeId: null }),
    openCanvas: (shotId) => set((state) => ({
      view: 'canvas',
      selectedShotId: shotId,
      selectedNodeId: state.nodes.find((node) => node.sourceShotId === shotId && node.slotRole === 'motion')?.id ?? null,
    })),
    selectNode: (selectedNodeId) => set({ selectedNodeId }),

    createAndSplitStory: async (title, storyText, targetDurationSeconds, aspectRatio) => {
      if (!canEditWorkspace() || isRunInFlight(get().activeRun)) return;
      const trimmedTitle = title.trim() || '未命名作品';
      const input = splitStoryRequestSchema.safeParse({ storyText, targetDurationSeconds });
      if (!input.success) {
        showToast('请输入 10 至 10000 字的故事，目标时长为 8 至 180 秒', 'error');
        return;
      }
      set({ busy: true, busyLabel: 'AI 拆镜中', errorBanner: null });
      if (get().connection === 'online') {
        try {
          const created = await createProduction({ title: trimmedTitle, targetDurationSeconds, aspectRatio });
          const split = await splitStory(created.production.id, input.data);
          clearTransient();
          set({
            casts: {}, productionId: created.production.id,
            episodeId: created.episode.id,
            episodeAspectRatio: created.episode.aspectRatio ?? aspectRatio,
            canvasId: created.canvas.id,
            productionTitle: created.production.title || trimmedTitle,
            shots: split.shots,
            nodes: split.nodes,
            bindings: split.bindings,
            selectedShotId: split.shots[0]?.id ?? null,
            selectedNodeId: null,
            artifacts: {},
            characters: [],
            looks: [],
            artifactUrls: {},
            assetDrawerOpen: false,
            ...clearedEstimate,
            activeRun: null,
            exportJob: null,
            busy: false,
            busyLabel: '',
            view: 'story',
          });
          showToast(`已拆出 ${split.shots.length} 个镜头（预算 ${split.budget.minShots}~${split.budget.maxShots} 镜）`, 'success');
        } catch (error) {
          fail(error);
        }
        return;
      }
      const { minShots, maxShots } = shotBudgetFor(targetDurationSeconds);
      const count = Math.min(maxShots, Math.max(minShots, Math.round((minShots + maxShots) / 2)));
      const chunks = splitStoryText(input.data.storyText, count);
      const durations = distributeSeconds(targetDurationSeconds, count);
      const episodeId = ulid();
      const nextShots: Shot[] = chunks.map((chunk, index) => ({
        id: ulid(),
        episodeId,
        position: index,
        title: chunk.length > 14 ? `${chunk.slice(0, 14)}…` : chunk || `镜头 ${index + 1}`,
        script: chunk,
        storyboard: `${chunk}（本地演示生成，未调用真实模型）`,
        dialogue: '',
        shotSize: DEMO_SHOT_SIZES[index % DEMO_SHOT_SIZES.length] ?? 'medium',
        shotAngle: DEMO_SHOT_ANGLES[index % DEMO_SHOT_ANGLES.length] ?? 'eye_level',
        durationSeconds: durations[index] ?? 3,
        status: 'draft',
        primaryArtifactId: null,
      }));
      const engines = get().engines.length ? get().engines : DEMO_ENGINES;
      const workspace = projectWorkspace(nextShots, engines);
      clearTransient();
      set({
        productionId: ulid(),
        episodeId,
        episodeAspectRatio: aspectRatio,
        canvasId: ulid(),
        productionTitle: trimmedTitle,
        shots: nextShots,
        nodes: workspace.nodes,
        bindings: workspace.bindings,
        selectedShotId: nextShots[0]?.id ?? null,
        selectedNodeId: null,
        artifacts: {},
        characters: [],
        looks: [],
        artifactUrls: {},
        assetDrawerOpen: false,
        ...clearedEstimate,
        activeRun: null,
        exportJob: null,
        busy: false,
        busyLabel: '',
        view: 'story',
      });
      showToast(`本地演示模式已拆出 ${count} 个镜头（目标 ${targetDurationSeconds} 秒）`, 'success');
    },

    saveParams: async (nodeId, params) => {
      const node = get().nodes.find((entry) => entry.id === nodeId);
      if (!node) return false;
      return updateNode(node, { params, engineRef: node.engineRef }, '保存参数', '参数已保存');
    },

    selectNodeEngine: async (nodeId, engineId) => {
      const { nodes, engines } = get();
      const node = nodes.find((entry) => entry.id === nodeId);
      if (!node || node.engineRef?.engineId === engineId) return;
      if (!engines.some((engine) => engine.engineId === engineId && engine.mediaKind === mediaKindForNode(node))) return;
      await updateNode(node, { params: node.params, engineRef: { engineId } }, '切换引擎', `已切换引擎：${engineId}`);
    },

    toggleNodePin: async (nodeId) => {
      const node = get().nodes.find((entry) => entry.id === nodeId);
      if (!node) return;
      const pinned = !node.state.pinned;
      await updateNode(node, { params: node.params, engineRef: node.engineRef, pinned },
        pinned ? '锁定节点' : '解锁节点', pinned ? '已锁定当前版本' : '节点已解锁');
    },

    requestEstimate: async (scopeNodeIds, label) => {
      const { connection, canvasId, nodes, engines, activeRun } = get();
      if (!canEditWorkspace() || isRunInFlight(activeRun) || !requireCanvas()) return;
      if (scopeNodeIds.length === 0 || scopeNodeIds.some((id) => !canRunNode(nodes.find((node) => node.id === id)))) {
        showToast('请选择已配置引擎且未锁定的生成节点', 'error');
        return;
      }
      set({ ...clearedEstimate, busy: true, busyLabel: '报价中', errorBanner: null });
      try {
        const estimate = connection === 'online' && canvasId
          ? await estimateRun({ canvasId, scopeNodeIds })
          : estimateLocally(nodes, engines, scopeNodeIds);
        estimateClientToken = ulid();
        set({ estimate, estimateScope: [...scopeNodeIds], estimateLabel: label, busy: false, busyLabel: '' });
      } catch (error) {
        fail(error);
      }
    },

    cancelEstimate: () => { if (!get().busy) set(clearedEstimate); },

    confirmEstimate: async () => {
      const { activeRun, connection, canvasId, estimate, estimateScope: scopeNodeIds } = get();
      if (!canEditWorkspace() || !estimate || !estimateClientToken || !scopeNodeIds.length
          || isRunInFlight(activeRun) || !requireCanvas()) return;
      set({ busy: true, busyLabel: '提交生成', errorBanner: null });
      if (connection === 'online' && canvasId) {
        try {
          const { run, tasks } = await createRun({
            canvasId,
            scopeNodeIds,
            clientToken: estimateClientToken, quoteDigest: estimate.quoteDigest,
          });
          sseClose?.();
          sseWatchedRunId = run.id;
          sseTaskMarks = new Map();
          sseOuterRetries = 0;
          const nextRun = { runId: run.id, status: run.status, scopeNodeIds, demo: false };
          set({
            activeRun: nextRun, ...clearedEstimate, busy: false, busyLabel: '',
          });
          if (isRunInFlight(nextRun)) {
            const byNode = new Map(tasks.map((task) => [task.nodeId, task]));
            // 仅按服务端返回状态做乐观展示，不预填 sseTaskMarks，避免阻断 SSE 首帧快照中的产物与错误信息。
            for (const id of scopeNodeIds) {
              const task = byNode.get(id);
              const status: TaskStatus = task?.status ?? 'queued';
              const node = get().nodes.find((entry) => entry.id === id);
              markNodeStatus(id, mapTaskStatusToShotStatus(status, Boolean(node?.state.primaryArtifactId)));
            }
            watchRun(run.id);
            showToast('生成已提交', 'success');
          } else {
            void get().refreshProduction({ force: true });
          }
        } catch (error) {
          if (isBackendUnavailable(error) || (error instanceof ApiError && error.code === 'timeout')) {
            set({
              busy: false,
              busyLabel: '',
              errorBanner: '提交生成未确认结果，请重新点击「确认生成」安全重试（沿用同一防重令牌，不会重复扣费）。',
            });
          } else {
            fail(error);
          }
        }
        return;
      }
      simulateDemoRun(scopeNodeIds);
      set({ ...clearedEstimate, busy: false, busyLabel: '' });
      showToast('演示模式：正在模拟生成进度', 'info');
    },

    promoteNodeToShotPrimary: async (shotId, nodeId) => {
      if (!canEditWorkspace() || isRunInFlight(get().activeRun)) return;
      const { nodes, artifacts, connection } = get();
      const node = nodes.find((entry) => entry.id === nodeId);
      const artifactId = artifacts[nodeId]?.artifactId ?? node?.state.primaryArtifactId ?? null;
      if (!node || node.sourceShotId !== shotId || !artifactId) {
        showToast('该节点暂无产物，无法设为本镜主产物', 'error');
        return;
      }
      set({ busy: true, busyLabel: '回写主产物' });
      if (connection === 'online') {
        try {
          const { shot } = await setShotPrimary(shotId, { nodeId, artifactId });
          set((state) => ({
            shots: state.shots.map((entry) => (entry.id === shot.id ? shot : entry)),
            busy: false,
            busyLabel: '',
          }));
          showToast(`已将「${node.title}」设为本镜主产物（仅回写指针）`, 'success');
        } catch (error) {
          fail(error);
        }
        return;
      }
      set((state) => ({
        shots: state.shots.map((entry) => (entry.id === shotId ? { ...entry, primaryArtifactId: artifactId } : entry)),
        busy: false,
        busyLabel: '',
      }));
      showToast(`已将「${node.title}」设为本镜主产物（仅回写指针）`, 'success');
    },

    triggerExport: async (mode) => {
      if (!canEditWorkspace() || isRunInFlight(get().activeRun)) return;
      const { episodeId, productionId, connection, exportJob, shots } = get();
      if (!episodeId || !productionId || shots.length === 0) {
        showToast('请先创建作品并完成拆镜后再导出', 'error');
        return;
      }
      if (exportJob && (exportJob.status === 'queued' || exportJob.status === 'running')) {
        showToast('已有导出任务进行中，请稍候', 'info');
        return;
      }
      set({ busy: true, busyLabel: '提交导出', errorBanner: null });
      if (connection === 'online' && productionId) {
        try {
          const { exportJob: created } = await createExport(productionId, { episodeId, mode, format: 'mp4_bundle' });
          set({ exportJob: created, busy: false, busyLabel: '' });
          if (created.status === 'queued' || created.status === 'running') startExportPolling(created.exportId);
        } catch (error) {
          fail(error);
        }
        return;
      }
      const job: ExportJob = {
        exportId: ulid(), episodeId, mode, status: 'queued', createdAt: new Date().toISOString(),
      };
      set({ exportJob: job, busy: false, busyLabel: '' });
      startDemoExport(job);
    },

    refreshProduction: async (options) => {
      const { productionId, connection, shots, nodes, activeRun } = get();
      if (!productionId || connection !== 'online') return;
      const force = options?.force ?? false;
      refreshSeq += 1;
      const seq = refreshSeq;
      if (refreshRetryTimer !== null) {
        window.clearTimeout(refreshRetryTimer);
        refreshRetryTimer = null;
      }
      const attemptSync = async (attempt: number): Promise<void> => {
        try {
          const detail = await getProduction(productionId);
          set((state) => {
            const allowed = shouldApplyProductionRefresh({
              requestSeq: seq,
              latestSeq: refreshSeq,
              isOnline: state.connection === 'online',
              sameProduction: state.productionId === productionId,
              force,
              snapshotUnchanged: state.shots === shots && state.nodes === nodes && state.activeRun === activeRun,
              capturedRun: activeRun,
              currentRun: state.activeRun,
              incomingRun: detail.activeRun,
            });
            if (!allowed) return state;
            return {
              productionTitle: detail.production.title || state.productionTitle,
              episodeAspectRatio: detail.episode.aspectRatio ?? state.episodeAspectRatio,
              artifacts: detail.artifacts,
              casts: Object.fromEntries(detail.casts.map(c => [c.shotId, c])),
              shots: restoreShots(detail),
              nodes: detail.nodes,
              bindings: detail.bindings,
              activeRun: detail.activeRun ?? (state.activeRun && !isRunInFlight(state.activeRun) ? state.activeRun : null),
              selectedShotId: state.selectedShotId && detail.shots.some((shot) => shot.id === state.selectedShotId)
                ? state.selectedShotId
                : detail.shots[0]?.id ?? null,
              selectedNodeId: detail.nodes.some((node) => node.id === state.selectedNodeId) ? state.selectedNodeId : null,
            };
          });
        } catch {
          if (seq !== refreshSeq || get().connection !== 'online' || get().productionId !== productionId) return;
          if (force && attempt < 1) {
            refreshRetryTimer = window.setTimeout(() => {
              refreshRetryTimer = null;
              if (seq === refreshSeq && get().connection === 'online' && get().productionId === productionId) {
                void attemptSync(attempt + 1);
              }
            }, 1_500);
          } else if (force) {
            set({ errorBanner: '已收到任务结束通知，但同步最新产物失败，请刷新页面核对服务端状态。' });
          }
        }
      };
      await attemptSync(0);
    },

    applyCancelResult: (runId, status) => {
      const current = get().activeRun;
      if (current?.runId !== runId) return;
      const next = { ...current, status };
      if (!isRunInFlight(next)) {
        sseClose?.();
        sseClose = null;
      }
      set((state) => ({
        activeRun: state.activeRun?.runId === runId ? next : state.activeRun,
        ...(!isRunInFlight(next) && state.errorBanner?.includes('生成进度') ? { errorBanner: null } : {}),
      }));
      void get().refreshProduction({ force: true });
    },

    resumeRunTracking: (runId, scopeNodeIds, status) => {
      if (get().connection !== 'online') return;
      sseClose?.();
      sseClose = null;
      sseWatchedRunId = null;
      sseTaskMarks = new Map();
      sseOuterRetries = 0;
      const nextRun: ActiveRun = { runId, scopeNodeIds, status, demo: false };
      set({ activeRun: nextRun, errorBanner: null });
      if (isRunInFlight(nextRun)) {
        watchRun(runId);
        showToast('已恢复旧请求进度监听（未发起新扣费）', 'info');
      } else {
        void get().refreshProduction({ force: true });
      }
    },

    setAssetDrawerOpen: (open) => {
      set({ assetDrawerOpen: open });
      if (open && get().connection === 'online' && get().productionId) {
        void get().loadProductionAssets();
      }
    },

    loadProductionAssets: async (overrideId) => {
      const targetId = overrideId ?? get().productionId;
      if (!targetId || get().connection !== 'online') return;
      try {
        const bundle = await listProductionAssets(targetId);
        if (get().productionId !== targetId) return;
        set({
          characters: bundle.characters,
          looks: bundle.looks,
          artifactUrls: bundle.artifactUrls,
        });
      } catch {
        // 资产库拉取失败时不阻断主流程。
      }
    },

    uploadReferenceFile: async (file) => {
      const allowed = new Set(['image/png', 'image/jpeg', 'image/webp']);
      if (file.type && !allowed.has(file.type)) {
        showToast('仅支持 PNG、JPEG 或 WebP 格式参考图', 'error');
        return null;
      }
      if (file.size === 0 || file.size > 5 * 1024 * 1024) {
        showToast('参考图大小需在 5 MB 以内', 'error');
        return null;
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('读取本地图片失败'));
        reader.readAsDataURL(file);
      });
      const targetProductionId = get().productionId;
      if (get().connection === 'online') {
        try {
          set({ busy: true, busyLabel: '上传参考图', errorBanner: null });
          const uploaded = await uploadReferenceImage(dataUrl);
          set((state) => ({
            ...(state.productionId === targetProductionId
              ? { artifactUrls: { ...state.artifactUrls, [uploaded.artifactId]: uploaded.url } }
              : {}),
            busy: false,
            busyLabel: '',
          }));
          if (get().productionId !== targetProductionId) return null;
          showToast('参考图已上传至项目资产库', 'success');
          return { artifactId: uploaded.artifactId, url: uploaded.url };
        } catch (error) {
          fail(error);
          return null;
        }
      }
      const artifactId = ulid();
      set((state) => ({ artifactUrls: { ...state.artifactUrls, [artifactId]: dataUrl } }));
      showToast('本地演示模式：参考图已暂存', 'info');
      return { artifactId, url: dataUrl };
    },

    addCharacter: async (name, description) => {
      const { productionId, connection } = get();
      if (!productionId) {
        showToast('请先创建作品并完成拆镜', 'error');
        return null;
      }
      const trimmedName = name.trim();
      if (!trimmedName) {
        showToast('请输入角色名称', 'error');
        return null;
      }
      if (connection === 'online') {
        set({ busy: true, busyLabel: '新建角色', errorBanner: null });
        try {
          const { character } = await createCharacter(productionId, { name: trimmedName, description: description.trim() });
          set((state) => ({
            ...(state.productionId === productionId ? { characters: [...state.characters, character] } : {}),
            busy: false,
            busyLabel: '',
          }));
          if (get().productionId !== productionId) return null;
          showToast(`已新建角色「${character.name}」`, 'success');
          return character;
        } catch (error) {
          fail(error);
          return null;
        }
      }
      const created: CharacterItem = {
        id: ulid(), productionId, name: trimmedName, description: description.trim(), variants: [],
      };
      set((state) => ({ characters: [...state.characters, created] }));
      showToast(`已新建角色「${created.name}」`, 'success');
      return created;
    },

    addCharacterVariant: async (characterId, name, description, referenceArtifactIds) => {
      const trimmedName = name.trim();
      if (!trimmedName) {
        showToast('请输入装扮/变体名称', 'error');
        return false;
      }
      const targetProductionId = get().productionId;
      if (get().connection === 'online') {
        set({ busy: true, busyLabel: '新建角色变体', errorBanner: null });
        try {
          const { variant } = await createCharacterVariant(characterId, {
            name: trimmedName, description: description.trim(), referenceArtifactIds,
          });
          set((state) => ({
            ...(state.productionId === targetProductionId
              ? {
                  characters: state.characters.map((c) =>
                    c.id === characterId ? { ...c, variants: [...c.variants, variant] } : c),
                }
              : {}),
            busy: false,
            busyLabel: '',
          }));
          if (get().productionId !== targetProductionId) return false;
          showToast(`已添加装扮「${variant.name}」`, 'success');
          return true;
        } catch (error) {
          fail(error);
          return false;
        }
      }
      const variant = {
        id: ulid(), characterId, name: trimmedName, description: description.trim(), referenceArtifactIds,
      };
      set((state) => ({
        characters: state.characters.map((c) =>
          c.id === characterId ? { ...c, variants: [...c.variants, variant] } : c),
      }));
      showToast(`已添加装扮「${variant.name}」`, 'success');
      return true;
    },

    setRole: (role) => set({ role }),

    removeCharacter: async (characterId, force = false) => {
      const targetProductionId = get().productionId;
      if (get().connection === 'online') {
        set({ busy: true, busyLabel: force ? '强制解除并删除角色' : '删除角色', errorBanner: null });
        try {
          const result = await deleteCharacter(characterId, force);
          const sameProduction = get().productionId === targetProductionId;
          set((state) => ({
            ...(state.productionId === targetProductionId
              ? {
                  characters: state.characters.filter((c) => c.id !== characterId),
                  ...(force ? clearedEstimate : {}),
                }
              : {}),
          }));
          if (sameProduction && force && result.detachedShotIds?.length) {
            await get().refreshProduction();
            if (get().productionId === targetProductionId) {
              showToast(`已解除 ${result.detachedShotIds.length} 个镜头的角色绑定并删除角色`, 'info');
            }
          } else if (sameProduction) {
            showToast('已删除角色', 'info');
          }
          set({ busy: false, busyLabel: '' });
          return 'deleted';
        } catch (error) {
          if (!force && error instanceof ApiError && error.status === 409 && error.code === 'asset_in_use') {
            set({ busy: false, busyLabel: '' });
            return 'in_use';
          }
          fail(error);
          return 'failed';
        }
      }
      set((state) => ({
        characters: state.characters.filter((c) => c.id !== characterId),
        ...(force ? clearedEstimate : {}),
      }));
      showToast('已删除角色', 'info');
      return 'deleted';
    },

    addLook: async (name, description, palette, lighting) => {
      const { productionId, connection } = get();
      if (!productionId) {
        showToast('请先创建作品并完成拆镜', 'error');
        return null;
      }
      const trimmedName = name.trim();
      if (!trimmedName) {
        showToast('请输入风格名称', 'error');
        return null;
      }
      if (connection === 'online') {
        set({ busy: true, busyLabel: '新建全剧风格', errorBanner: null });
        try {
          const { look } = await createLook(productionId, {
            name: trimmedName, description: description.trim(), palette: palette.trim(), lighting: lighting.trim(),
          });
          set((state) => ({
            ...(state.productionId === productionId ? { looks: [...state.looks, look] } : {}),
            busy: false,
            busyLabel: '',
          }));
          if (get().productionId !== productionId) return null;
          showToast(`已保存风格「${look.name}」`, 'success');
          return look;
        } catch (error) {
          fail(error);
          return null;
        }
      }
      const created: LookItem = {
        id: ulid(), productionId, name: trimmedName, description: description.trim(),
        palette: palette.trim(), lighting: lighting.trim(),
      };
      set((state) => ({ looks: [...state.looks, created] }));
      showToast(`已保存风格「${created.name}」`, 'success');
      return created;
    },

    editShot: async (shotId, patch) => {
      const { connection, activeRun, shots, nodes, engines } = get();
      if (!canEditWorkspace() || isRunInFlight(activeRun)) return false;
      set({ busy: true, busyLabel: '保存镜头', errorBanner: null });
      if (connection === 'online') {
        try {
          const res = await updateShot(shotId, patch);
          const updatedById = new Map(res.nodes.map((n) => [n.id, n]));
          set((state) => ({
            shots: state.shots.map((s) => (s.id === res.shot.id ? res.shot : s)),
            nodes: state.nodes.map((n) => updatedById.get(n.id) ?? n),
            ...clearedEstimate,
            busy: false,
            busyLabel: '',
          }));
          showToast('镜头已保存，受影响画布节点已标记过期', 'success');
          return true;
        } catch (error) {
          fail(error);
          return false;
        }
      }
      const existing = shots.find((s) => s.id === shotId);
      if (!existing) {
        set({ busy: false, busyLabel: '' });
        return false;
      }
      const nextShot: Shot = { ...existing, ...patch };
      const keyframeEngine = engines.find((e) => e.mediaKind === 'image');
      const motionEngine = engines.find((e) => e.mediaKind === 'video');
      const nextNodes = projectShotToNodes(nextShot, nodes, {
        ...(keyframeEngine ? { keyframe: { engineId: keyframeEngine.engineId } } : {}),
        ...(motionEngine ? { motion: { engineId: motionEngine.engineId } } : {}),
      });
      set((state) => ({
        shots: state.shots.map((s) => (s.id === shotId ? nextShot : s)),
        nodes: nextNodes,
        ...clearedEstimate,
        busy: false,
        busyLabel: '',
      }));
      showToast('镜头已保存（本地演示模式）', 'success');
      return true;
    },

    applyCastToShot: async (shotId, input) => {
      const { connection, activeRun, shots, characters, looks } = get();
      if (!canEditWorkspace() || isRunInFlight(activeRun)) return false;
      set({ busy: true, busyLabel: '应用角色与预设', errorBanner: null });
      if (connection === 'online') {
        try {
          const res = await bindShotCast(shotId, input);
          const updatedById = new Map(res.nodes.map((n) => [n.id, n]));
          set((state) => ({
            casts: { ...state.casts, [shotId]: input },
            nodes: state.nodes.map((n) => updatedById.get(n.id) ?? n),
            ...clearedEstimate,
            busy: false,
            busyLabel: '',
          }));
          if (res.warning) {
            showToast(res.warning, 'info');
          } else if (res.engineSwitchedTo) {
            showToast(`已绑定角色并自动切换多图参考引擎：${res.engineSwitchedTo}`, 'success');
          } else {
            showToast(`已应用角色与预设（注入 ${res.referenceArtifactIds.length} 张参考图）`, 'success');
          }
          return true;
        } catch (error) {
          fail(error);
          return false;
        }
      }
      const targetShot = shots.find((s) => s.id === shotId);
      if (!targetShot) {
        set({ busy: false, busyLabel: '' });
        return false;
      }
      const cast: CastSubject[] = [];
      const refIds: string[] = [];
      for (const character of characters) {
        for (const variant of character.variants) {
          if (input.variantIds.includes(variant.id)) {
            cast.push({
              characterName: character.name,
              characterDescription: character.description,
              variantName: variant.name,
              variantDescription: variant.description,
            });
            refIds.push(...variant.referenceArtifactIds);
          }
        }
      }
      const selectedLook = looks.find((l) => l.id === input.lookId) ?? null;
      const imagePrompt = composeShotPrompt({
        shot: targetShot, cast, look: selectedLook, presetId: input.presetId ?? null, mediaKind: 'image',
      });
      const videoPrompt = composeShotPrompt({
        shot: targetShot, cast, look: selectedLook, presetId: input.presetId ?? null, mediaKind: 'video', isDraftVideo: true,
      });
      const uniqueRefs = [...new Set(refIds)].slice(0, 8);
      set((state) => ({
        nodes: state.nodes.map((n) => {
          if (n.sourceShotId !== shotId || (n.slotRole !== 'keyframe' && n.slotRole !== 'motion')) return n;
          if (n.state.pinned) return { ...n, state: { ...n.state, dirty: true } };
          return {
            ...n,
            params: {
              ...n.params,
              prompt: n.slotRole === 'keyframe' ? imagePrompt : videoPrompt,
              ...(n.slotRole === 'keyframe' ? { referenceArtifactIds: uniqueRefs } : {}),
            },
            state: { ...n.state, rev: n.state.rev + 1, dirty: true, status: 'draft' },
          };
        }),
        ...clearedEstimate,
        busy: false,
        busyLabel: '',
      }));
      showToast(`已应用角色与预设（参考图 ${uniqueRefs.length} 张）`, 'success');
      return true;
    },

    clearError: () => set({ errorBanner: null }),
    showToast,
  };
});

useStudioStore.subscribe(state => {
  if (state.connection === 'online' && state.productionId) sessionStorage.setItem('studio-production', state.productionId);
});
