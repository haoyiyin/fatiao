import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { getMainSettings } from '../settings/store'

export type LlmConfig = {
  provider: string
  model: string
  apiKey: string | undefined
  apiKeyEnv: string
  agentMode: 'mock' | 'pi'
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

export function resolveLlmConfig(opts?: { dataRoot?: string }): LlmConfig {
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

  const provider = (
    process.env['FATIAO_LLM_PROVIDER'] || settingsProvider || file.provider || 'deepseek'
  ).trim()
  const model = (
    process.env['FATIAO_LLM_MODEL'] || settingsModel || file.model || 'deepseek-v4-flash'
  ).trim()

  const apiKeyFromEnv =
    process.env['FATIAO_LLM_API_KEY']?.trim() || process.env['LLM_API_KEY']?.trim()
  const apiKey = apiKeyFromEnv || file.apiKey?.trim()

  const apiKeyEnv = process.env['FATIAO_LLM_API_KEY']
    ? 'FATIAO_LLM_API_KEY'
    : process.env['LLM_API_KEY']
      ? 'LLM_API_KEY'
      : 'FATIAO_LLM_API_KEY'

  const modeEnv = (process.env['FATIAO_AGENT_MODE'] || '').trim()
  const agentMode: 'mock' | 'pi' =
    modeEnv === 'mock' ? 'mock'
    : modeEnv === 'pi' ? 'pi'
    : apiKey ? 'pi'
    : 'mock'

  return { provider, model, apiKey, apiKeyEnv, agentMode }
}

export function hasPiCredentials(cfg?: LlmConfig): boolean {
  const c = cfg ?? resolveLlmConfig()
  return c.agentMode === 'pi' && !!c.apiKey
}

/** Sync helper: resolve provider/model from env → settings → llm.json → defaults. */
export function resolveDefaultModelIds(opts?: { dataRoot?: string }): { provider: string; model: string } {
  const c = resolveLlmConfig(opts)
  return { provider: c.provider, model: c.model }
}

// Multi-provider credential management: see modelAuth.ts (Step 1+).
// hasPiCredentials is the legacy sync check; prefer hasConfiguredPiAuth()
// for the current runtime state.
