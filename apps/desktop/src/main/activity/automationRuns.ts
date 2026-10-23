/**
 * automationRuns.ts — 自动化运行记录读取（lane B1，spec §4 B1.2）。
 *
 * 活动页的时间线要显示「自动化」这一路（§0.4 / §2.4 规则 4）。数据源不是主进程
 * 自己写的，而是 automation 包写的 `<dataRoot>/pluginJobs.json`：
 *
 *   { version: 1, items: [ { id, runs: [ { at, status, tool, sessionId, message } ] } ] }
 *
 * 形状出处：`resources/plugins/automation/backend.js` 的 `pluginJobsFilePath()`
 * （:189，`join(ensureDataRoot(), 'pluginJobs.json')`）、`loadPluginJobs()`
 * （:216，同样「缺文件/坏 JSON ⇒ []」）、以及写入侧的 `runs: input.runs ?? []`
 * （:297 / :313）。每个 job 的 runs 由包自己截到 50 条（MAX_PLUGIN_RUNS_HISTORY）。
 *
 * **只读**：本模块绝不写 pluginJobs.json，也绝不改 automation 包 —— 那是包的 SoR，
 * 主进程只是把它摊平成行。缺文件 / 坏 JSON / 权限问题一律回空数组，**永不 throw**
 * （活动页读不到就显示 `activity.empty`，不许白屏）。
 *
 * 只依赖 node 的 fs/path（不 import electron），自检可以纯 node 打。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 一条自动化运行（§2.3 的 AutomationRow）。 */
export interface AutomationRow {
  ts: number
  jobId: string
  status: string
  tool?: string
  sessionId?: string
  message?: string
}

/** §2.3：最多 200 条，最新在前。 */
export const AUTOMATION_MAX_ROWS = 200

const PLUGIN_JOBS_FILE = 'pluginJobs.json'

/** pluginJobs.json 的位置（与 automation 包的 pluginJobsFilePath 同一约定）。 */
export function pluginJobsFilePath(dataRoot: string): string {
  return join(dataRoot, PLUGIN_JOBS_FILE)
}

/**
 * 读 `<dataRoot>/pluginJobs.json`，摊平成 AutomationRow：
 *   ts = run.at、jobId = item.id、status 原样透传（`ok|fail|skipped|running`，
 *   未知的字符串也照样透传 —— 包是 SoR，主进程不替它编状态）。
 * 按 ts **降序**（最新在前）合并，再截到 `limit`。
 *
 * 任何异常（缺文件、坏 JSON、目录不存在、EISDIR）⇒ 空数组。
 */
export function readAutomationRuns(dataRoot: string, limit = AUTOMATION_MAX_ROWS): AutomationRow[] {
  const want = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : AUTOMATION_MAX_ROWS
  const raw = readPluginJobsRaw(dataRoot)
  // 顶层不是对象（缺文件、坏 JSON、`null`、数组、字符串）一律当「没有数据」。
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []

  const items = Array.isArray((raw as { items?: unknown }).items)
    ? (raw as { items: unknown[] }).items
    : []

  const rows: AutomationRow[] = []
  for (const entry of items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    const jobId = typeof item.id === 'string' ? item.id : ''
    if (!jobId) continue // 没有 id 的行没法回跳到任务，丢掉
    const runs = Array.isArray(item.runs) ? item.runs : []
    for (const runEntry of runs) {
      const row = pickRun(jobId, runEntry)
      if (row) rows.push(row)
    }
  }

  // 最新在前。ts 相同就按 jobId 升序，保证输出与文件里 item 的顺序无关（确定性）。
  rows.sort((a, b) => (b.ts - a.ts) || a.jobId.localeCompare(b.jobId))
  return rows.length > want ? rows.slice(0, want) : rows
}

/** 读 + 解析文件；坏 JSON / 读不到 ⇒ undefined（调用侧回空数组，绝不抛）。 */
function readPluginJobsRaw(dataRoot: string): unknown {
  try {
    const fp = pluginJobsFilePath(dataRoot)
    if (!existsSync(fp)) return undefined
    return JSON.parse(readFileSync(fp, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

/** 单条 run → 一行；不是对象、或 `at` 不是正数（没法排序）⇒ null（跳过）。 */
function pickRun(jobId: string, runEntry: unknown): AutomationRow | null {
  if (!runEntry || typeof runEntry !== 'object' || Array.isArray(runEntry)) return null
  const r = runEntry as Record<string, unknown>
  const at = typeof r.at === 'number' ? r.at : 0
  if (!(at > 0)) return null // 没有时刻的行落不进时间线
  const row: AutomationRow = {
    ts: at,
    jobId,
    status: typeof r.status === 'string' ? r.status : 'fail',
  }
  if (typeof r.tool === 'string' && r.tool) row.tool = r.tool
  if (typeof r.sessionId === 'string' && r.sessionId) row.sessionId = r.sessionId
  if (typeof r.message === 'string' && r.message) row.message = r.message
  return row
}
