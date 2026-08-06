export type ModelOverride = { providerId: string; modelId: string }

/** Renderer-owned follow-up queue item (in-memory only; not persisted). */
export type QueuedMessage = {
  id: string
  text: string
  createdAt: number
}

export type MessageRole = 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'system'

export interface Message {
  id: string
  role: MessageRole
  content: string
  createdAt: number
  runId?: string
  thinking?: string
  thinkingCollapsed?: boolean
  toolName?: string
  toolArgs?: unknown
  toolOk?: boolean
  toolValue?: unknown
  durationMs?: number
}

export interface Artifact {
  id: string
  sessionId: string
  createdAt: number
  kind: 'tool-result' | 'log' | 'path' | 'status'
  title: string
  ok?: boolean
  summary: string
  detail?: unknown
  path?: string
}

export interface Session {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  pinned?: boolean
  running?: boolean
  workflowId?: string | null
  sessionDir?: string | null
  createdDate?: string | null
  folderName?: string | null
  modelOverride?: ModelOverride | null
  permissionMode?: 'default' | 'full'
  messages: Message[]
  artifacts: Artifact[]
}

export interface LayoutState {
  siderCollapsed: boolean
  splitterSizes: number[]
  rightExpanded: boolean
}

export interface SessionsStore {
  version: 1
  activeSessionId: string | null
  sessions: Session[]
}

export type SessionAction =
  | { type: 'session/create'; sessionId?: string; modelOverride?: ModelOverride | null }
  | { type: 'session/select'; sessionId: string }
  | { type: 'session/delete'; sessionId: string }
  | { type: 'message/append'; sessionId: string; message: Message }
  | { type: 'message/update'; sessionId: string; messageId: string; content?: string; thinking?: string; thinkingCollapsed?: boolean; durationMs?: number; runId?: string }
  | { type: 'artifact/append'; artifact: Artifact }
  | { type: 'artifact/clear'; sessionId: string }
  | { type: 'agent/setRunning'; running: boolean; sessionId?: string | null }
  | { type: 'session/rename'; sessionId: string; title: string }
  | { type: 'session/setWorkflowId'; sessionId: string; workflowId: string | null }
  | { type: 'session/setDir'; sessionId: string; sessionDir: string; createdDate: string; folderName: string }
  | { type: 'session/setModelOverride'; sessionId: string; modelOverride: ModelOverride | null }
  | { type: 'session/setPermissionMode'; sessionId: string; permissionMode: 'default' | 'full' }
  | { type: 'session/clearActive' }
  | { type: 'hydrate'; store: SessionsStore }
