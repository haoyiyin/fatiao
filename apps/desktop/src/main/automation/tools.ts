// tools.ts — agent-facing `job` handler + host `automation.job` tool registration.
//
// Faithful TypeScript port of the agent-facing tool section of
// apps/desktop/resources/plugins/automation/backend.js + tools.json.

import { z } from 'zod'
import type { Observation, ToolDef } from '../tools/types'
import { register } from '../tools/registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import {
  DEFAULT_BOT_ID,
  MIN_PLUGIN_INTERVAL_MS,
  WEEKDAY_ALIASES,
  getDataRoot,
  isSafeSlug,
  listPluginJobs,
  ownSlug,
  patchPluginJob,
  removePluginJob,
  requireOwnedJob,
  upsertJobOp,
  upsertPluginJob,
  type PluginJob,
} from './store'
import { fireAgentJob, firePluginJob } from './scheduler'

const JOB_TOOL_ACTIONS = ['list', 'get', 'create', 'update', 'delete', 'enable', 'disable', 'run']
const SCHEDULE_KINDS = ['interval', 'daily', 'weekly', 'once']
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MAX_JOB_NAME_CHARS = 200
const MAX_GOAL_CHARS = 8000

function pick(args: Record<string, unknown>, key: string): unknown {
  const hit = args[key]
  if (hit !== undefined && hit !== null) return hit
  const camel = key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
  const camelHit = args[camel]
  if (camelHit !== undefined && camelHit !== null) return camelHit
  const snake = key.replace(/-/g, '_')
  const snakeHit = args[snake]
  return snakeHit === null ? undefined : snakeHit
}

function clip(text: unknown, max: number): string {
  const s = typeof text === 'string' ? text : ''
  return s.length > max ? s.slice(0, max) + '…' : s
}

function isoOrNull(ms: unknown): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function fmtSchedule(s: any): string {
  if (!s || typeof s !== 'object') return '—'
  if (s.kind === 'interval') {
    const mins = Math.max(1, Math.round((s.intervalMs || MIN_PLUGIN_INTERVAL_MS) / 60000))
    return `every ${mins} minute(s)`
  }
  if (s.kind === 'daily') return `daily ${s.dailyAt || ''}`.trim()
  if (s.kind === 'weekly') {
    const days = Array.isArray(s.days) ? s.days.map((d: number) => WEEKDAY_NAMES[d] ?? d).join(',') : ''
    return `weekly ${days} ${s.at || ''}`.trim()
  }
  if (s.kind === 'once') return `once ${s.at || ''}`.trim()
  return String(s.kind)
}

function ownJobs(): PluginJob[] {
  return listPluginJobs().filter((j) => j.pluginSlug === ownSlug())
}

function summarizeJob(job: PluginJob): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: job.id,
    type: job.kind,
    schedule: fmtSchedule(job.schedule),
    enabled: job.enabled === true,
    lastRunAt: isoOrNull(job.lastRunAt),
    lastStatus: job.lastStatus ?? null,
    runCount: Array.isArray(job.runs) ? job.runs.length : 0,
  }
  const name = typeof (job as any).name === 'string' ? (job as any).name : ''
  if (name) out.name = name
  if (job.botId && job.botId !== DEFAULT_BOT_ID) out.botId = job.botId
  if (job.targetSession === 'new') out.targetSession = 'new'
  if (job.kind === 'agent') {
    out.goal = clip(job.goal, 200)
    if (job.skillSlug) out.skill = job.skillSlug
  } else {
    out.tool = job.toolName
  }
  return out
}

function describeJob(job: PluginJob): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...summarizeJob(job),
    schedule: fmtSchedule(job.schedule),
    scheduleRaw: job.schedule,
  }
  if (job.kind === 'agent') {
    out.goal = typeof job.goal === 'string' ? job.goal : ''
    out.skill = job.skillSlug ?? null
    out.permission = job.permissionMode?.approvals ?? 'skip'
  } else {
    out.args = job.args ?? {}
  }
  return out
}

function recentRunsOf(job: PluginJob): Record<string, unknown>[] {
  const runs = Array.isArray(job.runs) ? job.runs : []
  return runs.slice(-5).map((r) => {
    const row: Record<string, unknown> = { at: isoOrNull(r.at), status: r.status }
    if (typeof r.message === 'string' && r.message) row.message = r.message
    if (typeof r.sessionId === 'string' && r.sessionId) row.sessionId = r.sessionId
    return row
  })
}

function ownIdsHint(): string {
  let ids: string[] = []
  try {
    ids = ownJobs().map((j) => j.id)
  } catch {
    return '（暂时读不到任务列表，请稍后再试）'
  }
  return ids.length > 0
    ? `当前可用的 job-id：${ids.join(', ')}`
    : '当前没有任何定时任务，先用 action:"create" 新建。'
}

function ownedJobOf(args: Record<string, unknown>): { job: PluginJob } | { error: { ok: false; message: string } } {
  const raw = pick(args, 'job-id')
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id) {
    return {
      error: { ok: false, message: `这个 action 需要 job-id；请先用 action:"list" 取 id。${ownIdsHint()}` },
    }
  }
  try {
    return { job: requireOwnedJob(id) }
  } catch {
    return { error: { ok: false, message: `找不到 job-id "${id}"（或它不属于本插件）；${ownIdsHint()}` } }
  }
}

function normalizeHHmm(raw: unknown): string | null {
  const s = String(raw == null ? '' : raw).trim()
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s)
  if (!m) return null
  return `${m[1].padStart(2, '0')}:${m[2]}`
}

function parseDaysOfWeek(raw: unknown): { days: number[] } | { error: { ok: false; message: string } } {
  const parts = Array.isArray(raw) ? raw.flat() : String(raw).split(/[,，;、\s]+/)
  const days: number[] = []
  for (const part of parts) {
    const token = String(part).trim().toLowerCase()
    if (!token) continue
    let day: number | undefined
    if (/^[0-6]$/.test(token)) day = Number(token)
    else day = WEEKDAY_ALIASES[token.slice(0, 3)]
    if (day === undefined) {
      return {
        error: {
          ok: false,
          message: `days 里无法识别 "${part}"；请用逗号分隔的星期数字 0=周日…6=周六（例如 "1,3,5" 表示周一/周三/周五）。`,
        },
      }
    }
    if (!days.includes(day)) days.push(day)
  }
  days.sort((a, b) => a - b)
  return { days }
}

function scheduleFromArgs(
  args: Record<string, unknown>,
  base: any,
): { schedule: Record<string, unknown> } | { error: { ok: false; message: string } } {
  const kindRaw = pick(args, 'schedule-kind')
  const kind = typeof kindRaw === 'string' ? kindRaw.trim().toLowerCase() : ''
  const baseKind = base && typeof base.kind === 'string' ? base.kind : ''
  const chosen = kind || baseKind
  if (!chosen) {
    return {
      error: {
        ok: false,
        message:
          '需要 schedule-kind：interval（每隔 N 分钟）/ daily（每天 HH:MM）/ weekly（每周几天的 HH:MM）/ once（一次性 ISO8601 时间）。',
      },
    }
  }
  if (!SCHEDULE_KINDS.includes(chosen)) {
    return {
      error: { ok: false, message: `schedule-kind 只能是 ${SCHEDULE_KINDS.join(' / ')}，收到 "${chosen}"。` },
    }
  }

  if (chosen === 'interval') {
    const raw = pick(args, 'every-minutes')
    let minutes: number
    if (raw === undefined || raw === '') {
      minutes =
        base && base.kind === 'interval'
          ? Math.max(1, Math.round((base.intervalMs || MIN_PLUGIN_INTERVAL_MS) / 60000))
          : 60
    } else {
      const n = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(n) || n <= 0) {
        return { error: { ok: false, message: `every-minutes 必须是正数（分钟），收到 "${String(raw)}"。` } }
      }
      minutes = Math.floor(n)
    }
    if (minutes < 1) minutes = 1
    return { schedule: { kind: 'interval', intervalMs: Math.max(minutes * 60000, MIN_PLUGIN_INTERVAL_MS) } }
  }

  if (chosen === 'daily') {
    const raw = pick(args, 'at')
    const at = raw === undefined ? (base && base.kind === 'daily' ? base.dailyAt : '09:00') : normalizeHHmm(raw)
    if (!at) {
      return { error: { ok: false, message: `at 必须写成 24 小时制 HH:MM（例如 09:30），收到 "${String(raw)}"。` } }
    }
    return { schedule: { kind: 'daily', dailyAt: at } }
  }

  if (chosen === 'weekly') {
    const rawDays = pick(args, 'days')
    let days: number[]
    if (rawDays === undefined) {
      days = base && base.kind === 'weekly' && Array.isArray(base.days) ? base.days.slice() : []
    } else {
      const parsed = parseDaysOfWeek(rawDays)
      if ('error' in parsed) return { error: parsed.error }
      days = parsed.days
    }
    if (days.length === 0) {
      return {
        error: {
          ok: false,
          message: 'weekly 需要 days：逗号分隔的星期数字 0=周日…6=周六（例如 "1,3,5" 表示周一/周三/周五）。',
        },
      }
    }
    const rawAt = pick(args, 'at')
    const at = rawAt === undefined ? (base && base.kind === 'weekly' ? base.at : '09:00') : normalizeHHmm(rawAt)
    if (!at) {
      return { error: { ok: false, message: `at 必须写成 24 小时制 HH:MM（例如 09:30），收到 "${String(rawAt)}"。` } }
    }
    return { schedule: { kind: 'weekly', days, at } }
  }

  // once
  const rawOnce = pick(args, 'once-at') !== undefined ? pick(args, 'once-at') : pick(args, 'at')
  const onceAt =
    rawOnce === undefined ? (base && base.kind === 'once' ? base.at : '') : String(rawOnce).trim()
  if (!onceAt) {
    return {
      error: {
        ok: false,
        message: 'once 需要 once-at：ISO8601 时间，例如 2026-10-01T09:00（本地时间）或 2026-10-01T09:00:00+08:00。',
      },
    }
  }
  if (Number.isNaN(Date.parse(onceAt))) {
    return {
      error: {
        ok: false,
        message: `once-at 解析不出时间（需要 ISO8601，例如 2026-10-01T09:00），收到 "${onceAt}"。`,
      },
    }
  }
  if (rawOnce !== undefined && Date.parse(onceAt) <= Date.now()) {
    return {
      error: {
        ok: false,
        message: `once-at 必须是将来时间（收到 "${onceAt}"，已经过去）。要立刻跑一次请用 action:"run"。`,
      },
    }
  }
  return { schedule: { kind: 'once', at: onceAt } }
}

function nameFromArgs(args: Record<string, unknown>): { present: boolean; name?: string } | { error: { ok: false; message: string } } {
  const raw = pick(args, 'name')
  if (raw === undefined) return { present: false }
  const name = String(raw).trim()
  if (name.length > MAX_JOB_NAME_CHARS) {
    return { error: { ok: false, message: `name 最长 ${MAX_JOB_NAME_CHARS} 字符（当前 ${name.length}）。` } }
  }
  return { present: true, name: name || undefined }
}

function skillFromArgs(args: Record<string, unknown>): { skillSlug: string | null | undefined } | { error: { ok: false; message: string } } {
  const raw = pick(args, 'skill')
  if (raw === undefined) return { skillSlug: undefined }
  const skill = String(raw).trim()
  if (!skill || skill === 'none' || skill === 'null' || skill === '-') return { skillSlug: null }
  if (!isSafeSlug(skill)) {
    return {
      error: {
        ok: false,
        message: `skill 必须是技能 slug（小写字母/数字/连字符，例如 daily-digest），收到 "${skill}"；清除绑定请传 "" 或 none。`,
      },
    }
  }
  return { skillSlug: skill }
}

function permissionFromArgs(args: Record<string, unknown>): { permissionMode: { approvals: 'auto' | 'skip' } } | { error: { ok: false; message: string } } {
  const raw = pick(args, 'permission')
  if (raw === undefined || raw === '') return { permissionMode: { approvals: 'skip' } }
  const v = String(raw).trim().toLowerCase()
  if (v !== 'skip' && v !== 'auto') {
    return {
      error: { ok: false, message: `permission 只能是 skip（跳过审批，默认）或 auto（自动审批），收到 "${String(raw)}"。` },
    }
  }
  return { permissionMode: { approvals: v } }
}

function enabledFromArgs(args: Record<string, unknown>, fallback: boolean): { enabled: boolean } | { error: { ok: false; message: string } } {
  const raw = pick(args, 'enabled')
  if (raw === undefined || raw === '') return { enabled: fallback }
  if (typeof raw === 'boolean') return { enabled: raw }
  if (raw === 'true') return { enabled: true }
  if (raw === 'false') return { enabled: false }
  return { error: { ok: false, message: `enabled 必须是 true / false，收到 "${String(raw)}"。` } }
}

// ── Actions ──

async function jobToolCreate(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const goalRaw = pick(args, 'goal')
  const goal = typeof goalRaw === 'string' ? goalRaw.trim() : ''
  if (!goal) {
    return {
      ok: false,
      message:
        'create needs a goal (a non-empty task description, ≤8000 chars): say what to do and what to produce — scheduled jobs run unattended. ' +
        'create 需要 goal（非空的任务描述，≤8000 字符）：写清要做什么、产出什么，定时任务无人值守运行。',
    }
  }
  if (goal.length > MAX_GOAL_CHARS) {
    return { ok: false, message: `goal 最长 ${MAX_GOAL_CHARS} 字符（当前 ${goal.length}）。` }
  }
  const nameRes = nameFromArgs(args)
  if ('error' in nameRes) return nameRes.error
  const skillRes = skillFromArgs(args)
  if ('error' in skillRes) return skillRes.error
  const permRes = permissionFromArgs(args)
  if ('error' in permRes) return permRes.error
  const enabledRes = enabledFromArgs(args, true)
  if ('error' in enabledRes) return enabledRes.error
  const sched = scheduleFromArgs(args, null)
  if ('error' in sched) return sched.error

  const job = await upsertJobOp({
    kind: 'agent',
    name: nameRes.name,
    goal,
    skillSlug: skillRes.skillSlug,
    schedule: sched.schedule,
    enabled: enabledRes.enabled,
    permissionMode: permRes.permissionMode,
  })
  return {
    ok: true,
    id: job.id,
    job: summarizeJob(job),
    message: `已创建定时任务 ${job.id}（${fmtSchedule(job.schedule)}，${job.enabled ? '已启用' : '已停用'}）。`,
  }
}

async function jobToolUpdate(args: Record<string, unknown>, job: PluginJob): Promise<Record<string, unknown>> {
  if (job.kind !== 'agent') {
    return {
      ok: false,
      message: `任务 ${job.id} 是 kind:"plugin" 的类型（由插件工具调用驱动），本工具只能编辑 agent 定时任务（kind:"agent"）；请在自动化页面编辑它。`,
    }
  }
  const patch: Record<string, unknown> = {}
  const goalRaw = pick(args, 'goal')
  if (goalRaw !== undefined) {
    const goal = typeof goalRaw === 'string' ? goalRaw.trim() : ''
    if (!goal) return { ok: false, message: 'goal 不能为空（不改动 goal 就省略这个字段）。' }
    if (goal.length > MAX_GOAL_CHARS) {
      return { ok: false, message: `goal 最长 ${MAX_GOAL_CHARS} 字符（当前 ${goal.length}）。` }
    }
    patch.goal = goal
  }
  const nameRes = nameFromArgs(args)
  if ('error' in nameRes) return nameRes.error
  if (nameRes.present) patch.name = nameRes.name
  const skillRes = skillFromArgs(args)
  if ('error' in skillRes) return skillRes.error
  if (skillRes.skillSlug !== undefined) patch.skillSlug = skillRes.skillSlug
  const permRes = permissionFromArgs(args)
  if ('error' in permRes) return permRes.error
  if (pick(args, 'permission') !== undefined) patch.permissionMode = permRes.permissionMode
  const enabledRaw = pick(args, 'enabled')
  if (enabledRaw !== undefined) {
    const enabledRes = enabledFromArgs(args, job.enabled)
    if ('error' in enabledRes) return enabledRes.error
    patch.enabled = enabledRes.enabled
  }
  const scheduleInput = ['schedule-kind', 'every-minutes', 'at', 'days', 'once-at'].some(
    (k) => pick(args, k) !== undefined,
  )
  if (scheduleInput) {
    const sched = scheduleFromArgs(args, job.schedule)
    if ('error' in sched) return sched.error
    patch.schedule = sched.schedule
  }
  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      message:
        'update 没有要修改的字段：至少给出 goal / name / skill / schedule-kind（含 every-minutes、at、days、once-at）/ enabled / permission 之一。',
    }
  }
  const merged = { ...job, ...patch, id: job.id, kind: 'agent', pluginSlug: ownSlug() }
  const saved = upsertPluginJob(merged)
  return {
    ok: true,
    id: saved.id,
    job: summarizeJob(saved),
    message: `已更新定时任务 ${saved.id}（${fmtSchedule(saved.schedule)}，${saved.enabled ? '已启用' : '已停用'}）。`,
  }
}

function jobToolDelete(job: PluginJob): Record<string, unknown> {
  const removed = removePluginJob(job.id)
  if (!removed) return { ok: false, message: `删除失败：找不到 job-id "${job.id}"。${ownIdsHint()}` }
  return { ok: true, id: job.id, deleted: true, message: `已删除定时任务 ${job.id}。` }
}

function jobToolSetEnabled(job: PluginJob, enabled: boolean): Record<string, unknown> {
  const saved = patchPluginJob(job.id, { enabled })
  if (!saved) return { ok: false, message: `找不到 job-id "${job.id}"。${ownIdsHint()}` }
  return {
    ok: true,
    id: saved.id,
    enabled: saved.enabled === true,
    job: summarizeJob(saved),
    message: `${saved.enabled ? '已启用' : '已停用'}定时任务 ${saved.id}。`,
  }
}

function jobToolRun(job: PluginJob): Record<string, unknown> {
  const p = job.kind === 'agent' ? fireAgentJob(job.id, { force: true }) : firePluginJob(job.id, { force: true })
  if (p && typeof p.catch === 'function') p.catch(() => {})
  return {
    ok: true,
    started: true,
    jobId: job.id,
    name: (job as any).name,
    note: `定时任务 ${job.id} 已在一个全新的任务会话中立刻启动，后台运行（可能要几分钟）；本工具不等待结果，成功/失败会写进该任务的运行记录（get 可查看）。`,
  }
}

export async function executeJobTool(rawArgs: unknown, ctx?: unknown): Promise<Record<string, unknown>> {
  void ctx
  try {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}
    const actionRaw = pick(args, 'action')
    const action = typeof actionRaw === 'string' ? actionRaw.trim().toLowerCase() : ''
    if (!action) {
      return { ok: false, message: `action 必填，可选：${JOB_TOOL_ACTIONS.join(' / ')}。` }
    }
    if (!JOB_TOOL_ACTIONS.includes(action)) {
      return { ok: false, message: `无法识别的 action "${action}"；可选：${JOB_TOOL_ACTIONS.join(', ')}。` }
    }
    if (!getDataRoot()) {
      return { ok: false, message: '任务存储尚未就绪（dataRoot 未初始化），请稍后再试。' }
    }

    if (action === 'list') {
      const jobs = ownJobs()
      return { ok: true, count: jobs.length, jobs: jobs.map(summarizeJob) }
    }
    if (action === 'create') return await jobToolCreate(args)

    const owned = ownedJobOf(args)
    if ('error' in owned) return owned.error
    const job = owned.job
    if (action === 'get') {
      return { ok: true, id: job.id, job: describeJob(job), recentRuns: recentRunsOf(job) }
    }
    if (action === 'update') return await jobToolUpdate(args, job)
    if (action === 'delete') return jobToolDelete(job)
    if (action === 'enable') return jobToolSetEnabled(job, true)
    if (action === 'disable') return jobToolSetEnabled(job, false)
    return jobToolRun(job)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return { ok: false, message: `定时任务操作失败：${message}` }
  }
}

// ── Host tool registration (automation.job) ──

const AUTOMATION_JOB_DESCRIPTION =
  '管理本应用的定时自动化任务（定时任务 / scheduled automations）。一个 job = 一段 goal（可选绑定一个 skill），按日程在一个全新的任务会话里反复执行；到点后无人值守运行，所以 goal 必须自包含（写清目标、范围、产出）。Actions: list（列出本插件全部任务及其 job-id）、get（按 job-id 取一个任务 + 最近 5 次运行记录）、create（新建，需要 goal + schedule-kind）、update（按 job-id 修改，只改传入的字段）、delete（删除）、enable / disable（启用 / 停用）、run（立刻在新会话里执行一次，不等待完成）。Schedule kinds: interval（每隔 every-minutes 分钟跑一次，最小 1 分钟）、daily（每天 at \'HH:MM\' 本地时间）、weekly（每周 days 里的星期几，days 是逗号分隔的星期数字 0=周日…6=周六，at \'HH:MM\'）、once（只跑一次，once-at 为 ISO8601 时间）。返回 {ok:true, ...} 或 {ok:false, message}；message 会说明需要修正的字段，或列出当前可用的 job-id。'

export const AutomationJobSchema = z.object({
  action: z
    .enum(['list', 'get', 'create', 'update', 'delete', 'enable', 'disable', 'run'])
    .describe('要执行的操作：list 列出全部任务（含 job-id）；get 取单个任务 + 最近 5 次运行；create 新建；update 修改；delete 删除；enable / disable 启用 / 停用；run 立刻执行一次（新建会话，不等待完成）。'),
  'job-id': z.string().optional().describe('任务 id（list / get 返回的 id）。get、update、delete、enable、disable、run 必填。'),
  name: z.string().optional().describe('任务短名（自动化页面显示的名字，也是运行产生的会话标题）。可选，≤200 字符；留空则用 goal 的第一行。'),
  goal: z.string().optional().describe('要执行的任务描述（create 必填，≤8000 字符）。定时任务无人值守运行，请自包含地写清目标与产出。'),
  skill: z.string().optional().describe('可选：给任务绑定一个技能 slug（小写字母 / 数字 / 连字符）。update 时传空字符串或 none 表示清除技能绑定。'),
  'schedule-kind': z.enum(['interval', 'daily', 'weekly', 'once']).optional().describe('日程类型：interval 每隔 N 分钟 / daily 每天某时刻 / weekly 每周某几天的某时刻 / once 一次性。create 必填。'),
  'every-minutes': z.number().optional().describe('interval 用：每多少分钟跑一次（默认 60，最小 1 分钟，低于 1 分钟会被抬到 1 分钟）。'),
  at: z.string().optional().describe('daily / weekly 用：本地时间 HH:MM，例如 09:30（默认 09:00）。'),
  days: z.string().optional().describe('weekly 用：逗号分隔的星期数字 0=周日…6=周六，例如 "1,3,5" 表示周一 / 周三 / 周五（也接受 mon,wed,fri）。'),
  'once-at': z.string().optional().describe('once 用：ISO8601 时间，例如 2026-10-01T09:00（本地时间）或 2026-10-01T09:00:00+08:00。'),
  enabled: z.boolean().optional().describe('是否启用（create 默认 true）。停用的任务不会被日程触发，但仍可用 run 手动执行。'),
  permission: z.enum(['skip', 'auto']).optional().describe('运行权限模式：skip 跳过审批（默认）/ auto 自动审批。'),
})

export const automationJobTool: ToolDef = {
  name: 'automation.job',
  description: AUTOMATION_JOB_DESCRIPTION,
  schema: AutomationJobSchema,
  fn: async (args: unknown): Promise<Observation> => {
    const ctx = { sessionId: getCurrentAgentSessionId() }
    const result = await executeJobTool(args, ctx)
    if (result.ok === true) return { ok: true, value: result }
    return { ok: false, message: typeof result.message === 'string' ? result.message : 'automation.job failed' }
  },
}

export const AUTOMATION_TOOL_NAMES = ['automation.job'] as const
export const AUTOMATION_TOOLS: ToolDef[] = [automationJobTool]

export function registerAutomationTools(): void {
  for (const def of AUTOMATION_TOOLS) register(def)
}
