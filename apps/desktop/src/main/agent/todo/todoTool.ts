// vendored/adapted from @juicesharp/rpiv-todo@2.4.0 — pure logic only; no pi-tui
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  TodoParamsSchema,
  TODO_TOOL_NAME,
  DEFAULT_PROMPT_SNIPPET,
  DEFAULT_PROMPT_GUIDELINES,
  type TaskAction,
  type TaskMutationParams,
} from './types'
import { applyTaskMutation } from './state-reducer'
import { buildToolResult } from './response-envelope'
import {
  getTodoState,
  setTodoState,
  emitTodoSnapshot,
  beginTodoRunContext,
  endTodoRunContext,
  runWithTodoContext,
  clearTodoSession,
  getCurrentTodoSessionId,
} from './todoStore'

type DefineTool = typeof import("@earendil-works/pi-coding-agent")["defineTool"];

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so registerTodoTool stays sync — extension factories must
// remain sync for pi's extensionFactories contract.
let defineToolImpl: DefineTool | null = null;
void import("@earendil-works/pi-coding-agent").then((m) => {
  defineToolImpl = m.defineTool;
});

function getDefineTool(): DefineTool {
  if (!defineToolImpl) {
    throw new Error(
      "pi-coding-agent not loaded yet — todoExtension ran before module init",
    );
  }
  return defineToolImpl;
}

export { TODO_TOOL_NAME, beginTodoRunContext, endTodoRunContext, runWithTodoContext, clearTodoSession }

export function executeTodo(
  params: unknown,
  sessionId?: string | null,
): ReturnType<typeof buildToolResult> | {
  content: Array<{ type: 'text'; text: string }>
  details: {
    action: string
    params: Record<string, unknown>
    tasks: []
    nextId: 1
    error: 'no active run context'
  }
} {
  const action = (params as { action: TaskAction }).action
  if (!sessionId) {
    return {
      content: [
        {
          type: 'text' as const,
          text: 'Error: no active run context for todo',
        },
      ],
      details: {
        action,
        params: params as Record<string, unknown>,
        tasks: [],
        nextId: 1,
        error: 'no active run context',
      },
    }
  }
  const typed = params as unknown as TaskMutationParams
  const prev = getTodoState(sessionId)
  const result = applyTaskMutation(prev, action, typed)
  setTodoState(sessionId, result.state)
  emitTodoSnapshot(sessionId)
  return buildToolResult(action, typed, result.state, result.op)
}

export function registerTodoTool(pi: ExtensionAPI): void {
  const defineTool = getDefineTool()
  pi.registerTool(
    defineTool({
      name: TODO_TOOL_NAME,
      label: 'Todo',
      description:
        'Manage a task list for tracking multi-step progress. Actions: create, update, list, get, delete, clear. Status: pending → in_progress → completed, plus deleted tombstone. Use as the default workflow for multi-step tasks: break the task into steps first, mark one in_progress at a time, complete it immediately when done.',
      promptSnippet: DEFAULT_PROMPT_SNIPPET,
      promptGuidelines: DEFAULT_PROMPT_GUIDELINES,
      parameters: TodoParamsSchema,
      async execute(_id, params, _signal, _onUpdate, _ctx) {
        return executeTodo(params, getCurrentTodoSessionId())
      },
    }),
  )
}

export function todoExtension(pi: ExtensionAPI): void {
  registerTodoTool(pi)
}
