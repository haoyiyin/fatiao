// mcp/store.ts — the MCP server list (sources, not tools).
//
// One file is the single source of truth: `<dataRoot>/agent/mcp.json`
//
//   { "version": 1, "servers": [ { ... } ] }
//
// Contract (spec docs/plans/plugin-mcp-audit.md §10, probe §4):
//   * missing file            → `[]` (first run; nothing is created on read);
//   * corrupt/invalid file    → THROW an actionable error and leave the bytes
//                               alone. Reading must never rewrite, truncate or
//                               silently reset a user file — a bad edit is the
//                               user's to see and fix, not ours to erase;
//   * v1 stores NO secrets: no `env`, no `headers`, no tokens. Secrets belong in
//     the sealed credential store (`agent/credentials/encryptedStore.ts`) and
//     will be wired in a later slice. Rejecting unknown fields is what keeps a
//     hand-edited plaintext key from being quietly accepted (and copied on).
//   * ids are stable slugs (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, <= 64 chars) and must
//     be unique — tool names (`mcp__<server>__<tool>`) and approval rules hang
//     off them, so a rename silently changes the user's tool surface.
//   * writes are atomic (same-dir temp + rename, `0600`, temp opened `wx` so a
//     pre-existing path can never be written through) so a crash mid-write can
//     never leave a half JSON document behind;
//   * the 1 MiB read cap is also a WRITE cap: an accepted write is always
//     readable, so a caller can never persist a document the reader rejects;
//   * no migration and no enabled-by-default: a server exists only because the
//     user (or a later UI) wrote it, and it starts disabled unless the file says
//     otherwise.
//
// ELECTRON-FREE on purpose: pure node fs + zod, so `store.selfcheck.mjs` can
// prove every rule without an app instance.

import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'

// ── Public types (frozen contract) ──

export type McpServerEntry =
  | {
      id: string
      name: string
      enabled: boolean
      transport: 'stdio'
      command: string
      args?: string[]
      cwd?: string
    }
  | {
      id: string
      name: string
      enabled: boolean
      transport: 'http'
      url: string
    }

/** Current on-disk schema version. Bump only with a real migration. */
export const MCP_STORE_VERSION = 1

/** File name inside `<dataRoot>/agent`. */
export const MCP_SERVERS_FILE = 'mcp.json'

/** Id slug: stable, lowercase, hyphen-separated (matches plugin slugs). */
export const MCP_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const MCP_ID_MAX = 64

// ── Bounds (defensive: a hand-edited file must not cost unbounded memory) ──

const NAME_MAX = 64
const COMMAND_MAX = 1024
const ARG_MAX = 2048
const ARGS_MAX_COUNT = 64
const CWD_MAX = 1024
const URL_MAX = 2048
const FILE_MAX_BYTES = 1024 * 1024

// ── Schema (strict: unknown keys are rejected, not ignored) ──

function noNul(value: string): boolean {
  return !value.includes('\0')
}

const boundedText = (max: number) =>
  z
    .string()
    .max(max)
    .refine(noNul, { message: 'must not contain NUL' })

const StdioServerSchema = z.strictObject({
  id: z
    .string()
    .max(MCP_ID_MAX)
    .regex(MCP_ID_PATTERN, { message: 'id must match ^[a-z0-9]+(?:-[a-z0-9]+)*$ (<= 64 chars)' }),
  name: boundedText(NAME_MAX).refine((s) => s.trim().length > 0, { message: 'name must not be blank' }),
  enabled: z.boolean(),
  transport: z.literal('stdio'),
  command: boundedText(COMMAND_MAX).refine((s) => s.trim().length > 0, { message: 'command must not be blank' }),
  args: z.array(boundedText(ARG_MAX)).max(ARGS_MAX_COUNT).optional(),
  cwd: boundedText(CWD_MAX)
    .refine((s) => s.trim().length > 0, { message: 'cwd must not be blank' })
    .optional(),
})

/** http/https only; no userinfo — credentials in a URL leak into logs and argv. */
function parseHttpUrl(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  if (raw.length > URL_MAX) return { ok: false, message: `url must be at most ${URL_MAX} characters` }
  if (!noNul(raw)) return { ok: false, message: 'url must not contain NUL' }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, message: 'url must be an absolute http(s) URL' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, message: 'url scheme must be http or https' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, message: 'url must not embed credentials; secrets are not stored in v1' }
  }
  if (parsed.hostname === '') return { ok: false, message: 'url must include a host' }
  return { ok: true, url: parsed.href }
}

const HttpServerSchema = z.strictObject({
  id: z
    .string()
    .max(MCP_ID_MAX)
    .regex(MCP_ID_PATTERN, { message: 'id must match ^[a-z0-9]+(?:-[a-z0-9]+)*$ (<= 64 chars)' }),
  name: boundedText(NAME_MAX).refine((s) => s.trim().length > 0, { message: 'name must not be blank' }),
  enabled: z.boolean(),
  transport: z.literal('http'),
  url: z.string().superRefine((value, ctx) => {
    const r = parseHttpUrl(value)
    if (!r.ok) ctx.addIssue({ code: 'custom', message: r.message })
  }),
})

export const McpServerSchema = z.discriminatedUnion('transport', [StdioServerSchema, HttpServerSchema])

export const McpStoreFileSchema = z.strictObject({
  version: z.literal(MCP_STORE_VERSION),
  servers: z.array(McpServerSchema),
})

/** One-line summary of the first 5 zod issues (same shape as pluginManifest). */
function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => (issue.path.join('.') || '(root)') + ': ' + issue.message)
    .join('; ')
}

// ── Path (jailed to the data root) ──

function assertInside(absPath: string, root: string): string {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Path escape')
  return abs
}

/** `lstat`, with ENOENT mapped to `null`; any other errno is a real error. */
function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(
      `mcp store: cannot inspect ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** realpath of the deepest existing ancestor, with the missing tail re-appended. */
function realpathAllowMissing(path: string): string {
  const tail: string[] = []
  for (let cur = path; ; ) {
    if (lstatOrNull(cur) !== null) {
      const real = realpathSync(cur)
      return tail.length === 0 ? real : resolve(real, ...tail.reverse())
    }
    tail.push(basename(cur))
    const parent = dirname(cur)
    if (parent === cur) throw new Error(`mcp store: cannot resolve ${path}`)
    cur = parent
  }
}

/**
 * Resolve `<dataRoot>/agent/mcp.json`, refusing any path that leaves the data
 * root or traverses a symlink. Containment first, then a symlink check on every
 * component that exists (`lstat`, so a DANGLING symlink is still seen and
 * refused instead of looking like "missing"); a symlinked `agent/` could
 * otherwise point at another profile's file.
 */
export function mcpServersPath(dataRoot: string): string {
  if (typeof dataRoot !== 'string' || dataRoot.trim().length === 0) {
    throw new Error('mcp store: dataRoot must be a non-empty string')
  }
  const root = resolve(dataRoot)
  const agent = assertInside(resolve(root, 'agent'), root)
  const file = assertInside(resolve(agent, MCP_SERVERS_FILE), root)

  const components: string[] = []
  for (let cur = file; cur !== root; cur = dirname(cur)) {
    components.push(cur)
    if (dirname(cur) === cur) throw new Error('mcp store: dataRoot path escape')
  }
  for (const component of components) {
    const stat = lstatOrNull(component)
    if (stat !== null && stat.isSymbolicLink()) {
      throw new Error(`mcp store: refusing to follow symlink ${component}`)
    }
  }
  // Belt and braces: the resolved real path must still sit under the real root.
  // The root itself may be a symlink, and the file (or `agent/`) may not exist
  // yet on first run — so resolve the deepest existing ancestor and compare
  // THAT against the real root (a lexical-vs-real comparison rejected first-run
  // through a symlinked dataRoot).
  if (lstatOrNull(root) !== null) {
    let realRoot: string
    try {
      realRoot = realpathSync(root)
    } catch (error) {
      // dangling dataRoot symlink: nothing exists to escape through
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return file
      throw new Error(
        `mcp store: cannot resolve ${root}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const rel = relative(realRoot, realpathAllowMissing(file))
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`mcp store: ${file} resolves outside ${realRoot}`)
    }
  }
  return file
}

// ── Read ──

function assertUniqueIds(entries: McpServerEntry[]): void {
  const seen = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`mcp store: duplicate id "${entry.id}"`)
    seen.add(entry.id)
  }
}

/**
 * Read the configured MCP servers.
 *
 * Missing file (or missing data root) ⇒ `[]`. Anything else that is not a valid
 * v1 document ⇒ throw with the file path, the reason, and the promise that the
 * file was left untouched. NEVER writes, never repairs.
 */
export function readMcpServers(dataRoot: string): McpServerEntry[] {
  const file = mcpServersPath(dataRoot)
  // `lstat`, not `existsSync`: a dangling symlink must not read as "missing".
  const stat = lstatOrNull(file)
  if (stat === null) return []

  if (!stat.isFile()) {
    throw new Error(`mcp store: ${file} is not a regular file; left untouched`)
  }
  if (stat.size > FILE_MAX_BYTES) {
    throw new Error(`mcp store: ${file} is larger than ${FILE_MAX_BYTES} bytes; left untouched`)
  }

  let raw: string
  try {
    raw = readFileSync(file, 'utf-8')
  } catch (error) {
    throw new Error(
      `mcp store: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}; left untouched`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (error) {
    throw new Error(
      `mcp store: ${file} is not valid JSON (${error instanceof Error ? error.message : String(error)}); ` +
        'fix the file or move it aside — it was left untouched',
    )
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`mcp store: ${file} must contain a JSON object { version: 1, servers: [...] }; left untouched`)
  }
  const version = (parsed as Record<string, unknown>)['version']
  if (version !== MCP_STORE_VERSION) {
    throw new Error(
      `mcp store: ${file} has unsupported version ${JSON.stringify(version)} ` +
        `(this build reads version ${MCP_STORE_VERSION}); left untouched`,
    )
  }

  const result = McpStoreFileSchema.safeParse(parsed)
  if (!result.success) {
    throw new Error(`mcp store: ${file} is invalid: ${formatIssues(result.error)}; left untouched`)
  }

  const entries = result.data.servers as McpServerEntry[]
  try {
    assertUniqueIds(entries)
  } catch (error) {
    throw new Error(
      `mcp store: ${file} is invalid: ${error instanceof Error ? error.message : String(error)}; left untouched`,
    )
  }
  return entries
}

// ── Write ──

/** Normalise one entry (drop absent optionals, canonicalise the URL). */
function normaliseEntry(entry: McpServerEntry): McpServerEntry {
  const base = { id: entry.id, name: entry.name, enabled: entry.enabled }
  if (entry.transport === 'stdio') {
    const out: Extract<McpServerEntry, { transport: 'stdio' }> = {
      ...base,
      transport: 'stdio',
      command: entry.command,
    }
    if (entry.args !== undefined) out.args = [...entry.args]
    if (entry.cwd !== undefined) out.cwd = entry.cwd
    return out
  }
  const parsed = parseHttpUrl(entry.url)
  if (!parsed.ok) throw new Error(`mcp store: invalid url for "${entry.id}": ${parsed.message}`)
  return { ...base, transport: 'http', url: parsed.url }
}

/** Validate + normalise a caller-supplied list; throws before any fs touch. */
function prepareEntries(entries: McpServerEntry[]): McpServerEntry[] {
  if (!Array.isArray(entries)) throw new Error('mcp store: entries must be an array')
  const result = z.array(McpServerSchema).safeParse(entries)
  if (!result.success) throw new Error(`mcp store: invalid server entry: ${formatIssues(result.error)}`)
  const normalised = (result.data as McpServerEntry[]).map(normaliseEntry)
  assertUniqueIds(normalised)
  return normalised
}

/** crash-atomic: unique same-dir tmp + bounded retry for Windows reader locks. */
const RENAME_BACKOFF_MS = [5, 10, 20, 40]
const TMP_NAME_ATTEMPTS = 3
let atomicWriteCounter = 0

/**
 * Create the temp file with `wx` (O_CREAT|O_EXCL): a pre-existing path — e.g. a
 * symlink planted at the predictable name — is never opened, never followed.
 * A failed write of a file WE created is cleaned up here.
 */
function createTmpExclusive(target: string, data: string): string {
  for (let attempt = 0; ; attempt += 1) {
    const tmp = `${target}.tmp-${process.pid}-${++atomicWriteCounter}`
    try {
      writeFileSync(tmp, data, { encoding: 'utf-8', mode: 0o600, flag: 'wx' })
      return tmp
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' && attempt < TMP_NAME_ATTEMPTS - 1) continue
      if (code !== 'EEXIST') {
        // writeFileSync can fail after the exclusive create (ENOSPC, EIO)
        try {
          rmSync(tmp, { force: true })
        } catch {
          /* tmp cleanup is best-effort */
        }
      }
      throw error
    }
  }
}

function atomicWriteFileSync(target: string, data: string): void {
  const tmp = createTmpExclusive(target, data)
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, target)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const delay = RENAME_BACKOFF_MS[attempt]
        if ((code !== 'EPERM' && code !== 'EBUSY') || delay === undefined) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      }
    }
    try {
      chmodSync(target, 0o600)
    } catch {
      /* win32 has no POSIX mode — the ACL inherits from the parent dir */
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* tmp cleanup is best-effort */
    }
    throw error
  }
}

/**
 * Replace the configured MCP servers.
 *
 * Fully validates (schema, ids, URL, serialised size) before touching the disk,
 * then writes `<file>.tmp-…` with mode `0600` — created `wx`, so an existing
 * path is never opened — and renames it over `mcp.json`: a failure leaves the
 * previous file (or its absence) exactly as it was, never a partial document.
 */
export function writeMcpServers(dataRoot: string, entries: McpServerEntry[]): void {
  const file = mcpServersPath(dataRoot)
  const servers = prepareEntries(entries)
  const body = `${JSON.stringify({ version: MCP_STORE_VERSION, servers }, null, 2)}\n`
  // Refuse an oversized document BEFORE touching the disk: the reader caps at
  // the same byte count, so anything we accept here must stay readable.
  const bytes = Buffer.byteLength(body, 'utf-8')
  if (bytes > FILE_MAX_BYTES) {
    throw new Error(
      `mcp store: serialized server list is ${bytes} bytes, larger than the ` +
        `${FILE_MAX_BYTES}-byte limit the reader enforces; nothing was written`,
    )
  }

  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Re-check the jail now that the directory exists (mkdir can race a symlink).
  mcpServersPath(dataRoot)
  atomicWriteFileSync(file, body)
}
