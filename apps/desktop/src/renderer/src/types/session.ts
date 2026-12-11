import type { PermissionConfig, MessageAnnotation, MessageReactions, MessageReactionsPatch } from '@fatiao/shared'

export type ModelOverride = { providerId: string; modelId: string }

/** Legacy string modes from the deleted ask/never model; migrated on load. */
export type LegacyPermissionMode = 'default' | 'full'

/** Effective session run permission: auto (reviewer gate) | skip (bypass). */
export type SessionPermissionMode = PermissionConfig | LegacyPermissionMode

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

/** Trace-row category (Slice 4): what kind of auxiliary row this is, when the
 * producer tagged one. Purely presentational metadata — optional, so every
 * pre-Slice-4 producer payload and persisted row stays valid. */
export type TraceCategory = 'tool' | 'skill' | 'plugin' | 'terminal' | 'prompt'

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
  /** Optimistic renderer-only marker: this row was appended locally when the
   * queue-promote IPC acked, BEFORE pi actually consumed the text at a turn
   * boundary. The real `user_message` event upgrades it (backfills turnId/runId)
   * and clears the flag; a failed/rejected promote removes ONLY rows still
   * carrying this flag, so a real or already-upgraded row is never deleted.
   * Ephemeral — persisted rows and live-delivered rows never set it (optional,
   * so pre-existing sessions stay valid). */
  steeringPending?: boolean
  durationMs?: number
  artifactIds?: string[]
  followUps?: string[]
  attachments?: Attachment[]
  knowledgeBases?: { id: string; name: string }[]
  kbSegments?: KBTextSegment[]
  /** Generic plugin-attached annotations (durable, renderable chips). Produced
   * through host.call('annotateMessage') or by the host composer; rendered by
   * the generic chat tail row. */
  annotations?: MessageAnnotation[]
  /** Bidirectional emoji reactions: at most one per actor (`user` / `agent`).
   * Persisted as per-actor `__loc` / `__entryId` ui-event patches, so a single
   * actor's update never clobbers the sibling actor. Optional — pre-#8 rows
   * and transcript-only rows may omit it. */
  reactions?: MessageReactions
  /** #183: trigger turn that must not render as a bubble (automation / proactive
   * `hiddenUserTurn` runs). The row still exists for turn bookkeeping; the chat
   * surface filters it out. Optional — persisted rows predate it. */
  hidden?: boolean
  /** #183: pi's session-entry id for this row (stamped by main on transcript
   * load). Join key for `__entryId` ui-event patches; absent on older rows. */
  entryId?: string
  /** Turn identity (Slice 3): producer turn marker; same runId splits into separate rows per turnId. */
  turnId?: string
  /** Ask trace identity (Slice 3): stable request id for ask_user_question HITL rows (idempotent dedupe). */
  toolRequestId?: string
  /** Tool-call identity (Slice 1B): the pi `toolCallId` copied verbatim from
   * the tool_start event that created this row, when the producer supplied one.
   * Two same-name same-args calls therefore stay two distinct rows, and each
   * tool_end finalizes its own row. Optional — pre-1A persisted rows and
   * id-less producers (mock/steps) omit it and keep the legacy name+run/turn
   * matching path. Never synthesized from name/args/order. */
  toolCallId?: string
  /** When tool_start was seen (timestamp in ms). Optional — only set during
   * live streaming; used to compute durationMs on tool_end. Absent on older
   * persisted rows. */
  toolStartedAt?: number
  /** Assistant delta identity (Slice 1b): 1-based per-turn delta watermark of the
   * contiguous prefix durably persisted into this row. Lets replay/live re-seed
   * exact dedupe so a repeated chunk (a,b,b) stays abb instead of collapsing.
   * Optional — old persisted messages without it stay valid. */
  deltaSeq?: number
  /** Trace category (Slice 4): absent on ordinary chat rows. */
  traceCategory?: TraceCategory
  /** Trace short label (Slice 4): e.g. the tool/skill/plugin name. */
  traceLabel?: string
  /** Trace body text (Slice 4): the details shown when the row is expanded. */
  traceText?: string
  /** When thinking started (timestamp in ms). Optional — only set during streaming turns. */
  thinkingStartedAt?: number
  /** Total thinking duration in milliseconds when turn completed. Optional — persisted via ui-events for history replay. */
  thinkingDurationMs?: number
  /** Trace body was clipped to a producer-side length cap (Slice 4). */
  traceTruncated?: boolean
  /** Trace prompt subtype (Slice 4): which prompt variant this row records. */
  promptType?: string
}

export type ArtifactFormat = 'document' | 'word' | 'spreadsheet' | 'app' | 'image' | 'html' | 'pdf' | 'file' | 'office' | 'doc' | 'sheet' | 'deck'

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

/** Context-window gauge value (mirrors the main-side `context_usage` payload).
 *  `contextWindow: 0` = unknown; consumers fall back to the selected model's
 *  declared window. */
export interface ContextUsage {
  tokens: number | null
  contextWindow: number
  percent: number | null
  /** tokens came from the chars/4 estimate, not provider usage. */
  estimated?: boolean
}

export interface Session {
  id: string
  title: string
  /** #249 — the bot that owns this chat. Absent = `default` (every pre-#249 row). */
  botId?: string
  createdAt: number
  updatedAt: number
  pinned?: boolean
  running?: boolean
  sessionDir?: string | null
  projectPath?: string | null
  firstMessageAt?: number
  createdDate?: string | null
  folderName?: string | null
  modelOverride?: ModelOverride | null
  /** Composer run permission for this session (auto | skip). */
  permissionMode?: SessionPermissionMode
  /** Live context-window gauge (composer ring). Ephemeral — never persisted;
   *  refilled by `context_usage` agent events or by the transcript backfill. */
  contextUsage?: ContextUsage | null
  // Generic agent-run mount map; KB ids live at mounts.kb (legacy top-level
  // kb ids removed in S1.3b).
  mounts?: Record<string, unknown>
  draftAttachments?: Attachment[]
  /** Unsent composer text handed off from the New Task page together with
   *  draftAttachments (single atomic draft — the old fire-and-forget
   *  requestComposerFill event was lost when the composer was not mounted yet). */
  draftText?: string
  /** Lane B1 (#284): structured @bot mention tokens persisted alongside draftText.
   *  Sanitized on hydrate (deduped by botId, non-empty botId+name), stored in side table.
   *  Optional — legacy sessions carry no key.
   */
  draftMentions?: { botId: string; name: string }[]
  messages: Message[]
  artifacts: Artifact[]
  pendingArtifactBinds?: { runId?: string; turnId?: string; ids: string[] }[]
  // ephemeral — never persisted (stripped before storage)
  /**
   * #192 (L3) DEPRECATED COMPAT MIRROR — do not read as the source of truth.
   *
   * Artifact tabs moved to the store-global `artifactTabs` + `activeArtifactTabId`.
   * The reducer keeps THIS field mirrored onto the tab's OWNER session (and nothing
   * else) for exactly one reason: `layout/AppShell.tsx:100/194` still derives the
   * output-overlay visibility from `activeSession.activeArtifactId`, and that file
   * belongs to lane L4. Once AppShell reads `store.activeArtifactTabId`, this mirror
   * and the field both go away. `state/artifactTabs.selfcheck.mjs` pins the mirror
   * contract so it cannot silently diverge from the global fields.
   */
  activeArtifactId?: string | null
  /** #192 (L3) DEPRECATED: the tab list lives in `SessionsStore.artifactTabs` now.
   *  Kept because `state/storage.ts` (outside this lane's file set) type-references
   *  it while stripping ephemerals; nothing writes it any more. */
  openedArtifactIds?: string[]
  openedBrowserTabs?: { id: string; title: string; url: string }[]
  activeBrowserTabId?: string | null
  /** #254 — ephemeral: which bot's computer tab is open in this session (at most one). */
  openedComputerBotId?: string | null
  /** #254 — ephemeral: whether the computer tab is currently active (vs browser/artifact/workspace). */
  activeComputerTab?: boolean
  // ephemeral, never persisted: display + activation order of workspace tabs.
  // #192 (L3): still orders the THREE kinds (artifact entries included), but an
  // artifact entry only exists while the id is in the global `artifactTabs` — the
  // store is the tab authority, this row is only the chat panel's order.
  workspaceTabOrder?: { kind: 'artifact' | 'browser' | 'workspace' | 'computer'; id: string }[]
  /** PERSISTED mirror of the slides-workspace tab per project root. Rebuilt from
   *  `workspace:state` pushes; `root` is the open-slide project abs path. */
  workspaces?: Record<string, { tabId?: string; status: 'probing' | 'starting' | 'ready' | 'crashed' | 'stopped' | 'unavailable'; port?: number; url?: string; lastError?: { message: string; fatiaoCode?: string }; restarts?: number }>
  /** ephemeral, never persisted: which workspace tab is showing. */
  activeWorkspaceRoot?: string | null
}

/** KB ids live at Session.mounts.kb; legacy top-level kb ids removed in S1.3b. */
export function getKbIds(session?: Session | null): string[] {
  return (session?.mounts?.kb as string[] | undefined) ?? []
}

/**
 * #192 (L3) — ONE artifact tab surface for the whole app.
 *
 * An artifact tab is GLOBAL: one set shared by the chat right panel and the Library
 * page, surviving session switches and session deletes (unlike browser tabs and
 * slides-workspace tabs, which stay per-session). `sessionId` is only the tab's
 * OWNER — the session that produced the artifact — used for nothing but the editor's
 * `sessionId` prop and the tab's owner tooltip. The owner may already be deleted
 * (issue #192 §4.1: artifacts outlive their session), so no consumer may treat it
 * as "this session exists".
 */
export interface ArtifactTab {
  /** Artifact id; the id IS the tab identity. */
  id: string
  /** Owning session id (label + editor prop only; may name a deleted session). */
  sessionId: string
}

/**
 * #192 (L3) — the ONE `editable` rule, shared by the chat card bridge
 * (`hooks/useAgentBridge.ts`, was `fmt !== 'file'`) and the Library page.
 *
 * `editable` says only one thing: mount the editor SHELL (header + draft store +
 * format router in `ArtifactEditorShell`) instead of the bare read-only
 * `ArtifactView`. A `file` card is deliberately NOT editable at this level so the
 * shell's own `case 'file'` router decides by extension (.docx → MarkdownEditor,
 * .csv/.xlsx → CsvEditor, .html → HtmlPageEditor, everything else → read-only
 * ArtifactView). There is no second routing table — do not add one.
 *
 * `hasOwnDoc` = the artifact has its own document on disk (`artifactDocExists`).
 * The Library only has an index row, so a row whose document is gone must not mount
 * a draft editor over nothing (its autosave would paint an empty document); it
 * renders read-only. A chat card straight out of an `artifact.create`/`update` tool
 * result always owns its doc, which is why the bridge passes `true` there and the
 * rule stays byte-identical to the old `fmt !== 'file'`.
 */
export function artifactEditable(
  format: ArtifactFormat | undefined | null,
  hasOwnDoc: boolean,
): boolean {
  if (!format) return false
  if (!hasOwnDoc) return false
  return format !== 'file'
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
  /**
   * #249 — which bot the shell is showing. Default `'default'` (absent = default),
   * so a pre-#249 payload boots into exactly the same view. Switching it is a
   * `session/setActiveBot` action: it selects that bot's main chat and makes the
   * sidebar show only that bot's rows.
   */
  activeBotId?: string
  /**
   * #192 (L3) — the GLOBAL artifact tab strip (see `ArtifactTab`). Moved OUT of
   * `Session`: one set of tabs is shared by the chat right panel and the Library
   * page. Persisted with the rest of the store (`state/storage.ts` writes it next to
   * `activeSessionId`), so a restart restores the open tabs.
   *
   * NOT cleared by `session/select`, `session/open`, `session/clearActive`; only
   * `session/delete` touches it, and only to drop the deleted session's OWN tabs
   * (the artifacts themselves survive — that is the product rule of issue #192).
   * Optional so a pre-#192 payload / a hand-built store literal stays valid; treat
   * absence as the empty list (`?? []`).
   */
  artifactTabs?: ArtifactTab[]
  /** #192 (L3): the active tab of the global strip; null = no artifact tab showing. */
  activeArtifactTabId?: string | null
}

export type SessionAction =
  | { type: 'session/create'; sessionId?: string; modelOverride?: ModelOverride | null; /** #249 — owner bot (absent = default). */ botId?: string; /** false ⇒ keep the current active session (e.g. a background broadcast stub); default true. */ activate?: boolean }
  | { type: 'session/select'; sessionId: string }
  | { type: 'session/setActiveBot'; botId: string }
  | {
      type: 'session/open'
      sessionId: string
      /** #249 — owner bot of the adopted row (absent = default). */
      botId?: string
      title?: string
      messages?: Message[]
      artifacts?: Artifact[]
      /** Adopt: authoritative first-message time from the index (beats Date.now()). */
      createdAt?: number
      projectPath?: string | null
      firstMessageAt?: number
      /** false ⇒ do not steal the active session (boot adopt of background runs). */
      activate?: boolean
    }
  | { type: 'session/delete'; sessionId: string }
  | {
      type: 'message/append'
      sessionId: string
      message: Message
      silent?: boolean
      /** Slice 4 trace metadata, mirrored onto the appended row. */
      traceCategory?: TraceCategory
      traceLabel?: string
      traceText?: string
      traceTruncated?: boolean
      promptType?: string
    }
  | { type: 'message/update'; sessionId: string; messageId: string; content?: string; thinking?: string; thinkingCollapsed?: boolean; durationMs?: number; runId?: string; turnId?: string; followUps?: string[] | null; knowledgeBases?: { id: string; name: string }[] | null; kbSegments?: KBTextSegment[] | null; annotations?: MessageAnnotation[] | null; /** Bidirectional reactions (Issue #8). `reactions` is the merged record; `reactionsPatch` is the single-actor ui-event patch (null retracts that actor). `skipUiEvent` means the host already wrote ui-events.jsonl. */ reactions?: MessageReactions | null; reactionsPatch?: MessageReactionsPatch; skipUiEvent?: boolean; toolOk?: boolean; toolRunning?: boolean; toolValue?: unknown; toolRequestId?: string; deltaSeq?: number; /** Slice 4 trace metadata: omitted ⇒ untouched, so every pre-Slice-4 caller
   * (streaming, tool finalize, follow-ups, …) stays valid. */
      traceCategory?: TraceCategory | null; traceLabel?: string | null; traceText?: string | null; traceTruncated?: boolean | null; promptType?: string | null; /** Slice 3: clear the ephemeral optimistic-promote marker on a row the real
   * `user_message` event just upgraded. Omitted ⇒ untouched, so every pre-Slice-3
   * caller (streaming, tool finalize, follow-ups, …) stays valid. */
      steeringPending?: boolean; /** Promote relocation: after upgrade, move the row to the array tail so inner-loop output stays above it. Omitted ⇒ in-place update. */ moveToEnd?: boolean; /** Backfill of the producer's user_message attachments onto an already-present row (the optimistic row is created without them). Omitted ⇒ untouched. */ attachments?: Attachment[]; silent?: boolean }
  | {
      type: 'message/toolFinalize'
      sessionId: string
      toolName: string
      toolOk: boolean
      toolValue?: unknown
      /** #318 — measured elapsed time for this tool call (producer-computed on
       * tool_end). Persisted on the finalized row so the turn rail can show it
       * after completion/reload. Optional: legacy events omit it. */
      durationMs?: number
      /** N2: error text for a failed row (pi wraps it as {content:[{text}]} — the
       * host flattens it). Without it the collapsed row can only say "failed". */
      content?: string
      runId?: string
      turnId?: string
      /** Slice 1B: exact tool-call identity. When non-empty the reducer matches
       * ONLY the running row carrying this exact id — never another same-name
       * row — and no-ops when no such row exists. Omitted/empty keeps the
       * legacy name + run/turn fallback, so pre-1B callers stay valid. */
      toolCallId?: string
      silent?: boolean
    }
  | { type: 'message/truncateAfter'; sessionId: string; id: string }
  /** Guarded removal of an optimistic promote row: deletes the row ONLY when it
   * exists in this session AND still carries `steeringPending === true`. A row
   * already upgraded by the real `user_message` event (flag cleared) or a
   * genuine user row is never touched. Non-matching = exact state no-op. */
  | { type: 'message/removePending'; sessionId: string; messageId: string }
  | { type: 'artifact/append'; artifact: Artifact; messageId?: string; runId?: string; turnId?: string; silent?: boolean }
  | { type: 'artifact/update'; sessionId: string; artifactId: string; status?: 'draft' | 'final'; title?: string; format?: ArtifactFormat; editable?: boolean; downloadable?: boolean; silent?: boolean }
  /** #157: an artifact was DELETED in main (the `artifact:changed` payload carried
   *  `deleted:true`). Drops it from `s.artifacts` and, when it was the open tab,
   *  selects the neighbour exactly like `ui/closeArtifact` does. `silent` keeps
   *  `updatedAt` untouched for the boot-time reconciliation pass. */
  | { type: 'artifact/remove'; sessionId: string; artifactId: string; silent?: boolean }
  | { type: 'artifact/clear'; sessionId: string }
  | { type: 'agent/setRunning'; running: boolean; sessionId?: string | null }
  | { type: 'session/rename'; sessionId: string; title: string }
  | { type: 'session/setDir'; sessionId: string; sessionDir: string; createdDate: string; folderName: string }
  | { type: 'session/setModelOverride'; sessionId: string; modelOverride: ModelOverride | null }
  | { type: 'session/setContextUsage'; sessionId: string; contextUsage: ContextUsage | null }
  | { type: 'session/setPermissionMode'; sessionId: string; permissionMode: SessionPermissionMode }
  | { type: 'session/setProjectPath'; sessionId: string; projectPath: string | null }
  | { type: 'session/setMounts'; sessionId: string; mounts: Record<string, unknown> }
  | { type: 'session/setDraftAttachments'; sessionId: string; draftAttachments: Attachment[]; draftText?: string; draftMentions?: { botId: string; name: string }[] }
  /** #192 (L3): opens (or re-selects) a tab in the GLOBAL strip; `sessionId` is the
   *  tab's OWNER, not the session to switch to. Signature unchanged for every call site. */
  | { type: 'ui/selectArtifact'; sessionId: string; artifactId: string }
  /** #192 (L3): closes a tab in the GLOBAL strip. `artifactId` omitted ⇒ legacy
   *  "drop the selection only" (AppShell's collapse path), which now clears
   *  `activeArtifactTabId` instead of a per-session field. */
  | { type: 'ui/closeArtifact'; sessionId: string; artifactId?: string }
  | { type: 'ui/openBrowserTab'; sessionId: string; tab: { id: string; title: string; url: string } }
  | { type: 'ui/selectBrowserTab'; sessionId: string; tabId: string }
  | { type: 'ui/closeBrowserTab'; sessionId: string; tabId: string }
  | { type: 'ui/updateBrowserTab'; sessionId: string; tabId: string; title?: string; url?: string }
  /** #254 — open a computer tab for a bot (at most one per bot across all sessions). */
  | { type: 'ui/openComputerTab'; sessionId: string; botId: string }
  | { type: 'ui/selectComputerTab'; sessionId: string; botId: string }
  | { type: 'ui/closeComputerTab'; sessionId: string; botId: string }
  | { type: 'ui/openWorkspaceTab'; sessionId: string; root: string; tabId?: string; status?: 'probing' | 'starting' | 'ready' | 'crashed' | 'stopped' | 'unavailable'; port?: number; url?: string }
  | { type: 'ui/selectWorkspaceTab'; sessionId: string; root: string }
  | { type: 'ui/closeWorkspaceTab'; sessionId: string; root: string }
  | { type: 'ui/updateWorkspaceState'; sessionId: string; root: string; status?: 'probing' | 'starting' | 'ready' | 'crashed' | 'stopped' | 'unavailable'; port?: number; url?: string; tabId?: string; lastError?: { message: string; fatiaoCode?: string }; restarts?: number }
  | { type: 'session/clearActive' }
  | { type: 'message/prependOlder'; sessionId: string; messages: Message[] }
  | { type: 'hydrate'; store: SessionsStore }
