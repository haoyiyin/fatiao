// vendored/adapted from @juicesharp/rpiv-todo@2.4.0 — pure logic only; no pi-tui
import { defineTool, type ExtensionAPI } from '@earendil-works/pi-coding-agent'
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

export { TODO_TOOL_NAME, beginTodoRunContext, endTodoRunContext, runWithTodoContext, clearTodoSession }

export function registerTodoTool(pi: ExtensionAPI): void {
  pi.registerTool(
    defineTool({
      name: TODO_TOOL_NAME,
      label: 'Todo',
      description:
        'Manage a task list for tracking multi-step progress. Actions: create, update, list, get, delete, clear. Status: pending → in_progress → completed, plus deleted tombstone.',
      promptSnippet: DEFAULT_PROMPT_SNIPPET,
      promptGuidelines: DEFAULT_PROMPT_GUIDELINES,
      parameters: TodoParamsSchema,
      async execute(_id, params, _signal, _onUpdate, _ctx) {
        const sessionId = getCurrentTodoSessionId()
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
      },
    }),
  )
}

export function todoExtension(pi: ExtensionAPI): void {
  registerTodoTool(pi)
}
