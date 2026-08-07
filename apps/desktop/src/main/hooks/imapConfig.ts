/**
 * IMAP configuration — main-only secret store.
 *
 * Persisted to `{dataRoot}/pi/imap.json` with mode 0o600 (best-effort on Windows).
 * The password field is NEVER returned to the renderer via IPC.
 *
 * SoR file shape:
 *   { host: string, port: number, user: string, password: string }
 *
 * IPC surface:
 *   hooks:setImapConfig → saves full config (password included)
 *   getImapConfigForRenderer() → returns { host, port, user, hasPassword } (NO password)
 *   getImapConfig()           → returns full config (main-only, for the poller)
 */

import { join } from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'

// ── Types ──

export interface ImapConfig {
  host: string
  port: number
  user: string
  password: string
}

/** Secret-free DTO returned to renderer. */
export interface ImapConfigDto {
  host: string
  port: number
  user: string
  hasPassword: boolean
}

// ── State ──

let dataRoot: string | null = null

export function setImapDataRoot(root: string): void {
  dataRoot = root
}

function getDataRoot(): string {
  if (!dataRoot) throw new Error('IMAP dataRoot not initialized')
  return dataRoot
}

function filePath(): string {
  return join(getDataRoot(), 'pi', 'imap.json')
}

// ── Persistence ──

function ensureDir(): void {
  const dir = join(getDataRoot(), 'pi')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

/** Load full config including password (main-only). Returns null if file missing. */
export function getImapConfig(): ImapConfig | null {
  const fp = filePath()
  try {
    if (!existsSync(fp)) return null
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw) as unknown
    if (!json || typeof json !== 'object') return null
    const o = json as Record<string, unknown>
    if (
      typeof o.host !== 'string' || !o.host.trim() ||
      typeof o.port !== 'number' || o.port < 1 || o.port > 65535 ||
      typeof o.user !== 'string' || !o.user.trim() ||
      typeof o.password !== 'string'
    ) {
      return null
    }
    return {
      host: o.host.trim(),
      port: o.port,
      user: o.user.trim(),
      password: o.password,
    }
  } catch {
    return null
  }
}

/** Save full config (password included). */
export function setImapConfig(cfg: ImapConfig): void {
  ensureDir()
  const payload = {
    host: cfg.host.trim(),
    port: cfg.port,
    user: cfg.user.trim(),
    password: cfg.password,
  }
  const fp = filePath()
  // Best-effort restricted permissions on Unix; no-op on Windows.
  try { writeFileSync(fp, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o600 }) } catch {
    writeFileSync(fp, JSON.stringify(payload, null, 2), 'utf-8')
  }
}

/** Return a secret-free DTO for the renderer. Password is NEVER included. */
export function getImapConfigForRenderer(): ImapConfigDto | null {
  const cfg = getImapConfig()
  if (!cfg) return null
  return {
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    hasPassword: !!cfg.password,
  }
}
