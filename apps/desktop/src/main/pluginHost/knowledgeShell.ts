import { ipcMain } from 'electron'
import { activePackBackends } from '../plugins/hostBridge'
import { firstCapabilityOwner } from './capabilityRegistry'
import { isTrustedSenderForEvent } from '../ipcSender'

/**
 * S12: thin dispatch shell (relocated from the former knowledge/ dispatch file). The KB execution
 * layer lives in the knowledge pack backend
 * (resources/plugins/knowledge/backend.js). Each knowledge:* channel is
 * forwarded to the pack's registered IPC channel `knowledge:<op>`, which
 * returns the same Result envelope the host produced before S11 (byte-identical).
 * The host-side knowledgeWanted gate in index.ts decides whether these handlers
 * are registered at all; the pack also guards each op internally.
 * knowledge:progress is pushed by the pack directly to every renderer
 * (BrowserWindow.getAllWindows), so no host forwarding here.
 */
/**
 * Legacy directory name. The forwarder prefers the enabled pack that DECLARES the
 * capability (a replacement pack under any slug then owns these channels) and only
 * falls back to this name for a hand-made pack that declares no capability.
 */
const LEGACY_KNOWLEDGE_PACK = 'knowledge'

/** The pack these channels belong to right now (capability first, name second).
 *  Kept as a named helper so the wiring guard in the selfcheck can point at it. */
function knowledgePackSlug(dataRoot: string): string {
  return firstCapabilityOwner(dataRoot, ['knowledge', 'retrieval'], LEGACY_KNOWLEDGE_PACK)
}

const PACK_MISSING = {
  ok: false as const,
  message: '知识库后端未加载',
  fatiaoCode: 'E_PLUGIN_DISABLED',
}

export function registerKnowledgeIpc(dataRoot: string): void {
  // The pack registers its channels with the ipcMain.handle shape (event, payload),
  // reading the payload from the SECOND arg — so forward (event, payload), not
  // (payload, ctx). The pack ignores the event; the payload is what it consumes.
  const dispatch = (op: string) => {
    return async (event: unknown, payload: unknown) => {
      if (
        !isTrustedSenderForEvent(
          event as { sender?: unknown; senderFrame?: unknown } | null | undefined,
        )
      ) {
        return { ok: false, message: 'Untrusted sender', fatiaoCode: 'E_UNTRUSTED_SENDER' }
      }
      // Resolved per call: enabling or disabling a pack must take effect without
      // re-registering the host's channels.
      const slug = knowledgePackSlug(dataRoot)
      const entry = activePackBackends.get(slug)
      if (!entry) return PACK_MISSING
      const fn = entry.channels.get(`${slug}:${op}`)
      if (!fn) return PACK_MISSING
      // Channel handlers are registered with the (event, payload) shape; the
      // pack reads the payload from the SECOND arg. The hostBridge type tags
      // the second arg as ctx, so cast to the real call shape here.
      return (fn as (event: unknown, payload: unknown) => unknown)(event, payload)
    }
  }

  ipcMain.handle('knowledge:list', dispatch('list'))
  ipcMain.handle('knowledge:create', dispatch('create'))
  ipcMain.handle('knowledge:rename', dispatch('rename'))
  ipcMain.handle('knowledge:remove', dispatch('remove'))

  ipcMain.handle('knowledge:pickFiles', dispatch('pickFiles'))
  ipcMain.handle('knowledge:commitFiles', dispatch('commitFiles'))
  ipcMain.handle('knowledge:dropPicks', dispatch('dropPicks'))
  ipcMain.handle('knowledge:status', dispatch('status'))
}
