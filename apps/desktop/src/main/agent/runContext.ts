/**
 * Current agent run context — tools may bind without model passing sessionId.
 *
 * Node ALS does NOT continue into EventEmitter 'data' callbacks (rpcToolBridge
 * socket). executeGoal's withAgent* store is invisible inside handleHostToolCall
 * unless the host runner re-enters ALS with opts.sessionId / opts.runId. That
 * wrap is the product fix. inputMutex already serializes mouse/key — leave it.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

type Store = { sessionId: string | null; runId: string | null }
const als = new AsyncLocalStorage<Store>()
const fallback: Store = { sessionId: null, runId: null }

function store(): Store {
  return als.getStore() ?? fallback
}

export function setCurrentAgentSessionId(sessionId: string | null): void {
  store().sessionId = sessionId
}

export function getCurrentAgentSessionId(): string | null {
  return store().sessionId
}

export function setCurrentAgentRunId(runId: string | null): void {
  store().runId = runId
}

export function getCurrentAgentRunId(): string | null {
  return store().runId
}

export function withAgentSessionId<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const parent = store()
  return als.run({ sessionId, runId: parent.runId }, fn)
}

export function withAgentRunId<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  const parent = store()
  return als.run({ sessionId: parent.sessionId, runId }, fn)
}
