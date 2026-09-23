// todo/pi-extension.js — the pack owns the native model-facing `todo` tool.
//
// Port of src/main/agent/todo/todoTool.ts (+ types.ts parameter schema) with the
// host ALS run context replaced by the loader-bound `api.sessionId`; the store
// (state-reducer/response-envelope) is ported verbatim, so ops, envelopes and
// error strings the model sees are unchanged.
//
// Runs in BOTH seats (in-process main and the sandbox worker): plain ESM, node
// core only, no host imports. pi itself is NOT importable from a pack, so the
// tool is registered as a plain definition object (same as ask/pi-extension.js).

import { applyTaskMutation } from './state-reducer.js'
import { buildToolResult } from './response-envelope.js'
import {
  bindApi,
  apiFor,
  readState,
  setState,
  persistState,
  emitSnapshot,
  withStateLock,
} from './todo-store.js'

export const TODO_TOOL_NAME = 'todo'

export const DEFAULT_PROMPT_SNIPPET =
  'Manage a task list to track multi-step progress'

export const DEFAULT_PROMPT_GUIDELINES = [
  'Use `todo` for complex work with 3+ steps, when the user gives you a list of tasks, or immediately after receiving new instructions to capture requirements. Skip it for single trivial tasks and purely conversational requests.',
  'When starting any task, mark it in_progress BEFORE beginning work. Mark it completed IMMEDIATELY when done — never batch completions. Exactly one task should be in_progress at a time.',
  'Never mark a task completed if tests are failing, the implementation is partial, or you hit unresolved errors — keep it in_progress and create a new task for the blocker instead.',
  'Task status is a 4-state machine: pending → in_progress → completed, plus deleted as a tombstone. Pass activeForm (present-continuous label, e.g. \'researching existing tool\') when marking in_progress.',
  'To change a task\'s status, call update with the task id and the target status, e.g. {"action":"update","id":3,"status":"completed"} or {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}. status is the field that changes the task; an update without a mutable field (status or another) is rejected.',
  'Use blockedBy to express dependencies (A is blocked by B). On create, pass blockedBy as the initial set. On update, use addBlockedBy / removeBlockedBy (additive merge — do not resend the full array). Cycles are rejected.',
  'list hides tombstoned (deleted) tasks by default; pass includeDeleted:true to see them. Pass status to filter by a single status.',
  'Subject must be short and imperative (e.g. \'Research existing tool\'); description is for long-form detail. activeForm is a present-continuous label shown while in_progress.',
]

// JSON Schema (pi accepts plain JSON Schema; the host's TypeBox twin carried the
// same descriptions).
const PARAMS_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['create', 'update', 'list', 'get', 'delete', 'clear'],
    },
    subject: {
      type: 'string',
      description: 'Task subject line (required for create)',
    },
    description: {
      type: 'string',
      description: 'Long-form task description',
    },
    activeForm: {
      type: 'string',
      description:
        "Present-continuous spinner label shown while status is in_progress (e.g. 'writing tests')",
    },
    status: {
      type: 'string',
      enum: ['pending', 'in_progress', 'completed', 'deleted'],
    },
    blockedBy: {
      type: 'array',
      items: { type: 'number' },
      description: 'Initial blockedBy ids (create only)',
    },
    addBlockedBy: {
      type: 'array',
      items: { type: 'number' },
      description: 'Task ids to add to blockedBy (update only, additive merge)',
    },
    removeBlockedBy: {
      type: 'array',
      items: { type: 'number' },
      description: 'Task ids to remove from blockedBy (update only, additive merge)',
    },
    owner: {
      type: 'string',
      description: 'Agent/owner assigned to this task',
    },
    metadata: {
      type: 'object',
      additionalProperties: true,
      description:
        'Arbitrary metadata; pass null value for a key to delete that key on update',
    },
    id: {
      type: 'number',
      description: 'Task id (required for update, get, delete)',
    },
    includeDeleted: {
      type: 'boolean',
      description:
        'If true, list action returns deleted (tombstoned) tasks as well. Default: false.',
    },
  },
  required: ['action'],
}

const TOOL_DESCRIPTION =
  'Manage a task list for tracking multi-step progress. Actions: create, update, list, get, delete, clear. Status: pending → in_progress → completed, plus deleted tombstone. Use as the default workflow for multi-step tasks: break the task into steps first, mark one in_progress at a time, complete it immediately when done.'

/**
 * Runs one todo operation against the session store. `sessionId` is the
 * loader-bound current session (api.sessionId); null means "no live run
 * context" and reproduces the host's exact failure envelope.
 */
export async function executeTodo(params, sessionId) {
  const action = params ? params.action : undefined
  if (!sessionId) {
    return {
      content: [
        {
          type: 'text',
          text: 'Error: no active run context for todo',
        },
      ],
      details: {
        action: action,
        params: params,
        tasks: [],
        nextId: 1,
        error: 'no active run context',
      },
    }
  }
  const api = apiFor(sessionId)
  // The whole read-modify-write runs under the session lock: the worker seat
  // and the main-process backend are separate processes over one file.
  const result = await withStateLock(sessionId, api, async () => {
    const prev = await readState(sessionId, api)
    const r = applyTaskMutation(prev, action, params)
    setState(sessionId, r.state)
    await persistState(sessionId, r.state, api)
    return r
  })
  emitSnapshot(sessionId, api)
  return buildToolResult(action, params, result.state, result.op)
}

export function createTodoTool(api) {
  return {
    name: TODO_TOOL_NAME,
    label: 'Todo',
    description: TOOL_DESCRIPTION,
    promptSnippet: DEFAULT_PROMPT_SNIPPET,
    promptGuidelines: DEFAULT_PROMPT_GUIDELINES,
    parameters: PARAMS_SCHEMA,
    async execute(_toolCallId, params) {
      return executeTodo(params, api ? api.sessionId : null)
    },
  }
}

export function createPiExtensions(api) {
  bindApi(api)
  return {
    todo: [(pi) => pi.registerTool(createTodoTool(api))],
  }
}
