/**
 * OAuth adapter registry — Map-backed container for OAuth adapters.
 *
 * House convention: singleton-like registration, test seam via clearOAuthAdapters().
 */
import type { OAuthSubscriptionAdapter } from './types'
import { chatgptSiwcAdapter } from './providers/chatgptSiwc'
import { claudeOAuthAdapter } from './providers/claude'
import { antigravityAcpAdapter } from './providers/antigravityAcp'
import { kimiOAuthAdapter } from './providers/kimi'
import { nousPortalAdapter } from './providers/nousPortal'
import { grokOAuthAdapter } from './providers/grok'
import { githubCopilotAdapter } from './providers/githubCopilot'
import { deepseekOAuthAdapter } from './providers/deepseek'
import { minimaxOAuthAdapter } from './providers/minimax'
import { fatiaoAiOAuthAdapter } from './providers/fatiaoai'
import { ompPassOAuthAdapter } from './providers/ompPass'

const ADAPTERS = new Map<string, OAuthSubscriptionAdapter>()

export function registerOAuthAdapter(adapter: OAuthSubscriptionAdapter): void {
  ADAPTERS.set(adapter.id, adapter)
}

export function getOAuthAdapter(id: string): OAuthSubscriptionAdapter | undefined {
  return ADAPTERS.get(id)
}

export function listOAuthAdapters(): readonly OAuthSubscriptionAdapter[] {
  return [...ADAPTERS.values()]
}

export function unregisterOAuthAdapter(id: string): boolean {
  return ADAPTERS.delete(id)
}

export function clearOAuthAdapters(): void {
  ADAPTERS.clear()
}

/** Register all 11 builtin OAuth adapters if not already present. Idempotent. */
export function ensureBuiltinOAuthAdaptersRegistered(): void {
  const adapters = [
    chatgptSiwcAdapter,
    claudeOAuthAdapter,
    antigravityAcpAdapter,
    kimiOAuthAdapter,
    nousPortalAdapter,
    grokOAuthAdapter,
    githubCopilotAdapter,
    deepseekOAuthAdapter,
    minimaxOAuthAdapter,
    fatiaoAiOAuthAdapter,
    ompPassOAuthAdapter,
  ]
  for (const adapter of adapters) {
    if (!ADAPTERS.has(adapter.id)) {
      ADAPTERS.set(adapter.id, adapter)
    }
  }
}
