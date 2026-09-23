/**
 * Session-state snapshots (todo-state.json / pi-subagents-state.json) are
 * written by PACKS. The pack never knows the host runId, so a pack snapshot
 * carries no `runId` at all — and a missing runId must mean "replay it", never
 * "reject": that file is the only record of the session's state, and it must
 * survive a run end + session switch (the host used to wipe it at terminals).
 *
 * A snapshot WITH a runId is either a legacy host-written file or belongs to a
 * different live run; it may only replay for the run it was written for.
 */
export function sessionStateReplayable(
  snapshot: { runId?: string } | null | undefined,
  currentRunId: string | undefined,
): boolean {
  if (!snapshot) return false
  if (!snapshot.runId) return true
  return snapshot.runId === currentRunId
}
