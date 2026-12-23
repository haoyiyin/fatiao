import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { getMainSettings } from '../settings/store'
import { listEnabledPluginProviders, resolvePluginChatModel } from '../pluginsStore'
import { DEFAULT_BOT_ID } from '../bots/types'
import { getBot } from '../bots/store'
import { normalizeLegacyApiKeyProviderId } from './apiKeyProviders/catalog'

export type LlmConfig = {
  provider: string
  model: string
  apiKey: string | undefined
  apiKeyEnv: string
  agentMode: 'mock' | 'agent'
}

export function resolveLlmDataRoot(dataRoot?: string): string {
  if (dataRoot) return dataRoot
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

/** Shape of `%AppData%\Fatiao\llm.json` (main-only; never send apiKey to renderer). */
type LlmFile = { provider?: string; model?: string; apiKey?: string }

function readFileConfig(dataRoot: string): LlmFile {
  const p = join(dataRoot, 'llm.json')
  if (!existsSync(p)) return {}
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object') return {}
    const o = raw as Record<string, unknown>
    return {
      provider: typeof o.provider === 'string' ? o.provider : undefined,
      model: typeof o.model === 'string' ? o.model : undefined,
      apiKey: typeof o.apiKey === 'string' ? o.apiKey : undefined,
    }
  } catch {
    return {}
  }
}

/**
 * Resolution order:
 *   1. opts.override (per-task modelOverride from agent:run)
 *   2. Target bot's defaultModel (when no override and botId provided)
 *   3. Env only when BOTH FATIAO_LLM_PROVIDER and FATIAO_LLM_MODEL are set
 *   4. Else empty string (not deepseek; caller must validate)
 */
export function resolveLlmConfig(opts?: { dataRoot?: string; override?: { providerId: string; modelId: string }; botId?: string }): LlmConfig {
  const dataRoot = resolveLlmDataRoot(opts?.dataRoot)
  const file = readFileConfig(dataRoot)

  // settings.json (try/catch — dataRoot may not be init)
  let settingsProvider: string | undefined
  let settingsModel: string | undefined
  try {
    const s = getMainSettings()
    settingsProvider = s.llmProvider
    settingsModel = s.llmModel
  } catch {
    // dataRoot not initialized yet
  }

  // Apply bot defaultModel when no override exists and botId is provided
  let botProvider: string | undefined
  let botModel: string | undefined
  if (!opts?.override?.providerId && !opts?.override?.modelId && opts?.botId) {
    try {
      const bot = getBot(dataRoot, opts.botId)
      if (bot?.defaultModel !== undefined && bot.defaultModel !== null) {
        botProvider = bot.defaultModel.providerId
        botModel = bot.defaultModel.modelId
      }
    } catch {
      // bot store unavailable — fall through to settings/env
    }
  }

  const envProvider = process.env['FATIAO_LLM_PROVIDER']?.trim()
  const envModel = process.env['FATIAO_LLM_MODEL']?.trim()
  const envIdsLocked = !!(envProvider && envModel)

  const provider = normalizeLegacyApiKeyProviderId((
    opts?.override?.providerId ||
    botProvider ||
    (envIdsLocked ? envProvider : '') ||
    ''
  ).trim())
  let model = (
    opts?.override?.modelId ||
    botModel ||
    (envIdsLocked ? envModel : '') ||
    ''
  ).trim()
  if (provider.startsWith('plugin_')) {
    const slug = provider.slice('plugin_'.length)
    try {
      const row = listEnabledPluginProviders(dataRoot).find((r) => r.slug === slug)
      if (row) {
        const resolved = resolvePluginChatModel(row.provider, row.config, row.options)
        if (resolved) model = resolved
      }
    } catch {
      // plugin store unavailable — keep override/env model
    }
  }

  // ── apiKey: security gate ──────────────────────────────────────
  // custom_* and plugin_* providers MUST use ModelRuntime auth.json only.
  // Binding a global env/file key to a custom/plugin baseUrl risks exfiltration.
  let apiKey: string | undefined
  const apiKeyFromEnv =
    process.env['FATIAO_LLM_API_KEY']?.trim() || process.env['LLM_API_KEY']?.trim()

  // Base default provider (ignoring override) for unbound key gates
  // No hard-coded deepseek fallback — only settings/file for legacy key binding
  const baseProvider = normalizeLegacyApiKeyProviderId((settingsProvider || file.provider || '').trim())

  if (provider.startsWith('custom_') || provider.startsWith('plugin_') || provider.startsWith('apikey_')) {
    apiKey = undefined
  } else if (apiKeyFromEnv) {
    const envLock = process.env['FATIAO_LLM_PROVIDER']?.trim()
    if (envLock) {
      apiKey = envLock === provider ? apiKeyFromEnv : undefined
    } else {
      // Unbound env key: only attach to the default provider (no override misbind)
      apiKey = (provider && provider === baseProvider) ? apiKeyFromEnv : undefined
    }
  } else if (file.apiKey?.trim()) {
    const fileLock = file.provider?.trim()
    apiKey = fileLock
      ? (fileLock === provider ? file.apiKey.trim() : undefined)
      : ((provider && provider === baseProvider) ? file.apiKey.trim() : undefined)
  }

  const apiKeyEnv = process.env['FATIAO_LLM_API_KEY']
    ? 'FATIAO_LLM_API_KEY'
    : process.env['LLM_API_KEY']
      ? 'LLM_API_KEY'
      : 'FATIAO_LLM_API_KEY'

  const modeEnv = (process.env['FATIAO_AGENT_MODE'] || '').trim()
  const agentMode: 'mock' | 'agent' =
    modeEnv === 'mock' ? 'mock'
    // 'pi' is the pre-rename value of FATIAO_AGENT_MODE; still honored.
    : modeEnv === 'agent' || modeEnv === 'pi' ? 'agent'
    : apiKey ? 'agent'
    : 'mock'

  return { provider, model, apiKey, apiKeyEnv, agentMode }
}

export function hasPiCredentials(cfg?: LlmConfig): boolean {
  const c = cfg ?? resolveLlmConfig()
  return c.agentMode === 'agent' && !!c.apiKey
}

/** Sync helper: resolve provider/model (override → env-locked → empty). */
export function resolveDefaultModelIds(opts?: { dataRoot?: string; override?: { providerId: string; modelId: string } }): { provider: string; model: string } {
  const c = resolveLlmConfig(opts)
  return { provider: c.provider, model: c.model }
}

// Multi-provider credential management: see modelAuth.ts (Step 1+).
// hasPiCredentials is the legacy sync check; prefer hasConfiguredPiAuth()
// for the current runtime state.
