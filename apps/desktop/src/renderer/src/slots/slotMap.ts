/**
 * Full dsh SlotMap names. v1 mounts only the composer seats declared on
 * root in SlotHost. Register into an undeclared name still throws.
 */
import type { ReactNode } from 'react'
import type {} from './vendor/index.ts'

export type ComposerOwner = {
  children?: ReactNode
}

declare module './vendor/index.ts' {
  interface SlotMap {
    root: { kind: 'single'; scope: 'root'; owner: { children?: ReactNode } }

    conversation: { kind: 'single'; scope: 'session' }
    'conversation.session': { kind: 'single'; scope: 'session' }
    'conversation.session.header': { kind: 'list'; scope: 'session' }
    'conversation.session.header.actions': { kind: 'list'; scope: 'session' }
    'conversation.session.header.utilities': { kind: 'list'; scope: 'session' }
    'conversation.view': { kind: 'list'; scope: 'session' }
    'conversation.chat.node': { kind: 'keyed'; scope: 'session' }
    'conversation.chat.commandview': { kind: 'keyed'; scope: 'session' }
    'conversation.chat.turnTail': { kind: 'chain'; scope: 'session' }
    'conversation.chat.assistant-actions': { kind: 'list'; scope: 'session' }
    'conversation.details.tool': { kind: 'single'; scope: 'session' }

    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerOwner }
    'conversation.composer.bar': { kind: 'list'; scope: 'session-maybe'; owner: ComposerOwner }
    'conversation.composer.dock': { kind: 'list'; scope: 'session' }
    'conversation.input.dock': { kind: 'list'; scope: 'session' }
    'conversation.input.left': { kind: 'list'; scope: 'session' }
    'conversation.input.right': { kind: 'list'; scope: 'session' }
    'conversation.input.model': { kind: 'single'; scope: 'session' }
    'conversation.input.plan': { kind: 'single'; scope: 'session' }
    'conversation.input.overlay': { kind: 'list'; scope: 'session' }

    'conversation.hero.workspace': { kind: 'single'; scope: 'root' }
    'conversation.hero.agentPreset': { kind: 'single'; scope: 'root' }
    'conversation.hero.workspace.directoryFlow': { kind: 'single'; scope: 'root' }

    details: { kind: 'single'; scope: 'root' }
    'shell.overlay': { kind: 'list'; scope: 'root' }

    sidebar: { kind: 'single'; scope: 'root' }
    'sidebar.workspaces': { kind: 'single'; scope: 'root' }
    'sidebar.settings': { kind: 'single'; scope: 'root' }
    'sidebar.footer.action': { kind: 'list'; scope: 'root' }
    'sidebar.workspaces.directoryFlow': { kind: 'single'; scope: 'root' }

    'settings.trigger': { kind: 'single'; scope: 'root' }
    'settings.header': { kind: 'single'; scope: 'root' }
    'settings.action': { kind: 'list'; scope: 'root' }
    'settings.close': { kind: 'single'; scope: 'root' }
    'settings.section': { kind: 'list'; scope: 'root' }
    'settings.plugins.tab': { kind: 'list'; scope: 'root' }
    'settings.onboarding': { kind: 'list'; scope: 'root' }
    'settings.general.item': { kind: 'list'; scope: 'root' }
    'settings.plugin.item': { kind: 'list'; scope: 'root' }

    'tool.call.toolview': { kind: 'keyed'; scope: 'session' }
    'tool.view.cordis': { kind: 'keyed'; scope: 'session' }
  }
}
