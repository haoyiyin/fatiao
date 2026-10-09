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
  decideThumbAfterRound,
  resolveDeckThumbRetries,
  resolveDeckThumbSourceTimeoutMs,
  resolveDeckThumbTimeoutMs,
  type ThumbRound,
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

/**
 * Per-leg trace, opt-in via `FATIAO_DECK_THUMB_DEBUG=1`. The source chain is four fallbacks with
 * several silent `catch`es; without this, a failure is indistinguishable from "no source at all"
 * (exactly how a 60s dev-server timeout was mis-read as a missing project). Off by default so the
 * product log stays quiet.
 */
function logDiag(msg: string): void {
  if (process.env.FATIAO_DECK_THUMB_DEBUG === '1') console.warn(`[deckThumb:diag] ${msg}`)
}

/**
 * Seed a thumbnail window with the same locale/theme the user sees in the tab,
 * using the tab path's own apply closure (execute → reload-at-most-once →
 * re-wait). The injected script reloads when stored values changed; the deck
 * page only exists after the reload, so wait again when it did.
 */
async function seedThumbAppearance(
  wc: { executeJavaScript: (code: string) => Promise<unknown> },
): Promise<void> {
  try {
    const { getWorkspaceEditorAppearance } = (await import('../workspace/ipc')) as {
      getWorkspaceEditorAppearance: () => { locale: string; theme: string }
    }
    const { buildWorkspaceLocaleScript } = await import('../workspace/locale')
    const { locale, theme } = getWorkspaceEditorAppearance()
    const before = await wc.executeJavaScript('String(location.href)')
    await wc.executeJavaScript(
      buildWorkspaceLocaleScript(
        locale as 'zh-CN' | 'en',
        theme as 'light' | 'dark',
      ),
    )
    const after = await wc
      .executeJavaScript('String(location.href)')
      .catch(() => before)
    // A reload keeps location.href: re-wait for the deck to mount.
    if (after === before) {
      try {
        await waitForWorkspaceDeck(
          wc as Parameters<typeof waitForWorkspaceDeck>[0],
          { timeoutMs: 8_000 },
        )
      } catch {
        /* deck may already be mounted — the caller re-waits anyway */
      }
    }
  } catch {
    /* appearance seed is cosmetic — never fail the capture */
  }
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
    await seedThumbAppearance(win.webContents)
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
    logDiag(`leg1 live tab: wc=${!!wc} url=${liveUrl || '(none)'} want=${wantSuffix || '(any)'}`)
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
  logDiag(`leg2 dist: ${dist} exists=${existsSync(dist)}`)
  if (existsSync(dist)) {
    const src = await captureFromPage({ file: dist })
    if (src) return src
  }

  // 3) already-ready dev server — port comes from the registry state, never assumed
  const fromReady = await captureFromReadyRegistry(opts)
  logDiag(`leg3 ready registry: ${fromReady ? 'hit' : 'miss'}`)
  if (fromReady) return fromReady

  // 4) no live tab / dist / ready URL — start the project's own workspace (public
  //    `openWorkspace` only; never C's private helpers) and capture once it is ready.
  //    Electron-only: node selfchecks must not spawn a vite child.
  if (process.versions.electron) {
    try {
      const { openWorkspace } = await import('../workspace/ipc')
      // The dev server has its OWN fixed ready-timeout (DEFAULT_START_TIMEOUT_MS, 60s) and it
      // fires BEFORE this segment's budget ever applies — measured on a slow box: a cold project
      // needs ~79s, so `openWorkspace` returned SPAWN_FAILED at 60.6s and the 120s source budget
      // never got a chance. Pass this segment's budget down so ONE number governs the wait.
      const sourceBudgetMs = resolveDeckThumbSourceTimeoutMs()
      const t4 = Date.now()
      const opened = await openWorkspace(opts.sessionId, opts.entryAbs, {
        focus: false,
        ...(sourceBudgetMs > 0 ? { startTimeoutMs: sourceBudgetMs } : {}),
      })
      logDiag(
        `leg4 openWorkspace in ${Date.now() - t4}ms → ok=${opened.ok}` +
          (opened.ok
            ? ` status=${opened.value.status} url=${opened.value.url ?? '(none)'}`
            : ` msg=${opened.message}`),
      )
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

/**
 * Marker so the render path can skip retries when the *source* was never reachable:
 * toolchain missing / no live tab / no dist / no dev server. Only the render side
 * (a source WAS acquired but measure/capture/composite failed or timed out) retries.
 */
const NO_SOURCE = Symbol('deckThumbNoSource')

/**
 * A segment: snapshot the deck HTML from the best available source. Deliberately
 * outside the render budget (`withExportTimeout` below only wraps {@link renderFromSource}):
 * waiting for a dev-server boot is not render. Optionally bounded by
 * {@link resolveDeckThumbSourceTimeoutMs} (0 = unbounded, same as `withExportTimeout`).
 *
 * Returns `failed` — NOT `no-source` — whenever the wait itself was cut short or the source
 * threw. A cold dev server that is still compiling is transient by definition and MUST be
 * retried (measured: ~79s to ready on a slow box); the old `no-source` classification made
 * the retry useless for exactly that case and read in the log as "no source at all", which
 * was false (the workspace was there, just not ready yet). `no-source` is reserved for the
 * definitive "nothing to wait for" answer below.
 */
async function resolveDeckSourceBounded(
  opts: RenderDeckThumbOpts,
): Promise<WorkspaceDeckSource | null | typeof NO_SOURCE> {
  if (opts.signal?.aborted) return null
  const { withExportTimeout } = await import('./export')
  try {
    const source = await withExportTimeout(resolveDeckSource(opts), resolveDeckThumbSourceTimeoutMs())
    if (!source) {
      logSkip('no render source (no live workspace / dist / dev server)')
      return NO_SOURCE
    }
    return source
  } catch (err) {
    // Timed out / threw while acquiring: transient, let the caller retry with backoff.
    logSkip(`source not acquired (${err instanceof Error ? err.message : String(err)})`)
    return null
  }
}

/**
 * B segment: measure → render → capture → composite from an acquired source.
 * Only this segment runs inside the render budget (`resolveDeckThumbTimeoutMs`, 20s default).
 */
async function renderFromSource(source: WorkspaceDeckSource): Promise<string | null> {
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
 * One bounded render round: acquire the source, then render it inside the render budget.
 *
 * Failure taxonomy (load-bearing — it decides retry vs give-up):
 *  - `{ status: 'no-source' }` — the SOURCE was never reachable (toolchain missing / no live tab /
 *    no dist / no dev server). Nothing to retry: waiting cannot conjure a source, and the old
 *    (pre-#107) behaviour was to downgrade at once. The caller gives up WITHOUT retrying.
 *  - `{ status: 'failed' }` — a source WAS acquired but measure/render/capture/composite failed or
 *    overran the render budget. Transient by nature (a cold dev server still compiling the deck,
 *    a busy machine), so the caller retries with backoff.
 */
/**
 * One bounded render round: acquire the source, then render it inside the render budget.
 * Returns the {@link ThumbRound} the retry policy in `deckThumb.ts` decides on:
 * `no-source` (never reachable → no retry) vs `failed` (source acquired, render failed → retry).
 */
async function renderThumbRound(opts: RenderDeckThumbOpts): Promise<ThumbRound> {
  const source = await resolveDeckSourceBounded(opts)
  // NO_SOURCE = definitive (nothing to wait for) → give up. null = the wait was cut short or
  // the acquire threw → transient, so the retry policy below gets a chance.
  if (source === NO_SOURCE) return { status: 'no-source' }
  if (!source) return { status: 'failed' }
  try {
    const { withExportTimeout } = await import('./export')
    const dataUrl = await withExportTimeout(renderFromSource(source), resolveDeckThumbTimeoutMs())
    return dataUrl ? { status: 'ok', dataUrl } : { status: 'failed' }
  } catch (err) {
    logSkip(err instanceof Error ? err.message : String(err))
    return { status: 'failed' }
  }
}

/** Abortable backoff sleep; `'aborted'` when the signal fires (or was already aborted) first. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<'slept' | 'aborted'> {
  if (signal?.aborted) return Promise.resolve('aborted')
  if (ms <= 0) return Promise.resolve('slept')
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(t)
      resolve('aborted')
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve('slept')
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Render the stacked-slides thumbnail for a slides-project entry as an inline `data:image/png`
 * URL, or `null` (any failure/timeout).
 *
 * Issue #107: the SOURCE wait (A segment — starting vite and waiting for it to answer) is NOT
 * charged against the render budget; only the render itself (B segment) is, and that one keeps
 * the 20s default. A render that fails or overruns retries with backoff up to
 * {@link resolveDeckThumbRetries} — a cold dev server is exactly the case this exists for.
 * A missing source never retries (see {@link renderThumbRound}).
 *
 * Degradation contract is unchanged: every path returns `null` rather than throwing, so a
 * thumbnail can never fail an import.
 */
export async function renderSlidesProjectThumbnail(opts: RenderDeckThumbOpts): Promise<string | null> {
  // `maxRetries` counts RETRIES, so the total number of rounds is `maxRetries + 1`.
  const maxRetries = Math.max(0, resolveDeckThumbRetries())
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (opts.signal?.aborted) return null
    const round = await renderThumbRound(opts)
    const decision = decideThumbAfterRound(round, attempt, maxRetries)
    if (decision.action === 'return') return decision.dataUrl
    if (decision.action === 'give-up') return null
    logSkip(`render attempt ${attempt + 1}/${maxRetries + 1} failed; retrying`)
    if ((await sleepAbortable(decision.delayMs, opts.signal)) === 'aborted') return null
  }
  return null
}
