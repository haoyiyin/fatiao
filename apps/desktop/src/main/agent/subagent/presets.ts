// subagent/presets.ts — per-bot subagent presets + concurrency store (#117).
//
// Canonical path: <dataRoot>/bots/<botId>/subagent-presets.json
// Shape: { maxConcurrent: number, presets: SubagentPreset[] }
//
// Legacy `default` read-through: when the canonical file does not exist yet,
// read <dataRoot>/agent/plugins/subagent/config.json (old pack config with
// `max-concurrent` and `presets` JSON string/array). Custom bots never read
// default's presets or the legacy pack config.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { assertSafeBotId, DEFAULT_BOT_ID } from '../../bots/types'
import { isTrustedSenderForEvent } from '../../ipcSender'
import {
  parsePluginSubagentPresets,
  resolveMaxConcurrent,
  validateSubagentPresetsArray,
  type SubagentConfig,
  type SubagentPreset,
} from './runtime'

export function subagentPresetsPath(dataRoot: string, botId: string): string {
  const safe = assertSafeBotId(botId)
  return join(dataRoot, 'bots', safe, 'subagent-presets.json')
}

export function legacySubagentConfigPath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'plugins', 'subagent', 'config.json')
}

function normalizePresets(raw: unknown): SubagentPreset[] {
  if (typeof raw === 'string') return parsePluginSubagentPresets(raw)
  if (Array.isArray(raw)) return validateSubagentPresetsArray(raw)
  return []
}

function normalizeConfig(raw: unknown): SubagentConfig {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    maxConcurrent: resolveMaxConcurrent(rec),
    presets: normalizePresets(rec.presets),
  }
}

function parseFileConfig(path: string): SubagentConfig | null {
  try {
    if (!existsSync(path)) return null
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return normalizeConfig(raw)
  } catch {
    return null
  }
}

function readLegacyConfig(dataRoot: string): SubagentConfig | null {
  return parseFileConfig(legacySubagentConfigPath(dataRoot))
}

export function readSubagentConfig(dataRoot: string, botId: string = DEFAULT_BOT_ID): SubagentConfig {
  const safe = assertSafeBotId(botId)
  const path = subagentPresetsPath(dataRoot, safe)
  const own = parseFileConfig(path)
  if (own) return own
  if (safe === DEFAULT_BOT_ID) {
    const legacy = readLegacyConfig(dataRoot)
    if (legacy) return legacy
  }
  return { maxConcurrent: resolveMaxConcurrent(undefined), presets: [] }
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, path)
}

export function writeSubagentConfig(
  dataRoot: string,
  botId: string,
  cfg: unknown,
): SubagentConfig {
  const safe = assertSafeBotId(botId)
  const normalized = normalizeConfig(cfg)
  atomicWriteJson(subagentPresetsPath(dataRoot, safe), normalized)
  return normalized
}

/**
 * Copies the legacy default config into the canonical per-bot file, atomically.
 * The legacy file is never deleted or modified, so a failed write leaves all
 * legacy data intact for read-through fallback. Returns true when a file was
 * written.
 */
export function migrateLegacyDefaultSubagentPresets(dataRoot: string): boolean {
  try {
    const target = subagentPresetsPath(dataRoot, DEFAULT_BOT_ID)
    if (existsSync(target)) return false
    const legacy = readLegacyConfig(dataRoot)
    if (!legacy) return false
    atomicWriteJson(target, legacy)
    return true
  } catch {
    return false
  }
}

type IpcRegistrar = { handle: (channel: string, listener: (...args: any[]) => unknown) => void }

const registeredIpc = new WeakSet<object>()

function resolveIpcArg(second: unknown, third: unknown): IpcRegistrar {
  for (const v of [second, third]) {
    if (v && typeof v === 'object' && typeof (v as IpcRegistrar).handle === 'function') {
      return v as IpcRegistrar
    }
  }
  try {
    const req = createRequire(import.meta.url)
    const mod = req('electron') as { ipcMain?: IpcRegistrar }
    if (mod && typeof mod.ipcMain?.handle === 'function') return mod.ipcMain
  } catch {
    /* caller must inject registrar under plain node */
  }
  throw new Error('registerSubagentIpc requires an ipc registrar')
}

function parseBotId(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_BOT_ID
  if (typeof raw !== 'string') throw new Error('botId must be a string')
  return assertSafeBotId(raw)
}

function parseSavePayload(payload: unknown): { botId: string; config: SubagentConfig } {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const botId = parseBotId(p.botId)
  const source =
    p.config && typeof p.config === 'object' && !Array.isArray(p.config)
      ? (p.config as Record<string, unknown>)
      : p
  return { botId, config: normalizeConfig(source) }
}

/**
 * Registers `subagent:presetsGet` and `subagent:presetsSave`.
 * `isTrusted` may be a predicate taking the IPC event; when omitted the shared
 * `isTrustedSenderForEvent` gate is used. An IPC registrar can be injected for
 * plain-node tests.
 */
export function registerSubagentIpc(
  dataRoot: string,
  isTrustedOrIpc?: ((event: unknown) => boolean) | IpcRegistrar,
  maybeIpc?: IpcRegistrar,
): void {
  const trustedFn =
    typeof isTrustedOrIpc === 'function'
      ? (isTrustedOrIpc as (event: unknown) => boolean)
      : (event: unknown) =>
          isTrustedSenderForEvent(event as { sender?: unknown; senderFrame?: unknown } | null | undefined)
  const ipc = resolveIpcArg(
    typeof isTrustedOrIpc === 'object' ? isTrustedOrIpc : undefined,
    maybeIpc,
  )
  if (registeredIpc.has(ipc)) return
  registeredIpc.add(ipc)

  ipc.handle('subagent:presetsGet', async (event: unknown, payload: unknown) => {
    try {
      if (!trustedFn(event)) return { ok: false, message: 'Untrusted sender', fatiaoCode: 'E_UNTRUSTED_SENDER' }
      const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const botId = parseBotId(p.botId ?? (typeof payload === 'string' ? payload : undefined))
      return { ok: true, value: readSubagentConfig(dataRoot, botId) }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipc.handle('subagent:presetsSave', async (event: unknown, payload: unknown) => {
    try {
      if (!trustedFn(event)) return { ok: false, message: 'Untrusted sender', fatiaoCode: 'E_UNTRUSTED_SENDER' }
      const { botId, config } = parseSavePayload(payload)
      return { ok: true, value: writeSubagentConfig(dataRoot, botId, config) }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
}
