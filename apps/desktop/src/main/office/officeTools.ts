import { z } from 'zod'
import type { Observation, ToolDef } from '../tools/types'
import { register } from '../tools/registry'
import { runOfficecli, withFileLock, trackOfficeFile } from './officecli'
import { resolveSessionCwd } from '../session/store'
import { existsSync, realpathSync, statSync } from 'fs'
import { resolve, relative, isAbsolute, sep, extname } from 'path'

// Agent-facing office.* tools. English dotted ids, Zod-only args, registry.register,
// and throw on failure (registry converts thrown errors to ok:false observations).
// All filePath values are relative to the session cwd and jailed to it + dataRoot.

const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.pptx'])
const VIEW_TEXT_MAX = 64 * 1024

function isUncOrDevicePath(p: string): boolean {
  if (p.startsWith('\\\\') || p.startsWith('//')) return true
  if (p.includes('\\\\.\\') || p.includes('\\\\?\\')) return true
  return false
}

/** Jail a session-relative file path to session cwd + dataRoot. Returns abs + cwd. */
function jailOfficePath(sessionId: string, filePath: string): { abs: string; sessionCwd: string } {
  const raw = filePath.trim()
  if (!raw) throw new Error('filePath is required')
  if (raw.includes('\0')) throw new Error('filePath contains null bytes')
  if (isUncOrDevicePath(raw)) throw new Error('UNC/device paths not allowed')
  const dataRoot = process.env['FATIAO_DATA_ROOT']
  if (!dataRoot) throw new Error('data root not initialized')
  const sessionCwd = resolveSessionCwd(sessionId, dataRoot)
  const abs = resolve(sessionCwd, raw)
  if (abs !== sessionCwd && !abs.startsWith(sessionCwd + sep)) {
    throw new Error('filePath escapes session directory')
  }
  let real = abs
  try {
    real = realpathSync(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    // ENOENT: target may not exist yet (create) → keep pre-realpath abs.
  }
  if (real !== sessionCwd && !real.startsWith(sessionCwd + sep)) {
    throw new Error('filePath escapes session directory')
  }
  const relToRoot = relative(dataRoot, real)
  if (!relToRoot || relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
    throw new Error('filePath escapes data root')
  }
  return { abs: real, sessionCwd }
}

function officeExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  if (!OFFICE_EXTS.has(ext)) {
    throw new Error(`Unsupported office extension: ${ext || '(none)'}`)
  }
  return ext.slice(1)
}

interface OfficeTarget {
  abs: string
  sessionCwd: string
  ext: string
}

function resolveExisting(sessionId: string, filePath: string): OfficeTarget {
  const { abs, sessionCwd } = jailOfficePath(sessionId, filePath)
  const ext = officeExt(abs)
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`Office file not found: ${filePath}`)
  }
  return { abs, sessionCwd, ext }
}

function resolveCreate(
  sessionId: string,
  filePath: string,
  format?: 'docx' | 'xlsx' | 'pptx',
): OfficeTarget {
  const { abs, sessionCwd } = jailOfficePath(sessionId, filePath)
  const ext = officeExt(abs)
  if (format && format !== ext) {
    throw new Error(`format ${format} does not match extension .${ext}`)
  }
  return { abs, sessionCwd, ext }
}

function propArgs(props?: Record<string, string>): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(props ?? {})) {
    out.push('--prop', `${k}=${v}`)
  }
  return out
}

function excerpt(out: string): string {
  const t = out.trim()
  return t.length > 200 ? `${t.slice(0, 200)}...` : t
}

function parseJsonEnvelope(stdout: string): { data: unknown } {
  let json: unknown
  try {
    json = JSON.parse(stdout)
  } catch {
    throw new Error(`OfficeCLI 未返回有效 JSON：${excerpt(stdout)}`)
  }
  const env = json as { success?: boolean; data?: unknown; message?: string }
  if (!env.success) {
    throw new Error(env.message || 'OfficeCLI 命令执行失败。')
  }
  return { data: env.data ?? env.message }
}

function assertDomPath(p: string, field: string): void {
  if (!p.startsWith('/')) throw new Error(`${field} must start with /`)
}

const createSchema = z.object({
  sessionId: z.string().min(1),
  filePath: z.string().min(1),
  format: z.enum(['docx', 'xlsx', 'pptx']).optional(),
})

const getSchema = z.object({
  sessionId: z.string().min(1),
  filePath: z.string().min(1),
  path: z.string().min(1).default('/'),
  depth: z.number().int().min(0).max(20).optional(),
})

const PROPS_TOTAL_MAX = 4096
const BATCH_MAX_COMMANDS = 200
const BATCH_JSON_MAX = 24_000

const propsSchema = z
  .record(z.string(), z.string())
  .refine(
    (props) =>
      Object.entries(props).reduce((n, [k, v]) => n + k.length + v.length, 0) <= PROPS_TOTAL_MAX,
    { message: `props 总大小超过 ${PROPS_TOTAL_MAX} 字符` },
  )

const setSchema = z.object({
  sessionId: z.string().min(1),
  filePath: z.string().min(1),
  path: z.string().min(1),
  props: propsSchema,
})

const addSchema = z.object({
  sessionId: z.string().min(1),
  filePath: z.string().min(1),
  parent: z.string().min(1),
  type: z.string().min(1),
  props: propsSchema.optional(),
})

const removeSchema = z.object({
  sessionId: z.string().min(1),
  filePath: z.string().min(1),
  path: z.string().min(1),
})

const viewSchema = z.object({
  sessionId: z.string().min(1),
  filePath: z.string().min(1),
  mode: z.enum(['text', 'outline', 'stats', 'issues']),
})

const batchCommandSchema = z
  .object({
    command: z.string().min(1),
    path: z.string().optional(),
    parent: z.string().optional(),
    type: z.string().optional(),
    props: propsSchema.optional(),
  })
  .passthrough()

const batchSchema = z.object({
  sessionId: z.string().min(1),
  filePath: z.string().min(1),
  commands: z
    .array(batchCommandSchema)
    .min(1)
    .max(BATCH_MAX_COMMANDS)
    .refine((cmds) => JSON.stringify(cmds).length <= BATCH_JSON_MAX, {
      message: `batch 命令总大小超过 ${BATCH_JSON_MAX} 字符`,
    }),
})

export const OFFICE_TOOLS: ToolDef[] = [
  {
    name: 'office.create',
    description:
      '在会话目录创建空白 Office 文档（docx/xlsx/pptx）。filePath 相对会话目录；format 缺省时由扩展名推断。成功后文件自动成卡。',
    schema: createSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof createSchema>
      const { abs, sessionCwd, ext } = resolveCreate(a.sessionId, a.filePath, a.format)
      const { stdout } = await runOfficecli(['create', abs, '--type', ext, '--json'], {
        cwd: sessionCwd,
      })
      parseJsonEnvelope(stdout)
      trackOfficeFile(abs)
      return { ok: true, value: { path: abs } }
    },
  },
  {
    name: 'office.get',
    description:
      '读取 Office 文档节点（path 形如 /body/p[1] 或 /Sheet1/A1，缺省 /）。返回解析后的 JSON data。',
    schema: getSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof getSchema>
      assertDomPath(a.path, 'path')
      const { abs, sessionCwd } = resolveExisting(a.sessionId, a.filePath)
      const { stdout } = await runOfficecli(
        ['get', abs, a.path, '--depth', String(a.depth ?? 2), '--json'],
        { cwd: sessionCwd },
      )
      const { data } = parseJsonEnvelope(stdout)
      return { ok: true, value: { data } }
    },
  },
  {
    name: 'office.set',
    description:
      '修改 Office 文档节点属性。path 为 DOM 路径；全文档查找替换用 path="/" 且 props={find,replace}。',
    schema: setSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof setSchema>
      assertDomPath(a.path, 'path')
      if (Object.keys(a.props).length === 0) throw new Error('set 需要 props')
      const { abs, sessionCwd } = resolveExisting(a.sessionId, a.filePath)
      const summary = await withFileLock(abs, async () => {
        const { stdout } = await runOfficecli(
          ['set', abs, a.path, ...propArgs(a.props), '--json'],
          { cwd: sessionCwd },
        )
        return parseJsonEnvelope(stdout).data
      })
      // 预览缓存失效：此处拿不到 artifact id，跳过 unlink。renderer 打开时按
      // mtimeMs:size 的 srchash 自然失效并重新生成。
      return { ok: true, value: { summary } }
    },
  },
  {
    name: 'office.add',
    description:
      '向 Office 文档添加元素。parent 为父节点 DOM 路径（docx /body、xlsx /Sheet1、pptx 幻灯片 /slide[N]）。type 为元素类型（paragraph/run/sheet/row/cell/slide/shape 等）。',
    schema: addSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof addSchema>
      assertDomPath(a.parent, 'parent')
      const { abs, sessionCwd } = resolveExisting(a.sessionId, a.filePath)
      const summary = await withFileLock(abs, async () => {
        const { stdout } = await runOfficecli(
          ['add', abs, a.parent, '--type', a.type, ...propArgs(a.props), '--json'],
          { cwd: sessionCwd },
        )
        return parseJsonEnvelope(stdout).data
      })
      return { ok: true, value: { summary } }
    },
  },
  {
    name: 'office.remove',
    description: '删除 Office 文档节点（path 为 DOM 路径）。',
    schema: removeSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof removeSchema>
      assertDomPath(a.path, 'path')
      const { abs, sessionCwd } = resolveExisting(a.sessionId, a.filePath)
      const summary = await withFileLock(abs, async () => {
        const { stdout } = await runOfficecli(['remove', abs, a.path, '--json'], {
          cwd: sessionCwd,
        })
        return parseJsonEnvelope(stdout).data
      })
      return { ok: true, value: { summary } }
    },
  },
  {
    name: 'office.view',
    description:
      '以纯文本/大纲/统计/问题模式查看 Office 文档，返回 stdout 文本（限长 64KB，供 agent 阅读）。',
    schema: viewSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof viewSchema>
      const { abs, sessionCwd } = resolveExisting(a.sessionId, a.filePath)
      const { stdout } = await runOfficecli(['view', abs, a.mode], { cwd: sessionCwd })
      const text = stdout.length > VIEW_TEXT_MAX ? stdout.slice(0, VIEW_TEXT_MAX) : stdout
      return { ok: true, value: { text } }
    },
  },
  {
    name: 'office.batch',
    description:
      '批量执行 Office 文档修改命令。commands 为 officecli batch 原生命令数组（{command, path?, parent?, type?, props?}），失败默认整体回滚。',
    schema: batchSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof batchSchema>
      const { abs, sessionCwd } = resolveExisting(a.sessionId, a.filePath)
      const commandsJson = JSON.stringify(a.commands)
      const summary = await withFileLock(abs, async () => {
        const { stdout } = await runOfficecli(
          ['batch', abs, '--commands', commandsJson, '--json'],
          { cwd: sessionCwd },
        )
        const { data } = parseJsonEnvelope(stdout)
        const d = data as { summary?: unknown } | undefined
        return d?.summary ?? d
      })
      return { ok: true, value: { summary } }
    },
  },
]

export const OFFICE_TOOL_NAMES = OFFICE_TOOLS.map((t) => t.name)

const required = [
  'office.create',
  'office.get',
  'office.set',
  'office.add',
  'office.remove',
  'office.view',
  'office.batch',
]
for (const name of required) {
  if (!OFFICE_TOOL_NAMES.includes(name)) {
    throw new Error(`office tool check: missing ${name}`)
  }
}

export function registerOfficeTools(): void {
  for (const def of OFFICE_TOOLS) register(def)
}
