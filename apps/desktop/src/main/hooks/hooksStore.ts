import { join, basename } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { randomBytes } from 'crypto'

// ── ID validation ──

export function assertSafeHookId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid hook id')
  if (id !== basename(id) || /[\\/]/.test(id) || id.includes('..')) throw new Error('Invalid hook id')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) throw new Error('Invalid hook id')
  return id
}

// ── Types ──

/** Discriminated union for hook sources.
 *  v1: fileWatch + hotkey only; B2a: imap; B2b: webhook. */
export type HookSource =
  | { kind: 'fileWatch'; paths: string[]; debounceMs: number }
  | { kind: 'hotkey'; accelerator: string }
  | { kind: 'imap'; config?: unknown }
  | { kind: 'webhook'; token?: string; port?: number }

/** Per-hook state managed by the engine (e.g. IMAP UID cursor).
 *  Opaque to the renderer; written by the engine, stored in hooks.json. */
export type HookConfigState = Record<string, unknown> | null

export interface Hook {
  id: string
  workflowId: string
  enabled: boolean
  source: HookSource
  lastFiredAt?: number | null
  lastStatus?: 'fired' | 'fail' | 'ok' | 'error' | 'skipped' | null
  /** Engine-managed opaque state (IMAP cursor, etc). Never sent to renderer. */
  configState?: HookConfigState
  createdAt: number
  updatedAt: number
}

export interface HooksStore {
  version: 1
  items: Hook[]
}

// ── State ──

let dataRoot: string | null = null

export function setHooksDataRoot(root: string): void {
  dataRoot = root
}

export function getHooksDataRoot(): string {
  return ensureDataRoot()
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Hooks dataRoot not initialized')
  return dataRoot
}

function filePath(): string {
  return join(ensureDataRoot(), 'hooks.json')
}

// ── Persistence ──

function loadStore(): HooksStore {
  const fp = filePath()
  try {
    if (!existsSync(fp)) return { version: 1, items: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    if (json?.version !== 1 || !Array.isArray(json?.items)) return { version: 1, items: [] }
    return { version: 1, items: json.items }
  } catch {
    return { version: 1, items: [] }
  }
}

function saveStore(store: HooksStore): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  writeFileSync(filePath(), JSON.stringify(store, null, 2), 'utf-8')
}

// ── ID gen ──

let counter = 0
export function genHookId(): string {
  counter++
  const rnd = Math.floor(Math.random() * 0x100000000)
    .toString(16)
    .padStart(8, '0')
  return `hk_${Date.now().toString(36)}_${rnd}_${counter}`
}

/** Generate a random 32-hex webhook token. */
export function genWebhookToken(): string {
  return randomBytes(16).toString('hex')
}

// ── Validation ──

function validateSource(source: HookSource): void {
  if (source.kind === 'fileWatch') {
    if (!Array.isArray(source.paths) || source.paths.length === 0) {
      throw new Error('fileWatch 必须提供至少一个监控路径')
    }
    if (typeof source.debounceMs !== 'number' || source.debounceMs < 0) {
      throw new Error('fileWatch debounceMs 必须是非负整数')
    }
  } else if (source.kind === 'hotkey') {
    if (typeof source.accelerator !== 'string' || !source.accelerator.trim()) {
      throw new Error('hotkey 必须提供 accelerator 字符串')
    }
    // Light validation: at least one '+' or a single key
    const acc = source.accelerator.trim()
    if (acc.length === 0) throw new Error('hotkey accelerator 不能为空')
    // Electron will throw on invalid accelerators at register time;
    // we accept the string here and let register catch it.
  } else if (source.kind === 'imap') {
    // imap source is now supported (B2a)
    // No additional validation needed — config is stored in imap.json separately
  } else if (source.kind === 'webhook') {
    // webhook source accepted (B2b)
    // token auto-generated in upsertHook if missing; port written by server.
    if (source.token !== undefined && typeof source.token !== 'string') {
      throw new Error('webhook token 必须是字符串')
    }
    if (source.port !== undefined && (typeof source.port !== 'number' || source.port < 1 || source.port > 65535)) {
      throw new Error('webhook port 必须是 1-65535 的整数')
    }
  } else {
    throw new Error(`不支持的 hook 来源类型: ${(source as any).kind}`)
  }
}

// ── Public API ──

export function listHooks(): Hook[] {
  return loadStore().items
}

export function getHook(id: string): Hook | undefined {
  return loadStore().items.find((h) => h.id === id)
}

export function upsertHook(partial: Partial<Hook> & { id?: string }): Hook {
  const store = loadStore()
  const now = Date.now()

  if (partial.source) {
    validateSource(partial.source)
  }

  if (partial.id) {
    assertSafeHookId(partial.id)
    const idx = store.items.findIndex((h) => h.id === partial.id)
    if (idx >= 0) {
      const existing = store.items[idx]
      // If source is being changed, validate it
      const merged = { ...existing, ...partial, updatedAt: now }
      // Auto-generate webhook token only when both old and new source lack one (first-time create)
      if (merged.source.kind === 'webhook') {
        // Only generate token when creating, not updating — existing tokens must survive
        const existingToken = existing.source.kind === 'webhook' ? existing.source.token : undefined
        if (!merged.source.token && !existingToken) {
          merged.source = { ...merged.source, token: genWebhookToken() }
        }
      }
      store.items[idx] = merged
      saveStore(store)
      return merged
    }
    // id given but not found — create with that id
  }

  const id = assertSafeHookId(partial.id ?? genHookId())

  if (!partial.source) {
    throw new Error('创建 hook 必须提供 source')
  }

  // Auto-generate webhook token for new webhook sources
  let source = partial.source
  if (source.kind === 'webhook') {
    if (!source.token) {
      source = { ...source, token: genWebhookToken() }
    }
  }

  const item: Hook = {
    id,
    workflowId: partial.workflowId ?? '',
    enabled: partial.enabled ?? true,
    source,
    lastFiredAt: partial.lastFiredAt ?? null,
    lastStatus: partial.lastStatus ?? null,
    createdAt: partial.createdAt ?? now,
    updatedAt: now,
  }

  store.items.push(item)
  saveStore(store)
  return item
}

export function removeHook(id: string): boolean {
  const safe = assertSafeHookId(id)
  const store = loadStore()
  const len = store.items.length
  store.items = store.items.filter((h) => h.id !== safe)
  if (store.items.length === len) return false
  saveStore(store)
  return true
}

export function toggleHook(id: string, enabled: boolean): Hook | null {
  const store = loadStore()
  const idx = store.items.findIndex((h) => h.id === id)
  if (idx < 0) return null
  store.items[idx] = { ...store.items[idx], enabled, updatedAt: Date.now() }
  saveStore(store)
  return store.items[idx]
}

export function listHooksByWorkflowId(workflowId: string): Hook[] {
  return listHooks().filter((h) => h.workflowId === workflowId)
}

/** Update a hook's lastFiredAt/lastStatus in place without a full save round-trip.
 *  Used by the engine on each trigger. */
export function markHookFired(id: string, status: 'fired' | 'fail' | 'ok' | 'error' | 'skipped'): Hook | null {
  const store = loadStore()
  const idx = store.items.findIndex((h) => h.id === id)
  if (idx < 0) return null
  store.items[idx] = {
    ...store.items[idx],
    lastFiredAt: Date.now(),
    lastStatus: status,
    updatedAt: Date.now(),
  }
  saveStore(store)
  return store.items[idx]
}

/** Update the webhook port on a hook record (called by webhook server after bind). */
export function updateWebhookPort(hookId: string, port: number): Hook | null {
  const store = loadStore()
  const idx = store.items.findIndex((h) => h.id === hookId)
  if (idx < 0) return null
  const hook = store.items[idx]
  if (hook.source.kind !== 'webhook') return null
  // If port is already correct, do NOT save — prevents mtime bump → resync loop
  if (hook.source.port === port) return hook
  store.items[idx] = {
    ...hook,
    source: { ...hook.source, port },
    updatedAt: Date.now(),
  }
  saveStore(store)
  return store.items[idx]
}
