import type { RunProgressEvent } from '@ai-drama-studio/contracts';
import { isTaskComplete } from '@ai-drama-studio/worker';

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

export function shouldAcceptSseTaskEvent(previous: RunProgressEvent | undefined, next: RunProgressEvent): boolean {
  if (!previous) return true;
  const prevStatus: string = previous.status;
  const nextStatus: string = next.status;
  if (isTaskComplete(prevStatus)) return false;
  if (isTaskComplete(nextStatus)) return true;
  if (nextStatus === prevStatus) return next.timestamp > previous.timestamp;
  const prevRank = TASK_STATUS_RANK[prevStatus] ?? 0;
  const nextRank = TASK_STATUS_RANK[nextStatus] ?? 0;
  if (nextRank > prevRank) return true;
  // 仅允许 retrying 带着更新时间戳回到 submitted / running。
  if (prevStatus === 'retrying' && (nextStatus === 'submitted' || nextStatus === 'running')) {
    return next.timestamp > previous.timestamp;
  }
  return false;
}
