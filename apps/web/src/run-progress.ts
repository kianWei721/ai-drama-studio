import { TERMINAL_RUN_STATUSES, TERMINAL_TASK_STATUSES } from '@ai-drama-studio/contracts';
import type { RunStatus, Shot, ShotStatus, TaskStatus } from '@ai-drama-studio/contracts';
import type { CanvasNode } from '@ai-drama-studio/domain';

const TERMINAL_TASK_SET = new Set<string>(TERMINAL_TASK_STATUSES);
const TERMINAL_RUN_SET = new Set<string>(TERMINAL_RUN_STATUSES);

const TASK_STATUS_RANK: Readonly<Record<string, number>> = {
  queued: 1,
  submitted: 2,
  running: 3,
  retrying: 4,
  succeeded: 5,
  failed: 5,
  canceled: 5,
  skipped: 5,
};

export type TaskProgressMark = {
  status: TaskStatus;
  timestamp: string;
};

export function isTerminalTaskStatus(status: string): status is TaskStatus {
  return TERMINAL_TASK_SET.has(status);
}

export function shouldAcceptClientTaskEvent(
  previous: TaskProgressMark | undefined,
  next: TaskProgressMark,
): boolean {
  if (!previous) return true;
  if (isTerminalTaskStatus(previous.status)) return false;
  if (isTerminalTaskStatus(next.status)) return true;
  if (next.status === previous.status) return next.timestamp > previous.timestamp;
  const prevRank = TASK_STATUS_RANK[previous.status] ?? 0;
  const nextRank = TASK_STATUS_RANK[next.status] ?? 0;
  if (nextRank > prevRank) return true;
  if (previous.status === 'retrying' && (next.status === 'submitted' || next.status === 'running')) {
    return next.timestamp > previous.timestamp;
  }
  return false;
}

export function mapTaskStatusToShotStatus(status: TaskStatus, hasPrimaryArtifact: boolean): ShotStatus {
  if (status === 'queued') return 'queued';
  if (status === 'submitted' || status === 'running' || status === 'retrying') return 'rendering';
  if (status === 'succeeded') return 'ready';
  if (status === 'failed') return 'failed';
  return hasPrimaryArtifact ? 'ready' : 'draft';
}

export function aggregateShotStatuses(shots: readonly Shot[], nodes: readonly CanvasNode[]): Shot[] {
  return shots.map((shot) => {
    const statuses = nodes
      .filter((node) => node.sourceShotId === shot.id && node.kind === 'visual')
      .map((node) => node.state.status);
    if (statuses.length === 0) return shot;
    const aggregated = (['rendering', 'queued', 'failed', 'ready', 'draft'] as const)
      .find((candidate) => statuses.includes(candidate));
    return aggregated ? { ...shot, status: aggregated } : shot;
  });
}

export function reconnectDelayMs(attempt: number): number {
  const clamped = Math.max(0, Math.min(4, Math.trunc(attempt)));
  return Math.min(15_000, 1_000 * 2 ** clamped);
}

export type RunRef = { runId: string; status: RunStatus } | null;

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_SET.has(status);
}

export function shouldApplyProductionRefresh(input: {
  requestSeq: number;
  latestSeq: number;
  isOnline: boolean;
  sameProduction: boolean;
  force: boolean;
  snapshotUnchanged: boolean;
  capturedRun: RunRef;
  currentRun: RunRef;
  incomingRun: RunRef;
}): boolean {
  if (!input.isOnline || !input.sameProduction || input.requestSeq !== input.latestSeq) return false;
  if (!input.force && !input.snapshotUnchanged) return false;
  // 禁止滞后快照把已终态的同批次 activeRun 回退为在途态，或覆盖新启动的在途批次。
  if (input.currentRun && isTerminalRunStatus(input.currentRun.status)
    && input.incomingRun && !isTerminalRunStatus(input.incomingRun.status)
    && input.incomingRun.runId === input.currentRun.runId) {
    return false;
  }
  if (input.currentRun && !isTerminalRunStatus(input.currentRun.status)) {
    if (!input.capturedRun || input.currentRun.runId !== input.capturedRun.runId) return false;
  }
  return true;
}
