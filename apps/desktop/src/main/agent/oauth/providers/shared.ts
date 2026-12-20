import type { OAuthModelDef } from '../types.js'
import { AsyncLocalStorage } from 'node:async_hooks'

export const OAUTH_LIST_MODELS_TIMEOUT_MS = 8_000;

/**
 * Process-wide OAuth refresh single-flight coordinator.
 *
 * Concurrent gateway, quota and model-discovery refreshes for the same provider
 * MUST share one refresh request: rotating refresh tokens invalidate each
 * other, so a duplicate refresh with the same token can log the account out.
 * Caller cancellation only rejects that caller's await; the shared refresh runs
 * with its own internal AbortSignal so one cancelled request cannot abort the
 * refresh other waiters depend on.
 *
 * Kept in this existing provider module so every adapter/gateway/index caller
 * shares one map without introducing a circular import through the registry.
 */
const inFlight = new Map<string, Promise<unknown>>()
/**
 * Tracks the provider id currently being refreshed in this async chain so a
 * nested wrapper (index/gateway wrapping `adapter.refresh`, while the adapter
 * itself also calls singleFlightRefresh) reuses the same slot instead of
 * waiting on its own promise and deadlocking.
 */
const activeRefreshes = new AsyncLocalStorage<Map<string, AbortSignal>>()

export function singleFlightRefresh<T>(
  providerId: string,
  run: (signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  const active = activeRefreshes.getStore()
  const activeSignal = active?.get(providerId)
  if (activeSignal) {
    // Re-entrant call from inside this provider's active refresh slot: run the
    // inner operation directly with the shared signal (no second slot).
    return Promise.resolve().then(() => run(activeSignal))
  }
  if (callerSignal?.aborted) {
    return Promise.reject(callerSignal.reason ?? new Error('Aborted'))
  }

  let shared = inFlight.get(providerId) as Promise<T> | undefined
  if (!shared) {
    const controller = new AbortController()
    const nextActive = new Map(active ?? [])
    nextActive.set(providerId, controller.signal)
    let created: Promise<T>
    created = activeRefreshes
      .run(nextActive, () => Promise.resolve().then(() => run(controller.signal)))
      .finally(() => {
        if (inFlight.get(providerId) === created) inFlight.delete(providerId)
      })
    shared = created
    inFlight.set(providerId, created)
  }

  if (!callerSignal) return shared
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(callerSignal.reason ?? new Error('Aborted'))
    }
    callerSignal.addEventListener('abort', onAbort, { once: true })
    shared.then(
      (value) => {
        callerSignal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        callerSignal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/** Drop all in-flight entries (host dispose / tests). Running fetches still settle. */
export function clearRefreshSingleFlight(): void {
  inFlight.clear()
}


const fallbackModelLists = new WeakSet<readonly OAuthModelDef[]>()

/** Mark a model list as an offline fallback so discovery never caches it. */
export function markFallbackModelList<T extends readonly OAuthModelDef[]>(models: T): T {
  fallbackModelLists.add(models)
  return models
}

export function isFallbackModelList(models: readonly OAuthModelDef[] | undefined): boolean {
  return models !== undefined && fallbackModelLists.has(models)
}

export async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  parentSignal?: AbortSignal,
  timeoutMs = OAUTH_LIST_MODELS_TIMEOUT_MS,
): Promise<Response> {
  const ctrl = new AbortController();
  if (parentSignal?.aborted) {
    ctrl.abort();
    return await fetch(url, { ...init, signal: ctrl.signal });
  }
  const onAbort = () => ctrl.abort();
  parentSignal?.addEventListener('abort', onAbort, { once: true });
  const timeoutId = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timeoutId);
    parentSignal?.removeEventListener('abort', onAbort);
  }
}

export function sanitizeOAuthError(message: string): string {
    const sensitivePatterns = [
        /"access_token":"[^"]*"/gi,
        /"refresh_token":"[^"]*"/gi,
        /"id_token":"[^"]*"/gi,
        /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
        /client_secret=[^&\s]*/gi,
        /id_token_hint=[^&\s]*/gi,
        /Bearer\s+[a-zA-Z0-9._-]+/gi,
        /token=[a-zA-Z0-9._-]+/gi,
        /authorization:\s*[^\n\r]*/gi,
        /x-api-key:[^\n\r]*/gi,
        /cookie:\s*[^\n\r]*/gi,
        /access_token=[^&\s]*/gi,
        /refresh_token=[^&\s]*/gi,
        /x-dsh-auth-token:\s*[^\n\r]*/gi,
        /"token"\s*:\s*"[^"]*"/gi,
        /"(?:access_token|refresh_token|id_token)"\s*:\s*"[^"]*"/gi,
        /"password"\s*:\s*"[^"]*"/gi,
        /"consumerApiKey"\s*:\s*"[^"]*"/gi,
        /"secret"\s*:\s*"[^"]*"/gi,
        /sk-fa-[A-Za-z0-9_-]+/g,
        /"accessToken"\s*:\s*"[^"]*"/gi,
        /"refreshToken"\s*:\s*"[^"]*"/gi
    ];
    let sanitized = message;
    for (const pattern of sensitivePatterns) {
        sanitized = sanitized.replace(pattern, '[REDACTED]');
    }
        sanitized = sanitized.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    // Truncate to max 300 chars
    if (sanitized.length > 300) {
        sanitized = sanitized.slice(0, 300) + '...';
    }
    return sanitized.trim();
}
