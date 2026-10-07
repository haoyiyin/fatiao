/**
 * workspace/slideWatch.ts — watch a project's `slides/` set and report changes.
 *
 * Bug F5 (real machine, 2026-10-07): open-slide's dev server builds its slide
 * index at startup (`virtual:open-slide/slides` → `findSlides()` at module
 * `load()` time). A slide imported into `slides/<id>/` while the server runs is
 * never rescanned, so `/s/<id>` renders "Slide not found" until the app (and
 * therefore the dev server) is restarted. The server's own vite watcher only
 * fires on an `add` for the entry file, which chokidar misses when a whole new
 * directory + its atomic-written `index.tsx` appear together.
 *
 * This module owns the reliable half: watch `slides/` and emit ONLY when the
 * SET of slide ids changes (an entry module appeared/disappeared). Content
 * edits to an existing slide do not change the set → no event → no restart
 * storm. Rename/atomic-replace differences across platforms are irrelevant here
 * because we never trust the event payload: every digest RE-LISTS the directory.
 *
 * Pure wrt Electron (node builtins only) and fully dependency-injected, so
 * `slideWatch.selfcheck.mjs` drives it with fake timers and a fake fs without
 * touching a real process or the real filesystem.
 */

import { watch as nodeWatch, readdirSync, type Dirent, type FSWatcher } from 'node:fs'
import { join } from 'node:path'

/** open-slide entry files (findSlides globs every directory's index.{tsx,jsx,ts,js}). */
export const SLIDE_ENTRY_RE = /^index\.(tsx|jsx|ts|js)$/
export const DEFAULT_SLIDE_WATCH_DEBOUNCE_MS = 150
export const DEFAULT_SLIDE_WATCH_POLL_MS = 1000

export type SlideSetChange = { added: string[]; removed: string[] }

/** Minimal fs-watch surface so the watcher stays injectable/testable. */
export type WatchHandle = { close(): void; onError?: (cb: (err: unknown) => void) => void }
export type WatchFn = (
  dir: string,
  listener: (eventType: string, filename: string | null) => void,
) => WatchHandle

export type SlideWatchDeps = {
  watch: WatchFn
  /** Current slide ids for a project root (dirs under `slides/` with an entry module). */
  listSlideIds: (root: string) => string[]
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  debounceMs?: number
  /**
   * Fallback poll interval used when `watch` is unavailable — inotify watchers can be exhausted
   * system-wide (`ENOSPC: System limit for number of file watchers reached`), which is exactly the
   * state that makes open-slide's own chokidar watcher miss new slides. Polling only re-lists (a
   * cheap readdir) and still emits solely on a SET change.
   */
  pollMs?: number
}

/** Default fs listing: `<root>/slides/*` directories holding an entry module. */
export function listSlideIdsFromFs(root: string): string[] {
  const slidesDir = join(root, 'slides')
  let entries: Dirent[]
  try {
    entries = readdirSync(slidesDir, { withFileTypes: true })
  } catch {
    return []
  }
  const ids: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    let hasEntry = false
    try {
      hasEntry = readdirSync(join(slidesDir, entry.name)).some((f) => SLIDE_ENTRY_RE.test(f))
    } catch {
      hasEntry = false
    }
    if (hasEntry) ids.push(entry.name)
  }
  return ids.sort()
}

export function defaultSlideWatchDeps(over: Partial<SlideWatchDeps> = {}): SlideWatchDeps {
  const base: SlideWatchDeps = {
    watch: (dir, listener) => {
      // NON-recursive on purpose: we only care about direct children of `slides/`
      // (create/rename/delete a slide folder). Recursive `fs.watch` on Linux can return a handle
      // that silently never fires; the always-on poll backstop below covers file-level races
      // inside a freshly created folder. `rename`/atomic-replace differences don't matter because
      // every digest re-lists the directory instead of trusting the event payload.
      let watcher: FSWatcher
      try {
        watcher = nodeWatch(dir, { persistent: false }, (event, filename) =>
          listener(String(event), filename ? String(filename) : null),
        )
      } catch {
        throw new Error('fs.watch unavailable')
      }
      watcher.on('error', () => {
        // A watch error (dir removed, inotify overflow) must never crash main.
      })
      return {
        close: () => {
          try {
            watcher.close()
          } catch {
            // already closed
          }
        },
        onError: (cb) => watcher.on('error', cb),
      }
    },
    listSlideIds: listSlideIdsFromFs,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as never),
    ...over,
  }
  return base
}

/**
 * Coalesces fs events into at most one digest per debounce window, and emits
 * only when the slide-id SET changed. Idempotent: repeated events with an
 * unchanged set produce zero callbacks.
 */
export class SlideIndexWatcher {
  private readonly root: string
  private readonly deps: SlideWatchDeps
  private readonly debounceMs: number
  private readonly pollMs: number
  private seen: Set<string>
  private handle: WatchHandle | null = null
  private timer: unknown = null
  private pollTimer: unknown = null
  private closed = false
  private readonly listeners = new Set<(change: SlideSetChange) => void>()
  /** Test seam: how many times we re-listed the directory. */
  digestCount = 0

  constructor(root: string, deps: SlideWatchDeps) {
    this.root = root
    this.deps = deps
    this.debounceMs = deps.debounceMs ?? DEFAULT_SLIDE_WATCH_DEBOUNCE_MS
    this.pollMs = deps.pollMs ?? DEFAULT_SLIDE_WATCH_POLL_MS
    this.seen = new Set(deps.listSlideIds(root))
  }

  onChange(cb: (change: SlideSetChange) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  start(): void {
    if (this.handle || this.pollTimer !== null || this.closed) return
    try {
      const handle = this.deps.watch(join(this.root, 'slides'), () => this.schedule())
      handle.onError?.(() => {
        // Async watch death (inotify overflow): polling is already running as the backstop.
      })
      this.handle = handle
    } catch {
      // fs.watch unavailable (ENOSPC / unsupported): polling alone is enough.
    }
    // Always run the poll backstop: on some platforms `fs.watch` returns a live handle that never
    // fires, and an exhausted inotify budget makes it throw. Polling re-lists (cheap readdir) and
    // still only emits on a slide-SET change, so it cannot cause a restart storm.
    this.startPolling()
  }

  close(): void {
    this.closed = true
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer)
      this.timer = null
    }
    if (this.pollTimer !== null) {
      this.deps.clearTimer(this.pollTimer)
      this.pollTimer = null
    }
    this.handle?.close()
    this.handle = null
    this.listeners.clear()
  }

  private startPolling(): void {
    if (this.closed || this.pollTimer !== null) return
    const tick = (): void => {
      this.pollTimer = this.deps.setTimer(() => {
        this.digest()
        if (!this.closed) tick()
      }, this.pollMs)
    }
    tick()
  }

  private schedule(): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = this.deps.setTimer(() => {
      this.timer = null
      this.digest()
    }, this.debounceMs)
  }

  private digest(): void {
    this.digestCount += 1
    const next = new Set(this.deps.listSlideIds(this.root))
    const added = [...next].filter((id) => !this.seen.has(id)).sort()
    const removed = [...this.seen].filter((id) => !next.has(id)).sort()
    if (added.length === 0 && removed.length === 0) return
    this.seen = next
    const change: SlideSetChange = { added, removed }
    for (const cb of this.listeners) cb(change)
  }
}
