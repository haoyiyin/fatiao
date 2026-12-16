import type { OAuthModelDef } from '../types.js'

export const OAUTH_LIST_MODELS_TIMEOUT_MS = 8_000;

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
