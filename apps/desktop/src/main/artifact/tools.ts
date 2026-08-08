import { z } from 'zod'
import type { Observation, ToolDef } from '../tools/types'
import { register } from '../tools/registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import {
  genArtifactId,
  assertSafeArtifactId,
  loadArtifact,
  saveArtifact,
  listArtifactMeta,
  resolveArtifactPath,
} from './store'
import { ArtifactFormat, ArtifactContentSchema } from './schema'
import type { ArtifactFormatType, ArtifactDocumentType } from './schema'
import { getArtifactChangeNotifier } from './ipc'
import { existsSync } from 'fs'
import { extname } from 'path'

// ── Session resolution (same pattern as workflowTools) ──

function resolveSessionId(explicit?: string): string {
  const sid = explicit ?? getCurrentAgentSessionId()
  if (!sid) throw new Error('No agent session active; pass sessionId or start an agent run')
  return sid
}

// ── Common description suffix ──

const EDIT_NOTE =
  '工件正文编辑走此工具，勿用 code 节点手写文件。交付给用户的最终产物（文档/表格/演示/图片/网页）必须用 artifact 工具生成并落卡片，禁止用 write/bash 生成产物文件当作交付，禁止手写 office 文件（docx/xlsx/pptx 由导出按钮自动产出），禁止在回复中提及任何磁盘路径。Edit artifact body via this tool; do NOT write files via code nodes.'

// ── Image content validation ──

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']

/** Validate image artifact content: path must exist under dataRoot; dataUrl must be data:image/. */
function validateImageContent(content: { path?: string; dataUrl?: string }): void {
  if (content.dataUrl !== undefined) {
    if (!/^data:image\/[a-z0-9.+-]+;base64,/.test(content.dataUrl)) {
      throw new Error('Image dataUrl must be a base64 data:image/ URL')
    }
    return
  }
  if (typeof content.path !== 'string' || !content.path) {
    throw new Error('Image artifact needs a dataUrl or a path')
  }
  const resolved = resolveArtifactPath(content.path)
  if (!existsSync(resolved)) {
    throw new Error(`Image file not found: ${content.path}`)
  }
  if (!IMAGE_EXTS.includes(extname(resolved).toLowerCase())) {
    throw new Error(`Unsupported image extension: ${extname(resolved)}`)
  }
}

// ── Tool defs ──

export const ARTIFACT_TOOLS: ToolDef[] = [
  {
    name: 'artifact.create',
    description: `创建新工件（md文档 document / word文档 word / 表格 spreadsheet / 幻灯片 slides / 应用 app / 图片 image / 网页 html）。word 格式所见即所得编辑并导出 .docx；document 导出 .md。交付给用户的最终产物必须用此工具创建，创建后只告知「卡片已生成，可点击查看」，不要输出文件路径。${EDIT_NOTE}`,
    schema: z.object({
      title: z.string().min(1).max(200),
      format: ArtifactFormat,
      content: ArtifactContentSchema,
      status: z.enum(['draft', 'final']).optional(),
    }),
    fn: async (args): Promise<Observation> => {
      const { title, format, content, status } = args as {
        title: string
        format: ArtifactFormatType
        content: z.infer<typeof ArtifactContentSchema>
        status?: 'draft' | 'final'
      }
      if (content.format === 'image') validateImageContent(content)
      const sessionId = resolveSessionId()
      const now = Date.now()
      const id = genArtifactId()
      const doc: ArtifactDocumentType = {
        id,
        sessionId,
        format,
        title,
        status: status ?? 'draft',
        createdAt: now,
        updatedAt: now,
        content,
      }
      const meta = await saveArtifact(doc)

      // Notify renderer via broadcast (tools.ts → ipc.ts notifier)
      const notifier = getArtifactChangeNotifier()
      if (notifier) notifier({ artifactId: id, sessionId })

      return {
        ok: true,
        value: {
          id: meta.id,
          format: meta.format,
          title: meta.title,
          status: meta.status,
        },
      }
    },
  },
  {
    name: 'artifact.update',
    description: `更新已有工件的内容/标题/状态。传 id 定位，可选 content/title/status 部分更新。${EDIT_NOTE}`,
    schema: z.object({
      id: z.string().min(1),
      content: ArtifactContentSchema.optional(),
      title: z.string().min(1).max(200).optional(),
      status: z.enum(['draft', 'final']).optional(),
    }),
    fn: async (args): Promise<Observation> => {
      const { id, content, title, status } = args as {
        id: string
        content?: z.infer<typeof ArtifactContentSchema>
        title?: string
        status?: 'draft' | 'final'
      }
      const safeId = assertSafeArtifactId(id)
      const doc = await loadArtifact(safeId)
      if (!doc) {
        return {
          ok: false,
          message: `Artifact not found: ${id}`,
          fatiaoCode: 'NOT_FOUND',
        }
      }
      if (content !== undefined) {
        if (content.format === 'image') validateImageContent(content)
        doc.content = content
      }
      if (title !== undefined) doc.title = title
      if (status !== undefined) doc.status = status
      doc.updatedAt = Date.now()
      const meta = await saveArtifact(doc)

      // Notify renderer via broadcast (tools.ts → ipc.ts notifier)
      const notifier = getArtifactChangeNotifier()
      if (notifier) notifier({ artifactId: safeId, sessionId: doc.sessionId })

      return {
        ok: true,
        value: {
          id: meta.id,
          format: meta.format,
          title: meta.title,
          status: meta.status,
          updatedAt: meta.updatedAt,
        },
      }
    },
  },
  {
    name: 'artifact.get',
    description: `读取单个工件完整内容（含 content）。传 id 定位工件。${EDIT_NOTE}`,
    schema: z.object({
      id: z.string().min(1),
    }),
    fn: async (args): Promise<Observation> => {
      const { id } = args as { id: string }
      const safeId = assertSafeArtifactId(id)
      const doc = await loadArtifact(safeId)
      if (!doc) {
        return {
          ok: false,
          message: `Artifact not found: ${id}`,
          fatiaoCode: 'NOT_FOUND',
        }
      }
      return {
        ok: true,
        value: {
          id: doc.id,
          format: doc.format,
          title: doc.title,
          status: doc.status,
          content: doc.content,
        },
      }
    },
  },
  {
    name: 'artifact.list',
    description: `列出当前 session 的工件元信息列表（不含 content）。可传 sessionId 查其他 session。工件正文编辑走此工具，勿用 code 节点手写文件。List artifact metadata for current session (no content). Pass sessionId to query another session.`,
    schema: z.object({
      sessionId: z.string().optional(),
    }),
    fn: (args): Observation => {
      const { sessionId } = args as { sessionId?: string }
      const sid = sessionId ?? resolveSessionId()
      const items = listArtifactMeta({ sessionId: sid })
      return { ok: true, value: items }
    },
  },
]

// ── Names ──

export const ARTIFACT_TOOL_NAMES = ARTIFACT_TOOLS.map((t) => t.name)

// ── Self-check ──

const required = ['artifact.create', 'artifact.update', 'artifact.get', 'artifact.list']
for (const name of required) {
  if (!ARTIFACT_TOOL_NAMES.includes(name)) {
    throw new Error(`artifact tool check: missing ${name}`)
  }
}

// ── Registration ──

export function registerArtifactTools(): void {
  for (const def of ARTIFACT_TOOLS) {
    register(def)
  }
}
