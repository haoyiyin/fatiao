import type { PermissionConfig } from '@fatiao/shared'

/** Legacy string mode, kept for the rollback window; superseded by PermissionConfig. */
export type LegacyPermissionMode = 'default' | 'full'

/** Effective session permission: canonical object going forward, legacy string during rollback. */
export type SessionPermissionMode = PermissionConfig | LegacyPermissionMode

export type ModelOverride = { providerId: string; modelId: string }

/** Renderer-owned follow-up queue item (in-memory only; not persisted). */
export type KBTextSegment = { t: 'text'; v: string } | { t: 'kb'; id: string }

export type QueuedMessage = {
  id: string
  text: string
  createdAt: number
  attachments?: Attachment[]
  knowledgeBases?: { id: string; name: string }[]
  kbSegments?: KBTextSegment[]
}

export type MessageRole = 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'system'

export interface Attachment {
  id: string
  name: string
  relPath: string
  size: number
  artifactId?: string
}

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
  artifactIds?: string[]
  followUps?: string[]
  attachments?: Attachment[]
  knowledgeBases?: { id: string; name: string }[]
  kbSegments?: KBTextSegment[]
}

export type ArtifactFormat = 'document' | 'word' | 'spreadsheet' | 'app' | 'image' | 'html' | 'pdf' | 'file' | 'office'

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
  // v2 fields — format presence distinguishes new-format artifacts from legacy tool-result ones
  format?: ArtifactFormat
  status?: 'draft' | 'final'
  editable?: boolean
  downloadable?: boolean
  runId?: string
  messageId?: string
}

export interface Session {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  pinned?: boolean
  running?: boolean
  sessionDir?: string | null
  createdDate?: string | null
  folderName?: string | null
  modelOverride?: ModelOverride | null
  permissionMode?: SessionPermissionMode
  knowledgeBaseIds?: string[]
  draftAttachments?: Attachment[]
  messages: Message[]
  artifacts: Artifact[]
  // ephemeral — never persisted (stripped before storage)
  activeArtifactId?: string | null
  openedArtifactIds?: string[]
  openedBrowserTabs?: { id: string; title: string; url: string }[]
  activeBrowserTabId?: string | null
  // ephemeral, never persisted: display + activation order of workspace tabs
  workspaceTabOrder?: { kind: 'artifact' | 'browser'; id: string }[]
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
  | {
      type: 'session/open'
      sessionId: string
      title?: string
      messages?: Message[]
      artifacts?: Artifact[]
    }
  | { type: 'session/delete'; sessionId: string }
  | { type: 'message/append'; sessionId: string; message: Message; silent?: boolean }
  | { type: 'message/update'; sessionId: string; messageId: string; content?: string; thinking?: string; thinkingCollapsed?: boolean; durationMs?: number; runId?: string; followUps?: string[] | null; knowledgeBases?: { id: string; name: string }[] | null; kbSegments?: KBTextSegment[] | null; silent?: boolean }
  | { type: 'message/truncateAfter'; sessionId: string; id: string }
  | { type: 'artifact/append'; artifact: Artifact; messageId?: string; runId?: string; silent?: boolean }
  | { type: 'artifact/update'; sessionId: string; artifactId: string; status?: 'draft' | 'final'; title?: string; format?: ArtifactFormat; editable?: boolean; downloadable?: boolean; silent?: boolean }
  | { type: 'artifact/clear'; sessionId: string }
  | { type: 'agent/setRunning'; running: boolean; sessionId?: string | null }
  | { type: 'session/rename'; sessionId: string; title: string }
  | { type: 'session/setDir'; sessionId: string; sessionDir: string; createdDate: string; folderName: string }
  | { type: 'session/setModelOverride'; sessionId: string; modelOverride: ModelOverride | null }
  | { type: 'session/setPermissionMode'; sessionId: string; permissionMode: SessionPermissionMode }
  | { type: 'session/setKnowledgeBaseIds'; sessionId: string; knowledgeBaseIds: string[] }
  | { type: 'session/setDraftAttachments'; sessionId: string; draftAttachments: Attachment[] }
  | { type: 'ui/selectArtifact'; sessionId: string; artifactId: string }
  | { type: 'ui/closeArtifact'; sessionId: string; artifactId?: string }
  | { type: 'ui/openBrowserTab'; sessionId: string; tab: { id: string; title: string; url: string } }
  | { type: 'ui/selectBrowserTab'; sessionId: string; tabId: string }
  | { type: 'ui/closeBrowserTab'; sessionId: string; tabId: string }
  | { type: 'ui/updateBrowserTab'; sessionId: string; tabId: string; title?: string; url?: string }
  | { type: 'session/clearActive' }
  | { type: 'hydrate'; store: SessionsStore }
