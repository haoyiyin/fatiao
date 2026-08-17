/**
 * Load enabled plugin ui/client.js into SlotCore.
 *
 * Plugin JS is same-world as host chrome. window.api is reachable.
 * Traps are teaching redirects, not a security boundary.
 */
import * as React from 'react'
import { evaluateClientHalf, PluginStyles, type EvaluatedHalf } from './evaluator'
import { FACTORY_UI } from './factory/index'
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

export function applyHalf(core: SlotCore, half: EvaluatedHalf): () => void {
  const collected: Array<() => void> = []
  // Bind so `register` cannot lose its receiver through the ctx.slots hand-off.
  const register = (core.register as (o: object, c: unknown) => () => void).bind(core)
  const slots = {
    register: (options: object, component: unknown) => {
      let d: () => void
      try {
        d = register(options, component)
        collected.push(d)
      } catch (err) {
        console.error('[plugin-ui] register', err)
        d = () => {}
      }
      return d
    },
  }
  const ctx = { slots }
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
  row: { slug: string; clientJs: string },
): Promise<void> {
  const styles = new PluginStyles(row.slug)
  try {
    const half = await evaluateClientHalf(
      row.slug,
      row.clientJs,
      { React, noteError: (m) => console.error(`[plugin:${row.slug}]`, m) },
      styles,
    )
    const dispose = applyHalf(core, half)
    live.set(row.slug, { source: row.clientJs, dispose, styles })
  } catch (err) {
    styles.dispose()
    console.error(`[plugin-ui] skip ${row.slug}`, err)
  }
}

export async function reconcilePluginUi(core: SlotCore): Promise<void> {
  const api = (window as unknown as Window).api
  if (typeof api?.pluginsListUi !== 'function') return
  let rows: { slug: string; clientJs: string }[] = []
  try {
    const res = (await api.pluginsListUi()) as {
      ok?: boolean
      value?: { slug: string; clientJs: string }[]
    }
    if (res?.ok && Array.isArray(res.value)) rows = res.value
  } catch (err) {
    console.error('[plugin-ui] pluginsListUi failed', err)
    return
  }

  const next = new Map(rows.map((r) => [r.slug, r.clientJs]))
  for (const slug of [...live.keys()]) {
    const src = next.get(slug)
    if (src === undefined || src !== live.get(slug)?.source) drop(slug)
  }
  for (const row of rows) {
    if (live.has(row.slug)) continue
    await mountOne(core, row)
  }
}

const factoryDisposers: Array<() => void> = []

function dropFactories(): void {
  while (factoryDisposers.length > 0) {
    const d = factoryDisposers.pop()
    try {
      d?.()
    } catch (err) {
      console.error('[plugin-ui] factory dispose', err)
    }
  }
}

function applyFactories(core: SlotCore): void {
  dropFactories()
  for (const pack of FACTORY_UI) {
    try {
      factoryDisposers.push(pack.apply({ slots: core }))
    } catch (err) {
      console.error(`[plugin-ui] factory ${pack.id}`, err)
    }
  }
}

export function startPluginUiLoader(core: SlotCore): () => void {
  applyFactories(core)
  void reconcilePluginUi(core)
  const onReload = (): void => {
    void reconcilePluginUi(core)
  }
  window.addEventListener(PLUGIN_UI_RELOAD_EVENT, onReload)
  const api = (window as unknown as Window).api
  const unsub =
    typeof api?.onPluginsChanged === 'function' ? api.onPluginsChanged(onReload) : undefined
  return () => {
    window.removeEventListener(PLUGIN_UI_RELOAD_EVENT, onReload)
    unsub?.()
    dropFactories()
  }
}
