/**
 * Harness CRUD tools (native pi extension): harness_list, harness_get,
 * harness_upsert, harness_remove, skill_author.
 * Thin pi wrapper over harnessOps.ts (node-safe pure core, injected deps).
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { loadHarnessState, saveHarnessState, _syncFromDisk } from './harnessStore'
import { isFactorySlug, isSafeSlug, parseFrontmatter, removeSkill, skillsRoot } from '../../skillsStore'
import {
  writeEvolutionSkill,
  writeEvolutionSubagent,
  removeEvolutionEntry,
} from './evolutionStore'
import { REFINEMENT_MAX_OUTPUT_TOKENS } from './refineCore'
import { getModelAuthRuntime } from '../modelAuth'
import { resolveLlmConfig } from '../llmConfig'
import { resolveModel } from '../resolveModel'
import {
  authorSkillOp,
  getHarnessOp,
  listHarnessOps,
  removeHarnessOp,
  upsertHarnessOp,
  type HarnessKind,
  type HarnessOpsDeps,
} from './harnessOps'
import {
  refineHarnessOnce,
  rollbackRefinement,
  type RefineLlmDeps,
  type MemoryOpsExecutor,
} from './refineLoop'

type DefineTool = typeof import("@earendil-works/pi-coding-agent")["defineTool"];

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so registerHarnessTools stays sync — extension factories must
// remain sync for pi's extensionFactories contract.
let defineToolImpl: DefineTool | null = null;
void import("@earendil-works/pi-coding-agent").then((m) => {
  defineToolImpl = m.defineTool;
});

function getDefineTool(): DefineTool {
  if (!defineToolImpl) {
    throw new Error(
      "pi-coding-agent not loaded yet — harnessExtension ran before module init",
    );
  }
  return defineToolImpl;
}

export const HARNESS_TOOL_NAMES = [
  'harness_list',
  'harness_get',
  'harness_upsert',
  'harness_remove',
  'skill_author',
  'harness_refine',
  'harness_rollback',
] as const

function resolveDataRoot(): string {
  const dr = process.env['FATIAO_DATA_ROOT']
  if (!dr) throw new Error('FATIAO_DATA_ROOT is not set')
  return dr
}

function makeDeps(dataRoot: string, memoryOps?: MemoryOpsExecutor): HarnessOpsDeps {
  const evolutionSkillId = (id: string): string => {
    const m = /^skill:(.+)$/.exec(id)
    return m ? m[1] : id
  }
  return {
    dataRoot,
    loadState: () => loadHarnessState(dataRoot),
    syncFromDisk: (cache) => _syncFromDisk(dataRoot, cache),
    saveState: (state) => saveHarnessState(dataRoot, state),
    isFactorySlug,
    isSafeSlug,
    parseFrontmatter,
    removeSkill,
    skillsRoot,
    memoryOps,
    evolution: {
      writeSkill: (slug, content) => writeEvolutionSkill(dataRoot, slug, content),
      writeSubagent: (id, title, content) => writeEvolutionSubagent(dataRoot, id, title, content),
      removeSkill: (id) => removeEvolutionEntry(dataRoot, 'skill', evolutionSkillId(id)),
      removeSubagent: (id) => removeEvolutionEntry(dataRoot, 'subagent', id),
    },
  }
}

function textOk(text: string) {
  return { content: [{ type: 'text' as const, text }], details: {} }
}

function assistantMessageText(msg: {
  content?: Array<{ type?: string; text?: string }>
}): string {
  if (!msg?.content || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((c): c is { type: 'text'; text: string } => !!c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
}

/**
 * Real LLM deps for harness.refine. Reuses the modelAuth singleton runtime the
 * session already configured. ponytail: a per-task modelOverride (agent:run) is
 * not visible here — falls back to default settings model.
 */
async function makeRefineDeps(dataRoot: string, memoryOps?: MemoryOpsExecutor): Promise<RefineLlmDeps> {
  const llm = resolveLlmConfig({ dataRoot })
  const rt = await getModelAuthRuntime()
  const model = resolveModel(rt, llm.provider, llm.model)
  return {
    memoryOps,
    completeSimple: async (systemPrompt, userMessages) => {
      const msg = await rt.completeSimple(
        model,
        {
          systemPrompt,
          messages: userMessages.map((m) => ({
            role: 'user' as const,
            content: typeof m === 'string' ? m : JSON.stringify(m),
            timestamp: Date.now(),
          })),
        },
        { maxTokens: REFINEMENT_MAX_OUTPUT_TOKENS, temperature: 0.2 },
      )
      return { text: assistantMessageText(msg), stopReason: msg.stopReason }
    },
  }
}

const KindSchema = Type.Union([
  Type.Literal('prompt'),
  Type.Literal('skill'),
  Type.Literal('subagent'),
  Type.Literal('memory'),
])

const ListParamsSchema = Type.Object({
  kind: Type.Optional(KindSchema),
})

const GetParamsSchema = Type.Object({
  kind: KindSchema,
  id: Type.String({ minLength: 1 }),
})

const UpsertParamsSchema = Type.Object({
  kind: KindSchema,
  title: Type.String(),
  content: Type.String(),
  id: Type.Optional(Type.String()),
  target: Type.Optional(Type.String()),
})

const RemoveParamsSchema = Type.Object({
  kind: KindSchema,
  id: Type.String({ minLength: 1 }),
  target: Type.Optional(Type.String()),
})

const AuthorParamsSchema = Type.Object({
  slug: Type.String({ minLength: 1 }),
  description: Type.String({ minLength: 1 }),
  body: Type.String(),
})

const RefineParamsSchema = Type.Object({
  instructions: Type.Optional(Type.String()),
})

const RollbackParamsSchema = Type.Object({
  refinementId: Type.String({ minLength: 1 }),
})

export async function executeHarnessTool(
  name: string,
  args: unknown,
  dataRoot: string,
  memoryOps?: MemoryOpsExecutor,
): Promise<{ content: Array<{ type: 'text'; text: string }>; details: unknown }> {
  switch (name) {
    case 'harness_list': {
      const { kind } = args as { kind?: HarnessKind }
      const result = await listHarnessOps(makeDeps(dataRoot, memoryOps), kind)
      return textOk(JSON.stringify(result))
    }
    case 'harness_get': {
      const { kind, id } = args as { kind: HarnessKind; id: string }
      const entry = await getHarnessOp(makeDeps(dataRoot, memoryOps), kind, id)
      return textOk(entry ? JSON.stringify(entry) : 'not found')
    }
    case 'harness_upsert': {
      const entry = await upsertHarnessOp(makeDeps(dataRoot, memoryOps), args as {
        kind: HarnessKind
        title: string
        content: string
        id?: string
        target?: string
      })
      return textOk(JSON.stringify(entry))
    }
    case 'harness_remove': {
      const { kind, id, target } = args as { kind: HarnessKind; id: string; target?: string }
      await removeHarnessOp(makeDeps(dataRoot, memoryOps), kind, id, target)
      return textOk(`removed ${kind}:${id}`)
    }
    case 'skill_author': {
      const { slug, description, body } = args as {
        slug: string
        description: string
        body: string
      }
      const entry = await authorSkillOp(makeDeps(dataRoot), { slug, description, body })
      return textOk(JSON.stringify(entry))
    }
    case 'harness_refine': {
      const deps = await makeRefineDeps(dataRoot, memoryOps)
      const res = await refineHarnessOnce(deps, dataRoot, {
        instructions: (args as { instructions?: string }).instructions,
        trigger: 'harness.refine',
      })
      if (!res.ok) throw new Error(`${res.code}: ${res.message ?? ''}`)
      return textOk(JSON.stringify(res))
    }
    case 'harness_rollback': {
      const { refinementId } = args as { refinementId: string }
      const res = await rollbackRefinement(dataRoot, refinementId, memoryOps)
      if (!res.ok) throw new Error(`${res.code}: ${res.message ?? ''}`)
      return textOk(JSON.stringify(res))
    }
    default:
      return {
        content: [{ type: 'text', text: `Error: unknown tool: ${name}` }],
        details: { error: `unknown tool: ${name}` },
      }
  }
}

export function registerHarnessTools(pi: ExtensionAPI, memoryOps?: MemoryOpsExecutor): void {
  const defineTool = getDefineTool()
  pi.registerTool(
    defineTool({
      name: 'harness_list',
      label: 'Harness List',
      description:
        'List harness entries (prompts, skills, subagents) and recent self-improvement refinements. Optional kind filter.',
      parameters: ListParamsSchema,
      async execute(_id, params) {
        return executeHarnessTool('harness_list', params, resolveDataRoot(), memoryOps)
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: 'harness_get',
      label: 'Harness Get',
      description: 'Get a single harness entry by kind and id.',
      parameters: GetParamsSchema,
      async execute(_id, params) {
        return executeHarnessTool('harness_get', params, resolveDataRoot(), memoryOps)
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: 'harness_upsert',
      label: 'Harness Upsert',
      description:
        'Create or update a harness entry. kind: prompt|skill|subagent|memory. For skill, content must include frontmatter whose name equals the slug (id or slugified title) and a non-empty description.',
      parameters: UpsertParamsSchema,
      async execute(_id, params) {
        return executeHarnessTool('harness_upsert', params, resolveDataRoot(), memoryOps)
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: 'harness_remove',
      label: 'Harness Remove',
      description:
        'Remove a harness entry by kind and id. For skill, also deletes the agent/skills/<slug> directory.',
      parameters: RemoveParamsSchema,
      async execute(_id, params) {
        return executeHarnessTool('harness_remove', params, resolveDataRoot(), memoryOps)
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: 'skill_author',
      label: 'Skill Author',
      description:
        'Author a custom skill: build frontmatter (name + description) from slug/description and materialize agent/skills/<slug>/SKILL.md. 何时用：复杂多步桌面操作成功且套路可复用后，沉淀成技能；用户要求「创建/制作技能」时。落盘：agent/skills/<slug>/SKILL.md（扁平目录）。规范结构：frontmatter 含 name + description（description 写清何时用、触发词）；body 分节 When to Use / Procedure / Pitfalls / Verification（可含脚本资源）。分界句：技能是说明书 SKILL.md，不是插件包（plugin.json），也不是一次性工具；用户说『做个插件』时用 plugin.author。',
      parameters: AuthorParamsSchema,
      async execute(_id, params) {
        return executeHarnessTool('skill_author', params, resolveDataRoot(), memoryOps)
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: 'harness_refine',
      label: 'Harness Refine',
      description:
        'Run one /refine pass over the current trajectory: propose prompt/skill/subagent edits via the model, validate, snapshot, and apply them to the harness state.',
      parameters: RefineParamsSchema,
      async execute(_id, params) {
        return executeHarnessTool('harness_refine', params, resolveDataRoot(), memoryOps)
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: 'harness_rollback',
      label: 'Harness Rollback',
      description:
        'Roll back a prior refinement to its pre-apply snapshot, restoring the harness state.',
      parameters: RollbackParamsSchema,
      async execute(_id, params) {
        return executeHarnessTool('harness_rollback', params, resolveDataRoot(), memoryOps)
      },
    }),
  )
}

/** Extension factory — matches memoryExtension shape. */
export function harnessExtension(pi: ExtensionAPI, memoryOps?: MemoryOpsExecutor): void {
  registerHarnessTools(pi, memoryOps)
}
