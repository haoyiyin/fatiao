import fs from 'node:fs'
import path from 'node:path'

// ── Tool names exposed by pi-hermes-memory ──────────────────────────
export const HERMES_TOOL_NAMES = [
  'memory',
  'memory_search',
  'session_search',
  'skill_manage',
] as const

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
