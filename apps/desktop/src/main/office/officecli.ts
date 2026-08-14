import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'

// OfficeCLI 进程执行封装：路径解析、串行队列、退出清理。
// 本模块只提供函数，不在此接线生命周期（由 index.ts 调用 registerOfficecliLifecycle）。

/** 单次执行默认硬超时，与 bashGuard 的 120s 硬超时保持一致。 */
export const OFFICECLI_DEFAULT_TIMEOUT_MS = 120_000

/** execFile maxBuffer：HTML/二进制输出可能很大，给足余量避免截断。 */
const OFFICECLI_MAX_BUFFER = 64 * 1024 * 1024

/** stdout/stderr 字符串长度防御上限，避免异常输出撑爆主进程内存。 */
const OFFICECLI_MAX_OUTPUT_LENGTH = 32 * 1024 * 1024

/** 错误信息中携带的 stderr 摘录最大长度。 */
const OFFICECLI_STDERR_EXCERPT = 1000

export const OFFICE_BINARY_MISSING = 'E_OFFICE_BINARY_MISSING' as const

/** 二进制缺失专用错误，调用方据 code 映射到 IPC 错误。 */
export class OfficecliBinaryMissingError extends Error {
  readonly code = OFFICE_BINARY_MISSING

  constructor(binPath: string) {
    super(`OfficeCLI 二进制不存在：${binPath}`)
    this.name = 'OfficecliBinaryMissingError'
  }
}

/** 解析 OfficeCLI 二进制路径：打包后走 resources，开发态走应用目录 resources。 */
export function resolveOfficecliBin(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'officecli', 'officecli.exe')
    : join(app.getAppPath(), 'resources', 'officecli', 'officecli.exe')
}

export function officecliBinExists(): boolean {
  return existsSync(resolveOfficecliBin())
}

function capOutput(raw: string): string {
  return raw.length > OFFICECLI_MAX_OUTPUT_LENGTH
    ? raw.slice(0, OFFICECLI_MAX_OUTPUT_LENGTH)
    : raw
}

function stderrExcerpt(stderr: string): string {
  const trimmed = stderr.trim()
  if (!trimmed) return '(无 stderr 输出)'
  return trimmed.length > OFFICECLI_STDERR_EXCERPT
    ? `${trimmed.slice(0, OFFICECLI_STDERR_EXCERPT)}...`
    : trimmed
}

export interface RunOfficecliOptions {
  cwd?: string
  timeoutMs?: number
}

export interface OfficecliRunResult {
  stdout: string
  stderr: string
}

/**
 * 执行 OfficeCLI。不用 shell、隐藏窗口、默认 120s 硬超时。
 * 非零退出码或 stderr 含 error 时抛错，错误信息携带 stderr 摘录。
 */
export function runOfficecli(args: string[], opts?: RunOfficecliOptions): Promise<OfficecliRunResult> {
  const bin = resolveOfficecliBin()
  if (!existsSync(bin)) {
    return Promise.reject(new OfficecliBinaryMissingError(bin))
  }

  return new Promise<OfficecliRunResult>((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        cwd: opts?.cwd,
        timeout: opts?.timeoutMs ?? OFFICECLI_DEFAULT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: OFFICECLI_MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        const out = capOutput(stdout)
        const errOut = capOutput(stderr)

        if (error) {
          reject(
            new Error(
              `OfficeCLI 执行失败（exit: ${typeof error.code === 'number' ? error.code : 'unknown'}）：${stderrExcerpt(errOut)}`,
            ),
          )
          return
        }

        if (errOut.toLowerCase().includes('error')) {
          reject(new Error(`OfficeCLI 返回错误：${stderrExcerpt(errOut)}`))
          return
        }

        resolve({ stdout: out, stderr: errOut })
      },
    )
  })
}

// ── 同文件串行队列 ──
// 预览/编辑对同一文件可能并发触发多次 OfficeCLI 调用，串行化避免文件锁冲突。

const fileQueues = new Map<string, Promise<unknown>>()

/** 同一 absPath 的操作排队执行；前序失败不阻塞后续。 */
export function withFileLock<T>(absPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileQueues.get(absPath) ?? Promise.resolve()
  const run = prev.then(
    () => fn(),
    () => fn(),
  )
  fileQueues.set(absPath, run)
  return run.finally(() => {
    if (fileQueues.get(absPath) === run) {
      fileQueues.delete(absPath)
    }
  })
}

// ── 文件跟踪 + 退出清理 ──

const trackedOfficeFiles = new Set<string>()
let lifecycleRegistered = false

export function trackOfficeFile(absPath: string): void {
  trackedOfficeFiles.add(absPath)
}

export function untrackOfficeFile(absPath: string): void {
  trackedOfficeFiles.delete(absPath)
}

/**
 * 注册退出前清理：对每个 tracked 文件 best-effort 调用 `officecli close <abs>`。
 * 带 5s 超时、吞错、不阻塞退出。只导出，由 index.ts 接线。
 */
export function registerOfficecliLifecycle(): void {
  if (lifecycleRegistered) return
  lifecycleRegistered = true

  app.on('before-quit', () => {
    const files = Array.from(trackedOfficeFiles)
    if (files.length === 0) return

    void Promise.allSettled(
      files.map((absPath) =>
        runOfficecli(['close', absPath], { timeoutMs: 5000 }).catch(() => undefined),
      ),
    )
  })
}
