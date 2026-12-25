import { contextBridge, ipcRenderer, webUtils } from 'electron'
// Type-only (erased at build): the IPC payload uses the store's frozen entry
// shape, so the renderer and the file on disk cannot drift apart.
import type { McpServerEntry } from '../main/mcp/store'

// Expose only typed allowlist — no unrestricted ipcRenderer.invoke surface.
const api = {
  // ── Automation ──
  automationPing: (): Promise<unknown> => ipcRenderer.invoke('automation:ping'),

  // Mouse
  automationMoveTo: (x: number, y: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:moveTo', { x, y }),
  automationMoveR: (rx: number, ry: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:moveR', { rx, ry }),
  automationLeftClick: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:leftClick'),
  automationLeftDown: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:leftDown'),
  automationLeftUp: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:leftUp'),
  automationRightClick: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:rightClick'),
  automationRightDown: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:rightDown'),
  automationRightUp: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:rightUp'),
  automationMiddleClick: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:middleClick'),
  automationWheelUp: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:wheelUp'),
  automationWheelDown: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:wheelDown'),

  // Keyboard
  automationKeyPress: (vk: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:keyPress', { vk }),
  automationKeyDown: (vk: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:keyDown', { vk }),
  automationKeyUp: (vk: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:keyUp', { vk }),

  // Capture
  automationCapture: (x1: number, y1: number, x2: number, y2: number, file: string): Promise<unknown> =>
    ipcRenderer.invoke('automation:capture', { x1, y1, x2, y2, file }),

  // Color
  automationGetColor: (x: number, y: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:getColor', { x, y }),

  automationFindPic: (
    x1: number, y1: number, x2: number, y2: number,
    picName: string, deltaColor?: string, sim?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:findPic', {
      x1, y1, x2, y2, pic_name: picName, delta_color: deltaColor, sim
    }),

  automationFindColor: (
    x1: number, y1: number, x2: number, y2: number,
    color: string, sim?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:findColor', { x1, y1, x2, y2, color, sim }),

  automationCmpColor: (
    x: number, y: number, color: string, sim?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:cmpColor', { x, y, color, sim }),

  // Window
  automationBindWindow: (
    hwnd: number,
    display?: string,
    mouse?: string,
    keypad?: string,
    mode?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:bindWindow', { hwnd, display, mouse, keypad, mode }),
  automationUnBindWindow: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:unBindWindow'),
  automationIsBind: (hwnd: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:isBind', { hwnd }),
  automationFindWindow: (
    className: string | null,
    title: string | null
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:findWindow', { class_name: className, title }),
  automationGetWindowTitle: (hwnd: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:getWindowTitle', { hwnd }),
  automationGetClientRect: (hwnd: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:getClientRect', { hwnd }),
  automationGetMousePointWindow: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:getMousePointWindow'),

  // ── Tools ──
  toolsList: (): Promise<unknown> => ipcRenderer.invoke('tools:list'),
  toolsInvoke: (name: string, args?: unknown): Promise<unknown> =>
    ipcRenderer.invoke('tools:invoke', { name, args: args ?? {} }),

  // ── Agent ──
  agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[]; modelOverride?: { providerId: string; modelId: string }; permissionMode?: { approvals: 'auto' | 'skip' }; editLastUser?: boolean; attachments?: { name: string; relPath: string; size?: number }[]; mentions?: { botId: string; name?: string }[] }): Promise<unknown> =>
    ipcRenderer.invoke('agent:run', params),
  agentSteer: (params: { sessionId: string; text: string; attachments?: { name: string; relPath: string; size?: number }[] }): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('agent:steer', params) as Promise<{ ok: boolean; reason?: string }>,
  agentQueuePromote: (params: { sessionId: string; text: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:queuePromote', params),
  agentQueueClear: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:queueClear', params),
  agentQueueEdit: (params: { sessionId: string; layer: 'steering' | 'followUp'; index: number; expectedText: string; newText: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:queueEdit', params),
  agentQueueRemove: (params: { sessionId: string; layer: 'steering' | 'followUp'; index: number; expectedText: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:queueRemove', params),
  agentCancel: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:cancel', params),
  agentSubscribe: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:subscribe', params),
  agentAnswer: (params: { requestId: string; value?: string | string[] | boolean | null }): Promise<unknown> =>
    ipcRenderer.invoke('agent:answer', params),
  todoList: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('todo:list', params),
  todoAdd: (params: unknown): Promise<unknown> =>
    ipcRenderer.invoke('todo:add', params),
  todoUpdate: (params: unknown): Promise<unknown> =>
    ipcRenderer.invoke('todo:update', params),
  todoRemove: (params: { sessionId: string; id: number }): Promise<unknown> =>
    ipcRenderer.invoke('todo:remove', params),
  subagentPresetsGet: (params: { botId: string }): Promise<unknown> =>
    ipcRenderer.invoke('subagent:presetsGet', params),
  subagentPresetsSave: (params: unknown): Promise<unknown> =>
    ipcRenderer.invoke('subagent:presetsSave', params),
  agentApprove: (params: { requestId: string; choice: 'once' | 'session' | 'always' | 'deny'; reason?: string }): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('agent:approve', params),
  vaultPromptRespond: (params: unknown): Promise<unknown> =>
    ipcRenderer.invoke('agent:vaultPromptRespond', params),
  agentWarmup: (params: { sessionId: string; modelOverride?: { providerId: string; modelId: string } }): Promise<unknown> =>
    ipcRenderer.invoke('agent:warmup', params),
  onAgentLog: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('agent:log', handler)
    return () => { ipcRenderer.removeListener('agent:log', handler) }
  },
  onMessageAnnotation: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown): void => cb(payload)
    ipcRenderer.on('message:annotation', handler)
    return () => { ipcRenderer.removeListener('message:annotation', handler) }
  },
  messageAnnotationAck: (payload: { id: string; applied: boolean; reason?: string }): Promise<unknown> =>
    ipcRenderer.invoke('message:annotation:ack', payload),
  onMessageReaction: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown): void => cb(payload)
    ipcRenderer.on('message:reaction', handler)
    return () => { ipcRenderer.removeListener('message:reaction', handler) }
  },
  messageReactionAck: (payload: { id: string; applied: boolean; messageId?: string; reason?: string }): Promise<unknown> =>
    ipcRenderer.invoke('message:reaction:ack', payload),
  agentReactToMessage: (payload: { sessionId: string; messageId: string; entryId?: string; emoji: string; messagePreview?: string; modelOverride?: { providerId: string; modelId: string }; permissionMode?: { approvals: 'auto' | 'skip' }; botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:reactToMessage', payload),

  // ── Knowledge Base ──
  kbList: (): Promise<unknown> => ipcRenderer.invoke('knowledge:list'),
  kbCreate: (name: string): Promise<unknown> =>
    ipcRenderer.invoke('knowledge:create', { name }),
  kbRemove: (kbId: string): Promise<unknown> =>
    ipcRenderer.invoke('knowledge:remove', { kbId }),
  kbRename: (kbId: string, name: string): Promise<unknown> =>
    ipcRenderer.invoke('knowledge:rename', { kbId, name }),
  kbPickFiles: (kbId: string, __testPaths?: string[]): Promise<unknown> =>
    ipcRenderer.invoke('knowledge:pickFiles', { kbId, __testPaths }),
  kbCommitFiles: (
    kbId: string,
    addPickIds: string[],
    removeFileIds: string[],
  ): Promise<unknown> =>
    ipcRenderer.invoke('knowledge:commitFiles', { kbId, addPickIds, removeFileIds }),
  kbDropPicks: (kbId: string, pickIds?: string[]): Promise<unknown> =>
    ipcRenderer.invoke('knowledge:dropPicks', { kbId, pickIds }),
  kbStatus: (): Promise<unknown> => ipcRenderer.invoke('knowledge:status'),
  onKbProgress: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('knowledge:progress', handler)
    return () => { ipcRenderer.removeListener('knowledge:progress', handler) }
  },

  // ── Settings ──
  settingsGet: (): Promise<unknown> => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch: { agentSandbox?: boolean; sandboxHardening?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('settings:set', patch),
  approvalSettingsGet: (): Promise<{ ok: boolean; value?: { settings: { allowPatterns: string[]; denyPatterns: string[]; smartPolicy: string; timeoutSec: number }; memory: { id: string; scope: 'session' | 'project'; owner: string; toolName: string; shapeId: string; label?: string; createdAt: number }[] }; message?: string }> =>
    ipcRenderer.invoke('settings:getApproval'),
  approvalSettingsSet: (patch: Partial<{ allowPatterns: string[]; denyPatterns: string[]; smartPolicy: string; timeoutSec: number }>): Promise<{ ok: boolean; value?: { allowPatterns: string[]; denyPatterns: string[]; smartPolicy: string; timeoutSec: number }; message?: string }> =>
    ipcRenderer.invoke('settings:setApproval', patch),
  approvalMemoryRevoke: (id: string): Promise<{ ok: boolean; value?: { removed: boolean; memory: { id: string; scope: 'session' | 'project'; owner: string; toolName: string; shapeId: string; label?: string; createdAt: number }[] }; message?: string }> =>
    ipcRenderer.invoke('settings:revokeApprovalMemory', { id }),
  approvalMemoryClear: (): Promise<{ ok: boolean; value?: { memory: { id: string; scope: 'session' | 'project'; owner: string; toolName: string; shapeId: string; label?: string; createdAt: number }[] }; message?: string }> =>
    ipcRenderer.invoke('settings:clearApprovalMemory', {}),
  // Deep-link the macOS Microphone privacy pane (deny recovery only; the
  // capability gate in main decides whether media may ever be prompted).
  settingsOpenMicrophoneSettings: (): Promise<unknown> =>
    ipcRenderer.invoke('settings:openMicrophoneSettings', {}),
  // fire-and-forget: main only mirrors mode → nativeTheme.themeSource, no result needed
  themeSet: (mode: 'light' | 'dark' | 'system'): void => ipcRenderer.send('theme:set', mode),

  // ── Tray ──
  traySetLocale: (locale: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('tray:setLocale', { locale }),

  // ── Window ──
  platform: process.platform,
  windowMinimize: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('window:minimize'),
  windowMaximizeToggle: (): Promise<{ ok: boolean; maximized?: boolean }> =>
    ipcRenderer.invoke('window:maximizeToggle'),
  windowClose: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('window:close'),
  windowIsMaximized: (): Promise<{ ok: boolean; maximized?: boolean }> =>
    ipcRenderer.invoke('window:isMaximized'),
  onWindowMaximizedChanged: (cb: (payload: { maximized: boolean }) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload as { maximized: boolean })
    ipcRenderer.on('window:maximized-changed', handler)
    return () => { ipcRenderer.removeListener('window:maximized-changed', handler) }
  },

  // ── Model Auth ──
  modelAuthStatus: (): Promise<unknown> => ipcRenderer.invoke('modelAuth:status'),
  modelAuthListProviders: (query?: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:listProviders', { query }),
  modelAuthListOAuthProviders: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:listOAuthProviders'),
  modelAuthOAuthLogin: (providerId: string, options?: { region?: string; enterpriseDomain?: string; method?: string; email?: string; password?: string; code?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthLogin', { providerId, ...(options ?? {}) }),
  modelAuthOAuthCancel: (providerId: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthCancel', { providerId }),
  modelAuthOAuthLogout: (providerId: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthLogout', { providerId }),
  modelAuthOAuthQuotas: (subscribe?: boolean): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthQuotas', { subscribe }),
  modelAuthOAuthRefreshQuota: (providerId?: string, force?: boolean): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthRefreshQuota', { providerId, force }),
  modelAuthOAuthOpenExternal: (url: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthOpenExternal', { url }),
  // OAuth model management (per-provider discovery + user overrides).
  modelAuthOAuthListModels: (providerId: string, refresh?: boolean): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthListModels', { providerId, refresh }),
  modelAuthFatiaoAiPublicCatalog: (opts?: { refresh?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:fatiaoaiPublicCatalog', opts ?? {}),
  modelAuthFatiaoAiSendBindEmailCode: (email: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:fatiaoaiSendBindEmailCode', { email }),
  modelAuthFatiaoAiLinkSteam: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:fatiaoaiLinkSteam'),
  modelAuthOAuthAddModel: (
    providerId: string,
    model: { id: string; name?: string; api?: string; reasoning?: boolean; contextWindow?: number; maxTokens?: number },
  ): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthAddModel', { providerId, ...model }),
  modelAuthOAuthRemoveModel: (providerId: string, modelId: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthRemoveModel', { providerId, modelId }),
  modelAuthOAuthRestoreModel: (providerId: string, modelId?: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:oauthRestoreModel', { providerId, modelId }),
  modelAuthSharingGetStatus: (opts?: { refresh?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingGetStatus', opts ?? {}),
  modelAuthSharingSetEnabled: (enabled: boolean): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingSetEnabled', { enabled }),
  modelAuthSharingSetProviderPaused: (providerId: string, paused: boolean): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingSetProviderPaused', { providerId, paused }),
  modelAuthSharingSendPayoutAddressCode: (params: { email?: string; destinationAddress?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingSendPayoutAddressCode', params),
  modelAuthSharingSetPayoutAddress: (params: { destinationAddress: string; code: string; email?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingSetPayoutAddress', params),
  modelAuthSharingRequestPayout: (params: { amountUsd: string; destinationAddress?: string; idempotencyKey?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingRequestPayout', params),
  modelAuthSharingTransferToBalance: (params: { amountUsd: string; idempotencyKey?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingTransferToBalance', params),
  modelAuthSharingSetProviderLimits: (params: { providerId: string; maxConcurrency: number; maxRpm: number }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingSetProviderLimits', params),
  modelAuthSharingSetProviderExcludedModels: (params: { providerId: string; excludedModels: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingSetProviderExcludedModels', params),
  modelAuthSharingRecheckChatgptDowngrade: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingRecheckChatgptDowngrade'),
  modelAuthSharingListGiftCards: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingListGiftCards'),
  modelAuthSharingCreateGiftCard: (params: { amountUsd: string; note?: string; idempotencyKey?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingCreateGiftCard', params),
  modelAuthSharingDeleteGiftCard: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingDeleteGiftCard', params),
  modelAuthSharingSaveGiftCardImage: (params: { pngBase64: string; defaultFileName?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingSaveGiftCardImage', params),
  modelAuthSharingCopyGiftCardImage: (params: { pngBase64: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:sharingCopyGiftCardImage', params),
  modelAuthFatiaoAiRedeemGiftCard: (params: { code: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:fatiaoaiRedeemGiftCard', params),
  modelAuthListModels: (
    providerId?: string,
    keep?: { providerId: string; modelId: string },
  ): Promise<unknown> => ipcRenderer.invoke('modelAuth:listModels', { providerId, keep }),
  modelAuthSetDefaultModel: (providerId: string, modelId: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:setDefaultModel', { providerId, modelId }),
  // #84 global thinking level — both accepted spellings over the same channels.
  //
  // `getThinkingLevel()` answers the raw global level string (fallback `medium`);
  // `setThinkingLevel({level})` accepts the legacy `{providerId?, modelId?, level}`
  // shape too and answers `{ok,value:{level}}`. The legacy per-model
  // `getThinkingLevels` / `modelAuthGetThinkingLevels` members stay typed until
  // Lane F6 removes the old renderer callers.
  getThinkingLevel: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:getThinkingLevel'),
  modelAuthGetThinkingLevel: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:getThinkingLevel'),
  setThinkingLevel: (params: { level: string } | {
    providerId?: string
    modelId?: string
    level: string
  }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:setThinkingLevel', params),
  modelAuthSetThinkingLevel: (params: { level: string } | {
    providerId?: string
    modelId?: string
    level: string
  }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:setThinkingLevel', params),
  getThinkingLevels: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:getThinkingLevels'),
  modelAuthGetThinkingLevels: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:getThinkingLevels'),
  // Login / logout / endpoint / prompt answering moved into the provider packs:
  // each pack owns a `provider.config` card that talks to its own backend
  // services (plugins:call → providerOAuthLogin/Logout/Cancel, saveProviderKey).
  // `modelAuth:event` + `modelAuth:prompt` stay: they are the host's push
  // channels for an in-flight login and the card listens on them.
  // Custom Models
  modelAuthListApiKeyProviders: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:listApiKeyProviders'),
  modelAuthSaveApiKeyProvider: (params: { slug: string; apiKey?: string; endpoint?: string; host?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:saveApiKeyProvider', params),
  modelAuthClearApiKeyProvider: (params: { slug: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:clearApiKeyProvider', params),
  modelAuthListCustomModels: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:listCustomModels'),
  modelAuthUpsertCustomModel: (input: unknown): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:upsertCustomModel', input),
  modelAuthRemoveCustomModel: (id: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:removeCustomModel', { id }),
  /** 开关只翻 enabled 位：行、密钥、额度都留着。 */
  modelAuthSetCustomModelEnabled: (id: string, enabled: boolean): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:setCustomModelEnabled', { id, enabled }),
  modelAuthSetCustomModelKey: (id: string, apiKey: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:setCustomModelKey', { id, apiKey }),
  modelAuthDetectModelLimits: (q: unknown): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:detectModelLimits', q),
  modelAuthDefaultLimits: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:defaultLimits'),
  // Answer for an in-flight OAuth prompt (the host keeps the channel; the
  // provider pack's card listens on `modelAuth:prompt` and answers here).
  modelAuthAnswer: (requestId: string, value: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:answer', { requestId, value }),
  onModelAuthEvent: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('modelAuth:event', handler)
    return () => { ipcRenderer.removeListener('modelAuth:event', handler) }
  },
  onModelAuthPrompt: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('modelAuth:prompt', handler)
    return () => { ipcRenderer.removeListener('modelAuth:prompt', handler) }
  },

  // ── Session ──
  sessionEnsureDir: (payload: { sessionId: string; firstMessage: string; projectPath?: string; botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:ensureDir', payload),
  sessionPickDirectory: (): Promise<unknown> => ipcRenderer.invoke('session:pickDirectory'),
  sessionCreate: (payload: { sessionId: string; firstMessage?: string; botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:create', payload),
  onSessionsChanged: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown): void => cb(payload)
    ipcRenderer.on('session:changed', handler)
    return () => { ipcRenderer.removeListener('session:changed', handler) }
  },
  sessionDeleteDir: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:deleteDir', payload),
  sessionReconcile: (payload: { sessionIds: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('session:reconcile', payload),
  sessionListIndex: (payload?: { botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:listIndex', payload ?? {}),
  sessionSetTitle: (payload: { sessionId: string; title: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:setTitle', payload),
  sessionSetModelOverride: (payload: { sessionId: string; modelOverride: { providerId: string; modelId: string } | null }): Promise<unknown> =>
    ipcRenderer.invoke('session:setModelOverride', payload),
  sessionGetDir: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:getDir', payload),
  sessionLoadTranscript: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:loadTranscript', payload),
  sessionAppendUiEvent: (payload: { sessionId: string; kind: 'msg' | 'ask' | 'title' | 'meta'; id: string; patch: Record<string, unknown> }): Promise<unknown> =>
    ipcRenderer.invoke('session:appendUiEvent', payload),
  sessionReadUiEvents: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:readUiEvents', payload),
  uploadFiles: (payload: { sessionId: string; locale?: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:uploadFiles', payload),
  dropStagedUpload: (payload: { sessionId: string; relPath: string; artifactId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:dropStagedUpload', payload),
  pruneStagedUploads: (payload: { sessionId: string; keep: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('session:pruneStagedUploads', payload),
  sessionIngestFiles: (payload: { sessionId: string; files: { name: string; bytes: Uint8Array }[] }): Promise<unknown> =>
    ipcRenderer.invoke('session:ingestFiles', payload),
  sessionRenameProject: (payload: { projectPath: string; name: string }): Promise<{ ok: boolean; value?: { path: string; sessionIds: string[] }; message?: string; fatiaoCode?: string; vars?: Record<string, string | number> }> =>
    ipcRenderer.invoke('session:renameProject', payload),
  sessionRemoveProject: (payload: { projectPath: string }): Promise<{ ok: boolean; value?: { removed: true; sessionIds: string[] }; message?: string; fatiaoCode?: string; vars?: Record<string, string | number> }> =>
    ipcRenderer.invoke('session:removeProject', payload),

  // ── Activity（主聊天活动页，lane B1 / B2-b / D）──
  // 四个都是只读取数：{ok, value:{items}} 信封，坏数据/读不到一律空数组。
  // approvals 额外带 locale（title/detail 由主进程出人话，见 activity/approvalCopy.ts）；
  // usage 是「记录」那一栏（lane D：**事件级**，一个事件一行，见 activity/events.ts）；
  // artifacts 是「产物」那一栏（lane D 从记录里单独拆出来，每行自带 exists）。
  activityApprovals: (payload?: { limit?: number; locale?: string }): Promise<unknown> =>
    ipcRenderer.invoke('activity:approvals', payload),
  activityAutomation: (payload?: { limit?: number }): Promise<unknown> =>
    ipcRenderer.invoke('activity:automation', payload),
  activityUsage: (payload?: { limit?: number; locale?: string }): Promise<unknown> =>
    ipcRenderer.invoke('activity:usage', payload),
  activityArtifacts: (payload?: { limit?: number }): Promise<unknown> =>
    ipcRenderer.invoke('activity:artifacts', payload),
  // #177：事件行的 LLM 文案是**后台**补的 —— 主进程改完一次就在这条通道上推
  // `{ items: [{ id, title, subtitle }] }`，页面按 id 就地换掉那两行文字（不重拉整页）。
  // payload 不是数组就自己忽略（与 `onIdeasUpdated` 同一条规则）。
  onActivityEventsUpdated: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('activity:events-updated', handler)
    return () => { ipcRenderer.removeListener('activity:events-updated', handler) }
  },

  // ── #169 灵感页 ──
  // 只读取数，`Result<{items: IdeaCard[], stale?: boolean}>` 信封。QA-1026 §3：默认
  // `refresh:false` 走「读盘缓存 + 后台增量更新」（数据没变就不问模型，一小时算过期），
  // `refresh:true` 才是同步重算。
  ideasCards: (payload?: { refresh?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('ideas:cards', payload),
  // 删除一张灵感卡：main 的 `parseDismissId`（src/main/ideas/ipc.ts）只认 `{ id }`，
  // 裸字符串会被判成 E_INVALID_PARAMS。所以这里把渲染端传过来的字符串包一层再 invoke。
  // 返回值原样透传 main 的 `Result<{ok:true}>` 信封，preload 不做二次包装。
  ideasDismiss: (id: string): Promise<unknown> =>
    ipcRenderer.invoke('ideas:dismiss', { id }),
  // 后台重算完成：main → renderer 单向推 `{ items: IdeaCard[] }`（QA-1026 §3.3）。
  // 页面收到后静默换卡（没有 spinner）；payload 不是数组就自己忽略。
  onIdeasUpdated: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('ideas:updated', handler)
    return () => { ipcRenderer.removeListener('ideas:updated', handler) }
  },

  // ── #165 主动消息（main → renderer 单向）──
  // #177（用户删掉主动消息）：`onProactive` / `onProactiveOpen` 两个订阅**已删除**，
  // main 也不再往 `agent:proactive` 推东西。保留下来的只有下面的 run 通知
  // （`onRunNoticeOpen`）：后台 run 跑完发系统通知，点它切会话。
  /** QA-1026 §6：后台 run 的通知被点了 —— payload `{ sessionId }`，渲染端切到那个会话。 */
  onRunNoticeOpen: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('agent:runNotice:open', handler)
    return () => { ipcRenderer.removeListener('agent:runNotice:open', handler) }
  },

  // ── Skills ──
  // #250 — skills are per bot: every channel takes an optional `botId`, and
  // omitting it means `default` (the legacy skills dir), so old callers keep
  // working unchanged.
  skillsList: (args?: { botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('skills:list', args),
  /** QA-1029b: read one skill's SKILL.md for the panel drawer (capped main-side). */
  skillsRead: (args: { skillId: string; botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('skills:read', args),
  skillsRemove: (args: { skillId: string; botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('skills:remove', args),
  skillsSetEnabled: (args: {
    skillId: string
    enabled: boolean
    botId?: string
  }): Promise<unknown> => ipcRenderer.invoke('skills:setEnabled', args),
  // debug / agent path; product SkillsPanel has no import UI
  skillsImportDir: (args?: { botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('skills:importDir', args),

  // ── MCP servers (agent/mcp.json) ──
  // Exactly three channels: read the list + per-server status, save a COMPLETE
  // validated list, re-read the file from disk. There is no generic file or
  // process bridge here — a server can only run as an explicit entry the user
  // wrote. Saving an ENABLED stdio entry means "run this command", so the
  // settings UI must confirm before it does.
  mcpList: (): Promise<unknown> => ipcRenderer.invoke('mcp:list'),
  mcpSave: (args: { servers: McpServerEntry[] }): Promise<unknown> =>
    ipcRenderer.invoke('mcp:save', args),
  mcpRefresh: (): Promise<unknown> => ipcRenderer.invoke('mcp:refresh'),

  // ── Plugins ──
  // #265 — the pack catalog is shared; `botId` says whose on/off switch to paint.
  // Omitted keeps the pre-#265 shape (`default`'s switches plus any bot's pick).
  pluginsList: (args?: { botId?: string }): Promise<unknown> => ipcRenderer.invoke('plugins:list', args),
  pluginsListUi: (): Promise<unknown> => ipcRenderer.invoke('plugins:listUi'),
  pluginsReadAsset: (args: { slug: string; path: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:readAsset', args),
  pluginsWriteCache: (args: { slug: string; name: string; bytes: Uint8Array }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:writeCache', args),
  pluginsReadCache: (args: { slug: string; name: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:readCache', args),
  pluginsDeleteCache: (args: { slug: string; name: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:deleteCache', args),
  pluginsNetFetch: (payload: { url: string; init?: unknown }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:netFetch', payload),
  // Generic renderer → pack service RPC (dispatch by slug + method).
  pluginsCall: (payload: { slug: string; method: string; args?: unknown }): Promise<
    { ok: true; value: unknown } | { ok: false; message: string }
  > => ipcRenderer.invoke('plugins:call', payload),
  pluginsListLocales: (): Promise<unknown> => ipcRenderer.invoke('plugins:listLocales'),
  pluginsGet: (args: { pluginId: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:get', args),
  pluginsSetConfig: (args: {
    pluginId: string
    config: Record<string, string | number | boolean>
  }): Promise<unknown> => ipcRenderer.invoke('plugins:setConfig', args),
  pluginsSetEnabled: (args: { pluginId: string; enabled: boolean; botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:setEnabled', args),
  pluginsRemove: (args: { pluginId: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:remove', args),
  pluginsGetChrome: (): Promise<unknown> =>
    ipcRenderer.invoke('plugins:getChrome'),
  pluginsSetPin: (args: { storageKey: string; seat: string; pinned: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:setPin', args),
  pluginSubscribe: (args: { sessionId: string; events: string[]; excludeSubagent?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('plugin:subscribe', args),

  onPluginEvent: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('plugin:event', handler)
    return () => { ipcRenderer.removeListener('plugin:event', handler) }
  },
  onPluginsChanged: (cb: () => void): (() => void) => {
    const handler = (): void => cb()
    ipcRenderer.on('plugins:changed', handler)
    return () => { ipcRenderer.removeListener('plugins:changed', handler) }
  },


  // ── Plugin Composer (capability-gated: composer) ──
  pluginComposerGetDraft: (): Promise<unknown> => ipcRenderer.invoke('pluginComposer:getDraft'),
  pluginComposerSetDraft: (text: string): Promise<unknown> =>
    ipcRenderer.invoke('pluginComposer:setDraft', { text }),
  pluginComposerPushAttachment: (attachment: unknown): Promise<unknown> =>
    ipcRenderer.invoke('pluginComposer:pushAttachment', { attachment }),
  pluginComposerReportDraft: (text: string): Promise<unknown> =>
    ipcRenderer.invoke('pluginComposer:reportDraft', { text }),
  onPluginComposerSetDraft: (cb: (text: string) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown): void =>
      cb((payload as { text?: string }).text ?? '')
    ipcRenderer.on('plugin-composer:setDraft', handler)
    return () => { ipcRenderer.removeListener('plugin-composer:setDraft', handler) }
  },
  onPluginComposerPushAttachment: (cb: (attachment: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown): void =>
      cb((payload as { attachment?: unknown }).attachment)
    ipcRenderer.on('plugin-composer:pushAttachment', handler)
    return () => { ipcRenderer.removeListener('plugin-composer:pushAttachment', handler) }
  },

  // ── Plugin Message Stream (capability-gated: messageStream) ──
  pluginMessagePush: (card: {
    title?: string
    body: string
    level?: 'info' | 'warn' | 'error'
  }): Promise<unknown> => ipcRenderer.invoke('pluginMessage:push', { card }),
  onPluginMessagePush: (cb: (payload: {
    card: { title?: string; body: string; level?: 'info' | 'warn' | 'error' }
    at: number
  }) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown): void => cb(payload as {
      card: { title?: string; body: string; level?: 'info' | 'warn' | 'error' }
      at: number
    })
    ipcRenderer.on('pluginMessage:push', handler)
    return () => { ipcRenderer.removeListener('pluginMessage:push', handler) }
  },

  // ── Plugin Ask (capability-gated: askUser) ──
  pluginAskRaise: (params: {
    title: string
    message?: string
    options: string[]
    multiSelect?: boolean
    timeoutMs?: number
  }): Promise<unknown> => ipcRenderer.invoke('pluginAsk:raise', params),
  pluginAskAnswer: (params: { askId: string; indices: number[] }): Promise<unknown> =>
    ipcRenderer.invoke('pluginAsk:answer', params),
  pluginAskResult: (askId: string): Promise<unknown> =>
    ipcRenderer.invoke('pluginAsk:result', { askId }),
  onPluginAskShow: (cb: (payload: { askId: string; title: string; message?: string; options: string[]; multiSelect: boolean }) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown): void => cb(payload as { askId: string; title: string; message?: string; options: string[]; multiSelect: boolean })
    ipcRenderer.on('pluginAsk:show', handler)
    return () => { ipcRenderer.removeListener('pluginAsk:show', handler) }
  },

  // ── Workshop (Steam) ──
  steamProfile: (): Promise<unknown> => ipcRenderer.invoke('steam:profile'),
  // Steam Web API session ticket (hex) for the paid-quota backend handshake.
  steamAuthTicket: (): Promise<unknown> => ipcRenderer.invoke('steam:authTicket'),
  // Steam Wallet MicroTxn top-ups (fixed packs, in-app Overlay purchase).
  steamMicrotxnPacks: (): Promise<unknown> => ipcRenderer.invoke('steam:microtxnPacks'),
  steamMicrotxnStart: (params: {
    packId: 'pack_5' | 'pack_10' | 'pack_20' | 'pack_50'
    language?: string
  }): Promise<unknown> => ipcRenderer.invoke('steam:microtxnStart', params),
  steamMicrotxnFinalize: (orderId: string): Promise<unknown> =>
    ipcRenderer.invoke('steam:microtxnFinalize', { orderId }),
  steamMicrotxnCancel: (orderId?: string): Promise<unknown> =>
    ipcRenderer.invoke('steam:microtxnCancel', { orderId }),
  onSteamMicrotxnStatus: (cb: (ev: unknown) => void): (() => void) => {
    const handler = (_event: unknown, payload: unknown): void => cb(payload)
    ipcRenderer.on('steam:microtxnStatus', handler)
    return () => {
      ipcRenderer.removeListener('steam:microtxnStatus', handler)
    }
  },
  workshopStatus: (): Promise<unknown> => ipcRenderer.invoke('workshop:status'),
  workshopList: (args: { tag: 'skill' | 'plugin' | 'bot'; page?: number }): Promise<unknown> =>
    ipcRenderer.invoke('workshop:list', args),
  workshopInstall: (args: { itemId: string; kind: 'skill' | 'plugin' | 'bot'; reinstall?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('workshop:install', args),
  workshopUnsubscribe: (args: { itemId: string; kind: 'skill' | 'plugin' | 'bot' }): Promise<unknown> =>
    ipcRenderer.invoke('workshop:unsubscribe', args),
  workshopSync: (): Promise<unknown> => ipcRenderer.invoke('workshop:sync'),
  workshopUpload: (args: {
    kind: 'skill' | 'plugin' | 'bot'
    slug: string
    title?: string
    description?: string
    changeNote?: string
    visibility?: 0 | 1 | 2
    previewPath?: string
    extraTags?: string[]
  }): Promise<unknown> => ipcRenderer.invoke('workshop:upload', args),
  workshopOpenExternal: (payload: { url: string }): Promise<unknown> =>
    ipcRenderer.invoke('workshop:openExternal', payload),

  // ── Artifacts ──
  artifactList: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:list', params),
  artifactGet: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:get', params),
  artifactUpdate: (params: {
    id: string
    content?: unknown
    title?: string
    status?: 'draft' | 'final'
  }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:update', params),
  artifactCreate: (params: {
    sessionId: string
    format: 'document' | 'spreadsheet' | 'app' | 'pdf'
    title: string
    content: unknown
    status?: 'draft' | 'final'
  }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:create', params),
  artifactDelete: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:delete', params),
  artifactExport: (params: { id: string; binary?: boolean; ext?: 'pdf' | 'pptx' | 'docx' | 'md' | 'csv' | 'xlsx'; sheetName?: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:export', params),
  // issue #154: stop waiting for the in-flight export (no file written). Idempotent: with nothing in
  // flight main answers { canceled: false }, which the editor treats exactly like a real cancel.
  artifactExportCancel: (params?: { id?: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:export:cancel', params ?? {}),
  artifactGetImage: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:getImage', params),
  artifactGetPdf: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:getPdf', params),
  artifactOpenFile: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:openFile', params),
  artifactSaveFile: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:saveFile', params),
  artifactGetFilePreview: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:getFilePreview', params),

  artifactReingest: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:reingest', params),
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  onArtifactChanged: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('artifact:changed', handler)
    return () => { ipcRenderer.removeListener('artifact:changed', handler) }
  },

  // ── Library (issue #192) ──
  // 资源库页的四个通道 + 一条按需的确认框探针。注意：这里**没有**新的推送通道 ——
  // 实时刷新走上面的 `onArtifactChanged` 那**一个**桥（#162），渲染端不许逐行监听。
  // `params` is optional ({} / undefined = every bot, #249); forwarding it is the whole
  // bridge — dropping it silently turned the Bot filter into "all bots" for the library page.
  libraryList: (params?: { botId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('library:list', params),
  libraryFileInfo: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('library:fileInfo', params),
  libraryDelete: (params: { ids: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('library:delete', params),
  libraryDownload: (params: { ids: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('library:download', params),
  libraryRename: (params: { id: string; title: string }): Promise<unknown> =>
    ipcRenderer.invoke('library:rename', params),

  // ── Search (issue #233) ──
  // One typed query channel + a status probe. Hits carry ids/snippets only — no
  // filesystem paths ever cross this bridge.
  searchQuery: (params: { query: string; kinds?: ('session' | 'message' | 'artifact')[]; limit?: number; expand?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('search:query', params),
  searchStatus: (): Promise<unknown> => ipcRenderer.invoke('search:status'),

  // ── Browser ──
  browser: {
    create: (params?: { url?: string; botId?: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:create', params ?? {}),
    close: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:close', params),
    focus: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:focus', params),
    attach: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:attach', params),
    setBounds: (r: { tabId: string; x: number; y: number; width: number; height: number }): Promise<unknown> =>
      ipcRenderer.invoke('browser:setBounds', r),
    navigate: (params: { tabId: string; url: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:navigate', params),
    back: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:back', params),
    forward: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:forward', params),
    reload: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:reload', params),
    stop: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:stop', params),
    getState: (params: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('browser:getState', params),
    onState: (cb: (state: unknown) => void): (() => void) => {
      const handler = (_e: unknown, state: unknown) => cb(state)
      ipcRenderer.on('browser:state', handler)
      return () => { ipcRenderer.removeListener('browser:state', handler) }
    },
    onReveal: (cb: (payload: { tabId: string }) => void): (() => void) => {
      const handler = (_e: unknown, payload: unknown) => {
        if (
          payload &&
          typeof payload === 'object' &&
          typeof (payload as { tabId?: unknown }).tabId === 'string' &&
          (payload as { tabId?: string }).tabId
        ) {
          cb(payload as { tabId: string })
        }
      }
      ipcRenderer.on('browser:reveal', handler)
      return () => { ipcRenderer.removeListener('browser:reveal', handler) }
    },
  },

  // ── Desktop view (#254: right sidebar) ──
  // Observe by default; `takeOver`/`handBack` move the control owner. Every push
  // returns its own unsubscribe so a panel that unmounts mid-stream cannot leak.
  desktopView: {
    getState: (): Promise<unknown> => ipcRenderer.invoke('desktopView:getState'),
    connect: (p?: { sessionId?: string; source?: string; fps?: number }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:connect', p ?? {}),
    disconnect: (p?: { sessionId?: string }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:disconnect', p ?? {}),
    reconnect: (p?: { sessionId?: string }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:reconnect', p ?? {}),
    takeOver: (): Promise<unknown> => ipcRenderer.invoke('desktopView:takeOver'),
    handBack: (): Promise<unknown> => ipcRenderer.invoke('desktopView:handBack'),
    sendInput: (event: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:sendInput', event),
    navigate: (p: { url: string }): Promise<unknown> => ipcRenderer.invoke('desktopView:navigate', p),
    browserGo: (p: { op: 'back' | 'forward' | 'reload' | 'home' }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:browserGo', p),
    openBrowser: (p?: { url?: string }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:openBrowser', p ?? {}),
    closeBrowser: (): Promise<unknown> => ipcRenderer.invoke('desktopView:closeBrowser'),
    // #273: containerized Linux desktop lifecycle (status is a STATE, never a throw).
    containerStatus: (p?: { sessionId?: string; botId?: string }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:containerStatus', p ?? {}),
    containerStart: (p?: { sessionId?: string; botId?: string }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:containerStart', p ?? {}),
    containerStop: (p?: { sessionId?: string; botId?: string }): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:containerStop', p ?? {}),
    clipboardRead: (): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:clipboardRead'),
    clipboardWrite: (text: string): Promise<unknown> =>
      ipcRenderer.invoke('desktopView:clipboardWrite', { text }),
    onState: (cb: (state: unknown) => void): (() => void) => {
      const handler = (_e: unknown, state: unknown) => cb(state)
      ipcRenderer.on('desktopView:state', handler)
      return () => { ipcRenderer.removeListener('desktopView:state', handler) }
    },
    onFrame: (cb: (frame: unknown) => void): (() => void) => {
      const handler = (_e: unknown, frame: unknown) => cb(frame)
      ipcRenderer.on('desktopView:frame', handler)
      return () => { ipcRenderer.removeListener('desktopView:frame', handler) }
    },
  },

  // ── Workspace (slides workbench) ──
  workspace: {
    probe: (p: { sessionId: string }): Promise<unknown> => ipcRenderer.invoke('workspace:probe', p),
    open: (p: { sessionId: string; path: string; focus?: boolean }): Promise<unknown> => ipcRenderer.invoke('workspace:open', p),
    close: (p: { sessionId: string; path: string }): Promise<unknown> => ipcRenderer.invoke('workspace:close', p),
    getState: (p: { sessionId: string }): Promise<unknown> => ipcRenderer.invoke('workspace:getState', p),
    // L6b: export the live workspace page. Channel name spelled out because the frozen
    // `protocol.WORKSPACE_CHANNELS` table (not editable by this lane) has no export key.
    export: (p: { sessionId: string; root: string; format: 'pptx' | 'pdf' }): Promise<unknown> =>
      ipcRenderer.invoke('workspace:export', p),
    // Seed the embedded editor's UI language + theme from the app appearance;
    // already-open workspace tabs are re-seeded when either changes.
    setLocale: (p: { locale: string; theme?: 'light' | 'dark' }): Promise<unknown> =>
      ipcRenderer.invoke('workspace:setLocale', p),
    onState: (cb: (s: unknown) => void): (() => void) => {
      const h = (_e: unknown, s: unknown) => cb(s)
      ipcRenderer.on('workspace:state', h)
      return () => { ipcRenderer.removeListener('workspace:state', h) }
    },
    // An export triggered INSIDE the editor page (rerouted ⬇ PDF/PPTX items).
    // `started` flips the toolbar loading state; `result` carries the same
    // envelope as `workspace:export` so the panel shows one toast path.
    onExportStarted: (cb: (p: unknown) => void): (() => void) => {
      const h = (_e: unknown, p: unknown) => cb(p)
      ipcRenderer.on('workspace:exportStarted', h)
      return () => { ipcRenderer.removeListener('workspace:exportStarted', h) }
    },
    onExportResult: (cb: (p: unknown) => void): (() => void) => {
      const h = (_e: unknown, p: unknown) => cb(p)
      ipcRenderer.on('workspace:exportResult', h)
      return () => { ipcRenderer.removeListener('workspace:exportResult', h) }
    },
  },

  // ── Bots (#248): the multi-bot registry. Registry/metadata only — sessions,
  //    runs and skill execution still hang off their own channels. Every call
  //    returns the host `Result` envelope; nothing here decides policy (id
  //    safety, `default` immutability and the cascade order live in main). ──
  // #120 — per-bot encrypted credential vault (metadata-only except explicit reveal).
  botCredentialsList: (botId: string): Promise<unknown> =>
    ipcRenderer.invoke('bots:credentialsList', { botId }),
  botCredentialsCreate: (botId: string, input: unknown): Promise<unknown> =>
    ipcRenderer.invoke('bots:credentialsCreate', { botId, input }),
  botCredentialsUpdate: (botId: string, id: string, patch: unknown): Promise<unknown> =>
    ipcRenderer.invoke('bots:credentialsUpdate', { botId, id, patch }),
  botCredentialsDelete: (botId: string, id: string): Promise<unknown> =>
    ipcRenderer.invoke('bots:credentialsDelete', { botId, id }),
  botCredentialsReveal: (botId: string, id: string): Promise<unknown> =>
    ipcRenderer.invoke('bots:credentialsReveal', { botId, id }),

  bots: {
    list: (): Promise<unknown> => ipcRenderer.invoke('bots:list'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('bots:get', { botId: id }),
    create: (input: unknown): Promise<unknown> => ipcRenderer.invoke('bots:create', { input }),
    update: (id: string, patch: unknown): Promise<unknown> =>
      ipcRenderer.invoke('bots:update', { botId: id, patch }),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('bots:delete', { botId: id }),
    // #255 — cross-bot audit trail (ok / denied / error rows, newest last).
    audit: (filter?: unknown): Promise<unknown> => ipcRenderer.invoke('bots:audit', filter ?? {}),
    // #266 — host-integrated per-bot Memory/Schedule (no plugin method names).
    memoryList: (id: string): Promise<unknown> => ipcRenderer.invoke('bots:memoryList', { botId: id }),
    memoryAdd: (id: string, content: string, target?: string): Promise<unknown> =>
      ipcRenderer.invoke('bots:memoryAdd', { botId: id, content, ...(target ? { target } : {}) }),
    memoryRemove: (id: string, target: string, content: string): Promise<unknown> =>
      ipcRenderer.invoke('bots:memoryRemove', { botId: id, target, content }),
    memoryUpdate: (id: string, target: string, oldContent: string, content: string): Promise<unknown> =>
      ipcRenderer.invoke('bots:memoryUpdate', { botId: id, target, oldContent, content }),
    factsList: (id: string, opts?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('bots:factsList', {
        botId: id,
        ...(opts && typeof opts === 'object'
          ? (opts as Record<string, unknown>)
          : typeof opts === 'string'
            ? { query: opts }
            : {}),
      }),
    factsAdd: (id: string, input: unknown): Promise<unknown> =>
      ipcRenderer.invoke('bots:factsAdd', { botId: id, input }),
    factsUpdate: (id: string, factId: number, input: unknown): Promise<unknown> =>
      ipcRenderer.invoke('bots:factsUpdate', {
        botId: id,
        factId,
        input: typeof input === 'string' ? { mode: input } : input,
      }),
    factsForget: (id: string, factId: number): Promise<unknown> =>
      ipcRenderer.invoke('bots:factsForget', { botId: id, factId }),
    factsHistory: (id: string, factId: number): Promise<unknown> =>
      ipcRenderer.invoke('bots:factsHistory', { botId: id, factId }),
    memoryConsolidationStatus: (id: string): Promise<unknown> =>
      ipcRenderer.invoke('bots:memoryConsolidationStatus', { botId: id }),
    memoryConsolidationRun: (id: string): Promise<unknown> => ipcRenderer.invoke('bots:memoryConsolidationRun', { botId: id }),
    memorySuggestionResolve: (
      id: string,
      suggestionId: number,
      decision: 'accept' | 'dismiss',
      opts?: unknown,
    ): Promise<unknown> =>
      ipcRenderer.invoke('bots:memorySuggestionResolve', {
        botId: id,
        suggestionId,
        decision,
        ...(opts && typeof opts === 'object' ? { opts } : {}),
      }),
    cronList: (id: string): Promise<unknown> => ipcRenderer.invoke('bots:cronList', { botId: id }),
    cronUpdate: (id: string, jobId: string, patch: unknown): Promise<unknown> =>
      ipcRenderer.invoke('bots:cronUpdate', { botId: id, id: jobId, patch }),
    cronRemove: (id: string, jobId: string): Promise<unknown> =>
      ipcRenderer.invoke('bots:cronRemove', { botId: id, id: jobId }),
    // #255 — live sync: any bot mutation made by an agent tool (or a plugin) lands
    // here, so the rail / sidebar / config tabs refresh without a reload.
    onChanged: (cb: (payload: unknown) => void): (() => void) => {
      const handler = (_e: unknown, payload: unknown): void => cb(payload)
      ipcRenderer.on('bots:changed', handler)
      return () => {
        ipcRenderer.removeListener('bots:changed', handler)
      }
    },
  },

  // ── A2A (#253): bot-to-bot messages. `a2a.invoke` STARTS A RUN, so it is gated
  //    exactly like `agent:run` (trusted main window only) and every refusal
  //    carries a stable `fatiaoCode` (E_A2A_CYCLE / E_A2A_MAX_HOPS /
  //    E_A2A_TIMEOUT / E_A2A_CANCELLED / …). ──
  a2a: {
    invoke: (input: unknown): Promise<unknown> => ipcRenderer.invoke('a2a:invoke', input),
    traces: (opts?: { limit?: number; botId?: string; parentSessionId?: string }): Promise<unknown> =>
      ipcRenderer.invoke('a2a:traces', opts ?? {}),
  },

  // ── Channels (#251): the retired `agents` pack's five adapters, now host code.
  //    A bot and its external channel are ONE entity, so these calls take a host
  //    `botId` — never a channel account id. No reply here carries a raw secret
  //    (main sanitizes every one of them), and `service` is method-allowlisted in
  //    main: the renderer can drive a pairing flow, not an arbitrary transport. ──
  channels: {
    catalog: (): Promise<unknown> => ipcRenderer.invoke('channels:catalog'),
    status: (): Promise<unknown> => ipcRenderer.invoke('channels:status'),
    statusForBot: (id: string): Promise<unknown> =>
      ipcRenderer.invoke('channels:statusForBot', { botId: id }),
    accounts: (channel: string): Promise<unknown> =>
      ipcRenderer.invoke('channels:accounts', { channel }),
    bind: (input: unknown): Promise<unknown> => ipcRenderer.invoke('channels:bind', input),
    unbind: (id: string): Promise<unknown> => ipcRenderer.invoke('channels:unbind', { botId: id }),
    setEnabled: (enabled: boolean): Promise<unknown> =>
      ipcRenderer.invoke('channels:setEnabled', { enabled }),
    service: (channel: string, method: string, args?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('channels:service', { channel, method, args }),
    onboarding: (id: string): Promise<unknown> =>
      ipcRenderer.invoke('channels:onboarding', { botId: id }),
    onboardingStart: (id: string, locale?: string): Promise<unknown> =>
      ipcRenderer.invoke('channels:onboardingStart', { botId: id, locale }),
    onboardingAnswer: (id: string, answer: unknown): Promise<unknown> =>
      ipcRenderer.invoke('channels:onboardingAnswer', { botId: id, ...(answer as object) }),
    onChanged: (cb: (payload: unknown) => void): (() => void) => {
      const handler = (_e: unknown, payload: unknown): void => cb(payload)
      ipcRenderer.on('channels:changed', handler)
      return () => {
        ipcRenderer.removeListener('channels:changed', handler)
      }
    },
  },
}

/** #254: the desktop view lives under its own namespace, not the legacy `api` bag. */
const fatiao = { desktopView: api.desktopView }

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
    contextBridge.exposeInMainWorld('fatiao', fatiao)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-expect-error fallback for non-isolated (won't happen with contextIsolation:true)
  window.api = api
  // @ts-expect-error fallback for non-isolated (won't happen with contextIsolation:true)
  window.fatiao = fatiao
}
