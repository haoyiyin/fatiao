import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

// ── Tool names exposed by pi-hermes-memory ──────────────────────────
export const HERMES_TOOL_NAMES = [
  'memory',
  'memory_search',
  'session_search',
] as const

const HERMES_NAME_SET = new Set<string>(HERMES_TOOL_NAMES)

export function isHermesToolName(name: string): boolean {
  return HERMES_NAME_SET.has(name)
}

/** better-sqlite3 / Electron ABI or arch mismatch — drop memory tools, don't thrash. */
export function isHermesNativeAbiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  // Do NOT match bare "better-sqlite3" (path/module missing is not ABI).
  return (
    /NODE_MODULE_VERSION/i.test(msg) ||
    /was compiled against a different Node.js version/i.test(msg) ||
    /not a valid Win32 application/i.test(msg) ||
    /ERR_DLOPEN_FAILED/i.test(msg)
  )
}

export const HERMES_ABI_SOFT_MESSAGE =
  'memory unavailable (native module ABI mismatch); continue without memory/memory_search/session_search'

// ── Native probe ────────────────────────────────────────────────────
// createRequire from this module so resolution follows main/worker bundle tree
// (better-sqlite3 stays external; host Node may fail after Electron rebuild — expected).
const _require = createRequire(__filename)

/** Synchronous check — does better-sqlite3 load without Electron ABI errors? */
export function probeBetterSqlite3(): { ok: true } | { ok: false; message: string } {
  try {
    const Database = _require('better-sqlite3') as new (file: string) => { close(): void }
    const db = new Database(':memory:')
    db.close()
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, message: msg }
  }
}

// ── Config ──────────────────────────────────────────────────────────
export function ensureHermesConfig(agentDir: string): void {
  const configPath = path.join(agentDir, 'hermes-memory-config.json')
  if (fs.existsSync(configPath)) return

  fs.mkdirSync(agentDir, { recursive: true })

  const config = {
    reviewTransport: 'direct',
    reviewEnabled: true,
    memoryMode: 'policy-only',
    memoryPolicyStyle: 'full',
    flushOnCompact: true,
    flushOnShutdown: true,
    autoConsolidate: true,
    correctionDetection: true,
    projectsMemoryDir: 'projects-memory',
  }

  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8')
}

// ── Dynamic factory import (strategy A) ─────────────────────────────
// Caller MUST set process.env.PI_CODING_AGENT_DIR before this (hermes freezes AGENT_ROOT on first evaluate).
// Package is bundled via electron.vite exclude list (TS main); better-sqlite3 remains external native.
export async function loadHermesFactory(): Promise<((pi: any) => void) | null> {
  // Probe native dep before dynamic import — if better-sqlite3 can't load
  // under Electron ABI, skip hermes entirely (no live-index spam / tool thrash).
  const probe = probeBetterSqlite3()
  if (!probe.ok) {
    console.warn(
      'hermes: better-sqlite3 native load failed —',
      isHermesNativeAbiError(probe.message) ? HERMES_ABI_SOFT_MESSAGE : probe.message,
    )
    return null
  }

  try {
    const mod = await import('pi-hermes-memory')
    const factory = (mod as { default?: unknown }).default ?? mod
    if (typeof factory !== 'function') {
      console.warn('pi-hermes-memory: default export is not a function')
      return null
    }
    return factory as (pi: any) => void
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('pi-hermes-memory failed to load:', msg)
    return null
  }
}
