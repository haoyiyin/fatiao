// bots/hooks.ts — the real host hooks the #248 cascade step order calls (#249).
//
// `lifecycle.ts` owns the ORDER; `bots/ipc.ts` owns the IPC surface. This module
// owns the three hooks that need the session store, the run registry and the
// search index — split out so `multiBotSession.selfcheck.mjs` can drive the
// lives cascade (deleteBot + these hooks) without importing electron.
//
// Ownership is ONE rule (`sessionBotIdOf` / `mainChatId`): a bot owns every index
// row whose `botId` is its own, plus its main chat id `main_<botId>` (which needs
// cleaning even when it was never materialized, so it has no row).

import { runRegistry } from '../agent/runRegistry'
import { deleteSessionDir, listIndexEntries, sessionBotIdOf } from '../session/store'
import { isMainChatId, mainChatId } from '../session/paths'
import { deleteSessionAssets } from '../artifact/store'
import { DEFAULT_BOT_ID } from './types'
import { stopAndRemoveHostBotJobs } from '../automation/index'
import { cancelBotConsolidation } from '../memory/consolidationScheduler'
import { closeMemoryDb } from '../memory/memoryDb'
import { deleteBotMemory, hostMemoryDirForBot } from '../memory/index'

/**
 * Data root injected at registration (`registerBotsIpc`). No hook reads it since
 * #276 removed the group index; the slot stays so `bots/ipc.ts` keeps compiling
 * and a future cascade step does not have to re-plumb it.
 * Falls back to the env var so a plain-node harness (selfchecks, e2e) works unchanged.
 */
let dataRootFor: () => string = () => process.env.FATIAO_DATA_ROOT ?? ''

export function setBotsDataRoot(getter: () => string): void {
  dataRootFor = getter
}

/** Session ids a bot owns right now. Never throws. */
export function ownedSessionIds(botId: string): string[] {
  const owned = new Set<string>()
  try {
    for (const entry of listIndexEntries()) {
      if (sessionBotIdOf(entry) === botId) owned.add(entry.sessionId)
    }
  } catch {
    /* no index yet — the main chat id below is still cleanable */
  }
  owned.add(mainChatId(botId))
  return [...owned]
}

/** Step 3 — stop everything the bot has in flight (live runs + queued goals). */
export function cancelBotRuns(botId: string): { runs: number; queued: number } {
  return runRegistry.cancelBot(botId, {
    ok: false,
    message: `bot "${botId}" is being deleted`,
    fatiaoCode: 'E_BOT_DELETING',
  })
}

/** Session ids removed by the last `deleteBotSessions`, per bot (for step 6b). */
const deletedFor = new Map<string, string[]>()

/**
 * Step 6a — delete the bot's main chat + child sessions through the SAME finality
 * path the IPC layer uses (folder, then artifact cards, then a tombstone).
 *
 * The bot's OWN main chat is the one exception: it is deleted (allowMainChat) but
 * NOT tombstoned, so recreating a bot with that id gets a working main chat again
 * (a tombstone would make every `ensureSessionDir` answer `recreated` with a
 * fresh id, and the renderer sends with `main_<botId>` — it would never adopt it).
 */
export async function deleteBotSessions(botId: string): Promise<string[]> {
  // Stop consolidation for this bot and release its SQLite WAL handles before any
  // directory removal: win32 cannot unlink an open sessions.db-wal. Best-effort
  // so a missing DB / plain-node harness never breaks the deletion cascade.
  try {
    cancelBotConsolidation(botId)
  } catch {
    /* best-effort */
  }
  try {
    closeMemoryDb(hostMemoryDirForBot(dataRootFor(), botId))
  } catch {
    /* best-effort */
  }
  if (botId === DEFAULT_BOT_ID) {
    try {
      // `default` keeps its memory in the legacy partition; purge it with the
      // explicit force flag just like any custom bot's `bots/<id>/memory`.
      deleteBotMemory(dataRootFor(), DEFAULT_BOT_ID, { force: true })
    } catch {
      /* best-effort */
    }
  }
  const ids = ownedSessionIds(botId)
  for (const sessionId of ids) {
    const main = isMainChatId(sessionId)
    try {
      const { cancelDirectSubagents } = await import('../agent/piSession')
      await cancelDirectSubagents(sessionId, 'session_delete')
    } catch {
      /* best-effort: plain-node harnesses may not load the piSession graph */
    }
    try {
      // Drop per-session OAuth/ACP resources (e.g. the isolated `agy acp`
      // subprocess) alongside the folder. Best-effort + dynamic import:
      // plain-node harnesses may not load the OAuth host graph.
      const { disposeOAuthSession } = await import('../agent/oauth/index')
      await disposeOAuthSession(sessionId)
    } catch {
      /* best-effort: session deletion never fails on OAuth teardown */
    }
    try {
      // Terminate this session's pooled sandbox worker BEFORE deleting its
      // folder. An idle worker keeps the bot's SQLite memory handles
      // (`memory/sessions.db*`) open, which makes Windows `rmSync` fail EBUSY
      // and leaves the bot half-deleted. Best-effort + dynamic import so
      // plain-node harnesses stay isolated from the worker graph.
      const { dispose } = await import('../agent/sandbox/workerHost')
      dispose(sessionId)
    } catch {
      /* best-effort: no pooled worker or worker host unavailable in harnesses */
    }
    try {
      const result = deleteSessionDir(sessionId, main ? sessionId : undefined, {
        allowMainChat: main,
        tombstone: !main,
      })
      await deleteSessionAssets(sessionId, result)
    } catch (error) {
      console.error('[bots] session delete failed', botId, sessionId, error)
    }
  }
  if (botId !== DEFAULT_BOT_ID) {
    try {
      const { browserViewHost } = await import('../browser/browserViewHost')
      await browserViewHost.purgeBotBrowserData(botId)
    } catch {
      /* best-effort: plain-node selfchecks or headless runs may not load Electron session */
    }
    try {
      const { purgeBotDesktopData } = await import('../desktopView/ipc')
      await purgeBotDesktopData(botId)
    } catch {
      /* best-effort: Docker / desktopView host may be absent */
    }
  }
  deletedFor.set(botId, ids)
  return ids
}

/**
 * The cascade's `stopCronJobs` step (#250) — stop and remove every scheduled
 * task the bot owns.
 *
 * The jobs live in the automation pack's own store (`<dataRoot>/pluginJobs.json`)
 * and are driven by that pack's 15s interval, so the host cannot cancel them
 * itself: it asks the pack to drop the rows (`stopAndRemoveHostBotJobs`), which
 * forces `default`'s own jobs out on delete and leaves every other bot untouched.
 *
 * Nothing here may fail a deletion: an absent/disabled pack, an old pack without
 * the service, or a broken store are all logged and swallowed — the bot is
 * still gone, and the run/session hooks before this one already ran.
 */
export async function stopCronJobs(botId: string): Promise<void> {
  try {
    const result = stopAndRemoveHostBotJobs(botId)
    if (result && result.removed > 0) {
      console.log('[bots] removed', result.removed, 'cron job(s) of', botId)
    }
  } catch (error) {
    console.error('[bots] cron job cleanup failed', botId, error)
  }
}

/**
 * Step 5 — stop and detach the bot's external channels (#251).
 *
 * The channel gateway is host code now (`bots/channels/manager.ts`), so this hook
 * is the cascade's only entry point into it: it stops the bot's pollers and
 * PURGES the channel credentials that were stored for it. A deleted bot must not
 * leave a working Telegram token behind.
 *
 * Loaded lazily because the manager pulls five channel adapters (and their
 * `node:http` / websocket transports) and the cascade must stay cheap; nothing
 * here may fail a deletion, so every outcome other than success is logged.
 */
export async function disconnectChannels(botId: string): Promise<void> {
  try {
    const { disconnectBotChannels } = await import('./channels/manager')
    const tornDown = await disconnectBotChannels(botId)
    if (tornDown.length > 0) {
      console.log('[bots] disconnected', botId, 'from', tornDown.join(', '))
    }
  } catch (error) {
    console.error('[bots] channel teardown failed', botId, error)
  }
}

/**
 * Step 6b — drop this bot's search rows and refresh what is left.
 *
 * The ids come from step 6a: by now the rows are gone from the index, so the
 * cascade cannot re-derive them. `removeSessionsFromIndex` deletes BY ID (a plain
 * refresh runs on a lazy source scope and would keep the orphans forever).
 */
export async function cleanupBotSearchAndArtifacts(botId: string): Promise<void> {
  const ids = deletedFor.get(botId) ?? []
  deletedFor.delete(botId)
  try {
    const { removeSessionsFromIndex, refreshSearchIndex } = await import('../search')
    removeSessionsFromIndex(ids)
    await refreshSearchIndex({})
  } catch {
    /* search is optional (sqlite payload may be absent) — never fail a delete */
  }
}
