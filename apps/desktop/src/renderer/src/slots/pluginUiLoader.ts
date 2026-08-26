/**
 * Load enabled plugin ui/client.js into SlotCore.
 *
 * Plugin JS is same-world as host chrome. window.api is reachable.
 * Traps are teaching redirects, not a security boundary.
 */
import * as React from 'react'
import * as antd from 'antd'
import { evaluateClientHalf, PluginStyles, type EvaluatedHalf } from './evaluator'
import { getCurrentLocale, registerLocaleStrings, resetLocaleOverlays, t, MESSAGE_KEYS } from '../i18n/i18n.ts'
import { notePluginCrash, clearPluginCrash } from './pluginCrashRegistry'
import type { SlotCore } from './vendor/index.ts'

export const PLUGIN_UI_RELOAD_EVENT = 'fatiao:plugin-ui-reload'

export function notifyPluginUiReload(): void {
  window.dispatchEvent(new Event(PLUGIN_UI_RELOAD_EVENT))
}

type Live = {
  source: string
  dispose: () => void
  styles: PluginStyles
}

const live = new Map<string, Live>()

// Per-slug in-flight guard: overlapping reconcilePluginUi calls that try to
// mount the same slug await the already-running mount instead of double-mounting
// (mountOne is async, so without this the second reconcile sees live.has() false
// and mounts a duplicate half).
const mountInflight = new Map<string, Promise<void>>()

// Slice W1b: a pin flip (e.g. toggling a chrome nav-item gate) must drop and
// remount the client half even when clientJs source is identical. We snapshot
// a stable key per slug (the slug's chrome pin record) and drop whenever that
// key changes between reconciles. refreshChromePins() refreshes
// cachedChromePins BEFORE the mount loop, so the remounted half re-runs its
// chrome gate with fresh pins.
const lastPinsSnapshot = new Map<string, string>()

function pinKeyForSlug(slug: string): string {
  return JSON.stringify(cachedChromePins.pins[slug] ?? {})
}

// Mirror of lastPinsSnapshot for plugin config. A config change (via
// plugins:setConfig → notifyPluginsChanged → onPluginsChanged) must drop and
// remount the client half so ctx.config picks up the new values. The key sorts
// top-level keys so key-order changes in config.json don't trigger a spurious
// remount; empty/null/undefined all normalize to "{}".
const lastConfigSnapshot = new Map<string, string>()

function configKeyForSlug(cfg: unknown): string {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return '{}'
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(cfg as Record<string, unknown>).sort()) {
    sorted[k] = (cfg as Record<string, unknown>)[k]
  }
  return JSON.stringify(sorted)
}

// Slugs whose chrome pin record changed since the last snapshot. `prev` is the
// last stable key per slug; `next` is the fresh cachedChromePins.pins record.
// Pure + exported so the selfcheck can assert it. Missing vs {} both serialize
// to "{}", so a slug whose record was never pinned stays stable.
export function pinSnapshotDiff(
  prev: Map<string, string>,
  next: Record<string, Record<string, boolean>>,
): string[] {
  // Missing vs {} both normalize to "{}" so a slug whose record was never
  // pinned stays stable (no spurious drop). prev keys are already serialized.
  const drops: string[] = []
  for (const slug of Object.keys(next)) {
    const prevKey = prev.get(slug) ?? '{}'
    const nextKey = JSON.stringify(next[slug] ?? {})
    if (prevKey !== nextKey) drops.push(slug)
  }
  return drops
}

// ── fatiao namespace ──
// Injected as a closure symbol of the client half (peer of `React`) and
// mirrored on ctx, so plugins reach host events without raw window.api.
// sessionId resolution: opts.sessionId wins, else window.__fatiaoSessionId
// (host must set it on active-session change — not wired yet, so explicit
// opts.sessionId is required until then).

type FatiaoEventOpts = { sessionId?: string; excludeSubagent?: boolean }
type FatiaoHandle = { event: string; off: () => void }

type FatiaoApi = {
  pluginSubscribe?: (args: {
    sessionId: string
    events: string[]
    excludeSubagent?: boolean
  }) => Promise<unknown>
  onPluginEvent?: (cb: (payload: unknown) => void) => (() => void)
  pluginComposerGetDraft?: () => Promise<unknown>
  pluginComposerSetDraft?: (text: string) => Promise<unknown>
  pluginComposerPushAttachment?: (attachment: unknown) => Promise<unknown>
  pluginMessagePush?: (card: {
    title?: string
    body: string
    level?: 'info' | 'warn' | 'error'
  }) => Promise<unknown>
  pluginTodoList?: (params?: { includeDeleted?: boolean; status?: 'pending' | 'in_progress' | 'completed' | 'deleted' }) => Promise<unknown>
  pluginTodoAdd?: (params: {
    subject: string
    description?: string
    activeForm?: string
    blockedBy?: number[]
    owner?: string
    metadata?: Record<string, unknown>
  }) => Promise<unknown>
  pluginTodoUpdate?: (params: {
    id: number
    subject?: string
    description?: string
    activeForm?: string
    status?: 'pending' | 'in_progress' | 'completed' | 'deleted'
    owner?: string
    metadata?: Record<string, unknown>
    addBlockedBy?: number[]
    removeBlockedBy?: number[]
  }) => Promise<unknown>
  pluginTodoRemove?: (params: { id: number }) => Promise<unknown>
  pluginAskRaise?: (params: {
    title: string
    message?: string
    options: string[]
    multiSelect?: boolean
    timeoutMs?: number
  }) => Promise<unknown>
  pluginAskAnswer?: (params: { askId: string; indices: number[] }) => Promise<unknown>
  pluginAskResult?: (askId: string) => Promise<unknown>
  toolsInvoke?: (name: string, args?: unknown) => Promise<unknown>
  systemPlaySound?: (args: {
    name?: 'done' | 'error' | 'notify'
    volume?: number
  }) => Promise<unknown>
  systemNotify?: (args: { title: string; body?: string; silent?: boolean }) => Promise<unknown>
}

export type FatiaoNamespace = {
  on: (
    event: string,
    optsOrHandler: FatiaoEventOpts | ((payload: unknown) => void),
    handler?: (payload: unknown) => void,
  ) => FatiaoHandle
  off: (handle: FatiaoHandle) => void
  system: {
    beep: (o?: unknown) => Promise<unknown>
    playSound: (o: { name?: 'done' | 'error' | 'notify'; volume?: number }) => Promise<unknown>
    notify: (o: { title: string; body?: string; silent?: boolean }) => Promise<unknown>
  }
  composer: {
    getDraft: () => Promise<unknown>
    setDraft: (text: string) => Promise<unknown>
    pushAttachment: (attachment: unknown) => Promise<unknown>
  }
  message: {
    push: (card: { title?: string; body: string; level?: 'info' | 'warn' | 'error' }) => Promise<unknown>
  }
  todo: {
    list: (params?: { includeDeleted?: boolean; status?: 'pending' | 'in_progress' | 'completed' | 'deleted' }) => Promise<unknown>
    add: (params: {
      subject: string
      description?: string
      activeForm?: string
      blockedBy?: number[]
      owner?: string
      metadata?: Record<string, unknown>
    }) => Promise<unknown>
    update: (params: {
      id: number
      subject?: string
      description?: string
      activeForm?: string
      status?: 'pending' | 'in_progress' | 'completed' | 'deleted'
      owner?: string
      metadata?: Record<string, unknown>
      addBlockedBy?: number[]
      removeBlockedBy?: number[]
    }) => Promise<unknown>
    remove: (params: { id: number }) => Promise<unknown>
  }
  ask: {
    raise: (opts: {
      title: string
      message?: string
      options: string[]
      multiSelect?: boolean
      timeoutMs?: number
    }) => Promise<{ ok: boolean; askId?: string }>
    result: (askId: string) => Promise<{
      indices: number[]
      values: string[]
      multiSelect: boolean
    } | undefined>
  }
}

type FatiaoWithDispose = FatiaoNamespace & { dispose: () => void }

export function createFatiao(slug: string): FatiaoWithDispose {
  const w = window as unknown as Window & { __fatiaoSessionId?: string }
  const api = (w.api as unknown as FatiaoApi | undefined) ?? {}
  const unsubs: Array<() => void> = []
  const on = (
    event: string,
    optsOrHandler: FatiaoEventOpts | ((payload: unknown) => void),
    handler?: (payload: unknown) => void,
  ): FatiaoHandle => {
    const opts: FatiaoEventOpts = typeof optsOrHandler === 'function' ? {} : (optsOrHandler ?? {})
    const cb = typeof optsOrHandler === 'function' ? optsOrHandler : handler
    if (!event || typeof cb !== 'function') {
      console.error(`[plugin:${slug}] fatiao.on needs (event, cb) or (event, {sessionId}, cb)`)
      return { event: String(event), off: () => {} }
    }
    const sessionId = opts.sessionId ?? w.__fatiaoSessionId
    if (!sessionId) {
      console.error(
        `[plugin:${slug}] fatiao.on('${event}') missing sessionId — pass {sessionId} explicitly`,
      )
      return { event, off: () => {} }
    }
    // Listener first so events racing the subscribe IPC still arrive once the
    // bus accepts the sub. off() drops only this listener: the bus sub is
    // per-WebContents and shared with sibling plugins, so a single handle must
    // never tear it down (bus self-cleans on window destroy).
    const unsub = api.onPluginEvent?.((payload) => {
      const envelope = payload as { event?: unknown; payload?: unknown }
      if (envelope.event === event) cb(envelope.payload)
    })
    void api.pluginSubscribe?.({
      sessionId,
      events: [event],
      excludeSubagent: opts.excludeSubagent === true,
    }).catch((err) => console.error(`[plugin:${slug}] pluginSubscribe ${event}`, err))
    const off = (): void => {
      unsub?.()
    }
    unsubs.push(off)
    return { event, off }
  }
  return {
    on,
    off: (handle) => handle.off(),
    system: {
      beep: (o) => api.toolsInvoke?.('system.beep', o) ?? Promise.resolve(undefined),
      playSound: (o) => api.systemPlaySound?.(o) ?? Promise.resolve(undefined),
      notify: (o) => api.systemNotify?.(o) ?? Promise.resolve(undefined),
    },
    composer: {
      getDraft: () => api.pluginComposerGetDraft?.() ?? Promise.resolve(undefined),
      setDraft: (text: string) => api.pluginComposerSetDraft?.(text) ?? Promise.resolve(undefined),
      pushAttachment: (attachment: unknown) =>
        api.pluginComposerPushAttachment?.(attachment) ?? Promise.resolve(undefined),
    },
    message: {
      push: (card) => api.pluginMessagePush?.(card) ?? Promise.resolve(undefined),
    },
    todo: {
      list: (params) => api.pluginTodoList?.(params) ?? Promise.resolve(undefined),
      add: (params) => api.pluginTodoAdd?.(params) ?? Promise.resolve(undefined),
      update: (params) => api.pluginTodoUpdate?.(params) ?? Promise.resolve(undefined),
      remove: (params) => api.pluginTodoRemove?.(params) ?? Promise.resolve(undefined),
    },
    ask: {
      raise: (opts) =>
        (api.pluginAskRaise?.(opts) as Promise<{ ok: boolean; askId?: string }>) ??
        Promise.resolve({ ok: false }),
      result: (askId) =>
        (api.pluginAskResult?.(askId) as Promise<{
          indices: number[]
          values: string[]
          multiSelect: boolean
        }>) ?? Promise.resolve(undefined),
    },
    dispose: () => {
      for (const u of unsubs.splice(0)) u()
    },
  }
}

export function applyHalf(
  core: SlotCore,
  half: EvaluatedHalf,
  fatiao?: FatiaoWithDispose,
  slug?: string,
  config?: Record<string, unknown>,
): () => void {
  const collected: Array<() => void> = []
  if (fatiao) collected.push(fatiao.dispose)
  // Bind so `register` cannot lose its receiver through the ctx.slots hand-off.
  const register = (core.register as (o: object, c: unknown) => () => void).bind(core)
  const slots = {
    register: (options: object, component: unknown) => {
      let d: () => void
      try {
        // Inject attribution when a slug is in scope so render-time crashes
        // can be attributed to the originating plugin; never overwrite an
        // explicit registrant supplied by the plugin itself.
        const opts = slug && (options as { registrant?: unknown }).registrant === undefined
          ? { ...(options as object), registrant: slug }
          : options
        d = register(opts, component)
        collected.push(d)
      } catch (err) {
        console.error('[plugin-ui] register', err)
        d = () => {}
      }
      return d
    },
  }
  const ctx = {
    slots,
    fatiao,
    chrome: buildChrome(),
    settings: { locale: getCurrentLocale() },
    // Injected plugin config (values already masked for password-typed options
    // in the main process before IPC). Typed loosely because the renderer
    // receives it over an untyped bridge.
    config: config ?? {},
    t: (key: string, vars?: Record<string, string | number>) => t(getCurrentLocale(), key, vars),
    ...(slug
      ? {
          assets: {
            read: (relPath: string) => (window as unknown as Window).api.pluginsReadAsset({ slug, path: relPath }),
            readCache: (name: string) => (window as unknown as Window).api.pluginsReadCache({ slug, name }),
            writeCache: (name: string, bytes: Uint8Array) =>
              (window as unknown as Window).api.pluginsWriteCache({ slug, name, bytes }),
            deleteCache: (name: string) => (window as unknown as Window).api.pluginsDeleteCache({ slug, name }),
          },
          net: {
            fetch: (url: string, init?: unknown) =>
              (window as unknown as Window).api.pluginsNetFetch({ url, init }),
          },
        }
      : {}),
  }
  let extra: unknown
  try {
    extra = typeof half === 'function' ? half(ctx) : half.apply(ctx)
  } catch (err) {
    console.error('[plugin-ui] apply', err)
  }
  if (typeof extra === 'function') collected.push(extra as () => void)
  return () => {
    for (const d of collected) {
      try {
        d()
      } catch (err) {
        console.error('[plugin-ui] dispose register', err)
      }
    }
  }
}

function drop(slug: string): void {
  const row = live.get(slug)
  if (!row) return
  clearPluginCrash(slug)
  try {
    row.dispose()
  } catch (err) {
    console.error(`[plugin-ui] dispose ${slug}`, err)
  }
  try {
    row.styles.dispose()
  } catch (err) {
    console.error(`[plugin-ui] styles.dispose ${slug}`, err)
  }
  live.delete(slug)
}

async function mountOne(
  core: SlotCore,
  row: { slug: string; clientJs: string; config?: Record<string, unknown> },
): Promise<void> {
  const styles = new PluginStyles(row.slug)
  try {
    const fatiao = createFatiao(row.slug)
    const half = await evaluateClientHalf(
      row.slug,
      row.clientJs,
      { React, antd, noteError: (m) => { notePluginCrash(row.slug, m); console.error(`[plugin:${row.slug}]`, m) } },
      styles,
      fatiao,
    )
    const dispose = applyHalf(core, half, fatiao, row.slug, row.config)
    live.set(row.slug, { source: row.clientJs, dispose, styles })
    lastPinsSnapshot.set(row.slug, pinKeyForSlug(row.slug))
    lastConfigSnapshot.set(row.slug, configKeyForSlug(row.config))
    clearPluginCrash(row.slug)
  } catch (err) {
    styles.dispose()
    notePluginCrash(row.slug, err instanceof Error ? err.message : String(err))
    console.error(`[plugin-ui] skip ${row.slug}`, err)
  }
}

export async function reconcilePluginUi(core: SlotCore): Promise<void> {
  const api = (window as unknown as Window).api
  if (typeof api?.pluginsListUi !== 'function') return
  let rows: { slug: string; clientJs: string; config?: Record<string, unknown> }[] = []
  try {
    const res = (await api.pluginsListUi()) as {
      ok?: boolean
      value?: { slug: string; clientJs: string; config?: Record<string, unknown> }[]
    }
    if (!res?.ok || !Array.isArray(res.value)) {
      // Fail-open: on a transient API failure keep the live UIs mounted. Falling
      // through with rows=[] would drop every mounted half. Same shape as catch.
      console.warn('[plugin-ui] pluginsListUi failed (keeping live UIs)')
      return
    }
    rows = res.value
  } catch (err) {
    console.error('[plugin-ui] pluginsListUi failed', err)
    return
  }
  // Ensure chrome pin state is fresh before mounting user halves, so applyHalf
  // ctx.chrome reflects current pins.
  await refreshChromePins()

  const next = new Map(rows.map((r) => [r.slug, r.clientJs]))
  const nextConfig = new Map(rows.map((r) => [r.slug, r.config]))
  // A chrome pin-record change must drop + remount even when clientJs is
  // unchanged. Compute the affected slugs once here (mirrors the previous
  // inline pinKeyForSlug comparison and keeps 'pin change takes effect
  // immediately' — pinSnapshotDiff serializes missing vs {} the same way).
  const pinDrops = new Set(pinSnapshotDiff(lastPinsSnapshot, cachedChromePins.pins))
  for (const slug of [...live.keys()]) {
    const src = next.get(slug)
    // Drop on source change (existing), a chrome pin-record change (W1b), or a
    // plugin config change (so ctx.config remounts with fresh values).
    if (
      src === undefined ||
      src !== live.get(slug)?.source ||
      pinDrops.has(slug) ||
      configKeyForSlug(nextConfig.get(slug)) !== lastConfigSnapshot.get(slug)
    )
      drop(slug)
  }
  for (const row of rows) {
    if (live.has(row.slug)) continue
    // If a reconcile for this slug is already in flight, await it rather than
    // starting a duplicate mount (which would double-mount the half).
    const existing = mountInflight.get(row.slug)
    if (existing) {
      await existing
      continue
    }
    const p = mountOne(core, row).finally(() => mountInflight.delete(row.slug))
    mountInflight.set(row.slug, p)
    await p
  }
}

// Enabled plugins' locales.json entries live in the i18n overlay under the
// plugin.<slug>.* namespace, so plugin chrome labels translate the same way
// host keys do. The Set tracks which slugs were last registered so a future
// targeted reset is possible without wiping the whole overlay.
const registeredLocaleSlugs = new Set<string>()

async function applyPluginLocales(): Promise<void> {
  const api = (window as unknown as Window).api
  if (typeof api?.pluginsListLocales !== 'function') return
  try {
    const res = (await api.pluginsListLocales()) as {
      ok?: boolean
      value?: {
        slug: string
        locales?: Record<string, Record<string, string>>
        hostLocales?: Record<string, Record<string, string>>
      }[]
    }
    if (!res?.ok || !Array.isArray(res.value)) return
    resetLocaleOverlays()
    registeredLocaleSlugs.clear()
    for (const row of res.value) {
      if (!row?.slug) continue
      registeredLocaleSlugs.add(row.slug)
      // Plugin-scoped chrome labels: 'plugin.<slug>.*' namespace.
      if (row.locales) {
        for (const [locale, entries] of Object.entries(row.locales)) {
          if (!entries) continue
          const prefixed: Record<string, string> = {}
          for (const [key, val] of Object.entries(entries)) {
            prefixed[`plugin.${row.slug}.${key}`] = val
          }
          registerLocaleStrings(locale, prefixed)
        }
      }
      // Host chrome overrides: UNPREFIXED keys, whitelisted to MessageKey union.
      // Unknown keys are dropped (no-cheat boundary); only this loop and the
      // plugin.<slug>. loop above register overlays, so resetLocaleOverlays()
      // remains the single wipe point.
      if (row.hostLocales) {
        for (const [locale, entries] of Object.entries(row.hostLocales)) {
          if (!entries) continue
          const filtered: Record<string, string> = {}
          for (const [key, val] of Object.entries(entries)) {
            if (MESSAGE_KEYS.has(key)) filtered[key] = val
            else console.warn(`[plugin-ui] ${row.slug} dropped unknown host locale key: ${key}`)
          }
          if (Object.keys(filtered).length) registerLocaleStrings(locale, filtered)
        }
      }
    }
  } catch (err) {
    // fail-open: locale overlay is cosmetic, never block plugin UI.
    console.error('[plugin-ui] pluginsListLocales sync failed', err)
  }
}

let cachedChromePins: {
  defaults: Record<string, Record<string, boolean>>
  pins: Record<string, Record<string, boolean>>
} = { defaults: {}, pins: {} }

export function getCachedChromePins(): {
  defaults: Record<string, Record<string, boolean>>
  pins: Record<string, Record<string, boolean>>
} {
  return cachedChromePins
}

// User client.js halves read chrome pin state from this cached shape.
// buildChrome() reads cachedChromePins (fail-open: empty when window.api is
// absent) so the ctx is safe to expose on the PUBLIC surface.
function buildChrome(): {
  get: (slug: string, seat: string) => boolean
  pins: () => Record<string, Record<string, boolean>>
  defaults: () => Record<string, Record<string, boolean>>
} {
  const data = getCachedChromePins()
  return {
    get: (slug, seat) => {
      const p = data.pins[slug]?.[seat]
      if (typeof p === 'boolean') return p
      return data.defaults[slug]?.[seat] === true
    },
    pins: () => data.pins,
    defaults: () => data.defaults,
  }
}

// Refreshes the cached chrome pin state from host. Called before the user-half
// mount (reconcilePluginUi) so applyHalf's ctx sees fresh pins.
async function refreshChromePins(): Promise<void> {
  const api = (window as unknown as Window).api
  if (typeof api?.pluginsGetChrome !== 'function') {
    cachedChromePins = { defaults: {}, pins: {} }
    return
  }
  try {
    const chromeRes = (await api.pluginsGetChrome()) as {
      ok?: boolean
      value?: {
        defaults?: Record<string, Record<string, boolean>>
        pins?: Record<string, Record<string, boolean>>
      }
    }
    if (chromeRes?.ok && chromeRes.value) {
      cachedChromePins = {
        defaults: chromeRes.value.defaults ?? {},
        pins: chromeRes.value.pins ?? {},
      }
    }
  } catch (err) {
    console.error('[plugin-ui] chrome pins read failed', err)
    cachedChromePins = { defaults: {}, pins: {} }
  }
}

export function startPluginUiLoader(core: SlotCore): () => void {
  void reconcilePluginUi(core)
  void applyPluginLocales()
  const onReload = (): void => {
    void reconcilePluginUi(core)
    void applyPluginLocales()
  }
  window.addEventListener(PLUGIN_UI_RELOAD_EVENT, onReload)
  const api = (window as unknown as Window).api
  const unsub =
    typeof api?.onPluginsChanged === 'function' ? api.onPluginsChanged(onReload) : undefined
  return () => {
    window.removeEventListener(PLUGIN_UI_RELOAD_EVENT, onReload)
    unsub?.()
  }
}
