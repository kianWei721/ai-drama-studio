import { ALLOWED_KIND_INTENT } from '@ai-drama-studio/contracts';
import type {
  Binding, CanonicalParams, Currency, EngineCapability, EngineRef,
  NodeIntent, NodeKind, NodeState, Shot, ShotSlotRole,
} from '@ai-drama-studio/contracts';

export type KindIntentValidation =
  | { valid: true }
  | { valid: false; reason: 'kind_intent_mismatch' | 'engine_required' | 'engine_forbidden' };

export function validateKindIntent(kind: NodeKind, intent: NodeIntent, engineRef?: EngineRef | null): KindIntentValidation {
  if (!ALLOWED_KIND_INTENT[kind].includes(intent)) return { valid: false, reason: 'kind_intent_mismatch' };
  if (intent === 'produce' && !engineRef) return { valid: false, reason: 'engine_required' };
  if (intent === 'import' && engineRef) return { valid: false, reason: 'engine_forbidden' };
  return { valid: true };
}

export function detectCycle(bindings: readonly Binding[]): boolean {
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();

  for (const { sourceNodeId, targetNodeId } of bindings) {
    const targets = outgoing.get(sourceNodeId) ?? [];
    targets.push(targetNodeId);
    outgoing.set(sourceNodeId, targets);
    if (!indegree.has(sourceNodeId)) indegree.set(sourceNodeId, 0);
    indegree.set(targetNodeId, (indegree.get(targetNodeId) ?? 0) + 1);
  }

  const available = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
  let visited = 0;
  for (let next = available.pop(); next !== undefined; next = available.pop()) {
    visited += 1;
    for (const targetId of outgoing.get(next) ?? []) {
      const remaining = (indegree.get(targetId) ?? 0) - 1;
      indegree.set(targetId, remaining);
      if (remaining === 0) available.push(targetId);
    }
  }
  return visited !== indegree.size;
}

export function computeDirty(
  nodeState: Pick<NodeState, 'rev' | 'pinned' | 'consumed'>,
  upstreamRevs: Readonly<Record<string, number | null>>,
): boolean {
  if (nodeState.pinned) return false;
  const { consumed } = nodeState;
  if (!consumed || nodeState.rev !== consumed.rev) return true;
  if (Object.keys(upstreamRevs).length !== Object.keys(consumed.upstreamRevs).length) return true;
  return Object.entries(upstreamRevs).some(([id, rev]) =>
    rev === null || !Object.hasOwn(consumed.upstreamRevs, id) || consumed.upstreamRevs[id] !== rev,
  );
}

export type CanvasNode = {
  id: string;
  kind: NodeKind;
  intent: NodeIntent;
  sourceShotId?: string;
  slotRole?: ShotSlotRole;
  title: string;
  text: string;
  params: CanonicalParams;
  engineRef?: EngineRef;
  state: NodeState;
};

type ShotSlot = Pick<CanvasNode, 'kind' | 'intent' | 'title' | 'text'> & {
  slotRole: ShotSlotRole;
  durationSeconds?: number;
};

function slotsFor(shot: Shot): ShotSlot[] {
  return [
    { slotRole: 'script', kind: 'text', intent: 'annotate', title: '剧本', text: shot.script },
    {
      slotRole: 'keyframe', kind: 'frame', intent: 'compose', title: '关键帧',
      text: [shot.storyboard, shot.shotSize, shot.shotAngle].join('\n'),
    },
    {
      slotRole: 'motion', kind: 'video', intent: 'compose', title: '镜头',
      text: shot.storyboard, durationSeconds: shot.durationSeconds,
    },
    { slotRole: 'voice', kind: 'audio', intent: 'compose', title: '对白', text: shot.dialogue },
  ];
}

export function projectShotToNodes(shot: Shot, existingNodes: readonly CanvasNode[]): CanvasNode[] {
  const usedIds = new Set(existingNodes.map((node) => node.id));
  const slotMap = new Map(slotsFor(shot).map((slot) => [slot.slotRole, slot]));
  const existingSlots = new Set<ShotSlotRole>();

  const nodes = existingNodes.map((node) => {
    if (node.sourceShotId !== shot.id || !node.slotRole) return node;
    const slot = slotMap.get(node.slotRole);
    if (!slot) return node;
    existingSlots.add(node.slotRole);

    const durationSeconds = slot.durationSeconds;
    const params = durationSeconds !== undefined && durationSeconds !== node.params.durationSeconds
      ? { ...node.params, durationSeconds }
      : node.params;
    if (node.text === slot.text && node.title === slot.title && params === node.params) return node;
    if (node.state.pinned) return { ...node, state: { ...node.state, dirty: true } };

    return {
      ...node,
      title: slot.title,
      text: slot.text,
      params,
      state: { ...node.state, rev: node.state.rev + 1, dirty: true, status: 'draft' as const },
    };
  });

  for (const [role, slot] of slotMap) {
    if (existingSlots.has(role)) continue;
    // 稳定命名方便重试，碰撞时保留已有自由节点。
    const baseId = `shot:${shot.id}:${role}`;
    let id = baseId;
    for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${baseId}:${suffix}`;
    usedIds.add(id);
    nodes.push({
      id, sourceShotId: shot.id, slotRole: role, kind: slot.kind, intent: slot.intent,
      title: slot.title, text: slot.text,
      params: slot.durationSeconds === undefined ? {} : { durationSeconds: slot.durationSeconds },
      state: { rev: 0, dirty: true, pinned: false, consumed: null, status: 'draft', primaryArtifactId: null },
    });
  }
  return nodes;
}

export function reflectNodesToShot(shot: Shot, nodes: readonly CanvasNode[]): Shot {
  const primary = nodes.find((node) => node.sourceShotId === shot.id && node.slotRole === 'motion');
  if (!primary) return shot;
  return { ...shot, primaryArtifactId: primary.state.primaryArtifactId, status: primary.state.status };
}

export function estimateShotCost(
  engineCapability: EngineCapability,
  referenceCount: number,
): { computePoints: number; costMicros: number; currency: Currency } {
  if (!Number.isSafeInteger(referenceCount) || referenceCount < 0 || referenceCount > engineCapability.maxReferenceCount) {
    throw new RangeError('参考图数量超出引擎支持范围');
  }
  const { pricing } = engineCapability;
  const surcharge = referenceCount > 1
    ? pricing.referenceSurcharge.find(({ upTo }) => referenceCount <= upTo)
    : undefined;
  if (referenceCount > 1 && !surcharge) throw new RangeError('缺少参考图计费档位');
  const computePoints = pricing.computePoints + (surcharge?.computePoints ?? 0);
  const costMicros = pricing.costMicros + (surcharge?.costMicros ?? 0);
  if (!Number.isSafeInteger(computePoints) || !Number.isSafeInteger(costMicros) || computePoints < 0 || costMicros < 0) {
    throw new RangeError('费用超出非负整数精度范围');
  }
  return { computePoints, costMicros, currency: pricing.currency };
}
