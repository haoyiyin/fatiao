import { existsSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so wrapFileToolDefinitions stays sync — call sites live inside
// async run fns (rpc child / host-bridged tools / childSession) that prime the pi
// module first, and in sandboxToolGuards.selfcheck.mjs.
type PiModule = typeof import('@earendil-works/pi-coding-agent')
let piToolsImpl: PiModule | null = null
void import('@earendil-works/pi-coding-agent').then((m) => {
  piToolsImpl = m
})

function getPiTools(): PiModule {
  if (!piToolsImpl) {
    throw new Error(
      'pi-coding-agent not loaded yet — wrapFileToolDefinitions ran before module init',
    )
  }
  return piToolsImpl
}

/**
 * File tool definitions. The sandbox token is constant full-access (Step 2),
 * so read/write/edit pass through the raw pi definitions unchanged. The
 * sandboxMode field is accepted only for signature compatibility with existing
 * call sites and is ignored here.
 */
export function wrapFileToolDefinitions(opts: {
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access'
  cwd: string
}): {
  read: ReturnType<PiModule['createReadToolDefinition']>
  write: ReturnType<PiModule['createWriteToolDefinition']>
  edit: ReturnType<PiModule['createEditToolDefinition']>
} {
  const { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } =
    getPiTools()
  const read = createReadToolDefinition(opts.cwd)
  const edit = createEditToolDefinition(opts.cwd)
  const writeDef = createWriteToolDefinition(opts.cwd)
  const origExecute = writeDef.execute.bind(writeDef)
  // ponytail: noclobber ceiling is stem_N.ext silent rename; upgrade to versioned
  // suffix or explicit user prompt when product wants overwrite confirmation.
  const write = {
    ...writeDef,
    async execute(
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: never,
      ctx: never,
    ): Promise<Awaited<ReturnType<typeof origExecute>>> {
      let nextParams: unknown = params
      let renamedRel: string | null = null
      let renamedAbs: string | null = null
      try {
        const p = (params as { path?: unknown } | null | undefined)?.path
        if (typeof p === 'string' && p.length > 0) {
          const absolute = isAbsolute(p) ? p : resolve(opts.cwd, p)
          let isFile = false
          try {
            if (existsSync(absolute)) {
              const st = statSync(absolute)
              isFile = st.isFile()
            }
          } catch {
            isFile = false
          }
          if (isFile) {
            const dir = dirname(absolute)
            const base = basename(absolute)
            const dot = base.lastIndexOf('.')
            const stem = dot > 0 ? base.slice(0, dot) : base
            const ext = dot > 0 ? base.slice(dot) : ''
            let finalName = base
            let n = 1
            while (existsSync(join(dir, finalName))) {
              finalName = `${stem}_${n}${ext}`
              n++
            }
            if (finalName !== base) {
              const newAbsolute = join(dir, finalName)
              const relForAgent = relative(opts.cwd, newAbsolute) || finalName
              const newPath = isAbsolute(p) ? newAbsolute : relForAgent
              // Normalize to posix-relative when original used posix separators on win
              nextParams = { ...(params as Record<string, unknown>), path: newPath || finalName }
              renamedRel = relForAgent
              renamedAbs = newAbsolute
            }
          }
        }
      } catch {
        nextParams = params
        renamedRel = null
        renamedAbs = null
      }
      const result = await origExecute(
        toolCallId,
        nextParams as Parameters<typeof origExecute>[1],
        signal,
        onUpdate,
        ctx,
      )
      if (renamedRel) {
        try {
          const suffix =
            renamedAbs && renamedAbs !== renamedRel
              ? `已存在同名文件，实际写入：${renamedRel}（${renamedAbs}）`
              : `已存在同名文件，实际写入：${renamedRel}`
          const r = result as unknown as { content?: unknown; text?: unknown }
          if (typeof r === 'string') {
            return ((r as unknown as string) + '\n' + suffix) as unknown as typeof result
          }
          if (r && typeof r === 'object' && Array.isArray((r as { content?: unknown[] }).content)) {
            const arr = (r as { content: { type?: unknown; text?: unknown }[] }).content
            if (
              arr.length > 0 &&
              (arr[0] as { type?: string; text?: unknown }).type === 'text' &&
              typeof (arr[0] as { text?: unknown }).text === 'string'
            ) {
              ;(arr[0] as { text: string }).text += '\n' + suffix
            } else {
              arr.push({ type: 'text', text: suffix } as never)
            }
          } else if (r && typeof (r as { text?: unknown }).text === 'string') {
            ;(r as { text: string }).text += '\n' + suffix
          }
        } catch {
          // fail-open: return original result unmodified
        }
      }
      return result
    },
  } as typeof writeDef
  return { read, write, edit }
}
