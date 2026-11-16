// web/backend.js — pack backend for the web family, now a thin MCP adapter.
//
// The REAL work (SSRF/DNS guard, HTTPS-only, manual redirect re-validation,
// cookie jar, retries, HTML→Markdown, three free search engines) lives in
// `./webCore.mjs` and runs inside a plugin-private stdio MCP server
// (`./mcpServer.mjs`) that this file spawns through `./mcpClient.mjs`. The host
// main process therefore never performs pack network I/O.
//
// What legitimately stays here:
//   · `register()` — the host bridge seam: one private child per host, closed on
//     plugin-disabled / quit;
//   · the public tool names `web.fetch` / `web.search` with their unchanged
//     descriptors, risk and `{ok,value} | {ok:false,message,fatiaoCode}`
//     contract (tools.json is untouched);
//   · the hidden-BrowserWindow fallback, as ONE host-only callback that answers
//     the child's narrow `internal/browser_render` request. It is not a generic
//     trampoline: the child can never re-enter a host tool handler.
//
// The pure helpers this file exported before (locale resolution,
// describeFetchFailure, causeCodeOf, classifyFetchBodyError) are re-exported
// from webCore.mjs, so every existing assertion keeps measuring the real code.
import { getSharedWebClient, closeSharedWebClient, WebMcpTransportError } from './mcpClient.mjs'
import { renderWithBrowser } from './browserRender.mjs'
import { packCopyText } from './webCore.mjs'

export {
  causeCodeOf,
  classifyFetchBodyError,
  describeFetchFailure,
  normalizePackLocale,
  packCopyText,
  requestHost,
  resolvePackLocale,
  executeFetch,
  executeSearch,
  TOOL_DEFINITIONS,
} from './webCore.mjs'

/**
 * Map an MCP `CallToolResult` onto the pack's frozen tool envelope.
 *
 * A coded failure (E_FETCH_*, E_SEARCH_*) keeps its code and message verbatim,
 * so the model-facing copy still comes from locales.json. A transport failure is
 * never dressed up as a site failure — see `transportFailureMessage`.
 */
export function toPluginResult(callResult) {
  const payload = callResult?.structuredContent
  if (payload && typeof payload === 'object') {
    if (payload.ok === true) return { ok: true, value: payload.value }
    return {
      ok: false,
      message: String(payload.message ?? 'web tool failed'),
      ...(payload.fatiaoCode ? { fatiaoCode: String(payload.fatiaoCode) } : {}),
    }
  }
  const text = Array.isArray(callResult?.content)
    ? callResult.content
        .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('\n')
        .trim()
    : ''
  return { ok: false, message: text || 'web tool returned no result', fatiaoCode: 'E_FETCH_NETWORK' }
}

/** The child could not start/serve: say so, and name the failing backend. */
export function transportFailureMessage(err, locale) {
  const detail = err instanceof Error ? err.message : String(err)
  return packCopyText('mcpUnavailable', { error: detail }, locale)
}

function isTransportError(err) {
  return err instanceof WebMcpTransportError || err?.name === 'WebMcpTransportError'
}

/**
 * One set of tool handlers bound to one shared private child. Exported so the
 * selfcheck can drive the REAL adapter path (bridge registration + subprocess)
 * without an Electron host.
 */
export function createWebTools(options = {}) {
  const client = getSharedWebClient({
    dataRoot: options.dataRoot,
    uiLocale: options.uiLocale,
    moduleRoot: options.moduleRoot,
    testAllowLoopback: options.testAllowLoopback,
    testSearchOrigins: options.testSearchOrigins,
    testExtraCaCert: options.testExtraCaCert,
    onBrowserRender: async (params) => {
      // Host-only: the child hit an anti-bot wall and asked for a real DOM.
      return renderWithBrowser(params, {
        require: options.requirePort,
        allowLoopback: options.testAllowLoopback === true,
      })
    },
  })
  const call = async (name, args, ctx) => {
    try {
      const res = await client.callTool(name, args, { signal: ctx?.signal })
      return toPluginResult(res)
    } catch (err) {
      if (client.dead) await closeSharedWebClient()
      if (isTransportError(err)) {
        return { ok: false, message: transportFailureMessage(err), fatiaoCode: 'E_FETCH_NETWORK' }
      }
      throw err
    }
  }
  return {
    fetch: (args, ctx) => call('web.fetch', args, ctx),
    search: (args, ctx) => call('web.search', args, ctx),
    close: () => closeSharedWebClient(),
  }
}

/**
 * Resolve the directory to load linkedom/turndown/readability from.
 *
 * Packaged packs ship no node_modules of their own (see file/windows packs):
 * the modules live under the HOST app root, which is only reachable through the
 * bridge's allowlisted require port. In a plain-node selfcheck there is no
 * electron module — the child then walks up from the pack to the workspace
 * node_modules, which is exactly the dev layout.
 */
async function resolveModuleRoot(bridge) {
  try {
    const { app } = await bridge.require('electron')
    const appPath = app?.getAppPath?.()
    if (typeof appPath === 'string' && appPath) return appPath
  } catch {
    /* not Electron / not packaged: child default resolution is right */
  }
  return undefined
}

export function register(bridge) {
  let tools = null
  let toolsPromise = null
  let dataRoot

  const ready = () => {
    if (!toolsPromise) {
      toolsPromise = resolveModuleRoot(bridge).then((moduleRoot) => {
        tools = createWebTools({ requirePort: bridge.require, dataRoot, moduleRoot })
        return tools
      })
    }
    return toolsPromise
  }

  // The host re-applies its data root after every (re)load; keeping it lets the
  // child resolve `<dataRoot>/ui-locale` exactly like the host does.
  bridge.registerService('setDataRoot', ({ root } = {}) => {
    if (typeof root === 'string' && root.trim()) dataRoot = root.trim()
  })

  bridge.registerTool('web.fetch', async (args, ctx) => (await ready()).fetch(args, ctx))
  bridge.registerTool('web.search', async (args, ctx) => (await ready()).search(args, ctx))

  const shutdown = async () => {
    const active = tools
    tools = null
    toolsPromise = null
    if (active) await active.close()
    else await closeSharedWebClient()
  }
  bridge.onLifecycle?.((event) => {
    if (event?.type === 'plugin-disabled' || event?.type === 'before-quit') return shutdown()
  })
  return shutdown
}
