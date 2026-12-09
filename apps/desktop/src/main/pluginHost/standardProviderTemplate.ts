import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { renderStandardProviderClientJs } from './standardProviderClient'

export interface StandardProviderBridge {
  registerService: (name: string, fn: (args?: Record<string, unknown>) => unknown) => void
  host: { call: (name: string, args?: Record<string, unknown>) => Promise<unknown> }
}

/**
 * Reads provider.json and returns metadata.
 * Returns null if provider.json is missing or invalid JSON.
 */
export function readStandardProviderMeta(packDir: string, slug: string): {
  slug: string
  providerId: string
  oauth: boolean
  adopted: boolean
  apiKeyOption: string
  hasEndpointOption: boolean
} | null {
  const providerJsonPath = join(packDir, 'provider.json')
  if (!existsSync(providerJsonPath)) return null

  try {
    const provider = JSON.parse(readFileSync(providerJsonPath, 'utf8'))
    const providerId =
      typeof provider.providerId === 'string' && provider.providerId.trim().length > 0
        ? provider.providerId.trim()
        : 'plugin_' + slug
    const oauth = provider.oauth !== undefined && provider.oauth !== null
    const adopted = providerId !== 'plugin_' + slug
    const apiKeyOption = typeof provider.apiKeyConfigKey === 'string' ? provider.apiKeyConfigKey : ''
    const hasEndpointOption =
      typeof provider.baseUrl === 'string' && provider.baseUrl.includes('{{config.endpoint}}')

    return {
      slug,
      providerId,
      oauth,
      adopted,
      apiKeyOption,
      hasEndpointOption,
    }
  } catch {
    return null
  }
}

/** Normalize a host-service answer (they answer `{ok,value}` too) into our envelope. */
function unwrap(res: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  if (res && typeof res === 'object' && (res as any).value === undefined && (res as any).ok === true) return { ok: true, value: undefined }
  if (res && typeof res === 'object' && (res as any).ok === false) {
    return { ok: false, message: typeof (res as any).message === 'string' && (res as any).message ? (res as any).message : 'host call failed' }
  }
  if (res && typeof res === 'object' && 'value' in res) return { ok: true, value: (res as any).value }
  return { ok: true, value: res }
}

/**
 * The pack's own config, for the "configured" fallback only. `getPluginConfig`
 * answers the raw config object (not an envelope); a dead host yields `{}` so a
 * card never fails to render over a status probe.
 */
async function readOwnConfig(bridge: StandardProviderBridge): Promise<Record<string, unknown>> {
  try {
    const res = await bridge.host.call('getPluginConfig', {})
    if (res && typeof res === 'object' && 'ok' in res) {
      const env = res as { ok?: unknown; value?: unknown }
      return env.ok === true && env.value && typeof env.value === 'object'
        ? (env.value as Record<string, unknown>)
        : {}
    }
    return res && typeof res === 'object' ? (res as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * Registers standard provider backend services on the bridge.
 */
export function registerStandardProviderBackend(
  bridge: StandardProviderBridge,
  packDir: string,
  slug: string,
): void {
  const meta = readStandardProviderMeta(packDir, slug)
  if (!meta) return

  // status service
  bridge.registerService('status', async () => {
    let hasKey = false
    try {
      const res = await bridge.host.call('providerKeyStatus', { providerId: meta.providerId })
      const unwrapped = unwrap(res)
      if (unwrapped.ok === true && unwrapped.value && typeof unwrapped.value === 'object') {
        hasKey = !!(unwrapped.value as Record<string, unknown>).hasKey
      }
    } catch {
      hasKey = false
    }

    let runtimeConfigured = false
    if (!hasKey && meta.apiKeyOption) {
      const cfg = await readOwnConfig(bridge)
      runtimeConfigured = String(cfg[meta.apiKeyOption] ?? '').trim().length > 0
    }

    return {
      ok: true,
      value: {
        configured: hasKey || runtimeConfigured,
        hasKey,
        oauth: meta.oauth,
        providerId: meta.providerId,
      },
    }
  })

  // saveKey and clearKey only for non-adopted packs
  if (!meta.adopted) {
    bridge.registerService('saveKey', async (args) => {
      const apiKey = args && typeof args.apiKey === 'string' ? args.apiKey.trim() : ''
      if (!apiKey) {
        return { ok: false, message: 'apiKey required' }
      }

      try {
        const res = await bridge.host.call('saveProviderKey', { providerId: meta.providerId, apiKey })
        const unwrapped = unwrap(res)
        if (!unwrapped.ok) return unwrapped
        try {
          await bridge.host.call('modelStoreChanged', {})
        } catch {
          // ignore
        }
        return { ok: true, value: { saved: true } }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    bridge.registerService('clearKey', async () => {
      try {
        const res = await bridge.host.call('saveProviderKey', { providerId: meta.providerId, clear: true })
        const unwrapped = unwrap(res)
        if (!unwrapped.ok) return unwrapped
        try {
          await bridge.host.call('modelStoreChanged', {})
        } catch {
          // ignore
        }
        return { ok: true, value: { saved: false, cleared: true } }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })
  }

  // OAuth services only for OAuth packs
  if (meta.oauth) {
    bridge.registerService('login', async () => {
      try {
        const res = await bridge.host.call('providerOAuthLogin', { providerId: meta.providerId })
        const unwrapped = unwrap(res)
        if (!unwrapped.ok) return unwrapped
        try {
          await bridge.host.call('modelStoreChanged', {})
        } catch {
          // ignore
        }
        return { ok: true, value: { providerId: meta.providerId } }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    bridge.registerService('logout', async () => {
      try {
        const res = await bridge.host.call('providerOAuthLogout', { providerId: meta.providerId })
        const unwrapped = unwrap(res)
        if (!unwrapped.ok) return unwrapped
        try {
          await bridge.host.call('modelStoreChanged', {})
        } catch {
          // ignore
        }
        return { ok: true, value: { providerId: meta.providerId } }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    bridge.registerService('cancelLogin', async () => {
      try {
        const res = await bridge.host.call('providerOAuthCancel', {})
        const unwrapped = unwrap(res)
        if (!unwrapped.ok) return unwrapped
        return { ok: true, value: { cancelled: (unwrapped.value as Record<string, unknown>).cancelled === true } }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })
  }
}

/**
 * Builds client JS string for a provider pack using the standard template.
 * Returns null if meta cannot be read.
 */
export function buildStandardProviderClientJs(packDir: string, slug: string): string | null {
  const meta = readStandardProviderMeta(packDir, slug)
  if (!meta) return null

  // Use standardProviderClient.ts to render
  try {
    return renderStandardProviderClientJs(slug, meta.hasEndpointOption)
  } catch {
    return null
  }
}
