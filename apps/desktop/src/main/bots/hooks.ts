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

/**
 * Data root for the hooks that need one (the group index, #253). Injected at
 * registration (`registerBotsIpc`), because the app sets the data root at boot
 * and `FATIAO_DATA_ROOT` is NOT exported by the desktop process. Falls back to
 * the env var so a plain-node harness (selfchecks, e2e) works unchanged.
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
  if (botId !== DEFAULT_BOT_ID) owned.add(mainChatId(botId))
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
export async function deleteBotSessions(botId: string, dataRoot?: string): Promise<string[]> {
  const ids = ownedSessionIds(botId)
  for (const sessionId of ids) {
    const main = isMainChatId(sessionId)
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
  await removeBotFromGroups(botId, dataRoot)
  deletedFor.set(botId, ids)
  return ids
}

/**
 * #253 — a deleted bot must not stay a GROUP MEMBER. Its past messages stay:
 * deleting a member is not deleting the conversation.
 *
 * Runs inside the cascade's session step because group membership has no step
 * of its own in the frozen `DELETE_BOT_STEPS` order, and because the bot record
 * still exists at this point (the index row is removed last). Never throws.
 *
 * #268 — `handleBotDeletedInGroups` also pushes `groups:changed` per changed group
 * (through the sink `groupsIpc.ts` installs at boot), so a cascade delete reaches
 * the open group view the same way `groups:removeMember` does.
 */
async function removeBotFromGroups(botId: string, dataRoot?: string): Promise<void> {
  const root = dataRoot ?? dataRootFor()
  if (!root) return
  try {
    const { handleBotDeletedInGroups } = await import('./groups')
    const { updated } = handleBotDeletedInGroups(root, botId)
    if (updated.length > 0) {
      console.log('[bots] removed', botId, 'from', updated.length, 'group(s)')
    }
  } catch (error) {
    console.error('[bots] group membership cleanup failed', botId, error)
  }
}

/**
 * The cascade's `stopCronJobs` step (#250) — stop and remove every scheduled
 * task the bot owns.
 *
 * The jobs live in the automation pack's own store (`<dataRoot>/pluginJobs.json`)
 * and are driven by that pack's 15s interval, so the host cannot cancel them
 * itself: it asks the pack to drop the rows (`stopAndRemoveBotJobs`), which
 * refuses `default` (immutable bot) and leaves every other bot untouched.
 *
 * Nothing here may fail a deletion: an absent/disabled pack, an old pack without
 * the service, or a broken store are all logged and swallowed — the bot is
 * still gone, and the run/session hooks before this one already ran.
 */
export async function stopCronJobs(botId: string): Promise<void> {
  try {
    const { invokePluginService } = await import('../plugins/hostBridge')
    const result = await invokePluginService('automation', 'stopAndRemoveBotJobs', { botId })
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
