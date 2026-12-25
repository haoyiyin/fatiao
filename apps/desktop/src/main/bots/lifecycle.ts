// bots/lifecycle.ts — ordered cascade deletion for a bot (#248).
//
// Deleting a bot is not "rm -rf a folder". Five other subsystems each hold a
// reference to it and each one either leaks afterwards or — worse — wakes up
// and recreates what we just removed:
//
//   1. in-flight runs      (agent keeps writing transcripts under the bot)
//   2. scheduled cron jobs (a job fires 30s later, resurrects the folder)
//   3. bound channels      (IM bridges hold credentials + a socket for it)
//   4. sessions            (main + child sessions, their artifacts/profiles)
//   5. search + artifact   (index rows pointing at files we are about to rm)
//   6. the directory       (bots/<id>, then the registry record)
//
// The order below is the contract: cancel runs → stop cron → disconnect
// channels → delete sessions → sweep search/artifacts → remove dir + record.
// Steps 1–5 can still fail *afterwards* (a pack service restarts, a timer
// created during the delete fires), so step 2 does two things at once:
//
//   * `assertBotAcceptingRuns(botId)` gates every NEW submission, and
//   * the bot is flagged `deleting` in an in-memory set for the WHOLE cascade,
//     until the directory and the record are both gone.
//
// The hooks themselves are injected (`DeleteBotDeps`). This module never
// imports the agent, the automation pack or a channel bridge: it stays a pure
// orchestration + filesystem module so `bots.selfcheck.mjs` can drive it with
// instrumented stubs and prove the step order from the outside.

import { existsSync, rmSync } from 'node:fs'
import type { DeleteBotResult } from './types'
import { botDir, listBots, removeBotRecord } from './store'
import { purgeBotCredentials } from './credentials/store'

export interface DeleteBotDeps {
  cancelRuns: (botId: string) => Promise<void> | void
  stopCronJobs: (botId: string) => Promise<void> | void
  disconnectChannels: (botId: string) => Promise<void> | void
  deleteSessions: (botId: string) => Promise<void> | void
  cleanupSearchAndArtifacts: (botId: string) => Promise<void> | void
  /** Optional seam: defaults to purging the bot's encrypted credential vault. */
  purgeCredentials?: (botId: string) => Promise<void> | void
}

/** Deterministic step names — the order below is the spec, never re-shuffle it. */
export const DELETE_BOT_STEPS = [
  'guard',
  'mark-deleting',
  'cancel-runs',
  'stop-cron-jobs',
  'disconnect-channels',
  'delete-sessions',
  'cleanup-search-artifacts',
  'purge-credentials',
  'remove-bot-dir',
  'remove-bot-record',
] as const

export type DeleteBotStep = (typeof DELETE_BOT_STEPS)[number]

/** @deprecated kept for compatibility; deleting `default` is now governed by E_BOT_LAST_ONE. */
export const E_BOT_DEFAULT_IMMUTABLE = 'E_BOT_DEFAULT_IMMUTABLE'
export const E_BOT_LAST_ONE = 'E_BOT_LAST_ONE'
export const E_BOT_ID_UNSAFE = 'E_BOT_ID_UNSAFE'
export const E_BOT_DELETING = 'E_BOT_DELETING'
export const E_BOT_STEP_FAILED = 'E_BOT_STEP_FAILED'
export const E_BOT_NOT_FOUND = 'E_BOT_NOT_FOUND'

// ── In-flight state ──────────────────────────────────────────────────────────

/** Bots whose cascade is running right now. A submission must be refused. */
const deleting = new Set<string>()
/** Last failure per bot, so the IPC layer can report why a bot never went away. */
const failures = new Map<string, string>()

export function isBotDeleting(botId: string): boolean {
  return deleting.has(botId)
}

/** Bots currently mid-cascade — diagnostics (status panes, the selfcheck). */
export function deletingBotIds(): string[] {
  return [...deleting]
}

export function botDeleteFailure(botId: string): string | undefined {
  return failures.get(botId)
}

export class BotDeletingError extends Error {
  readonly botId: string
  readonly fatiaoCode: string = E_BOT_DELETING
  constructor(botId: string) {
    super(`bot "${botId}" is being deleted; new runs are refused`)
    this.name = 'BotDeletingError'
    this.botId = botId
  }
}

/** Throws while the bot's cascade is in flight. Call from every submission path. */
export function assertBotAcceptingRuns(botId: string): void {
  if (deleting.has(botId)) throw new BotDeletingError(botId)
}

// ── Cascade ───────────────────────────────────────────────────────────────────

export type DeleteStepRecorder = (step: DeleteBotStep, botId: string) => void

/** Test/diagnostics seam: called AFTER each step completed (never before). */
let stepRecorder: DeleteStepRecorder | null = null

/** Install a step recorder (or `null` to detach). Recorders are called in order. */
export function setDeleteBotStepRecorder(rec: DeleteStepRecorder | null): void {
  stepRecorder = rec
}

/** Drop the in-memory marks. Test seam only — a live delete clears its own. */
export function resetDeleteBotState(): void {
  deleting.clear()
  failures.clear()
}

function record(step: DeleteBotStep, botId: string): void {
  try {
    stepRecorder?.(step, botId)
  } catch {
    /* a recorder must never break a deletion */
  }
}

/**
 * Delete one bot, in the fixed order of `DELETE_BOT_STEPS`.
 *
 * Any bot (including `default`) may be deleted as long as at least one other
 * live bot remains. Deleting the last remaining bot is refused with
 * `E_BOT_LAST_ONE` before any hook runs. Returns `{ ok: false }` instead of
 * throwing — the IPC layer forwards it verbatim.
 *
 * A throwing step aborts the cascade: the remaining steps would run against
 * half-deleted state, and a failed delete must stay retriable.
 */
export async function deleteBot(
  dataRoot: string,
  botId: string,
  deps: DeleteBotDeps,
): Promise<DeleteBotResult> {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    return { ok: false, botId, error: 'bots: dataRoot must be a non-empty string', fatiaoCode: E_BOT_ID_UNSAFE }
  }
  if (typeof botId !== 'string' || botId.trim() === '' || botId !== botId.trim()) {
    return { ok: false, botId, error: 'bots: botId must be a non-empty string', fatiaoCode: E_BOT_ID_UNSAFE }
  }
  if (deleting.has(botId)) {
    return { ok: false, botId, error: `bots: ${botId} is already being deleted`, fatiaoCode: E_BOT_DELETING }
  }
  const bots = listBots(dataRoot)
  // Refuse BEFORE any hook: a cascade for a bot that is not in the registry has
  // nothing to clean up, and reporting `removed: true` for it would be a lie.
  if (!bots.some((b) => b.id === botId)) {
    return { ok: false, botId, error: `bots: ${botId} does not exist`, fatiaoCode: E_BOT_NOT_FOUND }
  }
  const remaining = bots.filter((b) => b.id !== botId && !deleting.has(b.id)).length
  if (remaining < 1) {
    return { ok: false, botId, error: 'bots: cannot delete the last remaining bot', fatiaoCode: E_BOT_LAST_ONE }
  }

  const steps: string[] = []
  const done = (step: DeleteBotStep): void => {
    steps.push(step)
    record(step, botId)
  }
  failures.delete(botId)
  deleting.add(botId)

  try {
    // Step 2. The flag is up BEFORE any hook runs: a submission that lands while
    // `cancelRuns` is still awaiting must already be refused, not queued behind it.
    done('mark-deleting')

    // Step 3. Abort every in-flight run.
    await deps.cancelRuns(botId)
    done('cancel-runs')

    // Step 4. Stop and remove the scheduled cron jobs.
    await deps.stopCronJobs(botId)
    done('stop-cron-jobs')

    // Step 5. Disconnect bound channels and purge their credentials.
    await deps.disconnectChannels(botId)
    done('disconnect-channels')

    // Step 6a. Delete the bot's sessions (main + children), through finality.
    await deps.deleteSessions(botId)
    done('delete-sessions')

    // Step 6b. Sweep search rows and artifact cards.
    await deps.cleanupSearchAndArtifacts(botId)
    done('cleanup-search-artifacts')

    // Step 6b-bis. Remove the encrypted credential vault (+ temp files) before
    // the directory disappears, so no sealed secret survives a deleted bot.
    if (deps.purgeCredentials) await deps.purgeCredentials(botId)
    else purgeBotCredentials(dataRoot, botId)
    done('purge-credentials')

    // Step 6c. The directory, then the record. Never the other way round: an id
    // is only discovered from `bots.json`, so a record-less folder is an orphan
    // nothing can ever name again.
    const dir = botDir(dataRoot, botId)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    done('remove-bot-dir')

    removeBotRecord(dataRoot, botId)
    done('remove-bot-record')

    return { ok: true, botId, removed: true, steps }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    failures.set(botId, message)
    const code = (error as { fatiaoCode?: string }).fatiaoCode ?? E_BOT_STEP_FAILED
    console.error('[bots] cascade delete failed', botId, message)
    return { ok: false, botId, error: message, fatiaoCode: code, steps }
  } finally {
    deleting.delete(botId)
  }
}
