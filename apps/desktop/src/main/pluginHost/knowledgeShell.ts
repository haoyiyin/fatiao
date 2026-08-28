import { ipcMain } from 'electron'
import { activePackBackends } from '../plugins/hostBridge'

/**
 * S12: thin dispatch shell (relocated from the former knowledge/ dispatch file). The KB execution
 * layer lives in the fatiao-knowledge pack backend
 * (resources/plugins/fatiao-knowledge/backend.js). Each knowledge:* channel is
 * forwarded to the pack's registered IPC channel `fatiao-knowledge:<op>`, which
 * returns the same Result envelope the host produced before S11 (byte-identical).
 * The host-side knowledgeWanted gate in index.ts decides whether these handlers
 * are registered at all; the pack also guards each op internally.
 * knowledge:progress is pushed by the pack directly to every renderer
 * (BrowserWindow.getAllWindows), so no host forwarding here.
 */
const KNOWLEDGE_PACK = 'fatiao-knowledge'

const PACK_MISSING = {
  ok: false as const,
  message: '知识库后端未加载',
  fatiaoCode: 'E_PLUGIN_DISABLED',
}

export function registerKnowledgeIpc(): void {
  // The pack registers its channels with the ipcMain.handle shape (event, payload),
  // reading the payload from the SECOND arg — so forward (event, payload), not
  // (payload, ctx). The pack ignores the event; the payload is what it consumes.
  const dispatch = (op: string) => {
    return async (event: unknown, payload: unknown) => {
      const entry = activePackBackends.get(KNOWLEDGE_PACK)
      if (!entry) return PACK_MISSING
      const fn = entry.channels.get(`${KNOWLEDGE_PACK}:${op}`)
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
  ipcMain.handle('knowledge:removeFile', dispatch('removeFile'))
  ipcMain.handle('knowledge:pickFiles', dispatch('pickFiles'))
  ipcMain.handle('knowledge:commitFiles', dispatch('commitFiles'))
  ipcMain.handle('knowledge:dropPicks', dispatch('dropPicks'))
  ipcMain.handle('knowledge:status', dispatch('status'))
}
