// tavern/settings.js — web-side settings for the tavern page, stored at
// <dataDir>/settings.json. Pure ESM, node builtins only.
//
// Shape (frozen contract — server.js and web/app.js both read it):
//   {
//     source: 'fatiao' | 'custom',
//     baseUrl, apiKey, model,        // custom OpenAI-compatible endpoint
//     maxTokens: number,             // 0 = preset value / built-in fallback
//     temperature: number | null,    // null = follow the preset
//     topP: number | null,           // null = follow the preset
//     personaName, personaDescription,
//   }
//
// `source: 'fatiao'` routes completions through the host's one-shot LLM port
// (Fatiao's currently selected model); 'custom' calls the configured endpoint
// directly with streaming. The API key never leaves this machine and is never
// echoed back to the browser (reads return a masked flag instead).

import { join } from 'node:path'

import { ensureDirs, readJson, writeJson, warn, str } from './store.js'

export const DEFAULT_SETTINGS = {
  source: 'fatiao',
  baseUrl: '',
  apiKey: '',
  model: '',
  maxTokens: 0,
  temperature: null,
  topP: null,
  personaName: '',
  personaDescription: '',
}

function clampNum(v, min, max, fallback) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.min(max, Math.max(min, v))
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
    return Math.min(max, Math.max(min, Number(v)))
  }
  return fallback
}

function optionalNum(v, min, max) {
  if (v === null || v === undefined || v === '') return null
  return clampNum(v, min, max, null)
}

function hasKey(v) {
  return str(v).trim() !== ''
}

export function createSettings({ getDataDir }) {
  const file = () => join(getDataDir(), 'settings.json')

  function read() {
    const r = readJson(file(), null)
    if (r.bad) warn('settings.json: corrupt JSON ignored')
    const raw = r.value && typeof r.value === 'object' && !Array.isArray(r.value) ? r.value : {}
    return {
      source: raw.source === 'custom' ? 'custom' : 'fatiao',
      baseUrl: str(raw.baseUrl).trim(),
      apiKey: str(raw.apiKey),
      model: str(raw.model).trim(),
      maxTokens: Math.trunc(clampNum(raw.maxTokens, 0, 262144, 0)),
      temperature: optionalNum(raw.temperature, 0, 2),
      topP: optionalNum(raw.topP, 0, 1),
      personaName: str(raw.personaName).trim(),
      personaDescription: str(raw.personaDescription),
    }
  }

  /** Merge-patch write. `apiKey: null` keeps the stored key (blank ≠ wipe). */
  function write(patch = {}) {
    const cur = read()
    const next = { ...cur }
    if (patch.source === 'fatiao' || patch.source === 'custom') next.source = patch.source
    if (patch.baseUrl !== undefined) next.baseUrl = str(patch.baseUrl).trim()
    if (patch.model !== undefined) next.model = str(patch.model).trim()
    if (patch.personaName !== undefined) next.personaName = str(patch.personaName).trim()
    if (patch.personaDescription !== undefined) next.personaDescription = str(patch.personaDescription)
    if (patch.maxTokens !== undefined) next.maxTokens = Math.trunc(clampNum(patch.maxTokens, 0, 262144, cur.maxTokens))
    if (patch.temperature !== undefined) next.temperature = optionalNum(patch.temperature, 0, 2)
    if (patch.topP !== undefined) next.topP = optionalNum(patch.topP, 0, 1)
    if (patch.apiKey !== undefined) {
      // null = keep, '' = clear, string = set
      next.apiKey = patch.apiKey === null ? cur.apiKey : str(patch.apiKey)
    }
    ensureDirs(getDataDir())
    writeJson(file(), next)
    return next
  }

  /** Read-safe projection for the browser: never returns the raw API key. */
  function forClient() {
    const s = read()
    return { ...s, apiKey: '', hasKey: hasKey(s.apiKey) }
  }

  return { read, write, forClient }
}
