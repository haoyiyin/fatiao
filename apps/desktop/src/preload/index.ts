import { contextBridge, ipcRenderer, webUtils } from 'electron'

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

  // ── System feedback (typed allowlist → tools:invoke, no generic invoke) ──
  systemPlaySound: (args: { name?: 'done' | 'error' | 'notify'; volume?: number }): Promise<unknown> =>
    ipcRenderer.invoke('tools:invoke', { name: 'system.playSound', args: args ?? {} }),
  systemNotify: (args: { title: string; body?: string; silent?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('tools:invoke', { name: 'system.notify', args: args ?? {} }),

  // ── Agent ──
  agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[]; modelOverride?: { providerId: string; modelId: string }; permissionMode?: 'default' | 'full'; editLastUser?: boolean; knowledgeBaseIds?: string[]; attachments?: { name: string; relPath: string; size?: number }[] }): Promise<unknown> =>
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
  agentAnswer: (params: { requestId: string; value?: string | boolean | null }): Promise<unknown> =>
    ipcRenderer.invoke('agent:answer', params),
  agentWarmup: (params: { sessionId: string; modelOverride?: { providerId: string; modelId: string }; knowledgeBaseIds?: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('agent:warmup', params),
  agentApprove: (params: {
    requestId?: string
    approved: boolean
    sessionId?: string
    runId?: string
    all?: boolean
  }): Promise<unknown> => ipcRenderer.invoke('agent:approve', params),
  onAgentLog: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('agent:log', handler)
    return () => { ipcRenderer.removeListener('agent:log', handler) }
  },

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
  settingsSet: (patch: { agentSandbox?: boolean; sandboxNetwork?: 'locked' | 'open'; sandboxHardening?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('settings:set', patch),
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
  modelAuthListModels: (providerId?: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:listModels', { providerId }),
  modelAuthSetDefaultModel: (providerId: string, modelId: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:setDefaultModel', { providerId, modelId }),
  modelAuthLogin: (params: { providerId: string; type: 'api_key' | 'oauth'; apiKey?: string }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:login', params),
  modelAuthLogout: (providerId: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:logout', { providerId }),
  modelAuthAnswer: (requestId: string, value: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:answer', { requestId, value }),
  modelAuthCancelLogin: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:cancelLogin'),
  // Custom Models
  modelAuthListCustomModels: (): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:listCustomModels'),
  modelAuthUpsertCustomModel: (params: {
    id?: string
    name: string
    baseUrl: string
    modelId: string
    headers?: Record<string, string>
    apiKey?: string
    contextWindow?: number
    maxTokens?: number
  }): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:upsertCustomModel', params),
  modelAuthRemoveCustomModel: (id: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:removeCustomModel', { id }),
  modelAuthSetCustomModelKey: (id: string, apiKey: string): Promise<unknown> =>
    ipcRenderer.invoke('modelAuth:setCustomModelKey', { id, apiKey }),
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
  sessionEnsureDir: (payload: { sessionId: string; firstMessage: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:ensureDir', payload),
  sessionCreate: (payload: { sessionId: string; firstMessage?: string }): Promise<unknown> =>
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
  sessionListIndex: (): Promise<unknown> =>
    ipcRenderer.invoke('session:listIndex'),
  sessionGetDir: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:getDir', payload),
  sessionLoadTranscript: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:loadTranscript', payload),
  sessionAppendUiEvent: (payload: { sessionId: string; kind: 'msg' | 'ask' | 'title' | 'meta'; id: string; patch: Record<string, unknown> }): Promise<unknown> =>
    ipcRenderer.invoke('session:appendUiEvent', payload),
  sessionReadUiEvents: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:readUiEvents', payload),
  uploadFiles: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:uploadFiles', payload),
  dropStagedUpload: (payload: { sessionId: string; relPath: string; artifactId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:dropStagedUpload', payload),
  pruneStagedUploads: (payload: { sessionId: string; keep: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('session:pruneStagedUploads', payload),
  sessionIngestFiles: (payload: { sessionId: string; files: { name: string; bytes: Uint8Array }[] }): Promise<unknown> =>
    ipcRenderer.invoke('session:ingestFiles', payload),

  // ── Skills ──
  skillsList: (): Promise<unknown> => ipcRenderer.invoke('skills:list'),
  skillsRemove: (args: { skillId: string }): Promise<unknown> =>
    ipcRenderer.invoke('skills:remove', args),
  skillsSetEnabled: (args: { skillId: string; enabled: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('skills:setEnabled', args),
  // debug / agent path; product SkillsPanel has no import UI
  skillsImportDir: (): Promise<unknown> =>
    ipcRenderer.invoke('skills:importDir'),

  // ── Plugins ──
  pluginsList: (): Promise<unknown> => ipcRenderer.invoke('plugins:list'),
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
  pluginsListLocales: (): Promise<unknown> => ipcRenderer.invoke('plugins:listLocales'),
  pluginsGet: (args: { pluginId: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:get', args),
  pluginsSetConfig: (args: {
    pluginId: string
    config: Record<string, string | number | boolean>
  }): Promise<unknown> => ipcRenderer.invoke('plugins:setConfig', args),
  pluginsSetEnabled: (args: { pluginId: string; enabled: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:setEnabled', args),
  pluginsRemove: (args: { pluginId: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:remove', args),
  pluginsGetChrome: (): Promise<unknown> =>
    ipcRenderer.invoke('plugins:getChrome'),
  pluginsSetPin: (args: { storageKey: string; seat: string; pinned: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:setPin', args),
  pluginsJobList: (args: { pluginSlug: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:jobList', args),
  pluginsJobUpsert: (params: unknown): Promise<unknown> =>
    ipcRenderer.invoke('plugins:jobUpsert', params),
  pluginsJobRemove: (args: { id: string; pluginSlug: string }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:jobRemove', args),
  pluginsJobSetEnabled: (args: { id: string; pluginSlug: string; enabled: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('plugins:jobSetEnabled', args),
  pluginSubscribe: (args: { sessionId: string; events: string[]; excludeSubagent?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('plugin:subscribe', args),
  pluginUnsubscribe: (args: { sessionId: string; events: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('plugin:unsubscribe', args),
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

  // ── Plugin Todo (capability-gated: todo) ──
  pluginTodoList: (params?: { includeDeleted?: boolean; status?: 'pending' | 'in_progress' | 'completed' | 'deleted'; sessionId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('pluginTodo:list', params ?? {}),
  pluginTodoAdd: (params: {
    subject: string
    description?: string
    activeForm?: string
    blockedBy?: number[]
    owner?: string
    metadata?: Record<string, unknown>
    sessionId?: string
  }): Promise<unknown> => ipcRenderer.invoke('pluginTodo:add', params),
  pluginTodoUpdate: (params: {
    id: number
    subject?: string
    description?: string
    activeForm?: string
    status?: 'pending' | 'in_progress' | 'completed' | 'deleted'
    owner?: string
    metadata?: Record<string, unknown>
    addBlockedBy?: number[]
    removeBlockedBy?: number[]
    sessionId?: string
  }): Promise<unknown> => ipcRenderer.invoke('pluginTodo:update', params),
  pluginTodoRemove: (params: { id: number; sessionId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('pluginTodo:remove', params),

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
  workshopStatus: (): Promise<unknown> => ipcRenderer.invoke('workshop:status'),
  workshopList: (args: { tag: 'skill' | 'plugin'; page?: number }): Promise<unknown> =>
    ipcRenderer.invoke('workshop:list', args),
  workshopInstall: (args: { itemId: string; kind: 'skill' | 'plugin'; reinstall?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('workshop:install', args),
  workshopUnsubscribe: (args: { itemId: string; kind: 'skill' | 'plugin' }): Promise<unknown> =>
    ipcRenderer.invoke('workshop:unsubscribe', args),
  workshopSync: (): Promise<unknown> => ipcRenderer.invoke('workshop:sync'),
  workshopUpload: (args: {
    kind: 'skill' | 'plugin'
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

  // ── Memory (hermes markdown) ──
  memoryList: (): Promise<unknown> => ipcRenderer.invoke('memory:list'),
  memoryRemove: (args: { target: 'user' | 'memory' | 'failure'; content: string }): Promise<unknown> =>
    ipcRenderer.invoke('memory:remove', args),
  memoryReplace: (args: {
    target: 'user' | 'memory' | 'failure'
    content: string
    newText: string
  }): Promise<unknown> => ipcRenderer.invoke('memory:replace', args),

  // ── Harness (evolution tab) ──
  harnessStats: (): Promise<unknown> => ipcRenderer.invoke('harness:stats'),
  harnessRefinements: (limit?: number): Promise<unknown> =>
    ipcRenderer.invoke('harness:refinements', { limit }),
  harnessRollback: (refinementId: string): Promise<unknown> =>
    ipcRenderer.invoke('harness:rollback', { refinementId }),
  harnessEntries: (): Promise<unknown> => ipcRenderer.invoke('harness:entries'),
  harnessRemove: (args: { kind: 'prompt' | 'skill' | 'subagent'; id: string }): Promise<unknown> =>
    ipcRenderer.invoke('harness:remove', args),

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
  artifactExport: (params: { id: string; binary?: boolean; ext?: 'pdf' | 'pptx' | 'docx' | 'md' | 'csv' | 'xlsx' }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:export', params),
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
  artifactGetMedia: (params: { artifactId: string; ref: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:getMedia', params),
  artifactReingest: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:reingest', params),
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  onArtifactChanged: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('artifact:changed', handler)
    return () => { ipcRenderer.removeListener('artifact:changed', handler) }
  },

  // ── Browser ──
  browser: {
    create: (params?: { url?: string }): Promise<unknown> =>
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
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-expect-error fallback for non-isolated (won't happen with contextIsolation:true)
  window.api = api
}
