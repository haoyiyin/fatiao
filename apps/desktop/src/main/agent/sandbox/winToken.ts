/**
 * Windows restricted-token sandbox for agentWorker.
 *
 * Creates a restricted primary token from the current process token
 * (DISABLE_MAX_PRIVILEGE), then spawns the worker via CreateProcessAsUserW
 * with anonymous pipes for stdio.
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
  dispose: () => void
}

// ── Win32 constants ──────────────────────────────────────────────────────

const TOKEN_DUPLICATE = 0x0002
const TOKEN_ASSIGN_PRIMARY = 0x0001
const TOKEN_QUERY = 0x0008
const TOKEN_ADJUST_DEFAULT = 0x0080
const TOKEN_ADJUST_SESSIONID = 0x0100

const DISABLE_MAX_PRIVILEGE = 0x1

const SECURITY_ATTRIBUTES_SIZE = 24 // x64: 4 + pad(4) + 8 + 4 + pad(4)

const STARTF_USESTDHANDLES = 0x00000100
const CREATE_NO_WINDOW = 0x08000000
const CREATE_UNICODE_ENVIRONMENT = 0x00000400

const PROCESS_TERMINATE = 0x0001
const SYNCHRONIZE = 0x00100000

const STILL_ACTIVE = 259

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

// ── Main export ───────────────────────────────────────────────────────────

/**
 * Spawn electron-as-node agentWorker under a restricted access token.
 *
 * Token creation: OpenProcessToken → CreateRestrictedToken(DISABLE_MAX_PRIVILEGE).
 * The restricted token removes most privileges. Still Medium IL, same user SID.
 *
 * Spawn: CreateProcessAsUserW with anonymous pipes for stdio.
 * Parent pipe ends → Node streams via PeekNamedPipe/ReadFile/WriteFile (not CRT fd).
 *
 * @returns { ok: true, child } on success, or { ok: false, message } on failure.
 */
export function spawnRestrictedWorker(opts: {
  execPath: string
  workerPath: string
  env: Record<string, string | undefined>
  cwd?: string
}): { ok: true; child: RestrictedChild } | { ok: false; message: string } {
  if (!IS_WIN32) {
    return { ok: false, message: 'spawnRestrictedWorker: Windows only' }
  }

  const { execPath, workerPath, env, cwd } = opts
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
  const restrictedOut: Record<string, unknown> = {}
  if (
    api.CreateRestrictedToken(
      hToken, // wrap as void* for koffi
      DISABLE_MAX_PRIVILEGE,
      0,
      null,
      0,
      null,
      0,
      null,
      restrictedOut,
    ) === 0
  ) {
    api.CloseHandle(hToken)
    return { ok: false, message: win32Error('CreateRestrictedToken') }
  }
  api.CloseHandle(hToken)
  const hRestricted = restrictedOut.value as number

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
  const cmdLine = `"${execPath}" "${workerPath}"`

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

  return { ok: true, child }
}
