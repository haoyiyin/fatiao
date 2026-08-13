/**
 * 同一归一化命令的失败次数门 — bash 死循环硬终止。
 * 纯逻辑（零依赖），便于 selfcheck；bashGuard 接线。
 * 实例 per-run：每个 run 新建 bash tool，计数天然隔离。
 */
export const BASH_MAX_FAILURES = 8

export interface BashFailGate {
  /** 放行 true / 拦截 false */
  allow(command: string): boolean
  /** 记录结果：exitCode 0 = 成功清计数；其他（含 killed null）= 失败 +1 */
  record(command: string, exitCode: number | null): void
}

export function createBashFailGate(max: number = BASH_MAX_FAILURES): BashFailGate {
  const failures = new Map<string, number>()
  // 归一化：trim + 内部空白折叠。「改个空格再跑」不绕过。
  const key = (command: string): string => command.trim().replace(/\s+/g, ' ')
  return {
    allow(command) {
      return (failures.get(key(command)) ?? 0) < max
    },
    record(command, exitCode) {
      const k = key(command)
      if (exitCode === 0) failures.delete(k)
      else failures.set(k, (failures.get(k) ?? 0) + 1)
    },
  }
}
