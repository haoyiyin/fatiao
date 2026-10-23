/**
 * Small Fatiao SlotRenderer. Not a port of dsh web-react scoped-slots.
 * useSyncExternalStore only. No locale / store / zustand / cordis.
 */
import {
  Component,
  createElement,
  useCallback,
  useSyncExternalStore,
  type ErrorInfo,
  type ReactNode,
} from 'react'
import type { SlotCore, StoredEntry } from './vendor/index.ts'
import { notePluginCrash } from './pluginCrashRegistry'

export type SlotRenderOpts = {
  fallback?: ReactNode
  overlay?: boolean
  filterId?: string
}

function entryReactKey(entry: StoredEntry): string {
  return (
    entry.options.id ??
    entry.options.key ??
    entry.registrant ??
    String(entry.options.priority ?? 0)
  )
}

/** The one a-priori slot (see vendored `SlotCore`): the app's root hole. */
const ROOT_SLOT = 'root'

class EntryBoundary extends Component<
  {
    slotKey: string
    entry: StoredEntry
    abdicate: boolean
    /**
     * Escalate a crash of THIS entry to the boundary above the outlet instead of
     * rendering `null` (root slot only, #159). Rendering `null` for the root
     * entry unmounts the whole `AppShell` subtree (the root frame renders
     * `children`), which is a white window: `GlobalErrorBoundary` at
     * `main.tsx:148` never sees the error, so no nav and no `.ant-result`.
     *
     * When set, the crash is not `abdicate`d either: abdication retires the
     * entry, the outlet re-projects onto an empty cell, this boundary unmounts,
     * and the escalation pass below never runs.
     */
    escalate: boolean
    onError: (slotKey: string, entry: StoredEntry, error: unknown, abdicate: boolean) => void
    children: ReactNode
  },
  { crashed: boolean; error: unknown; escalating: boolean }
> {
  override state: { crashed: boolean; error: unknown; escalating: boolean } = {
    crashed: false,
    error: null,
    escalating: false,
  }

  static getDerivedStateFromError(error: unknown): { crashed: boolean; error: unknown } {
    return { crashed: true, error }
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    // Report FIRST, always: React does not invoke componentDidCatch for a
    // fallback whose own render throws, so escalating from render() before this
    // report would silently drop notePluginCrash + core.reportEntryError —
    // exactly the supervision signal a crashing plugin must keep producing.
    this.props.onError(this.props.slotKey, this.props.entry, error, this.props.abdicate)
    // Escalation is therefore a SECOND pass: this setState re-renders the
    // boundary and render() re-throws the plugin's OWN error, which the boundary
    // above catches. A synchronous `throw` from here is not an option — React
    // rejects it ("Should not already be working").
    if (this.props.escalate) this.setState({ escalating: true })
  }

  override render(): ReactNode {
    if (this.state.escalating) throw this.state.error
    if (this.state.crashed) return null
    return this.props.children
  }
}

function sortList(entries: readonly StoredEntry[]): StoredEntry[] {
  return [...entries].sort((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0))
}

export function SlotOutlet(props: {
  core: SlotCore
  name: string
  owner?: object
  opts?: SlotRenderOpts
}): ReactNode {
  const { core, name, owner = {}, opts } = props
  const subscribe = useCallback((fn: () => void) => core.subscribe(name, fn), [core, name])
  const getVersion = useCallback(() => core.getVersion(name), [core, name])
  useSyncExternalStore(subscribe, getVersion, getVersion)

  const spec = core.specDynamic(name)
  if (!spec) return null

  const report = (slotKey: string, entry: StoredEntry, error: unknown, abdicate: boolean): void => {
    if (entry?.registrant) {
      notePluginCrash(entry.registrant, `[slots] ${slotKey} entry crashed: ${error instanceof Error ? error.message : String(error)}`)
    }
    console.error(`[slots] ${slotKey} entry crashed`, error)
    core.reportEntryError(slotKey, entry, error, { abdicate })
  }

  // Root crashes escalate to the boundary above the outlet; every other slot
  // keeps the "report + render null" containment (plugin isolation).
  const escalate = name === ROOT_SLOT

  const renderOne = (entry: StoredEntry, extra?: object): ReactNode => {
    const Cmp = entry.component as ((p: Record<string, unknown>) => ReactNode) | undefined
    if (typeof Cmp !== 'function') return null
    const node = createElement(Cmp, {
      ...owner,
      ...extra,
      renderSlot: (child: string, childOwner: object, childOpts?: SlotRenderOpts) => (
        <SlotOutlet core={core} name={child} owner={childOwner} opts={childOpts} />
      ),
      renderSlotChain: (child: string, childOwner: object, childOpts?: SlotRenderOpts) => (
        <SlotOutlet core={core} name={child} owner={childOwner} opts={childOpts} />
      ),
    })
    return (
      <EntryBoundary
        key={entryReactKey(entry)}
        slotKey={name}
        entry={entry}
        abdicate={spec.kind !== 'chain' && !escalate}
        escalate={escalate}
        onError={report}
      >
        {node}
      </EntryBoundary>
    )
  }

  if (spec.kind === 'chain') {
    const raw = core.entriesOfSlot(name)
    for (const entry of raw) {
      if (typeof entry.select !== 'function') continue
      let matched: unknown = null
      try {
        matched = (entry.select as (o: object) => unknown)(owner)
      } catch (err) {
        report(name, entry, err, false)
        continue
      }
      if (matched != null) {
        const elected = renderOne(entry, { matched })
        if (opts?.overlay && opts.fallback !== undefined) {
          return (
            <>
              <div style={{ display: 'none' }}>{opts.fallback}</div>
              {elected}
            </>
          )
        }
        return elected
      }
    }
    return opts?.fallback ?? null
  }

  const winners = core.entriesOfSlot(name)
  if (spec.kind === 'single') {
    const head = winners[0]
    return head ? renderOne(head) : (opts?.fallback ?? null)
  }
  const filtered =
    opts?.filterId === undefined
      ? winners
      : winners.filter((e) => (e.options.id ?? e.registrant) === opts.filterId)
  if (spec.kind === 'list') {
    return <>{sortList(filtered).map((e) => renderOne(e))}</>
  }
  // keyed
  return <>{filtered.map((e) => renderOne(e))}</>
}

export function renderRoot(core: SlotCore, ownerProps: object): ReactNode {
  return <SlotOutlet core={core} name="root" owner={ownerProps} />
}
