import { z } from 'zod'
import { resolve, relative } from 'path'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { resolveSessionCwd } from '../session/store'
// ponytail: lazy import ../artifact/tools to avoid pulling exceljs at module load; upgrade if selfcheck hook needs node_modules guard

const ImportSchema = z.object({
  path: z.string().min(1).max(1024),
})

const artifactImportTool: ToolDef = {
  name: 'artifact.import',
  description:
    '把会话目录里已有文件发卡 / Use when a file already exists in the session cwd and the user asked for that file in chat',
  schema: ImportSchema,
  fn: async (args): Promise<Observation> => {
    const { path } = args as z.infer<typeof ImportSchema>
    const sid = getCurrentAgentSessionId()
    const dataRoot = process.env['FATIAO_DATA_ROOT'] ?? ''
    if (!sid || !dataRoot) {
      return { ok: false, message: '无法发卡（越狱、不存在、空文件或跳过名）' }
    }
    let cwd: string
    try {
      cwd = resolveSessionCwd(sid, dataRoot)
    } catch {
      return { ok: false, message: '无法发卡（越狱、不存在、空文件或跳过名）' }
    }
    const absPath = resolve(cwd, path)
    const { importSessionCwdFile } = await import('../artifact/tools')
    const meta = await importSessionCwdFile({ absPath, sessionCwd: cwd, sessionId: sid })
    if (!meta) {
      return { ok: false, message: '无法发卡（越狱、不存在、空文件或跳过名）' }
    }
    // ArtifactMetaType carries no sourcePath; derive it the same way artifact/tools.ts
    // stores it on the document (relKey = relative(cwd, abs) with forward slashes).
    const sourcePath = relative(cwd, absPath).replace(/\\/g, '/')
    return {
      ok: true,
      value: {
        id: meta.id,
        format: meta.format,
        title: meta.title,
        status: meta.status,
        sourcePath,
      },
    }
  },
}

export const ARTIFACT_IMPORT_TOOLS: ToolDef[] = [artifactImportTool]

export const ARTIFACT_IMPORT_TOOL_NAMES = ARTIFACT_IMPORT_TOOLS.map((t) => t.name)

export function registerArtifactImportTools(): void {
  for (const def of ARTIFACT_IMPORT_TOOLS) register(def)
}
