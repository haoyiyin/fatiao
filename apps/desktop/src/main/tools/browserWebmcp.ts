import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { browserViewHost } from '../browser/browserViewHost'
import { getSessionEntry, sessionBotIdOf } from '../session/store'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { botIdFromMainChatId } from '../session/paths'

/**
 * Resolve the current running bot ID from the active session.
 * Falls back to 'default' when outside a session or in selfchecks.
 */
function getCurrentBotId(): string {
  try {
    const sid = getCurrentAgentSessionId()
    if (sid) {
      const mainBotId = botIdFromMainChatId(sid)
      if (mainBotId) return mainBotId
      // Child session of custom bot: look up via session store
      const entry = getSessionEntry(sid)
      const botId = sessionBotIdOf(entry)
      if (botId && botId !== 'default') return botId
    }
  } catch {
    // Outside a session or selfcheck - fall through to default
  }
  return 'default'

}

// ── Local view helpers (duplicated from browserTools.ts) ──
// Deliberately NOT imported from browserTools.ts and NOT exported, so that
// file stays at its 9 defs. We only reuse the last-focused-tab + debugger
// lifecycle pattern here.

function ensureBrowser(): { tabId: string; created: boolean } {
  const botId = getCurrentBotId()
  const existing = browserViewHost.getActiveTabIdForBot(botId)
  if (existing) {
    // Focus the bot's tab BEFORE ensuring visibility so subsequent CDP ops target THIS bot
    browserViewHost.focusTab(existing)
    browserViewHost.reveal(existing)
    return { tabId: existing, created: false }
  }
  const created = browserViewHost.createTab(undefined, { botId })
  if (!created.ok) throw new Error(created.message)
  browserViewHost.reveal(created.tabId)
  return { tabId: created.tabId, created: true }
}

async function withDebugger<T>(fn: () => Promise<T>): Promise<T> {
  return browserViewHost.withDebuggerLock(async () => {
    const dbg = browserViewHost.ensureDebugger()
    if (!dbg.ok) throw new Error(dbg.message)
    try {
      return await fn()
    } finally {
      browserViewHost.detachDebugger()
    }
  })
}

// ── Pure shape helpers (no electron / browserViewHost at runtime) ──
// Exported so a plain-node selfcheck can assert the locked JSON shape
// without booting Electron. These intentionally return the exact literals
// the tools embed inline.

export function shapeUnavailableList(): { tools: []; reason: string } {
  return { tools: [], reason: 'webmcp-unavailable' }
}

export function shapeCallMissingMessage(): string {
  return 'webmcp-unavailable: document.modelContext missing; use browser.click / browser.type / browser.read / browser.screenshot'
}

// ── browser.listSiteTools ──

const ListSiteToolsSchema = z.object({})

async function listSiteTools(_args: unknown): Promise<Observation> {
  ensureBrowser()
  const raw = await withDebugger(() =>
    browserViewHost.cdpEval(`(async () => {
      const mc = document.modelContext
      if (!mc || typeof mc.getTools !== 'function') {
        return { tools: [], reason: 'webmcp-unavailable' }
      }
      const raw = await mc.getTools()
      const list = Array.isArray(raw) ? raw : []
      return {
        tools: list.map((t) => {
          const o = { name: String(t && t.name != null ? t.name : ''), origin: location.origin }
          if (t && t.title != null) o.title = t.title
          if (t && t.description != null) o.description = t.description
          if (t && t.inputSchema !== undefined) o.inputSchema = t.inputSchema
          if (t && t.annotations !== undefined) o.annotations = t.annotations
          return o
        }),
        origin: location.origin,
        untrusted: true,
      }
    })()`)
  )
  return { ok: true, value: raw }
}

// ── browser.callSiteTool ──

const CallSiteToolSchema = z.object({
  name: z.string().min(1),
  input: z.record(z.string(), z.unknown()).optional(),
})

async function callSiteTool(args: unknown): Promise<Observation> {
  const { name, input } = args as { name: string; input?: Record<string, unknown> }
  ensureBrowser()
  const raw = (await withDebugger(() =>
    browserViewHost.cdpEval(`(async () => {
      const NAME = ${JSON.stringify(name)}
      const INPUT = ${JSON.stringify(input ?? {})}
      const mc = document.modelContext
      if (!mc || typeof mc.getTools !== 'function' || typeof mc.executeTool !== 'function') {
        return { missing: true }
      }
      const raw = await mc.getTools()
      const list = Array.isArray(raw) ? raw : []
      const tool = list.find((t) => t && t.name === NAME)
      if (!tool) return { error: 'unknown webmcp tool: ' + NAME }
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('webmcp call timed out after 30000ms')), 30000)
      )
      try {
        const result = await Promise.race([mc.executeTool(tool, JSON.stringify(INPUT)), timeout])
        return { result, origin: location.origin, untrusted: true }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    })()`)
  )) as { missing?: boolean; error?: string; result?: unknown; origin?: string; untrusted?: boolean }

  if (raw.missing) {
    return { ok: false, message: shapeCallMissingMessage() }
  }
  if (raw.error !== undefined) {
    return { ok: false, message: raw.error }
  }
  return {
    ok: true,
    value: { result: raw.result, origin: raw.origin, untrusted: true },
  }
}

export const WEBMCP_TOOLS: ToolDef[] = [
  {
    name: 'browser.listSiteTools',
    description:
      "List WebMCP tools registered on the current page's document.modelContext. Empty tools + reason webmcp-unavailable means native API off — use CDP click/type/read/screenshot.",
    schema: ListSiteToolsSchema,
    fn: listSiteTools,
  },
  {
    name: 'browser.callSiteTool',
    description:
      'Execute a page-registered WebMCP tool by name + JSON input. Page-authored; untrusted. On webmcp-unavailable, use CDP.',
    schema: CallSiteToolSchema,
    fn: callSiteTool,
  },
]
