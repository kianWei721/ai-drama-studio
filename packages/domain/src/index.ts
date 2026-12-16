import { ALLOWED_KIND_INTENT } from '@ai-drama-studio/contracts';
export { computeShotBudget, normalizeShotDurations } from './shot-durations.ts';
export { composeShotPrompt, DIRECTOR_PRESETS } from './prompt-engine.ts';
export type { CastSubject, DirectorPresetSpec, PromptComposeInput } from './prompt-engine.ts';
export * from './intake-analysis.ts';
export * from './canvas-commands.ts';
export * from './agent.ts';
export * from './production-metrics.ts';
export * from './vendor-scheduling.ts';
export type { ShotBudget } from '@ai-drama-studio/contracts';
import type {
  Binding, CanonicalParams, Currency, EngineCapability, EngineRef,
  NodeIntent, NodeKind, NodeState, Shot, ShotSlotRole,
} from '@ai-drama-studio/contracts';

export type KindIntentValidation =
  | { valid: true }
  | { valid: false; reason: 'kind_intent_mismatch' | 'engine_required' | 'engine_forbidden' };

export function validateKindIntent(kind: NodeKind, intent: NodeIntent, engineRef?: EngineRef | null): KindIntentValidation {
  if (!Object.hasOwn(ALLOWED_KIND_INTENT, kind) || !ALLOWED_KIND_INTENT[kind].includes(intent)) {
    return { valid: false, reason: 'kind_intent_mismatch' };
  }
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
  nodeState: Pick<NodeState, 'rev' | 'consumed'>,
  upstreamRevs: Readonly<Record<string, number | null>>,
): boolean {
  const { consumed } = nodeState;
  if (!consumed || nodeState.rev !== consumed.rev) return true;
  if (Object.keys(upstreamRevs).length !== Object.keys(consumed.upstreamRevs).length) return true;
  return Object.entries(upstreamRevs).some(([id, rev]) =>
    rev === null || !Object.hasOwn(consumed.upstreamRevs, id) || consumed.upstreamRevs[id] !== rev,
  );
}

export function shouldRecompute(
  nodeState: Pick<NodeState, 'rev' | 'pinned' | 'consumed'>,
  upstreamRevs: Readonly<Record<string, number | null>>,
): boolean {
  return !nodeState.pinned && computeDirty(nodeState, upstreamRevs);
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
  posX?: number | null;
  posY?: number | null;
  groupId?: string | null;
  state: NodeState;
};

type ShotSlot = Pick<CanvasNode, 'kind' | 'intent' | 'title' | 'text' | 'engineRef'> & {
  slotRole: ShotSlotRole;
  durationSeconds?: number;
};

type ShotEngineRefs = Partial<Record<Exclude<ShotSlotRole, 'script'>, EngineRef>>;

function slotsFor(shot: Shot, engineRefs: ShotEngineRefs): ShotSlot[] {
  return [
    { slotRole: 'script', kind: 'script', intent: 'draft', title: '剧本', text: shot.script },
    {
      slotRole: 'keyframe', kind: 'visual', intent: 'produce', title: '关键帧',
      text: [shot.storyboard, shot.shotSize, shot.shotAngle].join('\n'),
      engineRef: engineRefs.keyframe ?? { engineId: 'logical.image.default' },
    },
    {
      slotRole: 'motion', kind: 'visual', intent: 'produce', title: '镜头',
      text: shot.storyboard, durationSeconds: shot.durationSeconds,
      engineRef: engineRefs.motion ?? { engineId: 'logical.video.default' },
    },
    {
      slotRole: 'voice', kind: 'sound', intent: 'produce', title: '对白', text: shot.dialogue,
      engineRef: engineRefs.voice ?? { engineId: 'logical.audio.default' },
    },
  ];
}

export function projectShotToNodes(
  shot: Shot,
  existingNodes: readonly CanvasNode[],
  engineRefs: ShotEngineRefs = {},
): CanvasNode[] {
  const usedIds = new Set(existingNodes.map((node) => node.id));
  const slotMap = new Map(slotsFor(shot, engineRefs).map((slot) => [slot.slotRole, slot]));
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
    const { engineRef, ...nodeWithoutEngine } = node;
    const validIdentity = validateKindIntent(node.kind, node.intent, engineRef).valid;
    if (validIdentity && node.text === slot.text && node.title === slot.title && params === node.params) return node;
    if (node.state.pinned) return { ...node, state: { ...node.state, dirty: true } };

    const current = validIdentity ? node : {
      ...nodeWithoutEngine,
      kind: slot.kind,
      intent: slot.intent,
      ...(slot.engineRef && { engineRef: slot.engineRef }),
    };
    return {
      ...current,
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
    const { durationSeconds, ...fields } = slot;
    nodes.push({
      ...fields, id, sourceShotId: shot.id,
      params: durationSeconds === undefined ? {} : { durationSeconds },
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
