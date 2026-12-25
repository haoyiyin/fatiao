/// <reference types="vite/client" />

interface HarnessStats {
  counts: { prompt: number; skill: number; subagent: number }
  totalRefinements: number
}

interface HarnessEntry {
  id: string
  kind: 'prompt' | 'skill' | 'subagent'
  title: string
  content: string
  path: string
  scope: 'global'
  source: 'refine' | 'user' | 'system'
  created_at: string
  updated_at: string
  version: number
}

interface RefinementResult {
  id: string
  trigger: string
  changes: string[]
  evidence: string
  outcome: string
  created_at: string
}

interface BrowserState {
  tabId: string
  attached: boolean
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

interface WorkspaceState {
  sessionId: string
  root: string
  status: 'probing' | 'starting' | 'ready' | 'crashed' | 'stopped' | 'unavailable'
  port?: number
  url?: string
  tabId?: string
  lastError?: { message: string; fatiaoCode?: string }
  restarts: number
}

interface WorkspaceProbeResult {
  ok: boolean
  node: { found: boolean; path?: string; version?: string; tooOld?: boolean; min?: string }
  npm: { found: boolean; path?: string; version?: string }
  reason?: 'node-missing' | 'npm-missing' | 'node-too-old'
  installHint: { steps: string[]; docsUrl: string; skillSlug: string }
}

/** #238 — the three fields the picker sends; main validates and rejects the rest. */
interface ThinkingLevelInput {
  providerId: string
  modelId: string
  level: string
}

interface BotResult<T> {
  ok: boolean
  value?: T
  message?: string
  fatiaoCode?: string
}

interface BotRecord {
  id: string
  name: string
  avatar?: string
  soul?: string
  defaultModel?: { providerId: string; modelId: string } | null
  createdAt: number
  updatedAt: number
}

interface BotCreateInput {
  id?: string
  name: string
  avatar?: string
  soul?: string
  defaultModel?: { providerId: string; modelId: string } | null
}

interface BotUpdateInput {
  name?: string
  avatar?: string | null
  soul?: string | null
  defaultModel?: { providerId: string; modelId: string } | null
  touch?: boolean
}

interface BotDeleteResult {
  ok: boolean
  botId: string
  removed: boolean
  steps: string[]
  error?: string
  fatiaoCode?: string
}

// #266 — per-bot memory rows + scheduled jobs (host IPC, not plugin calls).
type BotMemoryTarget = 'user' | 'memory' | 'failure'
interface BotMemoryEntry {
  target: BotMemoryTarget
  content: string
  preview: string
}
interface BotMemorySnapshot {
  entries: BotMemoryEntry[]
  counts: Record<string, number>
}

// Structured facts + consolidation surfaces.
type BotFactCategory = 'user_pref' | 'project' | 'tool' | 'general'
type BotFactOrigin = 'said' | 'confirmed' | 'inferred' | 'unknown'
type BotFactStatus = 'active' | 'ended' | 'merged'
interface BotFactRecord {
  id: number
  content: string
  category: BotFactCategory
  origin: BotFactOrigin
  trust: number
  keywords: string[]
  entities: string[]
  tags: string
  validFrom: string | null
  validTo: string | null
  status: BotFactStatus
  mergedInto: number | null
  versionId: number
  retrievalCount: number
  helpfulCount: number
  unhelpfulCount: number
  lastRecalledAt: number | null
  createdAt: number
  updatedAt: number
}
interface BotFactVersion {
  id: number
  factId: number
  versionId: number
  action: string
  content: string
  origin: BotFactOrigin
  validFrom: string | null
  validTo: string | null
  keywords: string[]
  entities: string[]
  createdAt: number
}
interface BotFactInput {
  content: string
  category?: BotFactCategory
  origin?: BotFactOrigin
  entities?: string[]
  keywords?: string[]
  tags?: string
  validFrom?: string
}
interface BotFactUpdateInput {
  mode?: 'correct' | 'end' | 'change'
  content?: string
  category?: BotFactCategory
  origin?: BotFactOrigin
  entities?: string[]
  keywords?: string[]
  validFrom?: string
  validTo?: string
  expectVersion?: number
}
interface BotFactsListOpts {
  query?: string
  search?: string
  status?: 'active' | 'ended' | 'all'
  category?: BotFactCategory
  origin?: BotFactOrigin
  limit?: number
  offset?: number
}
interface BotMemorySuggestion {
  id: number
  kind: string
  status: string
  title: string
  summary: string
  payload: Record<string, unknown>
  dedupeKey: string
  score: number
  createdAt: number
  resolvedAt: number | null
}
interface BotConsolidationRun {
  id: number
  trigger: string
  status: string
  startedAt: number
  finishedAt: number
  summary: string
  stats: Record<string, unknown>
  usedLlm: boolean
}
interface BotConsolidationStats {
  active: number
  ended: number
  merged: number
  entities: number
  tombstones: number
  byOrigin: Record<string, number>
  byCategory: Record<string, number>
}
interface BotConsolidationStatus {
  botId: string
  schedule: { dailyAt: string; enabled: boolean }
  lastRun: BotConsolidationRun | null
  recentRuns: BotConsolidationRun[]
  pendingSuggestions: BotMemorySuggestion[]
  pendingSuggestionCount: number
  consolidationLogTail: string
  stats: BotConsolidationStats | Record<string, unknown>
}
interface BotConsolidationCycleResult {
  ok: boolean
  botId: string
  trigger: string
  status: string
  usedLlm: boolean
  extracted: number
  promoted: number
  merged: number
  suggestionsCreated: number
  suggestionCount: number
  stats: Record<string, unknown>
}
interface BotMemorySuggestionResolveOpts {
  editedContent?: string
  keepFactId?: number
}
interface BotCronJob {
  id: string
  botId: string
  name?: string
  goal?: string
  targetSession?: 'main' | 'new'
  schedule?: { kind?: string; dailyAt?: string }
  enabled: boolean
  lastRunAt?: number | null
}
interface BotCronPatch {
  goal?: string
  dailyAt?: string
  targetSession?: 'main' | 'new'
}

// Issue #120 — per-bot vault credentials. Metadata never contains the secret;
// reveal is an explicit user gesture and the renderer only keeps it in memory.
type BotCredentialKind = 'login' | 'api_key'
type BotAuthScheme = 'bearer' | 'header' | 'basic'

interface BotLoginMetadata {
  id: string
  label: string
  kind: 'login'
  domains: string[]
  username: string
  notes?: string
  hasSecret: true
  createdAt: number
  updatedAt: number
}

interface BotApiKeyMetadata {
  id: string
  label: string
  kind: 'api_key'
  allowedDomains: string[]
  authScheme: BotAuthScheme
  headerName?: string
  envVarName?: string
  allowBashEnv: boolean
  notes?: string
  hasSecret: true
  createdAt: number
  updatedAt: number
}

type BotCredentialMetadata = BotLoginMetadata | BotApiKeyMetadata

type BotCredentialCreateInput =
  | {
      kind: 'login'
      label: string
      domains: string[]
      username: string
      password: string
      notes?: string
    }
  | {
      kind: 'api_key'
      label: string
      allowedDomains: string[]
      authScheme: BotAuthScheme
      headerName?: string
      envVarName?: string
      allowBashEnv?: boolean
      apiKey: string
      notes?: string
    }

type BotCredentialUpdateInput = {
  label?: string
  domains?: string[]
  username?: string
  password?: string
  allowedDomains?: string[]
  authScheme?: BotAuthScheme
  headerName?: string | null
  envVarName?: string | null
  allowBashEnv?: boolean
  apiKey?: string
  notes?: string | null
}

interface VaultPromptRequestView {
  requestId: string
  botId: string
  mode: 'create' | 'update'
  kind: BotCredentialKind
  credentialId?: string
  existingLabel?: string
  label?: string
  domains?: string[]
  allowedDomains?: string[]
  username?: string
  authScheme?: BotAuthScheme
  headerName?: string
  envVarName?: string
  allowBashEnv?: boolean
  notes?: string
  reason?: string
}

type VaultPromptRespondParams =
  | {
      requestId: string
      action: 'save'
      input: BotCredentialCreateInput | BotCredentialUpdateInput
    }
  | {
      requestId: string
      action: 'cancel'
    }

// #255 — cross-bot tools: audit rows + the live `bots:changed` push. An audit row
// exists for every mutation, refused ones included (`outcome` says which).
type BotChangeKind = 'profile' | 'skills' | 'memory' | 'cron' | 'channels' | 'sessions'

interface BotChangeEvent {
  kind: BotChangeKind
  botId?: string
  action: string
  ts: number
}

interface BotAuditEntry {
  id: string
  callerBotId: string
  targetBotId: string
  action: string
  toolName: string
  outcome: 'ok' | 'denied' | 'error'
  errorCode?: string
  summary: string
  createdAt: number
}

interface BotAuditFilter {
  botId?: string
  callerBotId?: string
  action?: string
  outcome?: 'ok' | 'denied' | 'error'
  limit?: number
}

// A2A (#253) — one hop of a bot-to-bot call, as the chat surface renders it.
interface A2aTraceRef {
  id: string
  callerBotId: string
  targetBotId: string
  hopDepth: number
  status: string
}

interface A2aTrace extends A2aTraceRef {
  parentSessionId?: string
  summary: string
  requestSummary?: string
  durationMs: number
  createdAt: number
}

// Channels (#251) — the retired `agents` pack's five adapters, now host code.
// Everything below is the SANITIZED view: no token, secret or cookie is ever in
// these shapes (main drops secret-shaped keys before replying).
interface ChannelLabel {
  zh: string
  en: string
}

interface ChannelCatalogRow {
  channel: string
  label: ChannelLabel
  caps: Record<string, unknown>
}

interface ChannelAccountView {
  id: string
  label: string
  enabled: boolean
  connected: boolean
  startedAt: number
  queue: number
  state: string
  brand: string
  agentId: string
  lastError: string
  lastErrorAt: number
  lastInboundAt: number
  hasToken?: boolean
  hasSecret?: boolean
  hasAccount?: boolean
  username?: string
  phone?: string
  maskedAccount?: string
  appIdHint?: string
  tokenHint?: string
  dmPolicy?: string
  allowedUserIds?: string[]
  denied?: Record<string, unknown> | null
  deniedPreview?: string
  setupCheck?: Record<string, unknown> | null
  hint?: string
  paired?: boolean
}

interface ChannelStatusView {
  channel: string
  label: ChannelLabel
  caps: Record<string, unknown>
  enabled: boolean
  connected: number
  accountCount: number
  outbox: number
  totalPeers: number
  error: string
  accounts: ChannelAccountView[]
}

interface ChannelBindingRow {
  botId: string
  channel: string
  accountId: string
}

interface ChannelsStatusSnapshot {
  enabled: boolean
  channels: ChannelStatusView[]
  bindings: ChannelBindingRow[]
  events: unknown[]
}

interface ChannelBotStatus {
  botId: string
  bound: boolean
  channel: string
  accountId: string
  enabled: boolean
  connected: boolean
  label: ChannelLabel
  accounts: ChannelAccountView[]
}

interface ChannelChangedEvent {
  kind: string
  botId?: string
  channel?: string
}

interface ChannelOnboardingView {
  botId: string
  channel: string
  accountId: string
  done: boolean
  pending: boolean
  step: string
  locale: string
  question: string
  resolution: string[]
  nextQuestion: string
  nextResolution: string[]
  options: string[]
}

type DesktopViewConnectionState = 'disconnected' | 'connecting' | 'observing' | 'takeover'
type DesktopViewControlOwner = 'none' | 'agent' | 'user'
interface DesktopViewState {
  sessionId: string | null
  status: DesktopViewConnectionState
  controlOwner: DesktopViewControlOwner
  width: number
  height: number
  fps: number
  lastFrameAt: number | null
  error?: string
  browserUrl?: string
  canGoBack?: boolean
  canGoForward?: boolean
  browserTitle?: string
}
interface DesktopViewFrame {
  dataUrl: string
  width: number
  height: number
  timestamp: number
}
interface IpcResult<T> {
  ok: boolean
  value?: T
  message?: string
  fatiaoCode?: string
}
type DesktopViewInputEvent =
  | { type: 'mouse-move'; x: number; y: number; buttons?: number }
  | { type: 'mouse-down'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'mouse-up'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'text-input'; text: string }
  | { type: 'wheel'; x: number; y: number; deltaX?: number; deltaY?: number }
  | { type: 'key-down'; key: string; code?: string; modifiers?: DesktopViewModifiers }
  | { type: 'key-up'; key: string; code?: string; modifiers?: DesktopViewModifiers }
  | { type: 'key-press'; key: string; code?: string; modifiers?: DesktopViewModifiers }
  | { type: 'clipboard-cut' }
  | { type: 'clipboard-paste'; text?: string }
  | { type: 'clipboard-copy'; text?: string }
interface DesktopViewModifiers {
  alt?: boolean
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
}

/** #273: why a container status carries a `reason`. The panel localizes this code and
 *  never the (English, diagnostic) reason text itself. */
type ContainerDesktopReasonCode =
  | 'docker_unavailable'
  | 'image_building'
  | 'container_exited'
  | 'port_not_loopback'
  | 'waiting_port'
  | 'run_failed'
  | 'build_failed'
  | 'stop_failed'
  | 'unsupported'
/** #273: the containerized Linux desktop's state as the panel sees it. */
interface DesktopViewContainerStatus {
  state: 'unavailable' | 'stopped' | 'starting' | 'running' | 'error'
  dockerAvailable: boolean
  running: boolean
  containerName: string | null
  viewerUrl: string | null
  image: string
  reason?: string
  reasonCode?: ContainerDesktopReasonCode
}


type SharingDisplayState = 'on' | 'paused'
type SharingProviderDisplayState = 'on' | 'paused' | 'cooling_down' | 'downgraded'

interface ChatgptDowngradeStatus {
  downgraded: boolean
  requestedModel?: string
  actualModel?: string
  reason?: string
  detectedAt?: string
  source?: 'passive' | 'probe'
  lastProbeAt?: string
  lastAutoProbeAt?: string
  probeCooldownUntil?: string
}

interface FatiaoSharingAvailableModelItem {
  id: string
  displayName?: string
  enabled: boolean
  coolingDown?: boolean
}

interface FatiaoSharingProviderItem {
  providerId: string
  displayName: string
  signedIn: boolean
  state: SharingProviderDisplayState
  paused: boolean
  matchedModelCount: number
  matchedModels: string[]
  maxConcurrency: number
  maxRpm: number
  availableModels?: FatiaoSharingAvailableModelItem[]
  excludedModels?: string[]
  autoPauseReason?: string
  autoResumeAt?: string
  downgrade?: ChatgptDowngradeStatus
}

type FatiaoSharingGiftCardStatus = 'active' | 'redeemed' | 'voided'

interface FatiaoSharingGiftCardItem {
  id: string
  code?: string | null
  codePrefix: string
  amountUnits: string
  amountUsd: string
  status: FatiaoSharingGiftCardStatus
  note: string | null
  createdAt: string
  redeemedAt: string | null
  voidedAt: string | null
}

interface FatiaoGiftCardRedeemResult {
  redemption: {
    id: string
    codePrefix: string
    amountUnits: string
    amountUsd: string
    redeemedAt: string
  }
  balance: {
    availableUnits: string
    availableUsd: string
  }
}

interface FatiaoSharingEarningsSummary {
  settledUsd: string
  committedUsd: string
  availableUsd: string
  availableUnits: string
  minPayoutUnits: string
  minPayoutUsd: string
  bscPayoutsEnabled: boolean
  shareBps: number
  minGiftCardUnits?: string
  minGiftCardUsd?: string
  maxActiveGiftCards?: number
  activeGiftCardCount?: number
}

interface FatiaoSharingPayoutItem {
  id: string
  status: string
  asset: string
  chain: string
  destinationAddress: string
  grossUsd: string
  netUsd: string
  txHash: string | null
  failureReason: string | null
  createdAt: string
  completedAt: string | null
}

interface FatiaoSharingTransferItem {
  id: string
  amountUnits: string
  amountUsd: string
  createdAt: string
}

interface FatiaoSharingStatusSnapshot {
  fatiaoSignedIn: boolean
  desktopSharingEnabled: boolean
  enabled: boolean
  state: SharingDisplayState
  providers: FatiaoSharingProviderItem[]
  earnings: FatiaoSharingEarningsSummary | null
  payouts: FatiaoSharingPayoutItem[]
  transfers: FatiaoSharingTransferItem[]
  payoutAddress?: string | null
  payoutAddressUpdatedAt?: string | null
  boundEmail?: string | null
  emailBound?: boolean
  chatgptDowngrade?: ChatgptDowngradeStatus
  giftCards?: FatiaoSharingGiftCardItem[]
  error?: string
}

type ApprovalChoice = 'once' | 'session' | 'always' | 'deny'
type ApprovalResolveOutcome =
  | 'approved_once'
  | 'approved_session'
  | 'approved_always'
  | 'denied'
  | 'timeout'
  | 'cancelled'

interface ApprovalRequestView {
  requestId: string
  toolName: string
  title: string
  command?: string
  target?: string
  description: string
  ruleId?: string
  guardianVerdict?: 'escalate' | 'deny' | 'skipped'
  guardianReason?: string
  allowSession: boolean
  allowPermanent: boolean
  oneShotReason?: string
  expiresAt: number
}

interface ApprovalResolvedView {
  requestId: string
  toolName: string
  outcome: ApprovalResolveOutcome
  choice?: ApprovalChoice
  reason?: string
}

interface ApprovalPolicySettings {
  allowPatterns: string[]
  denyPatterns: string[]
  smartPolicy: string
  timeoutSec: number
}

interface ApprovalMemoryEntryView {
  id: string
  scope: 'session' | 'project'
  owner: string
  toolName: string
  shapeId: string
  label?: string
  createdAt: number
}

interface Window {
  fatiao: {
    desktopView: {
      getState: () => Promise<IpcResult<DesktopViewState>>
      connect: (p?: { sessionId?: string; source?: string; fps?: number }) => Promise<IpcResult<DesktopViewState>>
      disconnect: (p?: { sessionId?: string }) => Promise<IpcResult<DesktopViewState>>
      reconnect: (p?: { sessionId?: string }) => Promise<IpcResult<DesktopViewState>>
      takeOver: () => Promise<IpcResult<DesktopViewState>>
      handBack: () => Promise<IpcResult<DesktopViewState>>
      sendInput: (event: DesktopViewInputEvent) => Promise<IpcResult<{ ok: boolean; reason?: string }>>
      navigate: (p: { url: string }) => Promise<IpcResult<DesktopViewState>>
      browserGo: (p: { op: 'back' | 'forward' | 'reload' | 'home' }) => Promise<IpcResult<DesktopViewState>>
      openBrowser: (p?: { url?: string }) => Promise<IpcResult<DesktopViewState>>
      closeBrowser: () => Promise<IpcResult<DesktopViewState>>
      containerStatus: (p?: { sessionId?: string; botId?: string }) => Promise<IpcResult<DesktopViewContainerStatus>>
      containerStart: (p?: { sessionId?: string; botId?: string }) => Promise<IpcResult<DesktopViewContainerStatus>>
      containerStop: (p?: { sessionId?: string; botId?: string }) => Promise<IpcResult<DesktopViewContainerStatus>>
      clipboardRead: () => Promise<IpcResult<string>>
      clipboardWrite: (text: string) => Promise<IpcResult<void>>
      onState: (cb: (state: DesktopViewState) => void) => (() => void)
      onFrame: (cb: (frame: DesktopViewFrame) => void) => (() => void)
    }
  }
  api: {
    automationPing: () => Promise<unknown>
    // Mouse
    automationMoveTo: (x: number, y: number) => Promise<unknown>
    automationMoveR: (rx: number, ry: number) => Promise<unknown>
    automationLeftClick: () => Promise<unknown>
    automationLeftDown: () => Promise<unknown>
    automationLeftUp: () => Promise<unknown>
    automationRightClick: () => Promise<unknown>
    automationRightDown: () => Promise<unknown>
    automationRightUp: () => Promise<unknown>
    automationMiddleClick: () => Promise<unknown>
    automationWheelUp: () => Promise<unknown>
    automationWheelDown: () => Promise<unknown>
    // Keyboard
    automationKeyPress: (vk: number) => Promise<unknown>
    automationKeyDown: (vk: number) => Promise<unknown>
    automationKeyUp: (vk: number) => Promise<unknown>
    // Capture
    automationCapture: (x1: number, y1: number, x2: number, y2: number, file: string) => Promise<unknown>
    // Color
    automationGetColor: (x: number, y: number) => Promise<unknown>
    automationFindPic: (
      x1: number, y1: number, x2: number, y2: number,
      picName: string, deltaColor?: string, sim?: number
    ) => Promise<unknown>
    automationFindColor: (
      x1: number, y1: number, x2: number, y2: number,
      color: string, sim?: number
    ) => Promise<unknown>
    automationCmpColor: (x: number, y: number, color: string, sim?: number) => Promise<unknown>
    // Window
    automationBindWindow: (
      hwnd: number,
      display?: string,
      mouse?: string,
      keypad?: string,
      mode?: number
    ) => Promise<unknown>
    automationUnBindWindow: () => Promise<unknown>
    automationIsBind: (hwnd: number) => Promise<unknown>
    automationFindWindow: (
      className: string | null,
      title: string | null
    ) => Promise<unknown>
    automationGetWindowTitle: (hwnd: number) => Promise<unknown>
    automationGetClientRect: (hwnd: number) => Promise<unknown>
    automationGetMousePointWindow: () => Promise<unknown>
    // Tools
    toolsList: () => Promise<unknown>
    toolsInvoke: (name: string, args?: unknown) => Promise<unknown>
    // Agent
    agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[]; modelOverride?: { providerId: string; modelId: string }; permissionMode?: import('./types/session').SessionPermissionMode; editLastUser?: boolean; mounts?: Record<string, unknown>; attachments?: { name: string; relPath: string; size?: number }[]; mentions?: { botId: string; name?: string }[] }) => Promise<unknown>
    agentSteer: (params: { sessionId: string; text: string; attachments?: { name: string; relPath: string; size?: number }[] }) => Promise<{ ok: boolean; reason?: string }>
    agentQueuePromote: (params: { sessionId: string; text: string }) => Promise<unknown>
    agentQueueClear: (params: { sessionId: string }) => Promise<unknown>
    agentQueueEdit: (params: { sessionId: string; layer: 'steering' | 'followUp'; index: number; expectedText: string; newText: string }) => Promise<unknown>
    agentQueueRemove: (params: { sessionId: string; layer: 'steering' | 'followUp'; index: number; expectedText: string }) => Promise<unknown>
    agentCancel: (params: { sessionId: string }) => Promise<unknown>
    agentSubscribe: (params: { sessionId: string }) => Promise<unknown>
    agentAnswer: (params: { requestId: string; value?: string | string[] | boolean | null }) => Promise<unknown>
    todoList: (params: { sessionId: string }) => Promise<{ ok: boolean; tasks?: Array<{ id: number; subject: string; description?: string; status: 'pending' | 'in_progress' | 'completed' | 'deleted'; activeForm?: string; blockedBy?: number[]; owner?: string }>; nextId?: number; message?: string }>
    todoAdd: (params: { sessionId: string; subject: string; description?: string; activeForm?: string; blockedBy?: number[]; owner?: string }) => Promise<{ ok: boolean; task?: unknown; message?: string }>
    todoUpdate: (params: { sessionId: string; id: number; subject?: string; description?: string; activeForm?: string; status?: 'pending' | 'in_progress' | 'completed' | 'deleted'; addBlockedBy?: number[]; removeBlockedBy?: number[]; owner?: string }) => Promise<{ ok: boolean; task?: unknown; message?: string }>
    todoRemove: (params: { sessionId: string; id: number }) => Promise<{ ok: boolean; id?: number; message?: string }>
    subagentPresetsGet: (params: { botId: string }) => Promise<{ ok: boolean; maxConcurrent?: number; presets?: Array<{ name: string; prompt: string; description?: string; maxTurns?: number; timeoutMs?: number }>; message?: string }>
    subagentPresetsSave: (params: { botId: string; maxConcurrent: number; presets: Array<{ name: string; prompt: string; description?: string; maxTurns?: number; timeoutMs?: number }> }) => Promise<{ ok: boolean; message?: string }>
    agentApprove: (params: { requestId: string; choice: ApprovalChoice; reason?: string }) => Promise<{ ok: boolean; message?: string }>
    onAgentLog: (cb: (payload: unknown) => void) => (() => void)
    onMessageAnnotation: (cb: (payload: unknown) => void) => (() => void)
    messageAnnotationAck: (payload: { id: string; applied: boolean; reason?: string }) => Promise<unknown>
    onMessageReaction: (cb: (payload: unknown) => void) => (() => void)
    messageReactionAck: (payload: { id: string; applied: boolean; messageId?: string; reason?: string }) => Promise<unknown>
    agentReactToMessage: (payload: { sessionId: string; messageId: string; entryId?: string; emoji: string; messagePreview?: string; modelOverride?: { providerId: string; modelId: string }; permissionMode?: { approvals: 'auto' | 'skip' }; botId?: string; alreadyPersisted?: boolean }) => Promise<unknown>
    // Knowledge Base
    kbList: () => Promise<unknown>
    kbCreate: (name: string) => Promise<unknown>
    kbRemove: (kbId: string) => Promise<unknown>
    kbRename: (kbId: string, name: string) => Promise<unknown>
    kbPickFiles: (kbId: string, __testPaths?: string[]) => Promise<unknown>
    kbCommitFiles: (kbId: string, addPickIds: string[], removeFileIds: string[]) => Promise<unknown>
    kbDropPicks: (kbId: string, pickIds?: string[]) => Promise<unknown>
    kbStatus: () => Promise<unknown>
    onKbProgress: (cb: (payload: unknown) => void) => (() => void)
    // Settings
    settingsGet: () => Promise<unknown>
    settingsSet: (patch: {
      agentSandbox?: boolean
      sandboxHardening?: boolean
      agentSelfImprove?: boolean
      proactiveEnabled?: boolean
    }) => Promise<unknown>
    approvalSettingsGet: () => Promise<{ ok: boolean; value?: { settings: ApprovalPolicySettings; memory: ApprovalMemoryEntryView[] }; message?: string }>
    approvalSettingsSet: (patch: Partial<ApprovalPolicySettings>) => Promise<{ ok: boolean; value?: ApprovalPolicySettings; message?: string }>
    approvalMemoryRevoke: (id: string) => Promise<{ ok: boolean; value?: { removed: boolean; memory: ApprovalMemoryEntryView[] }; message?: string }>
    approvalMemoryClear: () => Promise<{ ok: boolean; value?: { memory: ApprovalMemoryEntryView[] }; message?: string }>
    themeSet: (mode: 'light' | 'dark' | 'system') => void
    traySetLocale: (locale: string) => Promise<{ ok: boolean; message?: string }>
    // Window
    platform: string
    windowMinimize: () => Promise<{ ok: boolean }>
    windowMaximizeToggle: () => Promise<{ ok: boolean; maximized?: boolean }>
    windowClose: () => Promise<{ ok: boolean }>
    windowIsMaximized: () => Promise<{ ok: boolean; maximized?: boolean }>
    onWindowMaximizedChanged: (cb: (payload: { maximized: boolean }) => void) => (() => void)
    // Model Auth
    modelAuthStatus: () => Promise<unknown>
    modelAuthListProviders: (query?: string) => Promise<unknown>
    modelAuthFatiaoAiPublicCatalog?: (opts?: { refresh?: boolean }) => Promise<unknown>
    modelAuthListOAuthProviders: () => Promise<unknown>
    modelAuthOAuthLogin: (
      providerId: string,
      options?: { region?: string; enterpriseDomain?: string; method?: string; email?: string; password?: string; code?: string },
    ) => Promise<unknown>
    modelAuthFatiaoAiSendBindEmailCode?: (email: string) => Promise<unknown>
    modelAuthFatiaoAiLinkSteam?: () => Promise<unknown>
    modelAuthOAuthCancel: (providerId: string) => Promise<unknown>
    modelAuthOAuthLogout: (providerId: string) => Promise<unknown>
    modelAuthOAuthQuotas: (subscribe?: boolean) => Promise<unknown>
    modelAuthOAuthRefreshQuota: (providerId?: string, force?: boolean) => Promise<unknown>
    modelAuthOAuthOpenExternal: (url: string) => Promise<unknown>
    modelAuthOAuthListModels: (providerId: string, refresh?: boolean) => Promise<unknown>
    modelAuthOAuthAddModel: (
      providerId: string,
      model: { id: string; name?: string; api?: string; reasoning?: boolean; contextWindow?: number; maxTokens?: number },
    ) => Promise<unknown>
    modelAuthOAuthRemoveModel: (providerId: string, modelId: string) => Promise<unknown>
    modelAuthOAuthRestoreModel: (providerId: string, modelId?: string) => Promise<unknown>
    modelAuthSharingGetStatus: (opts?: { refresh?: boolean }) => Promise<unknown>
    modelAuthSharingSetEnabled: (enabled: boolean) => Promise<unknown>
    modelAuthSharingSetProviderPaused: (providerId: string, paused: boolean) => Promise<unknown>
    modelAuthSharingSendPayoutAddressCode: (params: { email?: string; destinationAddress?: string }) => Promise<unknown>
    modelAuthSharingSetPayoutAddress: (params: { destinationAddress: string; code: string; email?: string }) => Promise<unknown>
    modelAuthSharingRequestPayout: (params: { amountUsd: string; destinationAddress?: string; idempotencyKey?: string }) => Promise<unknown>
    modelAuthSharingTransferToBalance: (params: { amountUsd: string; idempotencyKey?: string }) => Promise<unknown>
    modelAuthSharingListGiftCards?: () => Promise<unknown>
    modelAuthSharingCreateGiftCard?: (params: { amountUsd: string; note?: string; idempotencyKey?: string }) => Promise<unknown>
    modelAuthSharingDeleteGiftCard?: (params: { id: string }) => Promise<unknown>
    modelAuthSharingSaveGiftCardImage?: (params: { pngBase64: string; defaultFileName?: string }) => Promise<unknown>
    modelAuthSharingCopyGiftCardImage?: (params: { pngBase64: string }) => Promise<unknown>
    modelAuthFatiaoAiRedeemGiftCard?: (params: { code: string }) => Promise<unknown>
    modelAuthSharingSetProviderLimits: (params: { providerId: string; maxConcurrency: number; maxRpm: number }) => Promise<unknown>
    modelAuthSharingSetProviderExcludedModels?: (params: { providerId: string; excludedModels: string[] }) => Promise<unknown>
    modelAuthSharingRecheckChatgptDowngrade: () => Promise<unknown>
    modelAuthListModels: (
      providerId?: string,
      keep?: { providerId: string; modelId: string },
    ) => Promise<unknown>
    modelAuthSetDefaultModel: (providerId: string, modelId: string) => Promise<unknown>
    /**
     * #238 frozen shape. Resolves `Record<`${providerId}::${modelId}`, 'low'|'medium'|'high'|'ultra'>`
     * — the RAW map, no Result envelope; an absent key means `medium`.
     */
    getThinkingLevels: () => Promise<unknown>
    /** #238 same channel under the repo's `modelAuth*` naming convention. */
    modelAuthGetThinkingLevels: () => Promise<unknown>
    /** #238 frozen shape; answers `{ok:true,value:{key,level}} | {ok:false,message}`. */
    setThinkingLevel: (input: ThinkingLevelInput) => Promise<unknown>
    /** #238 same channel under the repo's `modelAuth*` naming convention. */
    modelAuthSetThinkingLevel: (input: ThinkingLevelInput) => Promise<unknown>
    // Login / logout / endpoint / prompt answering are gone from the host: each
    // provider pack's own card drives them through its backend services. The
    // two push channels below stay (an in-flight login reports through them).
    // Custom Models
    modelAuthListApiKeyProviders: () => Promise<{ ok: true; value: { providers: import('./layout/ApiKeyProvidersSection').ApiKeyProviderRow[] } } | { ok: false; message: string }>
    modelAuthSaveApiKeyProvider: (args: { slug: string; apiKey?: string; endpoint?: string; host?: string }) => Promise<{ ok: true; value: { provider: import('./layout/ApiKeyProvidersSection').ApiKeyProviderRow } } | { ok: false; message: string }>
    modelAuthClearApiKeyProvider: (args: { slug: string }) => Promise<{ ok: true; value: { provider: import('./layout/ApiKeyProvidersSection').ApiKeyProviderRow } } | { ok: false; message: string }>
    modelAuthListCustomModels: () => Promise<unknown>
    modelAuthUpsertCustomModel: (input: unknown) => Promise<unknown>
    modelAuthRemoveCustomModel: (id: string) => Promise<unknown>
    modelAuthSetCustomModelEnabled: (id: string, enabled: boolean) => Promise<unknown>
    modelAuthSetCustomModelKey: (id: string, apiKey: string) => Promise<unknown>
    modelAuthDetectModelLimits: (q: unknown) => Promise<unknown>
    modelAuthDefaultLimits: () => Promise<unknown>
    modelAuthAnswer: (requestId: string, value: string) => Promise<unknown>
    onModelAuthEvent: (cb: (payload: unknown) => void) => (() => void)
    onModelAuthPrompt: (cb: (payload: unknown) => void) => (() => void)

    // Session
    sessionEnsureDir: (payload: { sessionId: string; firstMessage: string; projectPath?: string; botId?: string }) => Promise<unknown>
    sessionPickDirectory: () => Promise<unknown>
    sessionCreate: (payload: { sessionId: string; firstMessage?: string; botId?: string }) => Promise<unknown>
    onSessionsChanged: (cb: (payload: unknown) => void) => (() => void)
    sessionDeleteDir: (payload: { sessionId: string; relativeDir?: string }) => Promise<unknown>
    sessionReconcile: (payload: { sessionIds: string[] }) => Promise<unknown>
    sessionListIndex: (payload?: { botId?: string }) => Promise<unknown>
    sessionSetTitle: (payload: { sessionId: string; title: string }) => Promise<unknown>
    sessionSetModelOverride: (payload: { sessionId: string; modelOverride: { providerId: string; modelId: string } | null }) => Promise<unknown>
    sessionGetDir: (payload: { sessionId: string }) => Promise<unknown>
    sessionLoadTranscript: (payload: { sessionId: string }) => Promise<unknown>
    sessionAppendUiEvent: (payload: { sessionId: string; kind: 'msg' | 'ask' | 'title' | 'meta'; id: string; patch: Record<string, unknown> }) => Promise<unknown>
    sessionReadUiEvents: (payload: { sessionId: string }) => Promise<unknown>
    uploadFiles: (payload: { sessionId: string; locale?: string }) => Promise<unknown>
    dropStagedUpload: (payload: { sessionId: string; relPath: string; artifactId?: string }) => Promise<unknown>
    pruneStagedUploads: (payload: { sessionId: string; keep: string[] }) => Promise<unknown>
    sessionIngestFiles: (payload: { sessionId: string; files: { name: string; bytes: Uint8Array }[] }) => Promise<unknown>
    sessionRenameProject: (payload: { projectPath: string; name: string }) => Promise<{ ok: boolean; value?: { path: string; sessionIds: string[] }; message?: string; fatiaoCode?: string; vars?: Record<string, string | number> }>
    sessionRemoveProject: (payload: { projectPath: string }) => Promise<{ ok: boolean; value?: { removed: true; sessionIds: string[] }; message?: string; fatiaoCode?: string; vars?: Record<string, string | number> }>
    // Activity（主聊天活动页，lane B1 / B2-b / D）：只读，返回 `{ok:true, value:{items:[]}}`。
    // approvals 的每行自带人话化的 title/detail（可能还有 risk）；usage 是记录栏
    // （lane D：事件级，每行 = 一个事件）；artifacts 是产物栏（每行自带 exists）。
    activityApprovals: (payload?: { limit?: number; locale?: string }) => Promise<unknown>
    activityAutomation: (payload?: { limit?: number }) => Promise<unknown>
    activityUsage: (payload?: { limit?: number; locale?: string }) => Promise<unknown>
    activityArtifacts: (payload?: { limit?: number }) => Promise<unknown>
    /** #177：事件行的 LLM 文案后台改写完成（main → renderer），payload = `{ items }`。 */
    onActivityEventsUpdated: (cb: (payload: unknown) => void) => () => void
    /** QA-1026 §3：默认走盘上缓存 + 后台增量更新；`refresh:true` 才同步重算。 */
    ideasCards: (payload?: { refresh?: boolean }) => Promise<unknown>
    /** 删一张灵感卡：传 id 字符串，preload 包成 `{ id }` 后走 `ideas:dismiss`。 */
    ideasDismiss: (id: string) => Promise<unknown>
    /** 后台重算完成（main → renderer 的 `ideas:updated`），payload = `{ items }`。 */
    onIdeasUpdated: (cb: (payload: unknown) => void) => () => void
    /** QA-1026 §6：后台 run 通知被点 ⇒ payload `{ sessionId }`。 */
    onRunNoticeOpen: (cb: (payload: unknown) => void) => () => void
    // Skills — #250: optional `botId`; omitted ⇒ `default`.
    skillsList: (args?: { botId?: string; catalog?: boolean }) => Promise<unknown>
    skillsRead: (args: { skillId: string; botId?: string }) => Promise<unknown>
    skillsRemove: (args: { skillId: string; botId?: string }) => Promise<unknown>
    skillsSetEnabled: (args: {
      skillId: string
      enabled: boolean
      botId?: string
    }) => Promise<unknown>
    skillsImportDir: (args?: { botId?: string }) => Promise<unknown>
    // Plugins
    // #265 — shared pack catalog. `botId` = whose on/off switch to paint
    // (omitted ⇒ `default`'s switches); `catalog: true` = every installed pack,
    // for the bot's own Plugins tab.
    pluginsList: (args?: { botId?: string; catalog?: boolean }) => Promise<unknown>
    pluginsListUi: () => Promise<unknown>
    pluginsListLocales: () => Promise<unknown>
    pluginsGet: (args: { pluginId: string }) => Promise<unknown>
    pluginsSetConfig: (args: {
      pluginId: string
      config: Record<string, string | number | boolean>
    }) => Promise<unknown>
    pluginsSetEnabled: (args: { pluginId: string; enabled: boolean; botId?: string }) => Promise<unknown>
    pluginsRemove: (args: { pluginId: string }) => Promise<unknown>
    pluginsGetChrome: () => Promise<unknown>
    pluginsSetPin: (args: { storageKey: string; seat: string; pinned: boolean }) => Promise<unknown>
    pluginsReadAsset: (args: { slug: string; path: string }) => Promise<unknown>
    pluginsWriteCache: (args: { slug: string; name: string; bytes: Uint8Array }) => Promise<unknown>
    pluginsReadCache: (args: { slug: string; name: string }) => Promise<unknown>
    pluginsDeleteCache: (args: { slug: string; name: string }) => Promise<unknown>
    pluginsNetFetch: (payload: { url: string; init?: unknown }) => Promise<{
      ok: true
      value: { status: number; headers: Record<string, string>; body: Uint8Array }
    } | {
      ok: false
      message: string
      fatiaoCode?: string
    }>
    // PORT A: generic renderer → pack service RPC.
    pluginsCall: (payload: { slug: string; method: string; args?: unknown }) => Promise<
      { ok: true; value: unknown } | { ok: false; message: string }
    >
    onPluginsChanged: (cb: () => void) => (() => void)
    // Plugin Composer (capability-gated: composer)
    pluginComposerGetDraft: () => Promise<unknown>
    pluginComposerSetDraft: (text: string) => Promise<unknown>
    pluginComposerPushAttachment: (attachment: unknown) => Promise<unknown>
    pluginComposerReportDraft: (text: string) => Promise<unknown>
    onPluginComposerSetDraft: (cb: (text: string) => void) => (() => void)
    onPluginComposerPushAttachment: (cb: (attachment: unknown) => void) => (() => void)
    // Plugin Message Stream (capability-gated: messageStream)
    pluginMessagePush: (card: { title?: string; body: string; level?: 'info' | 'warn' | 'error' }) => Promise<unknown>
    onPluginMessagePush: (cb: (payload: { card: { title?: string; body: string; level?: 'info' | 'warn' | 'error' }; at: number }) => void) => (() => void)
    // Plugin Ask (capability-gated: askUser)
    pluginAskRaise: (params: { title: string; message?: string; options: string[]; multiSelect?: boolean; timeoutMs?: number }) => Promise<unknown>
    pluginAskAnswer: (params: { askId: string; indices: number[] }) => Promise<unknown>
    pluginAskResult: (askId: string) => Promise<unknown>
    onPluginAskShow: (cb: (payload: { askId: string; title: string; message?: string; options: string[]; multiSelect: boolean }) => void) => (() => void)
    // Workshop (Steam)
    steamProfile: () => Promise<unknown>
    steamAuthTicket: () => Promise<unknown>
    // Steam in-app top-up (FatiaoAI calling credit)
    steamMicrotxnPacks: () => Promise<unknown>
    steamMicrotxnStart: (params: {
      packId: 'pack_5' | 'pack_10' | 'pack_20' | 'pack_50'
      language?: string
    }) => Promise<unknown>
    steamMicrotxnFinalize: (orderId: string) => Promise<unknown>
    steamMicrotxnCancel: (orderId?: string) => Promise<unknown>
    onSteamMicrotxnStatus: (cb: (ev: unknown) => void) => () => void
    workshopStatus: () => Promise<unknown>
    workshopList: (args: { tag: 'skill' | 'plugin' | 'bot'; page?: number }) => Promise<unknown>
    workshopInstall: (args: { itemId: string; kind: 'skill' | 'plugin' | 'bot'; reinstall?: boolean }) => Promise<unknown>
    workshopUnsubscribe: (args: { itemId: string; kind: 'skill' | 'plugin' | 'bot' }) => Promise<unknown>
    workshopSync: () => Promise<unknown>
    workshopOpenExternal: (payload: { url: string }) => Promise<unknown>
    workshopUpload: (args: {
      kind: 'skill' | 'plugin' | 'bot'
      slug: string
      title?: string
      description?: string
      changeNote?: string
      visibility?: 0 | 1 | 2
      previewPath?: string
      extraTags?: string[]
    }) => Promise<unknown>
    // Artifacts
    artifactList: (params: { sessionId: string }) => Promise<unknown>
    artifactGet: (params: { id: string }) => Promise<unknown>
    artifactUpdate: (params: {
      id: string
      content?: unknown
      title?: string
      status?: 'draft' | 'final'
    }) => Promise<unknown>
    artifactCreate: (params: {
      sessionId: string
      format: 'document' | 'spreadsheet' | 'app' | 'pdf'
      title: string
      content: unknown
      status?: 'draft' | 'final'
    }) => Promise<unknown>
    artifactDelete: (params: { id: string }) => Promise<unknown>
    artifactExport: (params: { id: string; binary?: boolean; ext?: 'pdf' | 'pptx' | 'docx' | 'md' | 'csv' | 'xlsx'; sheetName?: string }) => Promise<unknown>
    artifactExportCancel: (params?: { id?: string }) => Promise<unknown>
    artifactGetImage: (params: { id: string }) => Promise<unknown>
    artifactGetPdf: (params: { id: string }) => Promise<unknown>
    artifactOpenFile: (params: { id: string }) => Promise<unknown>
    artifactSaveFile: (params: { id: string }) => Promise<unknown>
    artifactGetFilePreview: (params: { id: string }) => Promise<unknown>
    officeWrite: (params: {
      id: string
      op: 'add' | 'remove'
      path: string
      type?: string
      from?: string
      before?: string
      after?: string
      index?: number
      props?: Record<string, string>
    }) => Promise<unknown>
    officeImportFile: (params: { sessionId: string; absPath?: string; fileName?: string }) => Promise<unknown>
    getPathForFile: (file: File) => string
    onArtifactChanged: (cb: (payload: unknown) => void) => (() => void)
    // Library（issue #192：资源库页）。信封同 artifact*：`{ok,value|message}`。
    libraryList: (params?: { botId?: string }) => Promise<unknown>
    libraryFileInfo: (params: { id: string }) => Promise<unknown>
    libraryDelete: (params: { ids: string[] }) => Promise<unknown>
    libraryDownload: (params: { ids: string[] }) => Promise<unknown>
    libraryRename: (params: { id: string; title: string }) => Promise<unknown>
    // Search（issue #233：宿主检索）。信封同 library*：`{ok,value|message}`。
    searchQuery: (params: {
      query: string
      kinds?: ('session' | 'message' | 'artifact')[]
      limit?: number
      expand?: boolean
    }) => Promise<unknown>
    searchStatus: () => Promise<unknown>
    // Browser
    browser: {
      create: (params?: { url?: string; botId?: string }) => Promise<{ ok: boolean; value?: { tabId: string; state: BrowserState }; message?: string; fatiaoCode?: string }>
      close: (params: { tabId: string }) => Promise<{ ok: boolean; message?: string; fatiaoCode?: string }>
      focus: (params: { tabId: string }) => Promise<{ ok: boolean; message?: string; fatiaoCode?: string }>
      attach: (params: { tabId: string }) => Promise<{ ok: boolean; value?: BrowserState; message?: string; fatiaoCode?: string }>
      setBounds: (r: { tabId: string; x: number; y: number; width: number; height: number }) => Promise<{ ok: boolean; value?: BrowserState; message?: string; fatiaoCode?: string }>
      navigate: (params: { tabId: string; url: string }) => Promise<{ ok: boolean; message?: string; fatiaoCode?: string }>
      back: (params: { tabId: string }) => Promise<{ ok: boolean; message?: string; fatiaoCode?: string }>
      forward: (params: { tabId: string }) => Promise<{ ok: boolean; message?: string; fatiaoCode?: string }>
      reload: (params: { tabId: string }) => Promise<{ ok: boolean; message?: string; fatiaoCode?: string }>
      stop: (params: { tabId: string }) => Promise<{ ok: boolean; message?: string; fatiaoCode?: string }>
      getState: (params: { tabId: string }) => Promise<{ ok: boolean; value?: BrowserState; message?: string; fatiaoCode?: string }>
      onState: (cb: (state: BrowserState) => void) => (() => void)
      onReveal: (cb: (payload: { tabId: string }) => void) => (() => void)
    }
    // Workspace (slides workbench)
    workspace: {
      probe: (p: { sessionId: string }) => Promise<{ ok: boolean; value?: WorkspaceProbeResult; message?: string; fatiaoCode?: string }>
      open: (p: { sessionId: string; path: string; focus?: boolean }) => Promise<{ ok: boolean; value?: WorkspaceState; message?: string; fatiaoCode?: string }>
      close: (p: { sessionId: string; path: string }) => Promise<{ ok: boolean; value?: undefined; message?: string; fatiaoCode?: string }>
      getState: (p: { sessionId: string }) => Promise<{ ok: boolean; value?: WorkspaceState | null; message?: string; fatiaoCode?: string }>
      export: (p: { sessionId: string; root: string; format: 'pptx' | 'pdf' }) => Promise<{ ok: boolean; value?: { savedPath: string; canceled?: boolean; message?: string; cardId?: string }; message?: string; fatiaoCode?: string }>
      setLocale: (p: { locale: string; theme?: 'light' | 'dark' }) => Promise<{ ok: boolean; value?: { locale: 'zh-CN' | 'en'; theme: 'light' | 'dark' }; message?: string; fatiaoCode?: string }>
      onState: (cb: (s: WorkspaceState) => void) => (() => void)
      onExportStarted: (cb: (p: { sessionId: string; root: string; format: 'pptx' | 'pdf' }) => void) => (() => void)
      onExportResult: (cb: (p: { sessionId: string; root: string; format: 'pptx' | 'pdf'; ok: boolean; value?: { savedPath: string; canceled?: boolean; message?: string; cardId?: string }; message?: string }) => void) => (() => void)
    }
    // Bots (#248) — the multi-bot registry. Metadata only: sessions, runs and
    // skills keep their own channels. `default` is the pre-#248 install and is
    // immutable; every call resolves the host Result envelope.
    bots: {
      list: () => Promise<BotResult<BotRecord[]>>
      get: (id: string) => Promise<BotResult<BotRecord>>
      create: (input: BotCreateInput) => Promise<BotResult<BotRecord>>
      update: (id: string, patch: BotUpdateInput) => Promise<BotResult<BotRecord>>
      delete: (id: string) => Promise<BotResult<BotDeleteResult>>
      // #255 — cross-bot mutation history, newest last.
      audit: (filter?: BotAuditFilter) => Promise<BotResult<BotAuditEntry[]>>
      // #266 — host-integrated Memory/Schedule. Creation of jobs stays in chat;
      // this surface is list / edit / delete only.
      memoryList: (botId: string) => Promise<BotResult<BotMemorySnapshot>>
      memoryAdd: (botId: string, content: string, target?: BotMemoryTarget) => Promise<BotResult<unknown>>
      memoryRemove: (botId: string, target: BotMemoryTarget, content: string) => Promise<BotResult<unknown>>
      memoryUpdate: (
        botId: string,
        target: BotMemoryTarget,
        oldContent: string,
        content: string,
      ) => Promise<BotResult<unknown>>
      factsList: (botId: string, opts?: BotFactsListOpts) => Promise<BotResult<BotFactRecord[]>>
      factsAdd: (botId: string, input: BotFactInput) => Promise<BotResult<BotFactRecord>>
      factsUpdate: (
        botId: string,
        factId: number,
        input: BotFactUpdateInput,
      ) => Promise<BotResult<BotFactRecord>>
      factsForget: (
        botId: string,
        factId: number,
      ) => Promise<BotResult<{ ok: boolean; forgotten: boolean; factId: number; reason?: string }>>
      factsHistory: (botId: string, factId: number) => Promise<BotResult<BotFactVersion[]>>
      memoryConsolidationStatus: (botId: string) => Promise<BotResult<BotConsolidationStatus>>
      memoryConsolidationRun: (botId: string) => Promise<BotResult<BotConsolidationCycleResult>>
      memorySuggestionResolve: (
        botId: string,
        suggestionId: number,
        decision: 'accept' | 'dismiss',
        opts?: BotMemorySuggestionResolveOpts,
      ) => Promise<BotResult<BotMemorySuggestion>>
      cronList: (botId: string) => Promise<BotResult<BotCronJob[]>>
      cronUpdate: (botId: string, id: string, patch: BotCronPatch) => Promise<BotResult<BotCronJob>>
      cronRemove: (botId: string, id: string) => Promise<BotResult<boolean>>
      // #255 — live sync for every agent-tool / plugin bot mutation.
      onChanged: (cb: (payload: BotChangeEvent) => void) => () => void
    }
    // Issue #120 — per-bot vault credentials (host IPC; secrets stay in main).
    botCredentialsList: (botId: string) => Promise<BotResult<BotCredentialMetadata[]>>
    botCredentialsCreate: (botId: string, input: BotCredentialCreateInput) => Promise<BotResult<BotCredentialMetadata>>
    botCredentialsUpdate: (botId: string, id: string, patch: BotCredentialUpdateInput) => Promise<BotResult<BotCredentialMetadata>>
    botCredentialsDelete: (botId: string, id: string) => Promise<BotResult<{ removed: boolean }>>
    botCredentialsReveal: (botId: string, id: string) => Promise<BotResult<{ secret: string }>>
    vaultPromptRespond: (params: VaultPromptRespondParams) => Promise<{ ok: boolean; message?: string; sessionId?: string }>
    // A2A (#253). `invoke` STARTS A RUN (single-chat `@bot` delegation and the
    // `a2a.send` agent tool both ride it).
    a2a: {
      traces: (opts?: { limit?: number; botId?: string; parentSessionId?: string }) => Promise<BotResult<A2aTrace[]>>
      invoke: (input: {
        callerBotId: string
        targetBotId: string
        message: string
        parentSessionId?: string
        hopChain?: string[]
        maxHops?: number
        timeoutMs?: number
      }) => Promise<BotResult<{ reply: string; targetBotId: string; trace: A2aTrace }>>
    }
    // Channels (#251) — a bot and its external channel are one entity, so every
    // call takes a host `botId`. `service` is method-allowlisted in main.
    channels: {
      catalog: () => Promise<BotResult<ChannelCatalogRow[]>>
      status: () => Promise<BotResult<ChannelsStatusSnapshot>>
      statusForBot: (id: string) => Promise<BotResult<ChannelBotStatus>>
      accounts: (channel: string) => Promise<BotResult<{ channel: string; accounts: ChannelAccountView[] }>>
      bind: (input: { botId: string; channel: string; brand?: string; accountId?: string }) => Promise<
        BotResult<ChannelBindingRow>
      >
      unbind: (id: string) => Promise<BotResult<ChannelBindingRow>>
      setEnabled: (enabled: boolean) => Promise<BotResult<{ enabled: boolean }>>
      service: (channel: string, method: string, args?: unknown) => Promise<BotResult<unknown>>
      onboarding: (id: string) => Promise<BotResult<ChannelOnboardingView>>
      onboardingStart: (id: string, locale?: string) => Promise<BotResult<ChannelOnboardingView>>
      onboardingAnswer: (
        id: string,
        answer: { name?: string; persona?: string },
      ) => Promise<BotResult<{ bot: BotRecord; onboardingDone: boolean; onboardingStep: string; view: ChannelOnboardingView }>>
      onChanged: (cb: (payload: ChannelChangedEvent) => void) => () => void
    }
  }
}
