/**
 * Windows restricted-token sandbox for RPC child / restricted workers.
 *
 * Creates a restricted primary token from the current process token, then
 * spawns the worker via CreateProcessAsUserW with anonymous pipes for stdio.
 *
 * Default: DISABLE_MAX_PRIVILEGE (0x1) only — the shape the retired legacy
 * token switch used to select. The Administrators deny-only
 * entry (SidsToDisable) is opt-in via FATIAO_TOKEN_DENY_ADMIN=1: measured on
 * x64 Windows it broke shell child initialisation (cmd.exe and Git Bash exit
 * 0xC0000142 STATUS_DLL_INIT_FAILED with EMPTY stderr) while write isolation
 * stayed intact without it (inside-cwd writes allowed, outside writes denied).
 * FATIAO_TOKEN_FLAG_MASK (hex) opts back into the WRITE_RESTRICTED
 * restricting-SID path for experiments.
 *
 * Non-win32: all exports throw with a clear platform message.
 */

import koffi from 'koffi'
import { PassThrough, Writable } from 'stream'

// ── Types ────────────────────────────────────────────────────────────────

export type RestrictedChild = {
  pid: number
  /** Write NDJSON line (no trailing newline needed; caller adds via protocol). */
  writeStdin: (data: string) => void
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  kill: () => void
  onExit: (cb: (code: number | null, signal: string | null) => void) => void
  offExit: (cb: (code: number | null, signal: string | null) => void) => void
  dispose: () => void
}

// ── Win32 constants ──────────────────────────────────────────────────────

const TOKEN_DUPLICATE = 0x0002
const TOKEN_ASSIGN_PRIMARY = 0x0001
const TOKEN_QUERY = 0x0008
const TOKEN_ADJUST_DEFAULT = 0x0080
const TOKEN_ADJUST_SESSIONID = 0x0100

const DISABLE_MAX_PRIVILEGE = 0x1
const SANDBOX_INERT = 0x2
const WRITE_RESTRICTED = 0x8

const GENERIC_ALL = 0x10000000

// TOKEN_INFORMATION_CLASS values (winnt.h).
const TOKEN_USER = 1
const TOKEN_GROUPS = 2
const TOKEN_DEFAULT_DACL = 6
const TOKEN_ELEVATION = 20
const TOKEN_INTEGRITY_LEVEL = 25
// SID_AND_ATTRIBUTES.Attributes flag marking the logon session SID.
const SE_GROUP_LOGON_ID = 0xC0000000
// Mandatory-integrity label (TOKEN_MANDATORY_LABEL.Label.Attributes).
const SE_GROUP_INTEGRITY = 0x20
// TOKEN_GROUPS layout (x64): GroupCount @0, Groups[] @8, 16-byte stride.
const TOKEN_GROUPS_OFFSET = 8

const SECURITY_ATTRIBUTES_SIZE = 24 // x64: 4 + pad(4) + 8 + 4 + pad(4)

const STARTF_USESTDHANDLES = 0x00000100
const CREATE_NO_WINDOW = 0x08000000
const CREATE_UNICODE_ENVIRONMENT = 0x00000400

const PROCESS_TERMINATE = 0x0001
const SYNCHRONIZE = 0x00100000

const STILL_ACTIVE = 259

// ── Pure helpers (no koffi; importable by the node selfcheck) ────────────

export type SandboxTokenMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface RestrictingListContext {
  /** The token's logon session SID (S-1-5-5-x-y). */
  logonSid: string
  /** Workspace capability SID (workspace-write only). */
  workspaceSid?: string
  /** Private temp capability SID (workspace-write only). */
  tempSid?: string
}

/** One restricting-SID entry with its SID_AND_ATTRIBUTES.Attributes. */
export interface RestrictingSidEntry {
  sid: string
  attributes: number
}

/** Well-known Everyone SID (S-1-1-0) — keep-alive group in every restricting list. */
export const EVERYONE_SID = 'S-1-1-0'

/** Well-known Administrators SID (S-1-5-32-544) — deny-only when FATIAO_TOKEN_DENY_ADMIN=1. */
export const ADMINISTRATORS_SID = 'S-1-5-32-544'

/** Low integrity level SID (S-1-16-4096). */
export const LOW_INTEGRITY_SID = 'S-1-16-4096'

/** SID_AND_ATTRIBUTES.Attributes: only used for access-denied checks. */
export const SE_GROUP_USE_FOR_DENY_ONLY = 0x10

/**
 * CreateRestrictedToken flags.
 * - Default: DISABLE_MAX_PRIVILEGE (0x1) only — no restricting SIDs, no
 *   SidsToDisable. Shell children (cmd.exe / Git Bash) initialise normally;
 *   containment is Low IL + Job + fsJail (inside-cwd writes allowed, outside
 *   writes denied).
 * - FATIAO_TOKEN_DENY_ADMIN=1 additionally applies
 *   SidsToDisable=[Administrators deny-only]; on x64 Windows that shape makes
 *   shell children fail to initialise (0xC0000142 STATUS_DLL_INIT_FAILED,
 *   empty stderr) — opt-in A/B switch (bashEscapeE2e) and rollback lever.
 * - `mask` overrides the default (FATIAO_TOKEN_FLAG_MASK, hex). Every
 *   WRITE_RESTRICTED combo blocks child spawn (EPERM), and restricting SIDs
 *   without WRITE_RESTRICTED hang the worker.
 */
export const DEFAULT_TOKEN_FLAGS = DISABLE_MAX_PRIVILEGE

export function tokenFlags(mask?: number): number {
  return mask ?? DEFAULT_TOKEN_FLAGS
}

/**
 * True when FATIAO_TOKEN_DENY_ADMIN=1: apply SidsToDisable=[Administrators
 * deny-only] to the restricted token. Off by default — see DEFAULT_TOKEN_FLAGS.
 */
export function denyAdminEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FATIAO_TOKEN_DENY_ADMIN === '1'
}

/** Parse FATIAO_TOKEN_FLAG_MASK (hex). Invalid/empty → undefined (use default). */
export function parseTokenFlagMask(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const n = Number.parseInt(raw, 16)
  if (!Number.isFinite(n) || n < 0) return undefined
  return n
}

/**
 * SidsToDisable entries for CreateRestrictedToken: Administrators as a
 * deny-only SID (SE_GROUP_USE_FOR_DENY_ONLY). Opt-in via
 * FATIAO_TOKEN_DENY_ADMIN=1 — as the product default this entry broke x64
 * shell child initialisation (0xC0000142, empty stderr) without adding write
 * containment. Deny-only SIDs are invalid in SidsToRestrict, so the restricting
 * list must carry only normal SIDs.
 */
export function buildSidsToDisable(): RestrictingSidEntry[] {
  return [{ sid: ADMINISTRATORS_SID, attributes: SE_GROUP_USE_FOR_DENY_ONLY }]
}

/**
 * Build the ordered restricting-SID list for a token mode.
 * - read-only:        [logonSid, Everyone]
 * - workspace-write:  [logonSid, Everyone, workspaceSid?, tempSid?]
 * - danger-full-access: [logonSid, Everyone]
 *
 * Deny-only SIDs (Administrators) never belong here; pass them via
 * buildSidsToDisable() to CreateRestrictedToken's SidsToDisable parameter.
 */
export function buildRestrictingList(
  mode: SandboxTokenMode,
  ctx: RestrictingListContext,
): RestrictingSidEntry[] {
  const list: RestrictingSidEntry[] = [
    { sid: ctx.logonSid, attributes: 0 },
    { sid: EVERYONE_SID, attributes: 0 },
  ]
  if (mode === 'workspace-write') {
    if (ctx.workspaceSid) list.push({ sid: ctx.workspaceSid, attributes: 0 })
    if (ctx.tempSid) list.push({ sid: ctx.tempSid, attributes: 0 })
  }
  return list
}

/**
 * True when GetTokenInformation(TokenElevation) reports a nonzero DWORD
 * (an elevated / admin token). Pure so the selfcheck can assert the mapping.
 */
export function isTokenElevated(tokenElevation: number): boolean {
  return (tokenElevation | 0) !== 0
}

/**
 * Build an absolute ACL granting GENERIC_ALL to `sidBytes` (single
 * ACCESS_ALLOWED_ACE). Used as the token default DACL so the worker can write
 * the new objects it creates (WRITE_RESTRICTED pass-2). Pure for the selfcheck.
 */
export function buildDefaultDaclBytes(sidBytes: Buffer): Buffer {
  const aceSize = 8 + sidBytes.length
  const aclSize = 8 + aceSize
  const acl = Buffer.alloc(aclSize)
  acl.writeUInt8(2, 0) // ACL_REVISION
  acl.writeUInt8(0, 1) // Sbz1
  acl.writeUInt16LE(aclSize, 2)
  acl.writeUInt16LE(1, 4) // AceCount
  acl.writeUInt16LE(0, 6) // Sbz2
  acl.writeUInt8(0, 8) // AceType: ACCESS_ALLOWED_ACE_TYPE
  acl.writeUInt8(0, 9) // AceFlags
  acl.writeUInt16LE(aceSize, 10)
  acl.writeUInt32LE(GENERIC_ALL, 12)
  sidBytes.copy(acl, 16)
  return acl
}

/**
 * Rewrite temp env vars to the private per-run temp dir. Pure for the selfcheck.
 */
export function rewriteTempEnv(
  env: NodeJS.ProcessEnv,
  privateTmp: string,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  for (const key of ['TMP', 'TEMP', 'TMPDIR']) {
    out[key] = privateTmp
  }
  return out
}

// ── Platform guard ───────────────────────────────────────────────────────

const IS_WIN32 = process.platform === 'win32'

// ── koffi type definitions (safe to define on any platform) ──────────────

/** Single-intptr_t struct used as output slot for PHANDLE (HANDLE*). */
const HANDLE_VALUE = koffi.struct('FatiaoHandleValue', {
  value: 'intptr_t',
})

/** DWORD out slot for GetExitCodeProcess (LPDWORD). */
const DWORD_VALUE = koffi.struct('FatiaoDwordValue', {
  value: 'uint32',
})

const SECURITY_ATTRIBUTES = koffi.struct('SECURITY_ATTRIBUTES', {
  nLength: 'uint32',
  lpSecurityDescriptor: 'intptr_t',
  bInheritHandle: 'int32',
})

/** SID_AND_ATTRIBUTES: a SID pointer plus its group attributes (winnt.h). */
const SID_AND_ATTRIBUTES = koffi.struct('FatiaoSidAndAttributes', {
  Sid: 'void *',
  Attributes: 'uint32',
})

// x64 stride is 16 (Sid @0 8 bytes, Attributes @8 4 bytes + 4 pad).
const SID_AND_ATTRIBUTES_SIZE = koffi.sizeof(SID_AND_ATTRIBUTES)

const STARTUPINFOW = koffi.struct('STARTUPINFOW', {
  cb: 'uint32',
  lpReserved: 'intptr_t',
  lpDesktop: 'intptr_t',
  lpTitle: 'intptr_t',
  dwX: 'uint32',
  dwY: 'uint32',
  dwXSize: 'uint32',
  dwYSize: 'uint32',
  dwXCountChars: 'uint32',
  dwYCountChars: 'uint32',
  dwFillAttribute: 'uint32',
  dwFlags: 'uint32',
  wShowWindow: 'uint16',
  cbReserved2: 'uint16',
  lpReserved2: 'intptr_t',
  hStdInput: 'intptr_t',
  hStdOutput: 'intptr_t',
  hStdError: 'intptr_t',
})

const PROCESS_INFORMATION = koffi.struct('PROCESS_INFORMATION', {
  hProcess: 'intptr_t',
  hThread: 'intptr_t',
  dwProcessId: 'uint32',
  dwThreadId: 'uint32',
})

// ── Lazy kernel32 / ucrt bindings ────────────────────────────────────────

type Win32Api = {
  GetCurrentProcess: () => unknown
  OpenProcessToken: (hProc: unknown, access: number, outToken: Record<string, unknown>) => number
  CreateRestrictedToken: (
    hExisting: unknown,
    flags: number,
    disableSidCount: number,
    disableSids: unknown,
    deletePrivCount: number,
    deletePrivs: unknown,
    restrictSidCount: number,
    restrictSids: unknown,
    outToken: Record<string, unknown>,
  ) => number
  CreatePipe: (
    outRead: Record<string, unknown>,
    outWrite: Record<string, unknown>,
    sa: Record<string, unknown> | null,
    size: number,
  ) => number
  SetHandleInformation: (h: unknown, mask: number, flags: number) => number
  CreateProcessAsUserW: (
    hToken: unknown,
    appName: string | null,
    cmdLine: string | null,
    procSa: unknown,
    threadSa: unknown,
    inherit: number,
    flags: number,
    env: unknown,
    cwd: string | null,
    startupInfo: Record<string, unknown>,
    outProcInfo: Record<string, unknown>,
  ) => number
  CloseHandle: (h: unknown) => number
  TerminateProcess: (hProc: unknown, exitCode: number) => number
  GetExitCodeProcess: (hProc: unknown, outCode: Record<string, unknown>) => number
  GetLastError: () => number
  ReadFile: (
    hFile: unknown,
    buffer: Buffer,
    n: number,
    outRead: Record<string, unknown>,
    overlapped: null,
  ) => number
  WriteFile: (
    hFile: unknown,
    buffer: Buffer,
    n: number,
    outWritten: Record<string, unknown>,
    overlapped: null,
  ) => number
  PeekNamedPipe: (
    hPipe: unknown,
    buffer: null,
    n: number,
    outRead: Record<string, unknown> | null,
    outAvail: Record<string, unknown>,
    outLeft: Record<string, unknown> | null,
  ) => number
  GetTokenInformation: (
    hToken: unknown,
    infoClass: number,
    buffer: Buffer | null,
    bufLen: number,
    outNeeded: Record<string, unknown>,
  ) => number
  SetTokenInformation: (
    hToken: unknown,
    infoClass: number,
    tokenInfo: Buffer | null,
    tokenInfoLen: number,
  ) => number
  ConvertSidToStringSidW: (sid: unknown, outStr: Record<string, unknown>) => number
  ConvertStringSidToSidW: (sidStr: string, outSid: Record<string, unknown>) => number
  GetLengthSid: (sid: unknown) => number
  LocalFree: (ptr: unknown) => number
}

let _api: Win32Api | null = null

function win32(): Win32Api {
  if (_api) return _api

  // Token + CreateProcessAsUser live in advapi32; pipes/process in kernel32.
  // Anonymous pipe HANDLEs are NOT libuv-compatible CRT fds — use ReadFile/WriteFile.
  const k32 = koffi.load('kernel32.dll')
  const adv = koffi.load('advapi32.dll')

  _api = {
    GetCurrentProcess: k32.func('GetCurrentProcess', 'void *', []),

    OpenProcessToken: adv.func('OpenProcessToken', 'int32', [
      'void *',
      'uint32',
      koffi.out(koffi.pointer(HANDLE_VALUE)),
    ]),

    CreateRestrictedToken: adv.func('CreateRestrictedToken', 'int32', [
      'void *',
      'uint32',
      'uint32',
      'void *',
      'uint32',
      'void *',
      'uint32',
      'void *',
      koffi.out(koffi.pointer(HANDLE_VALUE)),
    ]),

    CreatePipe: k32.func('CreatePipe', 'int32', [
      koffi.out(koffi.pointer(HANDLE_VALUE)),
      koffi.out(koffi.pointer(HANDLE_VALUE)),
      koffi.pointer(SECURITY_ATTRIBUTES),
      'uint32',
    ]),

    SetHandleInformation: k32.func('SetHandleInformation', 'int32', [
      'void *',
      'uint32',
      'uint32',
    ]),

    CreateProcessAsUserW: adv.func('CreateProcessAsUserW', 'int32', [
      'void *',
      'str16',
      'str16',
      'void *',
      'void *',
      'int32',
      'uint32',
      'void *',
      'str16',
      koffi.inout(koffi.pointer(STARTUPINFOW)),
      koffi.out(koffi.pointer(PROCESS_INFORMATION)),
    ]),

    CloseHandle: k32.func('CloseHandle', 'int32', ['void *']),

    TerminateProcess: k32.func('TerminateProcess', 'int32', ['void *', 'uint32']),

    GetExitCodeProcess: k32.func('GetExitCodeProcess', 'int32', [
      'void *',
      koffi.out(koffi.pointer(DWORD_VALUE)),
    ]),

    GetLastError: k32.func('GetLastError', 'uint32', []),

    ReadFile: k32.func('ReadFile', 'int32', [
      'void *',
      'void *',
      'uint32',
      koffi.out(koffi.pointer(DWORD_VALUE)),
      'void *',
    ]),

    WriteFile: k32.func('WriteFile', 'int32', [
      'void *',
      'void *',
      'uint32',
      koffi.out(koffi.pointer(DWORD_VALUE)),
      'void *',
    ]),

    PeekNamedPipe: k32.func('PeekNamedPipe', 'int32', [
      'void *',
      'void *',
      'uint32',
      'void *',
      koffi.out(koffi.pointer(DWORD_VALUE)),
      'void *',
    ]),

    GetTokenInformation: adv.func('GetTokenInformation', 'int32', [
      'void *',
      'uint32',
      'void *',
      'uint32',
      koffi.out(koffi.pointer(DWORD_VALUE)),
    ]),

    SetTokenInformation: adv.func('SetTokenInformation', 'int32', [
      'void *',
      'uint32',
      'void *',
      'uint32',
    ]),

    ConvertSidToStringSidW: adv.func('ConvertSidToStringSidW', 'int32', [
      'void *',
      koffi.out(koffi.pointer(HANDLE_VALUE)),
    ]),

    ConvertStringSidToSidW: adv.func('ConvertStringSidToSidW', 'int32', [
      'str16',
      koffi.out(koffi.pointer(HANDLE_VALUE)),
    ]),

    GetLengthSid: adv.func('GetLengthSid', 'int32', ['void *']),

    LocalFree: k32.func('LocalFree', 'void *', ['void *']),
  }

  return _api
}

// ── Errors ────────────────────────────────────────────────────────────────

function win32Error(ctx: string): string {
  if (!IS_WIN32) return `${ctx}: not win32`
  try {
    const err = win32().GetLastError()
    return `${ctx}: Win32 error ${err}`
  } catch {
    return ctx
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

const HANDLE_FLAG_INHERIT = 0x00000001
const HANDLE_FLAG_PROTECT_FROM_CLOSE = 0x00000002

/**
 * Build a UTF-16LE environment block (null-separated KEY=VAL pairs,
 * double-null terminated).
 */
function buildEnvBlock(env: Record<string, string | undefined>): Buffer {
  const entries: string[] = []
  for (const [key, val] of Object.entries(env)) {
    if (val !== undefined) {
      entries.push(`${key}=${val}`)
    }
  }
  // Must end with double null
  const str = entries.join('\0') + '\0\0'
  return Buffer.from(str, 'utf16le')
}

/** Ignore late close races on pipe streams (peer closed / dispose already ran). */
function ignoreBenignStreamErrors(stream: NodeJS.EventEmitter): void {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    const code = err?.code
    if (
      code === 'EBADF' ||
      code === 'EPIPE' ||
      code === 'ERR_STREAM_DESTROYED' ||
      code === 'ERR_STREAM_PREMATURE_CLOSE'
    ) {
      return
    }
  })
}

function safeDestroy(stream: { destroyed?: boolean; destroy: () => void } | null | undefined): void {
  if (!stream || stream.destroyed) return
  try {
    stream.destroy()
  } catch {
    /* ignore sync close races */
  }
}

const ERROR_BROKEN_PIPE = 109
const ERROR_NO_DATA = 232

/**
 * Parent-side pipe read: PeekNamedPipe + ReadFile → PassThrough.
 * Anonymous Win32 pipe HANDLEs are not libuv fds (_open_osfhandle → UNKNOWN/EBADF).
 */
function handleToReadable(handleVal: number): PassThrough {
  const api = win32()
  const pt = new PassThrough()
  ignoreBenignStreamErrors(pt)
  let stopped = false
  const buf = Buffer.alloc(8192)

  const stop = (): void => {
    if (stopped) return
    stopped = true
    try {
      api.CloseHandle(handleVal)
    } catch {
      /* ignore */
    }
    if (!pt.destroyed) {
      try {
        pt.end()
      } catch {
        /* ignore */
      }
    }
  }

  const pump = (): void => {
    if (stopped || pt.destroyed) return
    const avail: Record<string, unknown> = {}
    const peekOk = api.PeekNamedPipe(handleVal, null, 0, null, avail, null)
    if (!peekOk) {
      stop()
      return
    }
    const nAvail = (avail.value as number) | 0
    if (nAvail > 0) {
      const toRead = Math.min(nAvail, buf.length)
      const nread: Record<string, unknown> = {}
      const ok = api.ReadFile(handleVal, buf, toRead, nread, null)
      if (!ok) {
        stop()
        return
      }
      const got = (nread.value as number) | 0
      if (got > 0) {
        pt.write(Buffer.from(buf.subarray(0, got)))
      }
    }
    setImmediate(pump)
  }
  setImmediate(pump)

  pt.on('close', stop)
  return pt
}

/** Parent-side pipe write: WriteFile on HANDLE. */
function handleToWritable(handleVal: number): Writable {
  const api = win32()
  let closed = false

  const closeHandle = (): void => {
    if (closed) return
    closed = true
    try {
      api.CloseHandle(handleVal)
    } catch {
      /* ignore */
    }
  }

  const w = new Writable({
    write(chunk, _enc, cb) {
      if (closed) {
        cb(new Error('stdin pipe closed'))
        return
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
      let offset = 0
      while (offset < buf.length) {
        const nwritten: Record<string, unknown> = {}
        const slice = buf.subarray(offset)
        const ok = api.WriteFile(handleVal, slice, slice.length, nwritten, null)
        if (!ok) {
          const err = api.GetLastError()
          if (err === ERROR_BROKEN_PIPE || err === ERROR_NO_DATA) {
            closeHandle()
            cb(new Error('EPIPE'))
            return
          }
          cb(new Error(win32Error('WriteFile')))
          return
        }
        offset += (nwritten.value as number) | 0
        if (((nwritten.value as number) | 0) === 0) break
      }
      cb()
    },
    final(cb) {
      closeHandle()
      cb()
    },
    destroy(err, cb) {
      closeHandle()
      cb(err ?? null)
    },
  })
  ignoreBenignStreamErrors(w)
  return w
}

// ── Restricting-SID resolution (win32 only) ───────────────────────────────

/**
 * Find the token's logon session SID (S-1-5-5-x-y, SE_GROUP_LOGON_ID) and
 * return it as a string. Returns null on any Win32 failure.
 */
function findLogonSidString(api: Win32Api, hToken: number): string | null {
  const needed: Record<string, unknown> = {}
  api.GetTokenInformation(hToken, TOKEN_GROUPS, null, 0, needed) // expected ERROR_INSUFFICIENT_BUFFER
  const size = (needed.value as number) | 0
  if (size <= 0) return null

  const buf = Buffer.alloc(size)
  const needed2: Record<string, unknown> = {}
  if (api.GetTokenInformation(hToken, TOKEN_GROUPS, buf, buf.length, needed2) === 0) {
    return null
  }

  const groupCount = buf.readUInt32LE(0)
  for (let i = 0; i < groupCount; i++) {
    const off = TOKEN_GROUPS_OFFSET + i * SID_AND_ATTRIBUTES_SIZE
    const sidPtr = Number(buf.readBigUInt64LE(off))
    const attrs = buf.readUInt32LE(off + 8)
    // >>> 0: JS bitwise & is signed 32-bit; SE_GROUP_LOGON_ID has bit 31 set.
    if (((attrs & SE_GROUP_LOGON_ID) >>> 0) !== (SE_GROUP_LOGON_ID >>> 0)) continue
    if (sidPtr === 0) continue

    const strOut: Record<string, unknown> = {}
    if (api.ConvertSidToStringSidW(sidPtr, strOut) === 0) return null
    const strPtr = strOut.value as number
    if (strPtr === 0) return null
    const sidStr = koffi.decode.string16(strPtr)
    api.LocalFree(strPtr)
    return sidStr
  }
  return null
}

/** Convert restricting-SID entries to binary PSIDs (ConvertStringSidToSidW). */
function convertRestrictingList(
  api: Win32Api,
  entries: RestrictingSidEntry[],
): { pointers: number[]; attributes: number[]; free: () => void } | null {
  const pointers: number[] = []
  const attributes: number[] = []
  const free = (): void => {
    for (const p of pointers) api.LocalFree(p)
  }
  for (const e of entries) {
    const sidOut: Record<string, unknown> = {}
    if (api.ConvertStringSidToSidW(e.sid, sidOut) === 0) {
      free()
      return null
    }
    const ptr = sidOut.value as number
    if (ptr === 0) {
      free()
      return null
    }
    pointers.push(ptr)
    attributes.push(e.attributes)
  }
  return { pointers, attributes, free }
}

/** Pack SID_AND_ATTRIBUTES[] (16-byte stride; per-entry Attributes). */
function packRestrictingSids(pointers: number[], attributes: number[]): Buffer {
  const buf = Buffer.alloc(SID_AND_ATTRIBUTES_SIZE * pointers.length)
  pointers.forEach((ptr, i) => {
    buf.writeBigUInt64LE(BigInt(ptr), SID_AND_ATTRIBUTES_SIZE * i)
    buf.writeUInt32LE(attributes[i], SID_AND_ATTRIBUTES_SIZE * i + 8)
  })
  return buf
}

/** Copy a PSID's bytes (8-byte header + 4 bytes per sub-authority). */
function copySidBytes(sidPtr: number): Buffer | null {
  if (!sidPtr) return null
  try {
    const len = win32().GetLengthSid(sidPtr)
    if (len <= 0) return null
    return Buffer.from(koffi.decode(sidPtr, 'uint8', len))
  } catch {
    return null
  }
}

/** Low integrity level via SetTokenInformation(TokenIntegrityLevel). */
function setLowIntegrity(api: Win32Api, hToken: number): boolean {
  const sidOut: Record<string, unknown> = {}
  if (api.ConvertStringSidToSidW(LOW_INTEGRITY_SID, sidOut) === 0) return false
  const sidPtr = sidOut.value as number
  if (sidPtr === 0) return false

  // TOKEN_MANDATORY_LABEL = SID_AND_ATTRIBUTES (Sid + Attributes).
  const label = Buffer.alloc(SID_AND_ATTRIBUTES_SIZE)
  label.writeBigUInt64LE(BigInt(sidPtr), 0)
  label.writeUInt32LE(SE_GROUP_INTEGRITY, 8)
  const ok = api.SetTokenInformation(hToken, TOKEN_INTEGRITY_LEVEL, label, label.length)
  api.LocalFree(sidPtr)
  return ok !== 0
}

/** Best-effort default DACL: one ACCESS_ALLOWED_ACE granting GENERIC_ALL to the first non-deny-only restricting SID. */
function setDefaultDacl(api: Win32Api, hToken: number, restrictSidPtr: number): boolean {
  const sidBytes = copySidBytes(restrictSidPtr)
  if (!sidBytes) return false
  const acl = buildDefaultDaclBytes(sidBytes)

  // TOKEN_DEFAULT_DACL = { PACL DefaultDacl } — a single pointer to the ACL.
  const aclRef = koffi.alloc('uint8', acl.length)
  koffi.encode(aclRef, 'uint8', acl, acl.length)
  const aclPtr = Number(koffi.address(aclRef))
  const td = Buffer.alloc(8)
  td.writeBigUInt64LE(BigInt(aclPtr), 0)
  const ok = api.SetTokenInformation(hToken, TOKEN_DEFAULT_DACL, td, td.length)
  koffi.free(aclRef)
  return ok !== 0
}

/** Hardening status exposed for the self-test. */
export interface TokenHardeningStatus {
  lowIntegrity: boolean
  defaultDacl: boolean
}

function applyTokenHardening(
  api: Win32Api,
  hToken: number,
  restrictSidPtr: number,
  opts?: { skipLowIl?: boolean },
): TokenHardeningStatus {
  const status: TokenHardeningStatus = { lowIntegrity: false, defaultDacl: false }
  if (!opts?.skipLowIl) {
    try {
      status.lowIntegrity = setLowIntegrity(api, hToken)
    } catch {
      /* best-effort */
    }
  }
  try {
    status.defaultDacl = setDefaultDacl(api, hToken, restrictSidPtr)
  } catch {
    /* best-effort */
  }
  return status
}

/** Read TokenElevation (DWORD) from a token; null on failure. */
function probeTokenElevation(api: Win32Api, hToken: number): boolean | null {
  const buf = Buffer.alloc(4)
  const needed: Record<string, unknown> = {}
  if (api.GetTokenInformation(hToken, TOKEN_ELEVATION, buf, buf.length, needed) === 0) {
    return null
  }
  return isTokenElevated(buf.readUInt32LE(0))
}

/**
 * Query whether the current process token is elevated. P4.3 uses this for
 * danger-full-access refusal enforcement.
 */
export function queryProcessElevation(): boolean | null {
  if (!IS_WIN32) return null
  const api = win32()
  const hProc = api.GetCurrentProcess()
  const tokenOut: Record<string, unknown> = {}
  if (api.OpenProcessToken(hProc, TOKEN_QUERY, tokenOut) === 0) return null
  const hToken = tokenOut.value as number
  const elevated = probeTokenElevation(api, hToken)
  api.CloseHandle(hToken)
  return elevated
}

// ── Token hardening self-test (worker-side fail-closed read-back) ────────

/** Parsed result of reading the worker's own token (self-test). */
export interface TokenHardeningRead {
  /** TokenUser (TOKEN_USER) SID string, or null if unreadable. */
  userSid: string | null
  /** TokenIntegrityLevel (TOKEN_INTEGRITY_LEVEL) SID string, or null if unreadable. */
  integritySid: string | null
  /** TokenGroups (TOKEN_GROUPS) entries (SID + SID_AND_ATTRIBUTES.Attributes). */
  groups: Array<{ sid: string; attributes: number }>
}

/**
 * Pure mismatch detection over an already-read token. Exported for the
 * plain-node selfcheck; the koffi read path is covered by the typecheck.
 * Contract: the token must be low integrity (S-1-16-4096) and carry the logon
 * session SID plus Everyone.
 * Conditional contract: Administrators deny-only is required only when
 * `opts.denyAdmin` is true. When `opts` is omitted the switch defaults to
 * denyAdminEnabled() (FATIAO_TOKEN_DENY_ADMIN=1), so the opt-in A/B shape is
 * asserted to actually be deny-only; the default shape has no Administrators
 * requirement (denyAdmin false → no mismatch, enabled or absent).
 */
export function evaluateTokenHardening(
  read: TokenHardeningRead,
  opts?: { denyAdmin?: boolean },
): { ok: boolean; mismatches: string[] } {
  const mismatches: string[] = []
  const denyAdmin = opts?.denyAdmin ?? denyAdminEnabled()

  if (read.integritySid !== LOW_INTEGRITY_SID) {
    mismatches.push(`integrity level not low (got ${read.integritySid ?? 'unreadable'})`)
  }

  const logonPresent = read.groups.some(
    (g) => ((g.attributes & SE_GROUP_LOGON_ID) >>> 0) === (SE_GROUP_LOGON_ID >>> 0),
  )
  const everyonePresent = read.groups.some((g) => g.sid === EVERYONE_SID)
  if (!logonPresent || !everyonePresent) {
    mismatches.push('logon/Everyone SID missing')
  }

  if (denyAdmin) {
    const admin = read.groups.find((g) => g.sid === ADMINISTRATORS_SID)
    if (!admin || (admin.attributes & SE_GROUP_USE_FOR_DENY_ONLY) === 0) {
      mismatches.push('administrators group missing or not deny-only (FATIAO_TOKEN_DENY_ADMIN=1)')
    }
  }

  return { ok: mismatches.length === 0, mismatches }
}

function readTokenInfo(api: Win32Api, hToken: number, infoClass: number): Buffer | null {
  const needed: Record<string, unknown> = {}
  api.GetTokenInformation(hToken, infoClass, null, 0, needed)
  const size = (needed.value as number) | 0
  if (size <= 0) return null
  const buf = Buffer.alloc(size)
  const needed2: Record<string, unknown> = {}
  if (api.GetTokenInformation(hToken, infoClass, buf, buf.length, needed2) === 0) return null
  return buf
}

function readSidStringAt(api: Win32Api, sidPtr: number): string | null {
  if (sidPtr === 0) return null
  const strOut: Record<string, unknown> = {}
  if (api.ConvertSidToStringSidW(sidPtr, strOut) === 0) return null
  const strPtr = strOut.value as number
  if (strPtr === 0) return null
  const sidStr = koffi.decode.string16(strPtr)
  api.LocalFree(strPtr)
  return sidStr
}

/** Read the current process token's user / groups for the self-test. */
function readTokenHardening(api: Win32Api): TokenHardeningRead {
  const read: TokenHardeningRead = { userSid: null, integritySid: null, groups: [] }
  const hProc = api.GetCurrentProcess()
  const tokenOut: Record<string, unknown> = {}
  if (api.OpenProcessToken(hProc, TOKEN_QUERY, tokenOut) === 0) return read
  const hToken = tokenOut.value as number

  const userBuf = readTokenInfo(api, hToken, TOKEN_USER)
  if (userBuf) read.userSid = readSidStringAt(api, Number(userBuf.readBigUInt64LE(0)))

  const ilBuf = readTokenInfo(api, hToken, TOKEN_INTEGRITY_LEVEL)
  if (ilBuf) read.integritySid = readSidStringAt(api, Number(ilBuf.readBigUInt64LE(0)))

  const groupsBuf = readTokenInfo(api, hToken, TOKEN_GROUPS)
  if (groupsBuf) {
    const groupCount = groupsBuf.readUInt32LE(0)
    for (let i = 0; i < groupCount; i++) {
      const off = TOKEN_GROUPS_OFFSET + i * SID_AND_ATTRIBUTES_SIZE
      const sidPtr = Number(groupsBuf.readBigUInt64LE(off))
      const attrs = groupsBuf.readUInt32LE(off + 8)
      const sid = readSidStringAt(api, sidPtr)
      if (sid) read.groups.push({ sid, attributes: attrs })
    }
  }

  api.CloseHandle(hToken)
  return read
}

/**
 * Worker-side fail-closed self-test: read the worker's own token and check it
 * was actually restricted. `read` is an injectable seam for the plain-node
 * selfcheck; when omitted the real token is read via GetTokenInformation.
 */
export function verifyTokenHardening(
  read?: TokenHardeningRead,
  opts?: { denyAdmin?: boolean },
): { ok: boolean; mismatches: string[] } {
  if (!IS_WIN32) return { ok: true, mismatches: [] }
  const r = read ?? readTokenHardening(win32())
  return evaluateTokenHardening(r, opts)
}

// ── Main export ───────────────────────────────────────────────────────────

/**
 * Spawn electron-as-node RPC child / restricted worker under a restricted access token.
 *
 * Token creation: OpenProcessToken → CreateRestrictedToken(flags, restricting SIDs).
 * Then hardening: low integrity level (fail-closed) + default DACL (best-effort).
 *
 * Spawn: CreateProcessAsUserW with anonymous pipes for stdio.
 * Parent pipe ends → Node streams via PeekNamedPipe/ReadFile/WriteFile (not CRT fd).
 */

/** Always-quote a CreateProcessAsUserW token. Inner `"` → `\"`. */
export function quoteWinArg(arg: string): string {
  return `"${arg.replace(/"/g, '\\"')}"`
}

/** Build `"exec" "script" ["arg" ...]` for lpCommandLine. */
export function buildRestrictedCmdLine(
  execPath: string,
  scriptPath: string,
  args: string[] = [],
): string {
  return [execPath, scriptPath, ...args].map(quoteWinArg).join(' ')
}

/**
 * @returns { ok: true, child, tokenHardening } on success, or { ok: false, message }.
 */
export function spawnRestrictedWorker(opts: {
  execPath: string
  workerPath: string
  env: Record<string, string | undefined>
  cwd?: string
  args?: string[]
}):
  | { ok: true; child: RestrictedChild; tokenHardening: TokenHardeningStatus }
  | { ok: false; message: string } {
  if (!IS_WIN32) {
    return { ok: false, message: 'spawnRestrictedWorker: Windows only' }
  }

  const { execPath, workerPath, env, cwd, args = [] } = opts
  const api = win32()

  // ── 1. Open current process token ──────────────────────────────────────
  const hProc = api.GetCurrentProcess()
  const tokenOut: Record<string, unknown> = {}
  const desiredAccess =
    TOKEN_DUPLICATE |
    TOKEN_ASSIGN_PRIMARY |
    TOKEN_QUERY |
    TOKEN_ADJUST_DEFAULT |
    TOKEN_ADJUST_SESSIONID

  if (api.OpenProcessToken(hProc, desiredAccess, tokenOut) === 0) {
    return { ok: false, message: win32Error('OpenProcessToken') }
  }
  // tokenOut.value holds the raw handle as intptr_t
  const hToken = tokenOut.value as number

  // ── 2. Create restricted token ─────────────────────────────────────────
  // FATIAO_TOKEN_FLAG_MASK (hex) overrides the default flag set.
  const flags = tokenFlags(parseTokenFlagMask(process.env.FATIAO_TOKEN_FLAG_MASK))
  // Restricting SIDs are only meaningful (and only safe) with WRITE_RESTRICTED:
  // without it they hang the worker before any output. The default flag set
  // (0x1) therefore skips them.
  const useRestrictingList = (flags & WRITE_RESTRICTED) !== 0

  let restrictSids: Buffer | null = null
  let restrictSidCount = 0
  let freeRestrictSids: (() => void) | null = null
  // First restricting SID (logon SID) — used for the default DACL ACE.
  let restrictSidPtr = 0
  let disableSids: Buffer | null = null
  let disableSidCount = 0
  let freeDisableSids: (() => void) | null = null

  if (useRestrictingList) {
    // sandboxMode/roots are not plumbed into spawn yet (P4.3), so the list
    // uses the danger-full-access shape — [logonSid, Everyone].
    const logonSid = findLogonSidString(api, hToken)
    if (logonSid === null) {
      api.CloseHandle(hToken)
      return {
        ok: false,
        message: 'CreateRestrictedToken prerequisite failed: no logon SID found',
      }
    }
    const converted = convertRestrictingList(
      api,
      buildRestrictingList('danger-full-access', { logonSid }),
    )
    if (converted === null) {
      api.CloseHandle(hToken)
      return { ok: false, message: win32Error('ConvertStringSidToSidW') }
    }
    restrictSids = packRestrictingSids(converted.pointers, converted.attributes)
    restrictSidCount = converted.pointers.length
    restrictSidPtr = converted.pointers[0]
    freeRestrictSids = converted.free
  }

  // SidsToDisable (Admins deny-only) is opt-in via FATIAO_TOKEN_DENY_ADMIN=1:
  // as the default it broke x64 shell child initialisation (0xC0000142, empty
  // stderr) while write isolation held without it.
  if (denyAdminEnabled()) {
    const disableConverted = convertRestrictingList(api, buildSidsToDisable())
    if (disableConverted === null) {
      freeRestrictSids?.()
      api.CloseHandle(hToken)
      return { ok: false, message: win32Error('ConvertStringSidToSidW') }
    }
    disableSids = packRestrictingSids(disableConverted.pointers, disableConverted.attributes)
    disableSidCount = disableConverted.pointers.length
    freeDisableSids = disableConverted.free
  }

  const restrictedOut: Record<string, unknown> = {}
  if (
    api.CreateRestrictedToken(
      hToken,
      flags,
      disableSidCount,
      disableSids,
      0,
      null,
      restrictSidCount,
      restrictSids,
      restrictedOut,
    ) === 0
  ) {
    freeRestrictSids?.()
    freeDisableSids?.()
    api.CloseHandle(hToken)
    return { ok: false, message: win32Error('CreateRestrictedToken') }
  }
  const hRestricted = restrictedOut.value as number

  // ── 2b. Hardening: low-IL fail-closed, DACL best-effort ──
  // FATIAO_TOKEN_NO_LOWIL=1 skips the low-IL call (debug escape hatch); when
  // skipped the fail-closed check below does not apply.
  const skipLowIl = process.env.FATIAO_TOKEN_NO_LOWIL === '1'
  const tokenHardening = applyTokenHardening(api, hRestricted, restrictSidPtr, { skipLowIl })
  freeRestrictSids?.()
  freeDisableSids?.()
  api.CloseHandle(hToken)

  if (!tokenHardening.lowIntegrity && !skipLowIl) {
    api.CloseHandle(hRestricted)
    return {
      ok: false,
      message: 'spawnRestrictedWorker: SetTokenInformation(TokenIntegrityLevel) failed',
    }
  }

  // ── 3. Create anonymous pipes for stdio ────────────────────────────────
  const sa: Record<string, unknown> = {
    nLength: SECURITY_ATTRIBUTES_SIZE,
    lpSecurityDescriptor: 0,
    bInheritHandle: 1,
  }

  const stdinOut: Record<string, unknown> = {}
  const stdinWriteOut: Record<string, unknown> = {}
  if (api.CreatePipe(stdinOut, stdinWriteOut, sa, 0) === 0) {
    api.CloseHandle(hRestricted)
    return { ok: false, message: win32Error('CreatePipe stdin') }
  }
  const hStdinRead = stdinOut.value as number // child reads from this
  const hStdinWrite = stdinWriteOut.value as number // parent writes to this

  // Ensure child read end is inheritable, parent write end is NOT
  api.SetHandleInformation(hStdinWrite, HANDLE_FLAG_INHERIT, 0)

  const stdoutReadOut: Record<string, unknown> = {}
  const stdoutWriteOut: Record<string, unknown> = {}
  if (api.CreatePipe(stdoutReadOut, stdoutWriteOut, sa, 0) === 0) {
    api.CloseHandle(hStdinRead)
    api.CloseHandle(hStdinWrite)
    api.CloseHandle(hRestricted)
    return { ok: false, message: win32Error('CreatePipe stdout') }
  }
  const hStdoutRead = stdoutReadOut.value as number // parent reads
  const hStdoutWrite = stdoutWriteOut.value as number // child writes

  api.SetHandleInformation(hStdoutRead, HANDLE_FLAG_INHERIT, 0)

  const stderrReadOut: Record<string, unknown> = {}
  const stderrWriteOut: Record<string, unknown> = {}
  if (api.CreatePipe(stderrReadOut, stderrWriteOut, sa, 0) === 0) {
    api.CloseHandle(hStdinRead)
    api.CloseHandle(hStdinWrite)
    api.CloseHandle(hStdoutRead)
    api.CloseHandle(hStdoutWrite)
    api.CloseHandle(hRestricted)
    return { ok: false, message: win32Error('CreatePipe stderr') }
  }
  const hStderrRead = stderrReadOut.value as number // parent reads
  const hStderrWrite = stderrWriteOut.value as number // child writes

  api.SetHandleInformation(hStderrRead, HANDLE_FLAG_INHERIT, 0)

  // ── 4. Build STARTUPINFO ───────────────────────────────────────────────
  const startupInfo: Record<string, unknown> = {
    cb: koffi.sizeof(STARTUPINFOW),
    lpReserved: 0,
    lpDesktop: 0,
    lpTitle: 0,
    dwX: 0,
    dwY: 0,
    dwXSize: 0,
    dwYSize: 0,
    dwXCountChars: 0,
    dwYCountChars: 0,
    dwFillAttribute: 0,
    dwFlags: STARTF_USESTDHANDLES,
    wShowWindow: 0,
    cbReserved2: 0,
    lpReserved2: 0,
    hStdInput: hStdinRead,
    hStdOutput: hStdoutWrite,
    hStdError: hStderrWrite,
  }

  // ── 5. Build environment block ─────────────────────────────────────────
  const envBlock = buildEnvBlock(env)

  // ── 6. Build command line ──────────────────────────────────────────────
  // CreateProcessAsUserW: lpCommandLine is modifiable (LPWSTR not LPCWSTR),
  // but koffi passes str16 as const. Should still work in practice for simple paths.
  const cmdLine = buildRestrictedCmdLine(execPath, workerPath, args)

  // ── 7. CreateProcessAsUserW ────────────────────────────────────────────
  const procInfo: Record<string, unknown> = {}

  const createFlags = CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW
  // Pass explicit application name (str16 cannot be null via koffi); args in cmdLine.
  const ret = api.CreateProcessAsUserW(
    hRestricted,
    execPath,
    cmdLine,
    null,
    null,
    1,
    createFlags,
    envBlock,
    cwd ?? process.cwd(),
    startupInfo,
    procInfo,
  )

  // Close restricted token handle — no longer needed after spawn
  api.CloseHandle(hRestricted)

  // Close child-side pipe handles on parent side
  api.CloseHandle(hStdinRead)
  api.CloseHandle(hStdoutWrite)
  api.CloseHandle(hStderrWrite)

  if (ret === 0) {
    // Clean up parent pipe ends on failure
    api.CloseHandle(hStdinWrite)
    api.CloseHandle(hStdoutRead)
    api.CloseHandle(hStderrRead)
    // Close process/thread handles in procInfo if any
    if (procInfo.hProcess) api.CloseHandle(procInfo.hProcess as number)
    if (procInfo.hThread) api.CloseHandle(procInfo.hThread as number)
    return { ok: false, message: win32Error('CreateProcessAsUserW') }
  }

  const hProcess = procInfo.hProcess as number
  const hThread = procInfo.hThread as number
  const pid = procInfo.dwProcessId as number

  // Close thread handle — keep process handle for kill/wait
  api.CloseHandle(hThread)

  // ── 8. Wrap parent pipe ends as Node streams (Win32 I/O, not CRT fd) ──
  const stdinStream = handleToWritable(hStdinWrite)
  const stdoutStream = handleToReadable(hStdoutRead)
  const stderrStream = handleToReadable(hStderrRead)

  // ── 9. Build RestrictedChild ───────────────────────────────────────────
  let disposed = false
  let exitCallbacks: Array<(code: number | null, signal: string | null) => void> = []
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let exitCalled = false

  const fireExit = (code: number | null, signal: string | null): void => {
    if (exitCalled) return
    exitCalled = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    for (const cb of exitCallbacks) {
      try {
        cb(code, signal)
      } catch {
        // swallow
      }
    }
    exitCallbacks = []
  }

  // Poll for process exit
  pollTimer = setInterval(() => {
    const codeOut: Record<string, unknown> = {}
    api.GetExitCodeProcess(hProcess, codeOut)
    const code = codeOut.value as number
    if (code !== STILL_ACTIVE) {
      fireExit(code, null)
    }
  }, 100)

  const child: RestrictedChild = {
    pid,
    writeStdin(data: string) {
      if (disposed) return
      stdinStream.write(data)
    },
    stdout: stdoutStream,
    stderr: stderrStream,
    kill() {
      if (disposed) return
      api.TerminateProcess(hProcess, 1)
    },
    onExit(cb) {
      exitCallbacks.push(cb)
    },
    offExit(cb) {
      const i = exitCallbacks.indexOf(cb)
      if (i >= 0) exitCallbacks.splice(i, 1)
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      // destroy closes underlying Win32 HANDLEs (once).
      safeDestroy(stdinStream)
      safeDestroy(stdoutStream)
      safeDestroy(stderrStream)
      try {
        api.CloseHandle(hProcess)
      } catch {
        /* ignore */
      }
      // fire exit if never fired
      fireExit(null, 'disposed')
    },
  }

  return { ok: true, child, tokenHardening }
}
