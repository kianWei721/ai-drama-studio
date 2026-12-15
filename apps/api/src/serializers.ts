import { bindingSchema, canvasGroupSchema } from '@ai-drama-studio/contracts';
import type { Shot } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';
import type { StageRepository, episode, shot } from '@ai-drama-studio/db';

type Graph = NonNullable<Awaited<ReturnType<StageRepository['getCanvas']>>>;

export function wireNode(row: Graph['nodes'][number]): CanvasNode {
  const { id, kind, intent, title, text, params, sourceShotId, slotRole, engineRef, posX, posY, groupId, state } = row;
  const { rev, dirty, pinned, consumed, status, primaryArtifactId } = state;
  return {
    id, kind, intent, title, text, params,
    ...(sourceShotId && { sourceShotId }), ...(slotRole && { slotRole }), ...(engineRef && { engineRef }),
    posX: posX ?? null,
    posY: posY ?? null,
    groupId: groupId ?? null,
    state: { rev: Number(rev), dirty, pinned, consumed, status, primaryArtifactId },
  };
}

export function wireShot(row: typeof shot.$inferSelect): Shot {
  const { id, episodeId, position, title, script, storyboard, dialogue, shotSize, shotAngle, status, primaryArtifactId } = row;
  return { id, episodeId, position, title, script, storyboard, dialogue, shotSize, shotAngle, status,
    durationSeconds: row.durationMs / 1000, primaryArtifactId };
}

export function wireEpisode({ id, productionId, title, targetDurationMs, aspectRatio }: typeof episode.$inferSelect) {
  return { id, productionId, title, targetDurationSeconds: targetDurationMs / 1000, aspectRatio };
}

export function wireGraph(graph: Graph) {
  return {
    canvasRev: Number(graph.canvas.rev),
    nodes: graph.nodes.map(wireNode),
    bindings: graph.bindings.map(({ sourceNodeId, targetNodeId, inputSlot, position }) =>
      bindingSchema.parse({ sourceNodeId, targetNodeId, inputSlot, position })),
    groups: graph.groups.map((g) => canvasGroupSchema.parse(g)),
  };
}
