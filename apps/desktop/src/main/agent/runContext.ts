/** Current agent run session — tools (e.g. workflow.*) may bind without model passing sessionId. */
let currentSessionId: string | null = null

export function setCurrentAgentSessionId(sessionId: string | null): void {
  currentSessionId = sessionId
}

export function getCurrentAgentSessionId(): string | null {
  return currentSessionId
}

export function withAgentSessionId<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = currentSessionId
  currentSessionId = sessionId
  return fn().finally(() => {
    currentSessionId = prev
  })
}
