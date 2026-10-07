/**
 * deckThumbRender.ts — Electron half of the slides-project card thumbnail.
 *
 * Chain (all reused, nothing re-invented):
 *   source page ──captureWorkspaceDeckHtml──▶ {html, canvas}
 *              ──measureDeck──▶ DeckModel
 *              ──renderDeck──▶ plain `section.slide` HTML
 *              ──captureDeckPngs──▶ one PNG per page   (the pdf/rasterPdf renderer)
 *              ──buildDeckThumbCompositeHtml + hidden window──▶ one stacked PNG (data: URL)
 *
 * Source preference:
 *   1. the LIVE workspace tab for this (sessionId, projectRoot) — already routed to the deck
 *      route and already carrying the editor-chrome mask,
 *   2. `<proj>/dist/index.html` when the project was built,
 *   3. the dev-server URL taken from the workspace registry state (never an assumed port),
 *   4. `openWorkspace` (exported public API) to start a missing server, then capture its URL.
 *      Import used to give up at ~23ms with no dist / no live tab / no ready URL; the chat
 *      card then painted TSX as `previewText`. We wait (still bounded by DECK_THUMB_TIMEOUT_MS)
 *      so a first import can still produce stacked covers.
 *
 * Degrade is total: any missing source, empty model, failed capture, oversized PNG or timeout
 * returns `null` and logs ONE line. The caller then keeps the file card as a skeleton — a
 * thumbnail can never fail the import, and the renderer must never paint source as the face.
 */
import { BrowserWindow } from 'electron'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { captureDeckPngs } from './pdf/rasterPdf'
import { measureDeck } from './deckMeasure'
import { renderDeck } from './renderDeck'
import {
  captureWorkspaceDeckHtml,
  waitForWorkspaceDeck,
  workspacePickFonts,
  type WorkspaceDeckSource,
} from './workspaceExport'
import { withPrivateTempDir } from './privateTemp'
import {
  DECK_THUMB_MAX_BYTES,
  DECK_THUMB_MAX_PAGES,
  buildDeckThumbCompositeHtml,
  deckThumbLayout,
  resolveDeckThumbTimeoutMs,
} from './deckThumb'

export type RenderDeckThumbOpts = {
  sessionId: string
  projectRoot: string
  /** The imported `<proj>/slides/<id>/index.tsx` (used to derive the dev-server deck route). */
  entryAbs: string
  signal?: AbortSignal
}

function logSkip(reason: string): void {
  console.warn(`[deckThumb] thumbnail skipped: ${reason}`)
}

/** Load `file://` dist or a dev-server URL in a throwaway window, then snapshot its deck HTML. */
async function captureFromPage(page: { file?: string; url?: string }): Promise<WorkspaceDeckSource | null> {
  let win: BrowserWindow | null = null
  try {
    win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 720,
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: true,
        backgroundThrottling: false,
        partition: 'fatiao-thumb:memory',
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    if (page.file) await win.loadFile(page.file)
    else if (page.url) await win.loadURL(page.url)
    else return null
    await waitForWorkspaceDeck(win.webContents, { timeoutMs: 8_000 })
    return await captureWorkspaceDeckHtml(win.webContents)
  } catch {
    return null
  } finally {
    try {
      win?.destroy()
    } catch {
      /* already gone */
    }
  }
}

/** Snapshot the deck HTML from the best available source, or null. */
async function resolveDeckSource(opts: RenderDeckThumbOpts): Promise<WorkspaceDeckSource | null> {
  // 1) live workspace tab — only when it shows THIS deck's route, otherwise it would snapshot
  //    the wrong slide. (Masked + routed by workspace/ipc.ts + locale.ts, so it is the best source.)
  const slideId = opts.entryAbs.replace(/\\/g, '/').split('/').slice(-2, -1)[0] ?? ''
  const wantSuffix = slideId ? `/s/${encodeURIComponent(slideId)}` : ''
  try {
    const ipc = (await import('../workspace/ipc')) as {
      getWorkspaceWebContents?: (sessionId: string, root: string) => unknown
    }
    const wc = ipc.getWorkspaceWebContents?.(opts.sessionId, opts.projectRoot) as
      | { executeJavaScript: (code: string) => Promise<unknown>; getURL?: () => string }
      | null
      | undefined
    const liveUrl = wc?.getURL?.() ?? ''
    if (wc && (!wantSuffix || liveUrl.includes(wantSuffix))) {
      try {
        await waitForWorkspaceDeck(wc, { timeoutMs: 5_000 })
      } catch {
        /* not mounted yet — fall through to a static source */
      }
      const src = await captureWorkspaceDeckHtml(wc)
      if (src) return src
    }
  } catch {
    /* workspace IPC not wired */
  }

  // 2) built project
  const dist = join(opts.projectRoot, 'dist', 'index.html')
  if (existsSync(dist)) {
    const src = await captureFromPage({ file: dist })
    if (src) return src
  }

  // 3) already-ready dev server — port comes from the registry state, never assumed
  const fromReady = await captureFromReadyRegistry(opts)
  if (fromReady) return fromReady

  // 4) no live tab / dist / ready URL — start the project's own workspace (public
  //    `openWorkspace` only; never C's private helpers) and capture once it is ready.
  //    Electron-only: node selfchecks must not spawn a vite child.
  if (process.versions.electron) {
    try {
      const { openWorkspace } = await import('../workspace/ipc')
      const opened = await openWorkspace(opts.sessionId, opts.entryAbs, { focus: false })
      if (opened.ok && opened.value.status === 'ready' && opened.value.url) {
        const { slideRouteUrl } = await import('../workspace/openRouting')
        const src = await captureFromPage({ url: slideRouteUrl(opened.value.url, opts.entryAbs) })
        if (src) return src
      }
    } catch {
      /* toolchain missing / spawn failed / not a project — fall through */
    }
  }

  // `openWorkspace` may have left a ready server even when the first capture missed
  // (tab not yet on the deck route). One last registry peek.
  return await captureFromReadyRegistry(opts)
}

async function captureFromReadyRegistry(opts: RenderDeckThumbOpts): Promise<WorkspaceDeckSource | null> {
  try {
    const { workspaceRegistry } = await import('../workspace/registry')
    const state = workspaceRegistry.get(opts.sessionId, opts.projectRoot)?.getState()
    if (state?.status === 'ready' && state.url) {
      const { slideRouteUrl } = await import('../workspace/openRouting')
      const src = await captureFromPage({ url: slideRouteUrl(state.url, opts.entryAbs) })
      if (src) return src
    }
  } catch {
    /* no registry / not ready */
  }
  return null
}

/** Screenshot the composite document once at its own size; resize normalizes HiDPI/offscreen output. */
async function captureCompositePng(html: string, layout: { width: number; height: number }): Promise<Buffer | null> {
  return withPrivateTempDir('fatiao-thumb-', async (dir) => {
    let win: BrowserWindow | null = null
    try {
      const tmp = join(dir, 'thumb.html')
      writeFileSync(tmp, html, 'utf-8')
      win = new BrowserWindow({
        show: false,
        width: layout.width,
        height: layout.height,
        useContentSize: true,
        transparent: true,
        backgroundColor: '#00000000',
        webPreferences: {
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: true,
          backgroundThrottling: false,
          partition: 'fatiao-thumb:memory',
        },
      })
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      await win.loadFile(tmp)
      await win.webContents
        .executeJavaScript(
          'Promise.all([].slice.call(document.images).map(function(i){return i.complete?true:new Promise(function(r){i.onload=r;i.onerror=r})})).then(function(){return true})',
          true,
        )
        .catch(() => null)
      await new Promise((r) => setTimeout(r, 80))
      const img = await win.webContents.capturePage({
        x: 0,
        y: 0,
        width: layout.width,
        height: layout.height,
      })
      return img.resize({ width: layout.width, height: layout.height }).toPNG()
    } catch {
      return null
    } finally {
      try {
        win?.destroy()
      } catch {
        /* already gone */
      }
    }
  })
}

async function renderUnbounded(opts: RenderDeckThumbOpts): Promise<string | null> {
  if (opts.signal?.aborted) return null
  const source = await resolveDeckSource(opts)
  if (!source) {
    logSkip('no render source (no live workspace / dist / dev server)')
    return null
  }
  const model = await measureDeck(source.html, source.canvas, workspacePickFonts, null)
  if (!model || model.slides.length === 0) {
    logSkip('deck measure produced no slides')
    return null
  }
  const rendered = renderDeck(model, { clampCoords: true })
  if (!rendered) {
    logSkip('renderDeck produced empty html')
    return null
  }
  const captured = await captureDeckPngs(rendered, { w: 1280, h: 720 })
  if (!captured || captured.pngs.length === 0) {
    logSkip('page capture produced no pages')
    return null
  }
  const pngs = captured.pngs.slice(0, DECK_THUMB_MAX_PAGES)
  const layout = deckThumbLayout(pngs.length)
  const html = buildDeckThumbCompositeHtml(
    pngs.map((p) => `data:image/png;base64,${p.toString('base64')}`),
    layout,
  )
  const composite = await captureCompositePng(html, layout)
  if (!composite || composite.length === 0) {
    logSkip('composite capture failed')
    return null
  }
  if (composite.length > DECK_THUMB_MAX_BYTES) {
    logSkip(`composite too large (${composite.length} bytes)`)
    return null
  }
  return `data:image/png;base64,${composite.toString('base64')}`
}

/**
 * Render the stacked-slides thumbnail for a slides-project entry as an inline `data:image/png`
 * URL, or `null` (any failure/timeout). Bounded by {@link resolveDeckThumbTimeoutMs}.
 */
export async function renderSlidesProjectThumbnail(opts: RenderDeckThumbOpts): Promise<string | null> {
  try {
    const { withExportTimeout } = await import('./export')
    return await withExportTimeout(renderUnbounded(opts), resolveDeckThumbTimeoutMs())
  } catch (err) {
    logSkip(err instanceof Error ? err.message : String(err))
    return null
  }
}
