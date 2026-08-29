import type { PermissionConfig } from '@fatiao/shared'

/** Legacy string mode, kept for the rollback window; superseded by PermissionConfig. */
export type LegacyPermissionMode = 'default' | 'full'

/** Effective session permission: canonical object going forward, legacy string during rollback. */
export type SessionPermissionMode = PermissionConfig | LegacyPermissionMode

export type ModelOverride = { providerId: string; modelId: string }

/** Generic inline segment: plain text or a reference chip (KB, etc.). */
export type RefSegment =
  | { t: 'text'; v: string }
  | { t: 'ref'; id: string; kind?: string }

/** @deprecated aliases RefSegment; kept for persisted Message.kbSegments typing. */
export type KBTextSegment = RefSegment

export type QueuedMessage = {
  id: string
  text: string
  createdAt: number
  attachments?: Attachment[]
  knowledgeBases?: { id: string; name: string }[]
  kbSegments?: KBTextSegment[]
  // Dual-write during migration: mirrors knowledgeBases-derived kb mount until S1.3b deletes legacy.
  mounts?: Record<string, unknown>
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
  /** HITL ask_user_question row: the question text (collapsed summary + detail) */
  toolQuestion?: string
  /** tool-call row still executing (tool_start seen, no tool_end yet) */
  toolRunning?: boolean
  /** user message injected via steer (send-now / queue promote) */
  steering?: boolean
  durationMs?: number
  artifactIds?: string[]
  followUps?: string[]
  attachments?: Attachment[]
  knowledgeBases?: { id: string; name: string }[]
  kbSegments?: KBTextSegment[]
  /** Turn identity (Slice 3): producer turn marker; same runId splits into separate rows per turnId. */
  turnId?: string
  /** Ask trace identity (Slice 3): stable request id for ask_user_question HITL rows (idempotent dedupe). */
  toolRequestId?: string
  /** Assistant delta identity (Slice 1b): 1-based per-turn delta watermark of the
   * contiguous prefix durably persisted into this row. Lets replay/live re-seed
   * exact dedupe so a repeated chunk (a,b,b) stays abb instead of collapsing.
   * Optional — old persisted messages without it stay valid. */
  deltaSeq?: number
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
  // Generic agent-run mount map; KB ids live at mounts.kb (legacy top-level
  // kb ids removed in S1.3b).
  mounts?: Record<string, unknown>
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

/** KB ids live at Session.mounts.kb; legacy top-level kb ids removed in S1.3b. */
export function getKbIds(session?: Session | null): string[] {
  return (session?.mounts?.kb as string[] | undefined) ?? []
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
  | { type: 'message/update'; sessionId: string; messageId: string; content?: string; thinking?: string; thinkingCollapsed?: boolean; durationMs?: number; runId?: string; turnId?: string; followUps?: string[] | null; knowledgeBases?: { id: string; name: string }[] | null; kbSegments?: KBTextSegment[] | null; toolOk?: boolean; toolRunning?: boolean; toolValue?: unknown; toolRequestId?: string; deltaSeq?: number; silent?: boolean }
  | { type: 'message/toolFinalize'; sessionId: string; toolName: string; toolOk: boolean; toolValue?: unknown; runId?: string; turnId?: string; silent?: boolean }
  | { type: 'message/truncateAfter'; sessionId: string; id: string }
  | { type: 'artifact/append'; artifact: Artifact; messageId?: string; runId?: string; turnId?: string; silent?: boolean }
  | { type: 'artifact/update'; sessionId: string; artifactId: string; status?: 'draft' | 'final'; title?: string; format?: ArtifactFormat; editable?: boolean; downloadable?: boolean; silent?: boolean }
  | { type: 'artifact/clear'; sessionId: string }
  | { type: 'agent/setRunning'; running: boolean; sessionId?: string | null }
  | { type: 'session/rename'; sessionId: string; title: string }
  | { type: 'session/setDir'; sessionId: string; sessionDir: string; createdDate: string; folderName: string }
  | { type: 'session/setModelOverride'; sessionId: string; modelOverride: ModelOverride | null }
  | { type: 'session/setPermissionMode'; sessionId: string; permissionMode: SessionPermissionMode }
  | { type: 'session/setMounts'; sessionId: string; mounts: Record<string, unknown> }
  | { type: 'session/setDraftAttachments'; sessionId: string; draftAttachments: Attachment[] }
  | { type: 'ui/selectArtifact'; sessionId: string; artifactId: string }
  | { type: 'ui/closeArtifact'; sessionId: string; artifactId?: string }
  | { type: 'ui/openBrowserTab'; sessionId: string; tab: { id: string; title: string; url: string } }
  | { type: 'ui/selectBrowserTab'; sessionId: string; tabId: string }
  | { type: 'ui/closeBrowserTab'; sessionId: string; tabId: string }
  | { type: 'ui/updateBrowserTab'; sessionId: string; tabId: string; title?: string; url?: string }
  | { type: 'session/clearActive' }
  | { type: 'hydrate'; store: SessionsStore }
