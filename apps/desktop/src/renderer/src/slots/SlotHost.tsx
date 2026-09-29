import { useCallback, useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { renderRoot, SlotOutlet, type SlotRenderOpts } from './createSlotRenderer'
import { startPluginUiLoader } from './pluginUiLoader'
import { SlotCore } from './vendor/index.ts'
import './slotMap'

const core = new SlotCore()

/** Host bootstrap: declare children without the component consuming renderSlot. */
const registerHost = core.register.bind(core) as (options: object, component: unknown) => () => void

const V1_CHILDREN = {
  'conversation.input.dock': { kind: 'list' as const, scope: 'session' as const },
  'conversation.input.left': { kind: 'list' as const, scope: 'session' as const },
  'conversation.input.right': { kind: 'list' as const, scope: 'session' as const },
  'conversation.input.model': { kind: 'single' as const, scope: 'session' as const },
  'conversation.input.plan': { kind: 'single' as const, scope: 'session' as const },
  'conversation.input.overlay': { kind: 'list' as const, scope: 'session' as const },
  'conversation.composer.dock': { kind: 'list' as const, scope: 'session' as const },
  'conversation.composer.bar': { kind: 'list' as const, scope: 'session-maybe' as const },
  'conversation.composer': { kind: 'chain' as const, scope: 'session' as const },
  'conversation.session.header': { kind: 'list' as const, scope: 'session' as const },
  'conversation.chat.assistant-actions': { kind: 'list' as const, scope: 'session' as const },
  'sidebar.footer.action': { kind: 'list' as const, scope: 'root' as const },
  'shell.nav.item': { kind: 'list' as const, scope: 'root' as const },
  'shell.main.knowledge': { kind: 'single' as const, scope: 'root' as const },
  'shell.main.automation': { kind: 'single' as const, scope: 'root' as const },
  'shell.main.evolution': { kind: 'single' as const, scope: 'root' as const },
  'shell.main.plugin': { kind: 'list' as const, scope: 'root' as const },
  'shell.output': { kind: 'single' as const, scope: 'session' as const },
  'shell.output.header': { kind: 'list' as const, scope: 'session' as const },
  'shell.output.body': { kind: 'single' as const, scope: 'session' as const },
  'settings.model': { kind: 'single' as const, scope: 'root' as const },
  'settings.tab': { kind: 'list' as const, scope: 'root' as const },
  'plugin.config': { kind: 'list' as const, scope: 'root' as const },
  'conversation.approval.dialog': { kind: 'single' as const, scope: 'root' as const },
}

registerHost(
  {
    name: 'root',
    registrant: 'fatiao-host',
    children: V1_CHILDREN,
  },
  function RootFrame(props: { children?: ReactNode }) {
    return <>{props.children}</>
  },
)

registerHost(
  {
    name: 'conversation.composer',
    registrant: 'fatiao-host',
    priority: 1000,
    // Factory default wraps children. A pane-replace client.js that select()s
    // becomes the chain winner; this fallback stays last resort.
    select: () => null,
  },
  function HostComposerFallback() {
    return null
  },
)

export function getSlotCore(): SlotCore {
  return core
}

export function HostSlotOutlet(props: {
  name: string
  owner?: object
  opts?: SlotRenderOpts
}): ReactNode {
  return <SlotOutlet core={core} name={props.name} owner={props.owner} opts={props.opts} />
}

export function useSlotHasOccupant(name: string): boolean {
  const subscribe = useCallback((fn: () => void) => core.subscribe(name, fn), [name])
  const getVersion = useCallback(() => core.getVersion(name), [name])
  useSyncExternalStore(subscribe, getVersion, getVersion)
  return core.entriesOfSlot(name).length > 0
}

export function useSlotEntries(name: string): { id: string; order: number; label?: string }[] {
  const subscribe = useCallback((fn: () => void) => core.subscribe(name, fn), [name])
  const getVersion = useCallback(() => core.getVersion(name), [name])
  useSyncExternalStore(subscribe, getVersion, getVersion)
  return core
    .entriesOfSlot(name)
    .map((e) => ({
      id: String(e.options.id ?? e.registrant ?? ''),
      order: typeof e.options.order === 'number' ? e.options.order : 0,
      // Optional display name: host chrome (e.g. the `shell.main.plugin` tab strip)
      // falls back to the id when a registration does not pass one.
      ...(typeof e.options.label === 'string' && e.options.label ? { label: e.options.label } : {}),
    }))
    .sort((a, b) => a.order - b.order)
}

export function SlotHost(props: { children: ReactNode }): ReactNode {
  useEffect(() => startPluginUiLoader(core), [])
  return renderRoot(core, { children: props.children })
}
