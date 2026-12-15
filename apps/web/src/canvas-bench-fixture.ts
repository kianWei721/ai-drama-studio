import type { Binding, CanvasGroup, CanvasGroupColor, NodeKind, NodeState, ShotSlotRole } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';

export type BenchRendererKind = Extract<NodeKind, 'visual' | 'prose' | 'sound' | 'frame'>;
export type BenchNodeStatus = NodeState['status'];

export interface BenchFlowNodeData extends Record<string, unknown> {
  nodeId: string;
  kind: BenchRendererKind;
  shotIndex: number;
  slotRole: ShotSlotRole;
  title: string;
  excerpt: string;
  status: BenchNodeStatus;
  rev: number;
  dirty: boolean;
  pinned: boolean;
  thumbnailUrl: string | null;
}

export interface BenchFlowItem {
  id: string;
  type: BenchRendererKind;
  position: { x: number; y: number };
  data: BenchFlowNodeData;
}

export interface BenchEdgeItem {
  id: string;
  source: string;
  target: string;
}

export interface CanvasBenchFixture {
  seed: string;
  requestedNodeCount: number;
  nodeCount: number;
  shotCount: number;
  edgeCount: number;
  mediaNodeCount: number;
  groupCount: number;
  kindCounts: Record<BenchRendererKind, number>;
  nodes: BenchFlowItem[];
  edges: BenchEdgeItem[];
  groups: CanvasGroup[];
  domainNodes: CanvasNode[];
  bindings: Binding[];
}

const PALETTE = [
  ['#2b4c7e', '#8ecae6'],
  ['#5f3b6e', '#cdb4db'],
  ['#2d6a4f', '#95d5b2'],
  ['#9b2226', '#ee9b00'],
  ['#3d405b', '#e07a5f'],
  ['#1d3557', '#a8dadc'],
] as const;

const SLOT_LAYOUT: readonly {
  slotRole: ShotSlotRole;
  kind: BenchRendererKind;
  dx: number;
  dy: number;
  titleSuffix: string;
}[] = [
  { slotRole: 'script', kind: 'prose', dx: 0, dy: 0, titleSuffix: '分镜文案' },
  { slotRole: 'keyframe', kind: 'visual', dx: 250, dy: 0, titleSuffix: '关键首帧' },
  { slotRole: 'motion', kind: 'frame', dx: 500, dy: 72, titleSuffix: '动态精渲' },
  { slotRole: 'voice', kind: 'sound', dx: 250, dy: 168, titleSuffix: '对白人声' },
];

const INITIAL_STATUSES: readonly BenchNodeStatus[] = ['ready', 'ready', 'draft', 'rendering'];

export function buildThumbDataUri(shotIndex: number, variant: 'keyframe' | 'motion'): string {
  const pair = PALETTE[shotIndex % PALETTE.length]!;
  const label = `S${String(shotIndex + 1).padStart(3, '0')}-${variant === 'keyframe' ? 'KF' : 'MV'}`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90" viewBox="0 0 160 90">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0%" stop-color="${pair[0]}"/><stop offset="100%" stop-color="${pair[1]}"/>`
    + `</linearGradient></defs>`
    + `<rect width="160" height="90" fill="url(#g)"/>`
    + `<circle cx="${36 + (shotIndex * 19) % 88}" cy="${28 + (shotIndex * 11) % 36}" r="14" fill="rgba(255,255,255,0.22)"/>`
    + `<text x="10" y="78" fill="#ffffff" font-family="sans-serif" font-size="13" font-weight="700">${label}</text>`
    + `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function clampBenchNodeCount(raw: number): number {
  if (!Number.isFinite(raw)) return 300;
  const rounded = Math.round(raw);
  return Math.max(4, Math.min(2_500, rounded));
}

export function generateCanvasBenchFixture(requestedCount = 300, seed = 'f07-baseline-v1'): CanvasBenchFixture {
  const clamped = clampBenchNodeCount(requestedCount);
  const shotCount = Math.ceil(clamped / 4);
  const columns = Math.max(1, Math.min(10, Math.ceil(Math.sqrt(shotCount))));
  const blockW = 790;
  const blockH = 340;

  const nodes: BenchFlowItem[] = [];
  const edges: BenchEdgeItem[] = [];
  const groups: CanvasGroup[] = [];
  const domainNodes: CanvasNode[] = [];
  const bindings: Binding[] = [];
  const kindCounts: Record<BenchRendererKind, number> = { visual: 0, prose: 0, sound: 0, frame: 0 };
  const groupColors: readonly CanvasGroupColor[] = ['slate', 'sage', 'amber', 'rose', 'indigo'];
  let mediaNodeCount = 0;

  for (let shotIndex = 0; shotIndex < shotCount && nodes.length < clamped; shotIndex += 1) {
    const col = shotIndex % columns;
    const row = Math.floor(shotIndex / columns);
    const originX = col * blockW;
    const originY = row * blockH;
    const shotId = `bench-shot-${String(shotIndex + 1).padStart(4, '0')}`;
    const slotIds = new Map<ShotSlotRole, string>();

    for (const slot of SLOT_LAYOUT) {
      if (nodes.length >= clamped) break;
      const nodeId = `${shotId}-${slot.slotRole}`;
      slotIds.set(slot.slotRole, nodeId);
      const rev = (shotIndex % 3) + 1;
      const pinned = slot.slotRole === 'keyframe' && shotIndex % 7 === 0;
      const dirty = !pinned && slot.slotRole === 'motion' && shotIndex % 5 === 0;
      const status = INITIAL_STATUSES[(shotIndex + nodes.length) % INITIAL_STATUSES.length]!;
      const thumbnailUrl = slot.kind === 'visual'
        ? buildThumbDataUri(shotIndex, 'keyframe')
        : slot.kind === 'frame'
          ? buildThumbDataUri(shotIndex, 'motion')
          : null;
      if (thumbnailUrl) mediaNodeCount += 1;
      kindCounts[slot.kind] += 1;

      const title = `镜 ${shotIndex + 1} · ${slot.titleSuffix}`;
      const excerpt = slot.kind === 'prose'
        ? `镜头 ${shotIndex + 1} 分镜描述：雨夜街口切入中景推镜。`
        : slot.kind === 'sound'
          ? `角色对白音轨 #${shotIndex + 1}（4s）`
          : `合成基准素材 ${shotIndex + 1}（${slot.kind} · rev v${rev}）`;

      nodes.push({
        id: nodeId,
        type: slot.kind,
        position: { x: originX + slot.dx, y: originY + slot.dy },
        data: {
          nodeId,
          kind: slot.kind,
          shotIndex,
          slotRole: slot.slotRole,
          title,
          excerpt,
          status,
          rev,
          dirty,
          pinned,
          thumbnailUrl,
        },
      });

      domainNodes.push({
        id: nodeId,
        kind: slot.kind,
        intent: slot.kind === 'prose' ? 'draft' : 'produce',
        title,
        text: excerpt,
        sourceShotId: shotId,
        slotRole: slot.slotRole,
        ...(slot.kind !== 'prose' ? {
          engineRef: {
            engineId: slot.kind === 'visual'
              ? 'cn.zhipu.cogview-3-flash'
              : slot.kind === 'frame'
                ? 'cn.zhipu.cogvideox-flash'
                : 'cn.mock.voice',
          },
        } : {}),
        params: { prompt: excerpt, aspectRatio: '16:9' },
        state: {
          rev,
          pinned,
          dirty,
          consumed: { rev, upstreamRevs: {} },
          status,
          primaryArtifactId: status === 'ready' ? `bench-art-${nodeId}` : null,
        },
      });
    }

    const scriptId = slotIds.get('script');
    const keyframeId = slotIds.get('keyframe');
    const motionId = slotIds.get('motion');
    const voiceId = slotIds.get('voice');
    const pairs: readonly [string | undefined, string | undefined, 'text' | 'image' | 'audio'][] = [
      [scriptId, keyframeId, 'text'],
      [keyframeId, motionId, 'image'],
      [scriptId, voiceId, 'text'],
      [voiceId, motionId, 'audio'],
    ];
    pairs.forEach(([source, target, inputSlot], idx) => {
      if (!source || !target) return;
      bindings.push({ sourceNodeId: source, targetNodeId: target, inputSlot, position: idx });
      edges.push({ id: `${source}->${target}:${inputSlot}`, source, target });
    });
  }

  // 按每行（最多 columns 个镜头）切分确定性视觉分组，覆盖 F28 含分组 2,500 节点压测场景
  const shotsPerGroup = 5;
  const totalRows = Math.ceil(shotCount / columns);
  let groupSeq = 0;
  for (let r = 0; r < totalRows; r += 1) {
    for (let startCol = 0; startCol < columns; startCol += shotsPerGroup) {
      const firstShot = r * columns + startCol;
      if (firstShot >= shotCount) break;
      const endCol = Math.min(columns - 1, startCol + shotsPerGroup - 1);
      const lastShot = Math.min(shotCount - 1, r * columns + endCol);
      const spanCols = lastShot - firstShot + 1;
      groups.push({
        id: `bench-group-${String(groupSeq + 1).padStart(4, '0')}`,
        canvasId: 'bench-canvas',
        title: `场次组 #${groupSeq + 1}（镜 ${firstShot + 1}-${lastShot + 1}）`,
        color: groupColors[groupSeq % groupColors.length]!,
        posX: startCol * blockW - 24,
        posY: r * blockH - 36,
        width: spanCols * blockW - 32,
        height: blockH - 16,
      });
      groupSeq += 1;
    }
  }

  return {
    seed,
    requestedNodeCount: clamped,
    nodeCount: nodes.length,
    shotCount,
    edgeCount: edges.length,
    mediaNodeCount,
    groupCount: groups.length,
    kindCounts,
    nodes,
    edges,
    groups,
    domainNodes,
    bindings,
  };
}
