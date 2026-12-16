import { create } from 'zustand';
import { runStatusSchema, splitStoryRequestSchema } from '@ai-drama-studio/contracts';
import type {
  AspectRatio, AutonomousNodeKind, Binding, CanonicalParams, CanvasCommandsPreview, CanvasGroup,
  CanvasGroupColor, DirectorPresetId, EngineRef, ExportJob, ExportRequest, GraphCommand,
  MediaKind, MembershipRole, PublicEngineCapability, RegionCode, RunEstimate, RunProgressEvent, RunStatus,
  Shot, ShotSize, ShotSlotRole, ShotStatus, TaskStatus, WritableInputSlot,
} from '@ai-drama-studio/contracts';
import {
  composeShotPrompt, computeDirty, DIRECTOR_PRESETS, hasTopologyOrContentMutation,
  projectShotToNodes, simulateCanvasCommands,
} from '@ai-drama-studio/domain';
import {
  adaptHistoryEntryForDirection, buildAutonomousIndexMap, buildPasteCommands, buildShotIndexMap,
  computeGroupBounds, defaultNodePosition, popCanvasRedo, popCanvasUndo, pushCanvasHistory,
} from './canvas-editor-logic.ts';
import type { CanvasConflictState, CanvasHistoryEntry } from './canvas-editor-logic.ts';
import {
  aggregateShotStatuses, mapTaskStatusToShotStatus, reconnectDelayMs,
  shouldAcceptClientTaskEvent, shouldApplyProductionRefresh,
} from './run-progress.ts';
import type { TaskProgressMark } from './run-progress.ts';
import type { BindShotCastInput } from './api-client.ts';
import type { CanvasNode, CastSubject } from '@ai-drama-studio/domain';
import {
  ApiError, applyCanvasCommands, bindShotCast, checkHealth, createCharacter, createCharacterVariant, createExport,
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

function indexNodes(nodes: readonly CanvasNode[]): Record<string, CanvasNode> {
  const map: Record<string, CanvasNode> = {};
  for (const n of nodes) map[n.id] = n;
  return map;
}

function indexGroups(groups: readonly CanvasGroup[]): Record<string, CanvasGroup> {
  const map: Record<string, CanvasGroup> = {};
  for (const g of groups) map[g.id] = g;
  return map;
}

function engineMediaMap(engines: readonly PublicEngineCapability[]): Map<string, MediaKind> {
  return new Map(engines.map((e) => [e.engineId, e.mediaKind]));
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
  view: 'intake' | 'story' | 'canvas' | 'metrics';
  preview: 'animatic' | 'render';
  productionId: string | null;
  episodeId: string | null;
  canvasId: string | null;
  canvasRev: number;
  productionTitle: string;
  shots: Shot[];
  nodes: CanvasNode[];
  nodesById: Record<string, CanvasNode>;
  bindings: Binding[];
  groups: CanvasGroup[];
  groupsById: Record<string, CanvasGroup>;
  pendingMoves: Record<string, { posX: number; posY: number }>;
  layoutDirty: boolean;
  undoStack: CanvasHistoryEntry[];
  redoStack: CanvasHistoryEntry[];
  canvasConflict: CanvasConflictState | null;
  deletePreview: { nodeIds: string[]; preview: CanvasCommandsPreview } | null;
  clipboardNodeIds: string[];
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
  setView(view: 'intake' | 'story' | 'canvas' | 'metrics'): void;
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
  createAutonomousNode(input: {
    kind: AutonomousNodeKind;
    title: string;
    text?: string;
    sourceShotId?: string | null;
    posX: number;
    posY: number;
  }): Promise<string | null>;
  updateAutonomousNodeMeta(nodeId: string, patch: { title?: string; text?: string }): Promise<boolean>;
  connectCanvasNodes(input: {
    sourceNodeId: string;
    targetNodeId: string;
    inputSlot: WritableInputSlot;
  }): Promise<boolean>;
  disconnectCanvasBinding(binding: Binding): Promise<boolean>;
  previewDeleteNodes(nodeIds: string[]): Promise<boolean>;
  confirmDeleteNodes(): Promise<boolean>;
  cancelDeletePreview(): void;
  stageNodeMoves(moves: readonly { nodeId: string; posX: number; posY: number }[]): void;
  saveCanvasLayout(): Promise<boolean>;
  createCanvasGroup(input: {
    nodeIds: string[];
    title: string;
    color?: CanvasGroupColor;
    mode: 'shot' | 'episode';
  }): Promise<boolean>;
  moveCanvasGroup(groupId: string, dx: number, dy: number): Promise<boolean>;
  ungroupCanvasGroup(groupId: string): Promise<boolean>;
  copySelectedNodes(nodeIds: string[]): void;
  pasteClipboardNodes(mode: 'shot' | 'episode'): Promise<boolean>;
  undoCanvas(): Promise<boolean>;
  redoCanvas(): Promise<boolean>;
  resolveCanvasConflict(strategy: 'reload' | 'retry'): Promise<void>;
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
let demoDeletedNodes = new Map<string, CanvasNode>();

const clearedEstimate = { estimate: null, estimateScope: [], estimateLabel: '' };
const clearedCanvasEditor = {
  pendingMoves: {} as Record<string, { posX: number; posY: number }>,
  layoutDirty: false,
  undoStack: [] as CanvasHistoryEntry[],
  redoStack: [] as CanvasHistoryEntry[],
  canvasConflict: null as CanvasConflictState | null,
  deletePreview: null as { nodeIds: string[]; preview: CanvasCommandsPreview } | null,
  clipboardNodeIds: [] as string[],
};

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
        productionId: demoProductionId, episodeId: demoEpisodeId, canvasId: demoCanvasId, canvasRev: 1,
        productionTitle: '末班车', shots: initialDemoShots, ...initialDemoWorkspace,
        nodesById: indexNodes(initialDemoWorkspace.nodes), groups: [], groupsById: {},
        ...clearedCanvasEditor,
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
    demoDeletedNodes = new Map();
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
          nodesById: { ...state.nodesById, [updated.id]: updated },
          canvasRev: state.canvasRev + 1,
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
      const existing = state.nodesById[nodeId];
      if (!existing) return state;
      const updated = { ...existing, state: { ...existing.state, status } };
      const nodes = mergeNode(state.nodes, updated);
      return { nodes, nodesById: { ...state.nodesById, [nodeId]: updated }, shots: updateShotStatus(state.shots, nodes) };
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
        nodesById: indexNodes(nodes),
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
      const node = state.nodesById[nodeId] ?? state.nodes.find((entry) => entry.id === nodeId);
      if (!node) return state;
      const previous = state.artifacts[nodeId];
      const artifactId = event.artifactId ?? previous?.artifactId ?? node.state.primaryArtifactId;
      const blobDigest = event.blobDigest ?? (artifactId === previous?.artifactId ? previous.blobDigest : null);
      const shotStatus = mapTaskStatusToShotStatus(nextStatus, Boolean(artifactId));
      const updated = { ...node, state: { ...node.state, status: shotStatus, primaryArtifactId: artifactId } };
      const nextNodes = mergeNode(state.nodes, updated);
      return {
        nodes: nextNodes,
        nodesById: { ...state.nodesById, [nodeId]: updated },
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
    canvasRev: 1,
    productionTitle: '末班车',
    shots: initialDemoShots,
    nodes: initialDemoWorkspace.nodes,
    nodesById: indexNodes(initialDemoWorkspace.nodes),
    bindings: initialDemoWorkspace.bindings,
    groups: [],
    groupsById: {},
    ...clearedCanvasEditor,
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
          canvasRev: detail?.canvasRev ?? detail?.canvas.rev ?? 1,
          productionTitle: detail?.production.title ?? '未命名作品',
          shots: detail ? restoreShots(detail) : [],
          nodes: detail?.nodes ?? [],
          nodesById: indexNodes(detail?.nodes ?? []),
          bindings: detail?.bindings ?? [],
          groups: detail?.groups ?? [],
          groupsById: indexGroups(detail?.groups ?? []),
          ...clearedCanvasEditor,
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
            canvasRev: split.canvasRev ?? created.canvas.rev ?? 1,
            productionTitle: created.production.title || trimmedTitle,
            shots: split.shots,
            nodes: split.nodes,
            nodesById: indexNodes(split.nodes),
            bindings: split.bindings,
            groups: split.groups ?? [],
            groupsById: indexGroups(split.groups ?? []),
            ...clearedCanvasEditor,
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
        canvasRev: 1,
        productionTitle: trimmedTitle,
        shots: nextShots,
        nodes: workspace.nodes,
        nodesById: indexNodes(workspace.nodes),
        bindings: workspace.bindings,
        groups: [],
        groupsById: {},
        ...clearedCanvasEditor,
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
              canvasRev: detail.canvasRev ?? detail.canvas.rev ?? state.canvasRev,
              artifacts: detail.artifacts,
              casts: Object.fromEntries(detail.casts.map(c => [c.shotId, c])),
              shots: restoreShots(detail),
              nodes: detail.nodes,
              nodesById: indexNodes(detail.nodes),
              bindings: detail.bindings,
              groups: detail.groups ?? [],
              groupsById: indexGroups(detail.groups ?? []),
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
        if (!targetProductionId) {
          showToast('请先创建或打开作品后再上传参考图', 'error');
          return null;
        }
        try {
          set({ busy: true, busyLabel: '上传参考图', errorBanner: null });
          const uploaded = await uploadReferenceImage(targetProductionId, dataUrl);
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
          set((state) => {
            const nextNodes = state.nodes.map((n) => updatedById.get(n.id) ?? n);
            return {
              shots: state.shots.map((s) => (s.id === res.shot.id ? res.shot : s)),
              nodes: nextNodes,
              nodesById: indexNodes(nextNodes),
              canvasRev: state.canvasRev + 1,
              ...clearedEstimate,
              busy: false,
              busyLabel: '',
            };
          });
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
        nodesById: indexNodes(nextNodes),
        canvasRev: state.canvasRev + 1,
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
          set((state) => {
            const nextNodes = state.nodes.map((n) => updatedById.get(n.id) ?? n);
            return {
              casts: { ...state.casts, [shotId]: input },
              nodes: nextNodes,
              nodesById: indexNodes(nextNodes),
              canvasRev: state.canvasRev + 1,
              ...clearedEstimate,
              busy: false,
              busyLabel: '',
            };
          });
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
      set((state) => {
        const nextNodes = state.nodes.map((n) => {
          if (n.sourceShotId !== shotId || (n.slotRole !== 'keyframe' && n.slotRole !== 'motion')) return n;
          if (n.state.pinned) return { ...n, state: { ...n.state, dirty: true } };
          return {
            ...n,
            params: {
              ...n.params,
              prompt: n.slotRole === 'keyframe' ? imagePrompt : videoPrompt,
              ...(n.slotRole === 'keyframe' ? { referenceArtifactIds: uniqueRefs } : {}),
            },
            state: { ...n.state, rev: n.state.rev + 1, dirty: true, status: 'draft' as const },
          };
        });
        return {
          nodes: nextNodes,
          nodesById: indexNodes(nextNodes),
          canvasRev: state.canvasRev + 1,
          ...clearedEstimate,
          busy: false,
          busyLabel: '',
        };
      });
      showToast(`已应用角色与预设（参考图 ${uniqueRefs.length} 张）`, 'success');
      return true;
    },

    createAutonomousNode: async (input) => {
      const { canvasId, connection, role, activeRun } = get();
      if (!canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return null;
      if (isRunInFlight(activeRun)) {
        showToast('存在运行中任务，请等待完成后再新建自主节点', 'error');
        return null;
      }
      const nodeId = ulid();
      const cmd: GraphCommand = {
        type: 'create_node',
        nodeId,
        kind: input.kind,
        intent: 'import',
        title: input.title.trim() || '自主节点',
        text: input.text ?? '',
        ...(input.sourceShotId ? { sourceShotId: input.sourceShotId } : {}),
        posX: Math.round(input.posX),
        posY: Math.round(input.posY),
        groupId: null,
      };
      const ok = await commitCanvasCommands([cmd], {
        label: `新建节点「${cmd.title}」`,
        inverseCommands: [{ type: 'delete_nodes', nodeIds: [nodeId] }],
        recordHistory: true,
      });
      if (ok) set({ selectedNodeId: nodeId });
      return ok ? nodeId : null;
    },

    updateAutonomousNodeMeta: async (nodeId, patch) => {
      const { canvasId, connection, role, activeRun, nodesById } = get();
      const existing = nodesById[nodeId];
      if (!existing || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      if (isRunInFlight(activeRun)) {
        showToast('存在运行中任务，请等待完成后再修改节点内容', 'error');
        return false;
      }
      const cmd: GraphCommand = {
        type: 'update_node',
        nodeId,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.text !== undefined ? { text: patch.text } : {}),
      };
      const inverse: GraphCommand = {
        type: 'update_node',
        nodeId,
        ...(patch.title !== undefined ? { title: existing.title } : {}),
        ...(patch.text !== undefined ? { text: existing.text } : {}),
      };
      return commitCanvasCommands([cmd], {
        label: `编辑节点「${existing.title}」`,
        inverseCommands: [inverse],
        recordHistory: true,
      });
    },

    connectCanvasNodes: async (input) => {
      const { canvasId, connection, role, activeRun, bindings } = get();
      if (!canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      if (isRunInFlight(activeRun)) {
        showToast('存在运行中任务，请等待完成后再调整连线', 'error');
        return false;
      }
      const existingOnSlot = bindings.filter(
        (b) => b.targetNodeId === input.targetNodeId && b.inputSlot === input.inputSlot,
      );
      const nextPos = existingOnSlot.length
        ? Math.max(...existingOnSlot.map((b) => b.position)) + 1
        : 0;
      const binding: Binding = {
        sourceNodeId: input.sourceNodeId,
        targetNodeId: input.targetNodeId,
        inputSlot: input.inputSlot,
        position: nextPos,
      };
      return commitCanvasCommands(
        [{ type: 'create_binding', binding }],
        {
          label: `连接端口 ${input.inputSlot}`,
          inverseCommands: [{
            type: 'delete_binding',
            sourceNodeId: binding.sourceNodeId,
            targetNodeId: binding.targetNodeId,
            inputSlot: binding.inputSlot,
          }],
          recordHistory: true,
        },
      );
    },

    disconnectCanvasBinding: async (binding) => {
      const { canvasId, connection, role, activeRun } = get();
      if (!canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      if (isRunInFlight(activeRun)) {
        showToast('存在运行中任务，请等待完成后再断开连线', 'error');
        return false;
      }
      return commitCanvasCommands(
        [{
          type: 'delete_binding',
          sourceNodeId: binding.sourceNodeId,
          targetNodeId: binding.targetNodeId,
          inputSlot: binding.inputSlot,
        }],
        {
          label: `断开端口 ${binding.inputSlot}`,
          inverseCommands: [{ type: 'create_binding', binding }],
          recordHistory: true,
        },
      );
    },

    previewDeleteNodes: async (nodeIds) => {
      const { canvasId, canvasRev, connection, role, activeRun, nodes, bindings, groups, engines, shots } = get();
      const uniqueIds = [...new Set(nodeIds)];
      if (!uniqueIds.length || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      if (isRunInFlight(activeRun)) {
        showToast('存在运行中任务，请等待完成后再删除节点', 'error');
        return false;
      }
      set({ busy: true, busyLabel: '计算删除影响', errorBanner: null });
      try {
        let preview: CanvasCommandsPreview;
        if (connection === 'online') {
          const res = await applyCanvasCommands(canvasId, {
            expectedCanvasRev: canvasRev,
            dryRun: true,
            commands: [{ type: 'delete_nodes', nodeIds: uniqueIds }],
          });
          preview = res.preview;
        } else {
          const sim = simulateCanvasCommands({
            canvasId,
            nodes,
            deletedAutonomousNodes: [...demoDeletedNodes.values()],
            bindings,
            groups,
            engineMediaKindById: engineMediaMap(engines),
            validShotIds: new Set(shots.map((s) => s.id)),
          }, [{ type: 'delete_nodes', nodeIds: uniqueIds }]);
          preview = {
            createdNodeIds: sim.createdNodeIds,
            updatedNodeIds: sim.updatedNodeIds,
            deletedNodeIds: sim.deletedNodeIds,
            restoredNodeIds: sim.restoredNodeIds,
            createdBindings: sim.createdBindings,
            removedBindings: sim.removedBindings,
            movedNodeIds: sim.movedNodeIds,
            createdGroupIds: sim.createdGroupIds,
            updatedGroupIds: sim.updatedGroupIds,
            deletedGroupIds: sim.deletedGroupIds,
            affectedDownstreamNodeIds: sim.affectedDownstreamNodeIds,
            skippedPinnedNodeIds: sim.skippedPinnedNodeIds,
          };
        }
        set({ deletePreview: { nodeIds: uniqueIds, preview }, busy: false, busyLabel: '' });
        return true;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409 && error.code === 'canvas_rev_conflict') {
          const serverRev = typeof error.details?.serverRev === 'number' ? error.details.serverRev : canvasRev + 1;
          set({
            busy: false,
            busyLabel: '',
            canvasConflict: {
              serverRev,
              pendingCommands: [{ type: 'delete_nodes', nodeIds: uniqueIds }],
              label: '删除节点',
              recordHistory: false,
              isLayoutSave: false,
            },
          });
          return false;
        }
        set({ busy: false, busyLabel: '' });
        showToast(errorText(error), 'error');
        return false;
      }
    },

    confirmDeleteNodes: async () => {
      const { deletePreview, nodesById, pendingMoves } = get();
      if (!deletePreview) return false;
      const restoreItems = deletePreview.nodeIds.map((nodeId) => {
        const node = nodesById[nodeId];
        const staged = pendingMoves[nodeId];
        return {
          nodeId,
          ...(staged ? { posX: staged.posX, posY: staged.posY } : node?.posX != null && node.posY != null ? { posX: node.posX, posY: node.posY } : {}),
          groupId: node?.groupId ?? null,
        };
      });
      const inverseCmd: GraphCommand = {
        type: 'restore_nodes',
        nodes: restoreItems,
        bindings: deletePreview.preview.removedBindings,
      };
      const ok = await commitCanvasCommands(
        [{ type: 'delete_nodes', nodeIds: deletePreview.nodeIds }],
        {
          label: `删除 ${deletePreview.nodeIds.length} 个自主节点`,
          inverseCommands: [inverseCmd],
          recordHistory: true,
        },
      );
      if (ok) {
        set((state) => ({
          deletePreview: null,
          selectedNodeId: state.selectedNodeId && deletePreview.nodeIds.includes(state.selectedNodeId)
            ? null
            : state.selectedNodeId,
        }));
      }
      return ok;
    },

    cancelDeletePreview: () => set({ deletePreview: null }),

    stageNodeMoves: (moves) => {
      if (!moves.length) return;
      set((state) => {
        const nextPending = { ...state.pendingMoves };
        for (const mv of moves) {
          nextPending[mv.nodeId] = { posX: Math.round(mv.posX), posY: Math.round(mv.posY) };
        }
        return { pendingMoves: nextPending, layoutDirty: true };
      });
    },

    saveCanvasLayout: async () => {
      const { canvasId, connection, role, pendingMoves, nodesById, shots, nodes } = get();
      const entries = Object.entries(pendingMoves);
      if (!entries.length || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      const shotIndexById = buildShotIndexMap(shots);
      const autoIndexById = buildAutonomousIndexMap(nodes);
      const moves = entries.map(([nodeId, pos]) => ({ nodeId, posX: pos.posX, posY: pos.posY }));
      const inverseMoves = entries.map(([nodeId]) => {
        const orig = nodesById[nodeId];
        const fallback = orig
          ? defaultNodePosition(orig, { mode: 'episode', shotIndexById, autonomousIndexById: autoIndexById, shotCount: shots.length })
          : { x: 0, y: 0 };
        return { nodeId, posX: orig?.posX ?? fallback.x, posY: orig?.posY ?? fallback.y };
      });
      return commitCanvasCommands(
        [{ type: 'move_nodes', moves }],
        {
          label: `保存布局（${moves.length} 个节点）`,
          inverseCommands: [{ type: 'move_nodes', moves: inverseMoves }],
          recordHistory: true,
          isLayoutSave: true,
        },
      );
    },

    createCanvasGroup: async ({ nodeIds, title, color = 'sage', mode }) => {
      const { canvasId, connection, role, nodesById, pendingMoves, shots, nodes } = get();
      const uniqueIds = [...new Set(nodeIds)].filter((id) => Boolean(nodesById[id]));
      if (!uniqueIds.length || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) {
        showToast('请先选中至少一个画布节点再成组', 'error');
        return false;
      }
      const shotIndexById = buildShotIndexMap(shots);
      const autoIndexById = buildAutonomousIndexMap(nodes);
      const memberPositions = uniqueIds.map((id) => {
        const staged = pendingMoves[id];
        if (staged) return { x: staged.posX, y: staged.posY };
        const n = nodesById[id]!;
        return defaultNodePosition(n, { mode, shotIndexById, autonomousIndexById: autoIndexById, shotCount: shots.length });
      });
      const bounds = computeGroupBounds(memberPositions);
      const groupId = ulid();
      const cmd: GraphCommand = {
        type: 'create_group',
        groupId,
        title: title.trim() || '新建分组',
        color,
        ...bounds,
        nodeIds: uniqueIds,
      };
      return commitCanvasCommands([cmd], {
        label: `创建分组「${cmd.title}」`,
        inverseCommands: [{ type: 'delete_group', groupId }],
        recordHistory: true,
      });
    },

    moveCanvasGroup: async (groupId, dx, dy) => {
      const { canvasId, connection, role, groupsById } = get();
      const group = groupsById[groupId];
      if (!group || (!dx && !dy) || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      const rdx = Math.round(dx);
      const rdy = Math.round(dy);
      return commitCanvasCommands(
        [{ type: 'update_group', groupId, delta: { dx: rdx, dy: rdy } }],
        {
          label: `移动分组「${group.title}」`,
          inverseCommands: [{ type: 'update_group', groupId, delta: { dx: -rdx, dy: -rdy } }],
          recordHistory: true,
        },
      );
    },

    ungroupCanvasGroup: async (groupId) => {
      const { canvasId, connection, role, groupsById, nodes } = get();
      const group = groupsById[groupId];
      if (!group || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      const memberIds = nodes.filter((n) => n.groupId === groupId).map((n) => n.id);
      return commitCanvasCommands(
        [{ type: 'delete_group', groupId }],
        {
          label: `解组「${group.title}」`,
          inverseCommands: [{
            type: 'create_group',
            groupId: ulid(),
            title: group.title,
            color: group.color,
            posX: group.posX,
            posY: group.posY,
            width: group.width,
            height: group.height,
            nodeIds: memberIds,
          }],
          recordHistory: true,
        },
      );
    },

    copySelectedNodes: (nodeIds) => {
      const uniqueIds = [...new Set(nodeIds)];
      if (!uniqueIds.length) {
        showToast('请先选中需要复制的节点', 'info');
        return;
      }
      set({ clipboardNodeIds: uniqueIds });
      showToast(`已复制 ${uniqueIds.length} 个节点（粘贴将仅保留内部连线）`, 'info');
    },

    pasteClipboardNodes: async (mode) => {
      const { canvasId, connection, role, activeRun, clipboardNodeIds, nodes, bindings, shots, pendingMoves, engines } = get();
      if (!clipboardNodeIds.length) {
        showToast('剪贴板为空，请先复制节点', 'info');
        return false;
      }
      if (!canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      if (isRunInFlight(activeRun)) {
        showToast('存在运行中任务，请等待完成后再粘贴节点', 'error');
        return false;
      }
      const shotIndexById = buildShotIndexMap(shots);
      const autoIndexById = buildAutonomousIndexMap(nodes);
      const positionsById = new Map<string, { x: number; y: number }>();
      for (const n of nodes) {
        const staged = pendingMoves[n.id];
        positionsById.set(
          n.id,
          staged
            ? { x: staged.posX, y: staged.posY }
            : defaultNodePosition(n, { mode, shotIndexById, autonomousIndexById: autoIndexById, shotCount: shots.length }),
        );
      }
      const built = buildPasteCommands({
        selectedIds: clipboardNodeIds,
        nodes,
        bindings,
        positionsById,
        nextId: ulid,
        engineMediaKindById: engineMediaMap(engines),
      });
      if (!built.forward.length) {
        showToast('所选节点暂不支持复制粘贴', 'error');
        return false;
      }
      const ok = await commitCanvasCommands(built.forward, {
        label: `粘贴 ${built.createdNodeIds.length} 个节点`,
        inverseCommands: built.inverse,
        recordHistory: true,
      });
      if (ok && built.createdNodeIds[0]) {
        set({ selectedNodeId: built.createdNodeIds[0] });
      }
      return ok;
    },

    undoCanvas: async () => {
      const { undoStack, redoStack, connection, role, canvasId, activeRun } = get();
      if (!undoStack.length || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      const { entry, next } = popCanvasUndo({ undoStack, redoStack });
      if (!entry) return false;
      const adapted = adaptHistoryEntryForDirection(entry, 'undo', ulid);
      if (isRunInFlight(activeRun) && hasTopologyOrContentMutation(adapted.commandsToRun)) {
        showToast('存在运行中任务，暂不能撤销拓扑/内容变更', 'error');
        return false;
      }
      const ok = await commitCanvasCommands(adapted.commandsToRun, {
        label: `撤销：${entry.label}`,
        recordHistory: false,
      });
      if (ok) {
        const patchedRedo = [...next.redoStack.slice(0, -1), adapted.updatedEntry];
        set({ undoStack: next.undoStack, redoStack: patchedRedo });
      }
      return ok;
    },

    redoCanvas: async () => {
      const { undoStack, redoStack, connection, role, canvasId, activeRun } = get();
      if (!redoStack.length || !canEditWorkspace() || !canvasId || isWorkspaceReadOnly(connection, role)) return false;
      const { entry, next } = popCanvasRedo({ undoStack, redoStack });
      if (!entry) return false;
      const adapted = adaptHistoryEntryForDirection(entry, 'redo', ulid);
      if (isRunInFlight(activeRun) && hasTopologyOrContentMutation(adapted.commandsToRun)) {
        showToast('存在运行中任务，暂不能重做拓扑/内容变更', 'error');
        return false;
      }
      const ok = await commitCanvasCommands(adapted.commandsToRun, {
        label: `重做：${entry.label}`,
        recordHistory: false,
      });
      if (ok) {
        const patchedUndo = [...next.undoStack.slice(0, -1), adapted.updatedEntry];
        set({ undoStack: patchedUndo, redoStack: next.redoStack });
      }
      return ok;
    },

    resolveCanvasConflict: async (strategy) => {
      const conflict = get().canvasConflict;
      if (!conflict) return;
      if (strategy === 'reload') {
        set({ canvasConflict: null, pendingMoves: {}, layoutDirty: false, deletePreview: null });
        await get().refreshProduction({ force: true });
        showToast('已加载服务端最新画布版本', 'info');
        return;
      }
      // strategy === 'retry'：保留本地待提交命令，更新到最新 canvasRev 后重新提交
      set({ canvasConflict: null, canvasRev: conflict.serverRev });
      await commitCanvasCommands(conflict.pendingCommands, {
        label: conflict.label,
        ...(conflict.inverseCommands ? { inverseCommands: conflict.inverseCommands } : {}),
        recordHistory: conflict.recordHistory,
        isLayoutSave: conflict.isLayoutSave,
      });
    },

    clearError: () => set({ errorBanner: null }),
    showToast,
  };

  async function commitCanvasCommands(
    commands: GraphCommand[],
    options: {
      label: string;
      inverseCommands?: GraphCommand[];
      recordHistory: boolean;
      isLayoutSave?: boolean;
    },
  ): Promise<boolean> {
    const { canvasId, canvasRev, connection, nodes, bindings, groups, engines, shots } = get();
    if (!canvasId || !commands.length) return false;
    set({ busy: true, busyLabel: options.label, errorBanner: null });
    try {
      let nextRev = canvasRev + 1;
      let nextNodes: CanvasNode[];
      let nextBindings: Binding[];
      let nextGroups: CanvasGroup[];

      if (connection === 'online') {
        const res = await applyCanvasCommands(canvasId, {
          expectedCanvasRev: canvasRev,
          dryRun: false,
          commands,
        });
        nextRev = res.canvasRev;
        nextNodes = res.nodes ?? nodes;
        nextBindings = res.bindings ?? bindings;
        nextGroups = res.groups ?? groups;
      } else {
        const sim = simulateCanvasCommands({
          canvasId,
          nodes,
          deletedAutonomousNodes: [...demoDeletedNodes.values()],
          bindings,
          groups,
          engineMediaKindById: engineMediaMap(engines),
          validShotIds: new Set(shots.map((s) => s.id)),
        }, commands);
        for (const delId of sim.deletedNodeIds) {
          const orig = get().nodesById[delId];
          if (orig) demoDeletedNodes.set(delId, orig);
        }
        for (const resId of sim.restoredNodeIds) {
          demoDeletedNodes.delete(resId);
        }
        nextNodes = [...sim.nextNodes.values()].map((n) => {
          const bump = sim.revBumpNodeIds.has(n.id) && !n.state.pinned;
          const dirty = sim.contentDirtyNodeIds.has(n.id) || sim.affectedDownstreamNodeIds.includes(n.id);
          if (!bump && !dirty) return n;
          return {
            ...n,
            state: {
              ...n.state,
              ...(bump ? { rev: n.state.rev + 1 } : {}),
              dirty: true,
            },
          };
        });
        nextBindings = sim.nextBindings;
        nextGroups = [...sim.nextGroups.values()];
      }

      set((state) => {
        const nextHistory = options.recordHistory && options.inverseCommands?.length
          ? pushCanvasHistory(
            { undoStack: state.undoStack, redoStack: state.redoStack },
            { id: ulid(), label: options.label, forward: commands, inverse: options.inverseCommands },
          )
          : { undoStack: state.undoStack, redoStack: state.redoStack };
        return {
          canvasRev: nextRev,
          nodes: nextNodes,
          nodesById: indexNodes(nextNodes),
          bindings: nextBindings,
          groups: nextGroups,
          groupsById: indexGroups(nextGroups),
          shots: updateShotStatus(state.shots, nextNodes),
          undoStack: nextHistory.undoStack,
          redoStack: nextHistory.redoStack,
          canvasConflict: null,
          ...(options.isLayoutSave ? { pendingMoves: {}, layoutDirty: false } : {}),
          ...clearedEstimate,
          busy: false,
          busyLabel: '',
        };
      });
      showToast(options.label, 'success');
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'canvas_rev_conflict') {
        const serverRev = typeof error.details?.serverRev === 'number' ? error.details.serverRev : canvasRev + 1;
        set({
          busy: false,
          busyLabel: '',
          canvasConflict: {
            serverRev,
            pendingCommands: commands,
            label: options.label,
            ...(options.inverseCommands ? { inverseCommands: options.inverseCommands } : {}),
            recordHistory: options.recordHistory,
            isLayoutSave: Boolean(options.isLayoutSave),
          },
        });
        showToast(`画布版本冲突（最新 v${serverRev}），已保留本地修改`, 'error');
        return false;
      }
      set({ busy: false, busyLabel: '' });
      showToast(errorText(error), 'error');
      return false;
    }
  }
});

useStudioStore.subscribe(state => {
  if (state.connection === 'online' && state.productionId) sessionStorage.setItem('studio-production', state.productionId);
});
