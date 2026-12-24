/**
 * darwinProfile — pure SBPL (Seatbelt) profile builder for the macOS agent sandbox.
 *
 * This module ONLY generates the Seatbelt policy text. It has no dependency on
 * `sandbox-exec`, `child_process`, Electron or the worker — the launcher that
 * applies the profile lives in ./darwin.ts. Keeping the builder pure mirrors how
 * Microsoft MXC structures theirs (`profile_builder` platform-agnostic, runner
 * applies it), so a future `sandbox_init()`/helper backend can reuse it verbatim
 * if Apple ever drops `/usr/bin/sandbox-exec`.
 *
 * Design rules (all verified in Phase 0 / recon):
 *  - ALWAYS `(deny default)` + additive allows, never `(allow default)`.
 *    Seatbelt is last-match-wins, so a blacklist profile is one rule away from
 *    open (measured: `(deny default)(allow default)` = allow-all).
 *  - `/tmp` is a symlink to `/private/tmp` (same for `/var`, `/etc`) and Seatbelt
 *    matches the RESOLVED path. Every root therefore goes through an injected
 *    `resolvePath` (the launcher injects `realpathSync.native`); a profile built
 *    from a configured path silently denies the very thing it meant to allow.
 *  - Writes are denied except the given roots. Reads are read-all for v1 (this
 *    matches Cursor/Codex, which also read broadly and confine writes).
 *  - Outbound networking is unrestricted. File writes remain limited to the
 *    injected roots; process and read rules remain unchanged.
 */

/** Input to the profile builder. `resolvePath` is injected so the builder stays pure. */
export interface DarwinProfileInput {
  /** Roots the sandboxed worker may write to (session cwd, private tmp, dataRoot subdirs). */
  readonly writableRoots: readonly string[]
  /**
   * Data root whose host-owned files must be write-denied even under a writable
   * subpath root. Optional: when omitted it is derived from a writable root
   * ending in `/agent` (the spawned worker always receives `<dataRoot>/agent`).
   */
  readonly dataRoot?: string
  /** Extra read roots. Reserved: v1 emits `(allow file-read*)` anyway. */
  readonly readRoots?: readonly string[]
  /** Emit read-all (`(allow file-read*)`). Default true (v1 posture). */
  readonly readAll?: boolean
  /**
   * realpath-style resolver applied to every root before it is emitted.
   * Defaults to identity so the builder is deterministic in tests; the darwin
   * launcher injects the real `realpathSync.native`.
   */
  readonly resolvePath?: (p: string) => string
}

/** Escape a path for an SBPL double-quoted string literal. */
function sbplString(value: string): string {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort()
}

function subpathClause(root: string): string {
  return `(subpath ${sbplString(root)})`
}

/**
 * Convert a literal path fragment into a case-insensitive POSIX ERE source
 * suitable for an SBPL raw regex literal (`#"..."`).
 *
 * macOS's default APFS is case-insensitive while SBPL regexes are case-sensitive,
 * so `MCP.JSON` / `Credentials.ENC` / `Plugins/...` would bypass lowercase deny
 * patterns. Every ASCII letter becomes an explicit `[aA]` class; regex
 * metacharacters are backslash-escaped and `"` is escaped so it cannot terminate
 * the SBPL string literal. Backslashes stay single in `#"..."` (raw regex
 * literal) — never double-escape regex escapes.
 */
export function toCaseInsensitiveSbplRegex(literal: string): string {
  let out = ''
  for (const ch of literal) {
    const code = ch.charCodeAt(0)
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`
    } else if ('\\^$.*+?()[]{}|'.includes(ch)) {
      out += `\\${ch}`
    } else if (ch === '"') {
      out += '\\"'
    } else {
      out += ch
    }
  }
  return out
}

function deriveDataRoot(writableRoots: readonly string[], explicit?: string): string | null {
  const candidate = explicit?.trim() || writableRoots.find((r) => /\/agent\/?$/.test(r))?.replace(/\/agent\/?$/, '') || ''
  if (!candidate) return null
  const trimmed = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate
  return trimmed === '/' ? null : trimmed
}

/**
 * Build the SBPL text for the sandboxed agent worker.
 *
 * @throws if a writable root resolves to `/` — emitting `(subpath "/")` in a
 *         write-allow would grant unrestricted writes, i.e. a silent no-op.
 */
export function buildDarwinProfile(input: DarwinProfileInput): string {
  const resolvePath = input.resolvePath ?? ((p: string) => p)
  const writableRoots = uniqueSorted(input.writableRoots.map((r) => resolvePath(r)))
  const readRoots = uniqueSorted((input.readRoots ?? []).map((r) => resolvePath(r)))
  const explicitDataRoot = input.dataRoot ? resolvePath(input.dataRoot) : undefined
  const dataRoot = deriveDataRoot(writableRoots, explicitDataRoot)
  const readAll = input.readAll !== false
  if (writableRoots.includes('/')) {
    throw new Error(
      'buildDarwinProfile: refusing to emit a bare "/" writable root (would allow all writes)',
    )
  }

  const lines: string[] = []
  lines.push('(version 1)')
  lines.push(';; FATIAO agent-worker Seatbelt profile — generated by darwinProfile.ts. Do not hand-edit.')
  lines.push(';; deny-by-default; every allow below is deliberate. Seatbelt is last-match-wins.')
  lines.push('(deny default (with message "FATIAO_SANDBOX"))')
  lines.push('')
  lines.push(';; ── process basics ────────────────────────────────────────────────────────')
  lines.push('(allow process-exec)')
  lines.push('(allow process-fork)')
  lines.push(';; self-signal only (never arbitrary pids)')
  lines.push('(allow signal (target same-sandbox))')
  lines.push('(allow process-info* (target same-sandbox))')
  lines.push('(allow pseudo-tty)')
  lines.push('(allow file-ioctl (regex #"^/dev/ttys[0-9]+$"))')
  lines.push('')
  lines.push(';; ── kernel introspection: Node/Electron read hw.* + kern.* at boot ──────')
  lines.push('(allow sysctl-read)')
  lines.push('')
  lines.push(';; ── reads: read-all is deliberate for v1 (Cursor/Codex do the same) ──────')
  if (readAll) {
    lines.push('(allow file-read*)')
  }
  for (const root of readRoots) {
    lines.push(`(allow file-read* ${subpathClause(root)})`)
  }
  if (dataRoot) {
    // #141: read-all must not expose the sealed credential stores. The worker is
    // bare Node with no safeStorage and receives its run credential in the start
    // frame; it never opens credentials.enc. Emit AFTER the read allows because
    // Seatbelt is last-match-wins, and keep atomic/backup siblings denied too.
    const agentCredentialsSource = `^${toCaseInsensitiveSbplRegex(`${dataRoot}/agent/credentials.enc`)}([.].*)?$`
    lines.push(`(deny file-read* (regex #"${agentCredentialsSource}"))`)
    const botCredentialsSource = `^${toCaseInsensitiveSbplRegex(`${dataRoot}/bots`)}/[^/]+/${toCaseInsensitiveSbplRegex('credentials.enc')}([.].*)?$`
    lines.push(`(deny file-read* (regex #"${botCredentialsSource}"))`)
  }
  lines.push('')
  lines.push(';; ── writes: DENIED by default, only the injected roots (realpath-resolved) ─')
  if (writableRoots.length > 0) {
    lines.push(`(allow file-write* ${writableRoots.map(subpathClause).join(' ')})`)
  } else {
    lines.push(';; (no writable roots supplied — all writes denied)')
  }
  if (dataRoot) {
    lines.push('')
    lines.push(';; ── protected host files: explicit DENY after the root allows (last-match-wins) ─')
    const protectedFiles = [
      'settings.json',
      'bots.json',
      'bots/bots.json',
      'agent/credentials.enc',
      'agent/auth.json',
      'agent/models.json',
      'agent/mcp.json',
      'agent/custom-models.json',
    ]
    for (const rel of protectedFiles) {
      const abs = `${dataRoot}/${rel}`
      const source = `^${toCaseInsensitiveSbplRegex(abs)}([.].*)?$`
      lines.push(`(deny file-write* (regex #"${source}"))`)
    }
    const botCredentialsSource = `^${toCaseInsensitiveSbplRegex(`${dataRoot}/bots`)}/[^/]+/${toCaseInsensitiveSbplRegex('credentials.enc')}([.].*)?$`
    lines.push(`(deny file-write* (regex #"${botCredentialsSource}"))`)
    const pluginsRoot = `${dataRoot}/agent/plugins`
    lines.push(
      `(deny file-write* (regex #"^${toCaseInsensitiveSbplRegex(pluginsRoot)}(/.*)?$"))`,
    )
    lines.push(
      `(allow file-write* (regex #"^${toCaseInsensitiveSbplRegex(pluginsRoot)}/[^/]+/${toCaseInsensitiveSbplRegex('data')}(/.*)?$"))`,
    )
  }
  lines.push('')
  lines.push(';; ── device nodes the worker runtime needs ────────────────────────────────')
  lines.push('(allow file-read* file-write*')
  lines.push('  (literal "/dev/null") (literal "/dev/zero")')
  lines.push('  (literal "/dev/random") (literal "/dev/urandom")')
  lines.push('  (subpath "/dev/fd"))')
  lines.push('')
  lines.push(';; ── Mach / IPC surface: broad on purpose, tighten from the unified log ───')
  lines.push(';;    (failure mode of too-strict is a silent worker abort)')
  lines.push('(allow mach-lookup)')
  lines.push('(allow ipc-posix-shm)')
  lines.push('(allow ipc-posix-sem)')
  lines.push('(allow user-preference-read)')
  lines.push('')
  lines.push(';; ── outbound network: unrestricted ───────────────────────────────────────')
  lines.push('(allow network-outbound)')
  lines.push('')

  return lines.join('\n')
}
