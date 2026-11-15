// mcpServers.ts — pure logic behind the MCP section in the Plugins surface.
//
// Why this file exists: the section has four decisions that must be testable
// without a DOM and must be the *same* code the component runs —
//   1. what a `mcpList`/`mcpSave`/`mcpRefresh` envelope means (`unwrapMcpResult`),
//   2. whether the list may be edited at all (a failed load must never be
//      overwritten with an empty default — see `isEditable`),
//   3. whether a save needs the "this runs a local command" confirmation,
//   4. whether the draft in the form is a valid `McpServerEntry`.
//
// No React, no antd, no node builtins, no fs: the renderer imports it directly,
// and `mcpServers.selfcheck.mjs` imports the same module to exercise it.
//
// Types come from main as `import type` ONLY — erased at build time, so no
// `node:fs`/`node:path` (store.ts) ever reaches the renderer bundle. This is the
// pattern preload/index.ts already uses for the same union.

import type { McpServerEntry } from '../../../main/mcp/store'
import type { McpHostStatus } from '../../../main/mcp/host'

export type { McpServerEntry, McpHostStatus }

/** The `value` of every successful MCP result (frozen by lifecycle-report.md §2). */
export interface McpListValue {
  servers: McpServerEntry[]
  status: McpHostStatus[]
}

export type McpOk = { ok: true; value: McpListValue }
export type McpErr = { ok: false; message: string; fatiaoCode?: string }
export type McpResult = McpOk | McpErr

/** The three bridge members this section is allowed to touch (`window.api`). */
export interface McpBridge {
  mcpList: () => Promise<unknown>
  mcpSave: (args: { servers: McpServerEntry[] }) => Promise<unknown>
  mcpRefresh: () => Promise<unknown>
}

// ── Bounds mirrored from `main/mcp/store.ts` ────────────────────────────────
// The UI validates before it calls main so a typo costs a field message instead
// of a round-trip; main stays the authority (it re-validates everything).

export const MCP_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const MCP_ID_MAX = 64
const NAME_MAX = 64
const COMMAND_MAX = 1024
const ARG_MAX = 2048
const ARGS_MAX_COUNT = 64
const CWD_MAX = 1024
const URL_MAX = 2048

/** `fatiaoCode`s the section reacts to differently (lifecycle-report.md §2). */
export const E_MCP_CONFIG = 'E_MCP_CONFIG'

// ── Envelope ───────────────────────────────────────────────────────────────

/**
 * Narrow the preload's `Promise<unknown>` to the frozen envelope.
 *
 * Anything that is not exactly `{ok:true,value:{servers,status}}` or
 * `{ok:false,message}` becomes an `err` — a malformed/rejected call must NEVER
 * be mistaken for "there are no servers", which is what would let the next save
 * overwrite a config the user still has on disk.
 */
export function unwrapMcpResult(raw: unknown): McpResult {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, message: 'mcp: unexpected reply from the main process' }
  }
  const res = raw as { ok?: unknown; value?: unknown; message?: unknown; fatiaoCode?: unknown }
  if (res.ok === true) {
    const value = res.value as { servers?: unknown; status?: unknown } | null | undefined
    if (value === null || typeof value !== 'object') {
      return { ok: false, message: 'mcp: reply carried no value' }
    }
    if (!Array.isArray(value.servers)) {
      return { ok: false, message: 'mcp: reply carried no server list' }
    }
    if (!Array.isArray(value.status)) {
      return { ok: false, message: 'mcp: reply carried no status list' }
    }
    return {
      ok: true,
      value: {
        servers: value.servers.filter(isServerEntry),
        status: (value.status as unknown[]).filter(isHostStatus),
      },
    }
  }
  const message =
    typeof res.message === 'string' && res.message.trim() !== ''
      ? res.message
      : 'mcp: the main process rejected the request without a message'
  const fatiaoCode = typeof res.fatiaoCode === 'string' ? res.fatiaoCode : undefined
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

function isServerEntry(raw: unknown): raw is McpServerEntry {
  if (raw === null || typeof raw !== 'object') return false
  const e = raw as Record<string, unknown>
  if (typeof e.id !== 'string' || typeof e.name !== 'string' || typeof e.enabled !== 'boolean') return false
  if (e.transport === 'stdio') return typeof e.command === 'string'
  if (e.transport === 'http') return typeof e.url === 'string'
  return false
}

function isHostStatus(raw: unknown): raw is McpHostStatus {
  if (raw === null || typeof raw !== 'object') return false
  const s = raw as Record<string, unknown>
  return typeof s.id === 'string' && typeof s.state === 'string' && typeof s.toolCount === 'number'
}

/**
 * A failed load leaves the section read-only.
 *
 * `E_MCP_CONFIG` means `agent/mcp.json` exists and could not be parsed. Saving
 * then would write the (empty or half-known) list over a file the user may not
 * have a copy of — exactly what the runtime lane refuses to do on the read side.
 * The UI must not undo that promise from above, so no write is offered until a
 * load succeeds.
 */
export function isEditable(state: { loaded: boolean; hasError?: boolean }): boolean {
  return state.loaded && state.hasError !== true
}

/** True when the error tells the user to go fix the file rather than retry. */
export function isConfigError(err: { fatiaoCode?: string } | null): boolean {
  return err?.fatiaoCode === E_MCP_CONFIG
}

// ── Status ─────────────────────────────────────────────────────────────────

export interface StatusView {
  state: 'connected' | 'error' | 'disabled' | 'unknown'
  toolCount: number
  error?: string
}

/** status[] → id keyed lookup; a missing row is `unknown`, never an error. */
export function statusById(status: McpHostStatus[]): Map<string, StatusView> {
  const out = new Map<string, StatusView>()
  for (const row of status ?? []) {
    if (!row || typeof row.id !== 'string') continue
    out.set(row.id, {
      state: (row.state as StatusView['state']) ?? 'unknown',
      toolCount: typeof row.toolCount === 'number' ? row.toolCount : 0,
      error: typeof row.error === 'string' && row.error !== '' ? row.error : undefined,
    })
  }
  return out
}

export function statusViewFor(row: StatusView | undefined): StatusView {
  return row ?? { state: 'unknown', toolCount: 0 }
}

// ── Draft / form → entry ───────────────────────────────────────────────────

export interface McpDraft {
  /** Empty for a new entry — `slugFromName` fills it in at save time. */
  id: string
  name: string
  transport: 'stdio' | 'http'
  /** stdio only, as typed in the JSON field. */
  argsText: string
  command: string
  cwd: string
  url: string
}

export type DraftField = 'name' | 'command' | 'args' | 'url'

/** Message keys (i18n) rather than sentences, so the copy stays in i18n.ts. */
export type DraftErrorCode =
  | 'plugins.mcp.nameRequired'
  | 'plugins.mcp.commandRequired'
  | 'plugins.mcp.argsInvalid'
  | 'plugins.mcp.urlInvalid'

export type DraftResult = { ok: true; entry: McpServerEntry } | { ok: false; field: DraftField; code: DraftErrorCode }

/** The `args` JSON-array parser. Empty/blank text means "no args". */
export function parseArgsText(text: string): { ok: true; args: string[] } | { ok: false } {
  const trimmed = (text ?? '').trim()
  if (trimmed === '') return { ok: true, args: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false }
  }
  if (!Array.isArray(parsed)) return { ok: false }
  if (parsed.length > ARGS_MAX_COUNT) return { ok: false }
  const args: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string') return { ok: false }
    if (item.length > ARG_MAX) return { ok: false }
    if (item.includes('\0')) return { ok: false }
    args.push(item)
  }
  return { ok: true, args }
}

/** Mirrors `parseHttpUrl` in main: absolute http(s), a host, and no userinfo. */
export function isValidHttpUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false
  if (raw.length > URL_MAX || raw.trim() === '') return false
  if (raw.includes('\0')) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.hostname === '') return false
  return true
}

// ── Ids ────────────────────────────────────────────────────────────────────

/**
 * A slug the store accepts, derived from the display name.
 *
 * The form has no "id" field on purpose: `id` is a storage key, not something a
 * user should have to learn, and a hand-typed id is the one field the store
 * rejects outright (`^[a-z0-9]+(?:-[a-z0-9]+)*$`). Editing never changes it.
 * A name with no latin characters (e.g. all CJK) still yields `mcp`, and the
 * collision counter keeps ids unique within the list.
 */
export function slugFromName(name: string, taken: string[] = []): string {
  const raw = String(name ?? '').toLowerCase()
  const base = raw
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MCP_ID_MAX)
    .replace(/-+$/g, '')
  const root = base === '' ? 'mcp' : base
  const used = new Set(taken)
  if (!used.has(root)) return root
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`
    const candidate = root.slice(0, MCP_ID_MAX - suffix.length).replace(/-+$/g, '') + suffix
    if (!used.has(candidate)) return candidate
  }
  return root
}

const EMPTY_DRAFT: McpDraft = {
  id: '',
  name: '',
  transport: 'stdio',
  argsText: '',
  command: '',
  cwd: '',
  url: '',
}

/** A brand-new draft: empty, stdio, no args, no cwd — nothing to spawn yet. */
export function emptyDraft(): McpDraft {
  return { ...EMPTY_DRAFT }
}

/** Load an existing entry into the form. `args` go back to JSON text verbatim. */
export function entryToDraft(entry: McpServerEntry): McpDraft {
  if (entry.transport === 'http') {
    return { ...EMPTY_DRAFT, id: entry.id, name: entry.name, transport: 'http', url: entry.url }
  }
  return {
    id: entry.id,
    name: entry.name,
    transport: 'stdio',
    command: entry.command,
    argsText: entry.args && entry.args.length > 0 ? JSON.stringify(entry.args) : '',
    cwd: entry.cwd ?? '',
    url: '',
  }
}

function boundedText(raw: string, max: number): string {
  return String(raw ?? '').trim().slice(0, max)
}

/**
 * Validate a draft into the exact `McpServerEntry` the store accepts.
 *
 * `enabled` is passed in, not read from the draft: this form has no "enabled"
 * control. A new entry is created disabled, and enabling is a separate action on
 * the row (which is what carries the confirmation) — so a half-filled form can
 * never spawn anything.
 */
export function draftToEntry(draft: McpDraft, enabled: boolean, takenIds: string[] = []): DraftResult {
  const name = boundedText(draft.name, NAME_MAX)
  if (name === '') return { ok: false, field: 'name', code: 'plugins.mcp.nameRequired' }
  const id = draft.id !== '' ? draft.id : slugFromName(name, takenIds)
  if (!MCP_ID_PATTERN.test(id)) return { ok: false, field: 'name', code: 'plugins.mcp.nameRequired' }

  if (draft.transport === 'http') {
    const url = boundedText(draft.url, URL_MAX)
    if (!isValidHttpUrl(url)) return { ok: false, field: 'url', code: 'plugins.mcp.urlInvalid' }
    return { ok: true, entry: { id, name, enabled, transport: 'http', url } }
  }

  const command = boundedText(draft.command, COMMAND_MAX)
  if (command === '') return { ok: false, field: 'command', code: 'plugins.mcp.commandRequired' }
  const parsedArgs = parseArgsText(draft.argsText)
  if (!parsedArgs.ok) return { ok: false, field: 'args', code: 'plugins.mcp.argsInvalid' }
  const cwd = boundedText(draft.cwd, CWD_MAX)
  // `""` would be rejected by the store ("cwd must not be blank"); omitting the
  // key is the only way to say "inherit the app's working directory".
  const base = { id, name, enabled, transport: 'stdio' as const, command }
  if (cwd === '') {
    return parsedArgs.args.length > 0 ? { ok: true, entry: { ...base, args: parsedArgs.args } } : { ok: true, entry: base }
  }
  return parsedArgs.args.length > 0
    ? { ok: true, entry: { ...base, args: parsedArgs.args, cwd } }
    : { ok: true, entry: { ...base, cwd } }
}

// ── The stdio confirmation ─────────────────────────────────────────────────

/** The exact code-executing tuple a user is being asked to trust. */
export interface StdioFingerprint {
  command: string
  args: string[]
  cwd?: string
}

export function fingerprintOf(entry: McpServerEntry): StdioFingerprint | null {
  if (entry.transport !== 'stdio') return null
  return { command: entry.command, args: entry.args ?? [], cwd: entry.cwd }
}

/** Order-sensitive + length-sensitive: `["a"]` and `["a",""]` are different runs. */
export function sameFingerprint(a: StdioFingerprint, b: StdioFingerprint): boolean {
  if (a.command !== b.command) return false
  if ((a.cwd ?? '') !== (b.cwd ?? '')) return false
  if (a.args.length !== b.args.length) return false
  for (let i = 0; i < a.args.length; i += 1) if (a.args[i] !== b.args[i]) return false
  return true
}

/**
 * Does enabling this entry require the "it runs a local command" modal?
 *
 * Yes for every `enabled` stdio entry, EXCEPT when the list already had that
 * exact (command, args, cwd) tuple enabled before this save — i.e. the user is
 * not introducing a new command, only keeping something already running. Editing
 * the command/args/cwd of an enabled entry invalidates the old consent: the
 * tuple is new, so the modal comes back.
 */
export function needsStdioConsent(next: McpServerEntry, previous: McpServerEntry[]): boolean {
  const fp = fingerprintOf(next)
  if (!fp || !next.enabled) return false
  const prior = previous.find((e) => e.id === next.id)
  if (!prior || !prior.enabled) return true
  const priorFp = fingerprintOf(prior)
  if (!priorFp) return true
  return !sameFingerprint(fp, priorFp)
}

/** Every entry in `next` that would need a confirmation, in list order. */
export function entriesNeedingConsent(next: McpServerEntry[], previous: McpServerEntry[]): McpServerEntry[] {
  return next.filter((e) => needsStdioConsent(e, previous))
}

/**
 * The one-line command the user is about to trust. Built as data so the modal
 * renders it as TEXT (React escapes it) and never as injected markup — a command
 * containing `<`, `&` or a quote must show up literally.
 */
export function commandPreview(fp: StdioFingerprint): string {
  return [fp.command, ...fp.args].join(' ')
}

// ── List edits (all return NEW arrays; nothing here mutates its input) ─────

/** Replace one entry by id, or append. */
export function upsertEntry(list: McpServerEntry[], entry: McpServerEntry): McpServerEntry[] {
  const at = list.findIndex((e) => e.id === entry.id)
  if (at < 0) return [...list, entry]
  const out = list.slice()
  out[at] = entry
  return out
}

export function removeEntry(list: McpServerEntry[], id: string): McpServerEntry[] {
  return list.filter((e) => e.id !== id)
}

export function setEntryEnabled(list: McpServerEntry[], id: string, enabled: boolean): McpServerEntry[] {
  return list.map((e) => (e.id === id ? ({ ...e, enabled } as McpServerEntry) : e))
}