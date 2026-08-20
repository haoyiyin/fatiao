/**
 * Host-bridged parent-only tools for the RPC hello catalog: todo + memory + harness.
 * JSON schemas are hand-written (child never imports TypeBox). Execute stays in
 * main via the existing tool-module helpers. Child catalog must not advertise
 * these names; handleHostToolCall also rejects them when allowHostExt===false.
 */
import { executeMemory, executeMemorySearch, executeSessionSearch, MEMORY_TOOL_NAMES } from '../memory/memoryTools'
import { executeTodo } from '../todo/todoTool'
import { executeHarnessTool, HARNESS_TOOL_NAMES } from '../harness/harnessTools'
import { TODO_TOOL_NAME } from '../todo/types'

export const HOST_EXT_TOOL_NAMES = [
  TODO_TOOL_NAME,
  ...MEMORY_TOOL_NAMES,
  ...HARNESS_TOOL_NAMES,
] as const

const HOST_EXT_NAME_SET = new Set<string>(HOST_EXT_TOOL_NAMES)

export function isHostExtToolName(name: string): boolean {
  return HOST_EXT_NAME_SET.has(name)
}

type HelloTool = { name: string; description: string; parameters: Record<string, unknown> }

const TODO_PARAMETERS = {
  type: 'object',
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['create', 'update', 'list', 'get', 'delete', 'clear'] },
    subject: { type: 'string' },
    description: { type: 'string' },
    activeForm: { type: 'string' },
    status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'deleted'] },
    blockedBy: { type: 'array', items: { type: 'number' } },
    addBlockedBy: { type: 'array', items: { type: 'number' } },
    removeBlockedBy: { type: 'array', items: { type: 'number' } },
    owner: { type: 'string' },
    metadata: { type: 'object' },
    id: { type: 'number' },
    includeDeleted: { type: 'boolean' },
  },
} as const

const MEMORY_PARAMETERS = {
  type: 'object',
  required: ['action', 'target'],
  properties: {
    action: { type: 'string', enum: ['add', 'replace', 'remove'] },
    target: { type: 'string', enum: ['memory', 'user', 'failure'] },
    content: { type: 'string' },
    old_text: { type: 'string' },
    category: { type: 'string' },
    failure_reason: { type: 'string' },
  },
} as const

const MEMORY_SEARCH_PARAMETERS = {
  type: 'object',
  required: ['query'],
  properties: {
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 20 },
    target: { type: 'string', enum: ['memory', 'user', 'failure'] },
    category: { type: 'string' },
  },
} as const

const SESSION_SEARCH_PARAMETERS = {
  type: 'object',
  required: ['query'],
  properties: {
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 20 },
    role: { type: 'string', enum: ['user', 'assistant'] },
    snippetChars: { type: 'number', minimum: 100, maximum: 4000 },
  },
} as const

const HARNESS_KIND = { type: 'string', enum: ['prompt', 'skill', 'subagent', 'memory'] } as const

const HARNESS_LIST_PARAMETERS = {
  type: 'object',
  properties: { kind: HARNESS_KIND },
} as const

const HARNESS_GET_PARAMETERS = {
  type: 'object',
  required: ['kind', 'id'],
  properties: { kind: HARNESS_KIND, id: { type: 'string', minLength: 1 } },
} as const

const HARNESS_UPSERT_PARAMETERS = {
  type: 'object',
  required: ['kind', 'title', 'content'],
  properties: {
    kind: HARNESS_KIND,
    title: { type: 'string' },
    content: { type: 'string' },
    id: { type: 'string' },
    target: { type: 'string' },
  },
} as const

const HARNESS_REMOVE_PARAMETERS = {
  type: 'object',
  required: ['kind', 'id'],
  properties: {
    kind: HARNESS_KIND,
    id: { type: 'string', minLength: 1 },
    target: { type: 'string' },
  },
} as const

const SKILL_AUTHOR_PARAMETERS = {
  type: 'object',
  required: ['slug', 'description', 'body'],
  properties: {
    slug: { type: 'string', minLength: 1 },
    description: { type: 'string', minLength: 1 },
    body: { type: 'string' },
  },
} as const

const HARNESS_REFINE_PARAMETERS = {
  type: 'object',
  properties: { instructions: { type: 'string' } },
} as const

const HARNESS_ROLLBACK_PARAMETERS = {
  type: 'object',
  required: ['refinementId'],
  properties: { refinementId: { type: 'string', minLength: 1 } },
} as const

export function parentExtHelloTools(opts: {
  includeMemory: boolean
  includeHarness: boolean
}): HelloTool[] {
  const out: HelloTool[] = [
    {
      name: TODO_TOOL_NAME,
      description:
        'Manage a task list for tracking multi-step progress. Actions: create, update, list, get, delete, clear.',
      parameters: TODO_PARAMETERS as unknown as Record<string, unknown>,
    },
  ]
  if (opts.includeMemory) {
    out.push(
      {
        name: 'memory',
        description: 'Add, replace, or remove durable memory entries (user / memory / failure).',
        parameters: MEMORY_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'memory_search',
        description: 'Search the durable memory store.',
        parameters: MEMORY_SEARCH_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'session_search',
        description: 'Search past session transcripts.',
        parameters: SESSION_SEARCH_PARAMETERS as unknown as Record<string, unknown>,
      },
    )
  }
  if (opts.includeHarness) {
    out.push(
      {
        name: 'harness_list',
        description: 'List harness entries and recent refinements.',
        parameters: HARNESS_LIST_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'harness_get',
        description: 'Get a harness entry by kind and id.',
        parameters: HARNESS_GET_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'harness_upsert',
        description: 'Create or update a harness entry.',
        parameters: HARNESS_UPSERT_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'harness_remove',
        description: 'Remove a harness entry by kind and id.',
        parameters: HARNESS_REMOVE_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'skill_author',
        description: 'Author a custom skill onto disk.',
        parameters: SKILL_AUTHOR_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'harness_refine',
        description: 'Run one /refine pass over the current trajectory.',
        parameters: HARNESS_REFINE_PARAMETERS as unknown as Record<string, unknown>,
      },
      {
        name: 'harness_rollback',
        description: 'Roll back a prior refinement to its snapshot.',
        parameters: HARNESS_ROLLBACK_PARAMETERS as unknown as Record<string, unknown>,
      },
    )
  }
  return out
}

function textOf(result: { content?: Array<{ type?: string; text?: string }> }): string {
  return result.content?.[0]?.text ?? JSON.stringify(result)
}

export async function executeHostExtTool(
  name: string,
  args: unknown,
  ctx: { sessionId: string; dataRoot: string },
): Promise<{ ok: boolean; value?: string; message?: string }> {
  try {
    if (name === TODO_TOOL_NAME) {
      const result = executeTodo(args, ctx.sessionId)
      const text = textOf(result)
      if (text.startsWith('Error:')) return { ok: false, message: text }
      return { ok: true, value: text }
    }
    if (name === 'memory') {
      const result = await executeMemory(args as Parameters<typeof executeMemory>[0], ctx.dataRoot)
      const text = textOf(result)
      if (text.startsWith('Error:')) return { ok: false, message: text }
      return { ok: true, value: text }
    }
    if (name === 'memory_search') {
      const result = await executeMemorySearch(
        args as Parameters<typeof executeMemorySearch>[0],
        ctx.dataRoot,
      )
      const text = textOf(result)
      if (text.startsWith('Error:')) return { ok: false, message: text }
      return { ok: true, value: text }
    }
    if (name === 'session_search') {
      const result = await executeSessionSearch(
        args as Parameters<typeof executeSessionSearch>[0],
        ctx.dataRoot,
      )
      const text = textOf(result)
      if (text.startsWith('Error:')) return { ok: false, message: text }
      return { ok: true, value: text }
    }
    if ((HARNESS_TOOL_NAMES as readonly string[]).includes(name)) {
      const result = await executeHarnessTool(name, args, ctx.dataRoot)
      const text = textOf(result)
      if (text.startsWith('Error:')) return { ok: false, message: text }
      return { ok: true, value: text }
    }
    return { ok: false, message: `unknown tool: ${name}` }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}
