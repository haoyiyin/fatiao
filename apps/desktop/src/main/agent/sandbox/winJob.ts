import koffi from 'koffi'

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
const JobObjectExtendedLimitInformation = 9
const PROCESS_SET_QUOTA = 0x0100
const PROCESS_TERMINATE = 0x0001

export type JobHandle = { kind: 'job'; handle: unknown } | { kind: 'noop' }

// ── Lazy kernel32 bindings (x64 only) ────────────────────────────────────
type K32Fns = {
  CreateJobObjectW: (lpJobAttributes: unknown, lpName: string | null) => unknown
  SetInformationJobObject: (hJob: unknown, infoClass: number, lpInfo: unknown, cbBuf: number) => number
  OpenProcess: (dwDesiredAccess: number, bInheritHandle: number, dwProcessId: number) => unknown
  AssignProcessToJobObject: (hJob: unknown, hProcess: unknown) => number
  CloseHandle: (hObject: unknown) => number
}

let _k32: K32Fns | null = null

function k32(): K32Fns {
  if (_k32) return _k32
  const lib = koffi.load('kernel32.dll')
  _k32 = {
    CreateJobObjectW: lib.func('CreateJobObjectW', 'void *', ['void *', 'str16']),
    SetInformationJobObject: lib.func('SetInformationJobObject', 'int32', [
      'void *',
      'int32',
      'void *',
      'uint32',
    ]),
    OpenProcess: lib.func('OpenProcess', 'void *', ['uint32', 'int32', 'uint32']),
    AssignProcessToJobObject: lib.func('AssignProcessToJobObject', 'int32', [
      'void *',
      'void *',
    ]),
    CloseHandle: lib.func('CloseHandle', 'int32', ['void *']),
  }
  return _k32
}

/** Create job with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. noop on non-win32. */
export function createKillOnCloseJob(nameHint?: string): JobHandle {
  if (process.platform !== 'win32') return { kind: 'noop' }

  const { CreateJobObjectW, SetInformationJobObject, CloseHandle } = k32()

  const hJob = CreateJobObjectW(null, null)
  if (!hJob) {
    throw new Error('CreateJobObjectW failed')
  }

  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION: 144 bytes on x64.
  // LimitFlags field at offset 16 (after two LARGE_INTEGER, 4-byte DWORD).
  const info = Buffer.alloc(144)
  info.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16)

  const ret = SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, info, info.length)
  if (ret === 0) {
    CloseHandle(hJob)
    throw new Error('SetInformationJobObject failed')
  }

  return { kind: 'job', handle: hJob }
}

/** Assign process id to job. noop on non-win32 (returns ok). */
export function assignPidToJob(
  job: JobHandle,
  pid: number,
): { ok: true } | { ok: false; message: string } {
  if (job.kind === 'noop') return { ok: true }

  const { OpenProcess, AssignProcessToJobObject, CloseHandle } = k32()

  const hProcess = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid)
  if (!hProcess) {
    return { ok: false, message: `OpenProcess failed for pid ${pid}` }
  }

  const ret = AssignProcessToJobObject(job.handle, hProcess)
  CloseHandle(hProcess)

  if (ret === 0) {
    return { ok: false, message: `AssignProcessToJobObject failed for pid ${pid}` }
  }

  return { ok: true }
}

/** Close job handle. Processes remain in job until last handle closed → KILL_ON_JOB_CLOSE fires. */
export function closeJob(job: JobHandle): void {
  if (job.kind === 'noop') return
  const { CloseHandle } = k32()
  CloseHandle(job.handle)
}
