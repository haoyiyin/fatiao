/**
 * OAuth adapter registry — Map-backed container for OAuth adapters.
 *
 * House convention: singleton-like registration, test seam via clearOAuthAdapters().
 */
import type { OAuthSubscriptionAdapter } from './types'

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

/** Placeholder for Wave C2/C3 builtin provider registrations (no-op). */
export function ensureBuiltinOAuthAdaptersRegistered(): void {
  // No-op; providers will be registered in later waves.
}
