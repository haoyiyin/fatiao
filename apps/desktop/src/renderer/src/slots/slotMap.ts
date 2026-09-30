/**
 * SlotMap — 24 open seats. No 50+ pre-declared holes.
 * Registering an undeclared name still throws (fail-closed).
 */
import type { ReactNode } from 'react'
import type {} from './vendor/index.ts'

export type ComposerOwner = {
  children?: ReactNode
}

export type ComposerDockOwner = {
  sessionId?: string
  /** KB fields are OPTIONAL since 2026-09-29: the composer no longer picks
   *  knowledge bases (the `@` picker and the mounted-KB dock are gone), so
   *  hosts pass only { sessionId, locale }. */
  kbIds?: string[]
  kbOptions?: { id: string; name: string }[]
  onKbIdsChange?: (ids: string[]) => void
  disabled?: boolean
  locale?: string
}

declare module './vendor/index.ts' {
  interface SlotMap {
    root: { kind: 'single'; scope: 'root'; owner: { children?: ReactNode } }

    'conversation.session.header': { kind: 'list'; scope: 'session' }
    'conversation.chat.assistant-actions': { kind: 'list'; scope: 'session' }
    'sidebar.footer.action': { kind: 'list'; scope: 'root' }
    'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: ComposerDockOwner }
    'conversation.input.plan': { kind: 'single'; scope: 'session' }
    'conversation.input.overlay': { kind: 'list'; scope: 'session' }
    'conversation.composer.bar': { kind: 'list'; scope: 'session-maybe'; owner: ComposerOwner }
    'conversation.input.left': { kind: 'list'; scope: 'session' }
    'conversation.input.model': { kind: 'single'; scope: 'session' }
    'conversation.input.right': { kind: 'list'; scope: 'session' }
    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerOwner }
    'conversation.composer.dock': { kind: 'list'; scope: 'session'; owner: ComposerDockOwner }

    'shell.nav.item': { kind: 'list'; scope: 'root' }
    'shell.main.knowledge': { kind: 'single'; scope: 'root' }
    'shell.main.automation': { kind: 'single'; scope: 'root' }
    'shell.main.evolution': { kind: 'single'; scope: 'root' }
    /** Generic plugin page: ONE FULL PAGE PER PLUGIN. `list` (not `single`) because
     *  several packs ship their own page (channel packs, tavern) and a single seat
     *  throws on the 2nd registration — which silently killed every later pack's
     *  page. Selection = `fatiao:open-plugin-page {pluginId}` (nav item) or the
     *  host's tab strip; see AppShell. */
    'shell.main.plugin': { kind: 'list'; scope: 'root' }
    'shell.output': { kind: 'single'; scope: 'session' }
    'shell.output.header': { kind: 'list'; scope: 'session' }
    'shell.output.body': { kind: 'single'; scope: 'session' }
    'settings.model': { kind: 'single'; scope: 'root' }
    'settings.tab': { kind: 'list'; scope: 'root' }
    'plugin.config': { kind: 'list'; scope: 'root' }
    'conversation.approval.dialog': { kind: 'single'; scope: 'root' }
  }
}
