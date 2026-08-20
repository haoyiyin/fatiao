/**
 * Map internal sandbox failure messages to short Chinese user-facing messages.
 * Raw technical detail stays in logs/diag — users see actionable Chinese.
 */

/** Matches sandboxed-worker / RPC-child exit lines. */
const EXIT_CODE_RE = /Worker exited with code (-?\d+)/

export function mapSandboxError(raw: string): string {
  // 1. Worker binary missing (rpc child / generic)
  if (raw.includes('Worker not found')) {
    return '沙箱子进程文件缺失，请重装应用或重新构建。'
  }

  // 2. Restricted token / spawn failures
  if (
    raw.includes('CreateRestrictedToken') ||
    raw.includes('CreateProcessAsUser') ||
    raw.includes('OpenProcessToken') ||
    raw.includes('spawnRestrictedWorker')
  ) {
    return '无法启动隔离规划进程（系统权限限制）。可暂时关闭沙箱模式排查，或检查安全软件拦截。'
  }

  // 3. Job object failures
  if (
    raw.includes('AssignProcessToJobObject') ||
    raw.includes('Job object') ||
    raw.includes('CreateJobObject') ||
    raw.includes('SetInformationJobObject')
  ) {
    return '无法应用作业隔离（可能被系统限制）。'
  }

  // 4. Worker unexpected exit — extract exit code if present
  const m = raw.match(EXIT_CODE_RE)
  if (m) {
    const tail = raw.slice((m.index ?? 0) + m[0].length).trim()
    if (tail) {
      const clean = tail.replace(/\r?\n/g, ' ').trim().slice(0, 160).trim()
      return `沙箱规划进程异常退出（代码 ${m[1]}）：${clean}`
    }
    return `沙箱规划进程异常退出（代码 ${m[1]}）。`
  }
  // Catch "exited without done"
  if (raw.includes('Worker exited without done') || raw.includes('without terminal event')) {
    return '沙箱规划进程异常退出。'
  }

  // 5. Generic spawn error / no pid
  if (
    raw.includes('Worker spawn error') ||
    raw.includes('Worker spawn produced no pid')
  ) {
    return '沙箱规划进程启动失败。'
  }

  // Fallback
  return raw
}
