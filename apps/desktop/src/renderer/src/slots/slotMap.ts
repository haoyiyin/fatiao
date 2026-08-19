/**
 * SlotMap — 12 open seats only. No 50+ pre-declared holes.
 * Registering an undeclared name still throws (fail-closed).
 */
import type { ReactNode } from 'react'
import type {} from './vendor/index.ts'

export type ComposerOwner = {
  children?: ReactNode
}

declare module './vendor/index.ts' {
  interface SlotMap {
    root: { kind: 'single'; scope: 'root'; owner: { children?: ReactNode } }

    'conversation.session.header': { kind: 'list'; scope: 'session' }
    'conversation.chat.assistant-actions': { kind: 'list'; scope: 'session' }
    'sidebar.footer.action': { kind: 'list'; scope: 'root' }
    'conversation.input.dock': { kind: 'list'; scope: 'session' }
    'conversation.input.plan': { kind: 'single'; scope: 'session' }
    'conversation.input.overlay': { kind: 'list'; scope: 'session' }
    'conversation.composer.bar': { kind: 'list'; scope: 'session-maybe'; owner: ComposerOwner }
    'conversation.input.left': { kind: 'list'; scope: 'session' }
    'conversation.input.model': { kind: 'single'; scope: 'session' }
    'conversation.input.right': { kind: 'list'; scope: 'session' }
    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerOwner }
    'conversation.composer.dock': { kind: 'list'; scope: 'session' }
  }
}
