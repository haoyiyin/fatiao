import { openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync, copyFileSync, chmodSync } from 'fs'
import { basename, dirname, join } from 'path'

// ── 用户可见输出的原子落盘 ──
// 用户点“导出/另存”后写出的文件此前是裸 writeFileSync / copyFileSync：崩溃或磁盘写满会留下
// 半截文件（用户看到“成功”却拿到损坏的产物），且默认权限受 umask 影响（可能 world-readable）。
// 统一走同目录 tmp → fsync → rename：rename 在同一文件系统内是原子的，目标要么是旧内容、要么是
// 完整新内容，不存在中间态。取消语义由调用方在写之前 return 保证，这里不改变。

/** tmp 名的自增序号，避免同一进程内并发写同一目标时互相踩。 */
let tmpCounter = 0

/** POSIX 下用户可见产物的默认权限：仅所有者可读写（Windows 忽略 mode，不报错）。 */
export const ATOMIC_FILE_MODE = 0o600

export interface WriteFileAtomicOptions {
  /** POSIX 权限位，默认 0o600。 */
  mode?: number
}

function tmpPathFor(absPath: string): string {
  tmpCounter += 1
  return join(dirname(absPath), `.${basename(absPath)}.${process.pid}.${tmpCounter}.tmp`)
}

/**
 * rename tmp → 目标。POSIX 上 rename 直接覆盖已存在的目标；Windows 上 rename 到已存在目标会抛
 * EPERM/EEXIST，必须先删目标再 rename。删除只发生在这里 —— 也就是 tmp 已经写完并 fsync 之后，
 * 所以“用户已确认覆盖”的分支不会在写失败时丢掉原文件。
 */
/** Synchronous bounded backoff for Windows lock retries (fs APIs here are sync). */
function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST'])

function commitTmp(tmp: string, absPath: string): void {
  // Windows: an existing target (or an AV/indexer transiently locking it) makes
  // renameSync fail with EPERM/EBUSY/EACCES. Retry the rename itself first —
  // NEVER unlink the destination blindly: if the second rename then fails,
  // the user's original file would be destroyed.
  let lastErr: unknown
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmp, absPath)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException).code
      if (!code || !TRANSIENT_LOCK_CODES.has(code)) throw err
      if (attempt < 5) sleepSyncMs(Math.min(20 * 2 ** attempt, 160))
    }
  }
  // Bounded retries exhausted: throw WITHOUT unlinking the destination. The
  // tmp file is fully written; the caller's cleanup removes tmp and the user's
  // original file stays intact for a later retry.
  throw lastErr
}

function cleanupTmp(tmp: string): void {
  try {
    unlinkSync(tmp)
  } catch {
    // swallow — tmp 可能还没创建，或已被 rename 走
  }
}

/** 原子写入：同目录 tmp → fsync → rename，失败清理 tmp 并抛原错。 */
export function writeFileAtomicSync(absPath: string, data: string | Buffer, opts?: WriteFileAtomicOptions): void {
  const tmp = tmpPathFor(absPath)
  const mode = opts?.mode ?? ATOMIC_FILE_MODE
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'w', mode)
    if (typeof data === 'string') writeSync(fd, data, null, 'utf8')
    else writeSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    commitTmp(tmp, absPath)
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // swallow — 保留原始错误
      }
    }
    cleanupTmp(tmp)
    throw err
  }
}

/** 原子复制：先 copy 到同目录 tmp，再按覆盖语义 rename；失败清理 tmp。 */
export function copyFileAtomicSync(srcPath: string, absPath: string, opts?: WriteFileAtomicOptions): void {
  const tmp = tmpPathFor(absPath)
  const mode = opts?.mode ?? ATOMIC_FILE_MODE
  try {
    copyFileSync(srcPath, tmp)
    // copyFileSync 复制源文件的模式位（受 umask 影响），不符合本模块「用户可见产物 0600」的约定，
    // 所以显式收敛一次；chmod 失败不拦：文件内容已就位，权限退化成源文件的模式也比丢产物好。
    try {
      chmodSync(tmp, mode)
    } catch {
      // swallow — 见上
    }
    const fd = openSync(tmp, 'r+')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    commitTmp(tmp, absPath)
  } catch (err) {
    cleanupTmp(tmp)
    throw err
  }
}
