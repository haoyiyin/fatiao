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

interface Window {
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
    agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[]; modelOverride?: { providerId: string; modelId: string }; permissionMode?: import('./types/session').SessionPermissionMode; editLastUser?: boolean; mounts?: Record<string, unknown>; attachments?: { name: string; relPath: string; size?: number }[] }) => Promise<unknown>
    agentCancel: (params: { sessionId: string }) => Promise<unknown>
    agentSubscribe: (params: { sessionId: string }) => Promise<unknown>
    agentAnswer: (params: { requestId: string; value?: string | boolean | null }) => Promise<unknown>
    agentApprove: (params: {
      requestId?: string
      approved: boolean
      sessionId?: string
      runId?: string
      all?: boolean
    }) => Promise<unknown>
    onAgentLog: (cb: (payload: unknown) => void) => (() => void)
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
    settingsSet: (patch: { agentSandbox?: boolean; agentMemory?: boolean; agentSelfImprove?: boolean; sandboxNetwork?: 'locked' | 'open'; sandboxHardening?: boolean }) => Promise<unknown>
    // Model Auth
    modelAuthStatus: () => Promise<unknown>
    modelAuthListProviders: (query?: string) => Promise<unknown>
    modelAuthListModels: (providerId?: string) => Promise<unknown>
    modelAuthSetDefaultModel: (providerId: string, modelId: string) => Promise<unknown>
    modelAuthLogin: (params: { providerId: string; type: 'api_key' | 'oauth'; apiKey?: string }) => Promise<unknown>
    modelAuthLogout: (providerId: string) => Promise<unknown>
    modelAuthAnswer: (requestId: string, value: string) => Promise<unknown>
    modelAuthCancelLogin: () => Promise<unknown>
    // Custom Models
    modelAuthListCustomModels: () => Promise<unknown>
    modelAuthUpsertCustomModel: (params: {
      id?: string
      name: string
      baseUrl: string
      modelId: string
      headers?: Record<string, string>
      apiKey?: string
      contextWindow?: number
      maxTokens?: number
    }) => Promise<unknown>
    modelAuthRemoveCustomModel: (id: string) => Promise<unknown>
    modelAuthSetCustomModelKey: (id: string, apiKey: string) => Promise<unknown>
    onModelAuthEvent: (cb: (payload: unknown) => void) => (() => void)
    onModelAuthPrompt: (cb: (payload: unknown) => void) => (() => void)
    // Session
    sessionEnsureDir: (payload: { sessionId: string; firstMessage: string }) => Promise<unknown>
    sessionCreate: (payload: { sessionId: string; firstMessage?: string }) => Promise<unknown>
    onSessionsChanged: (cb: (payload: unknown) => void) => (() => void)
    sessionDeleteDir: (payload: { sessionId: string }) => Promise<unknown>
    sessionGetDir: (payload: { sessionId: string }) => Promise<unknown>
    sessionLoadTranscript: (payload: { sessionId: string }) => Promise<unknown>
    uploadFiles: (payload: { sessionId: string }) => Promise<unknown>
    sessionIngestFiles: (payload: { sessionId: string; files: { name: string; bytes: Uint8Array }[] }) => Promise<unknown>
    // Skills
    skillsList: () => Promise<unknown>
    skillsRemove: (args: { skillId: string }) => Promise<unknown>
    skillsSetEnabled: (args: { skillId: string; enabled: boolean }) => Promise<unknown>
    skillsImportDir: () => Promise<unknown>
    skillsInstallGithub: (args: { url: string }) => Promise<unknown>
    // Plugins
    pluginsList: () => Promise<unknown>
    pluginsListUi: () => Promise<unknown>
    pluginsListLocales: () => Promise<unknown>
    pluginsGet: (args: { pluginId: string }) => Promise<unknown>
    pluginsSetConfig: (args: {
      pluginId: string
      config: Record<string, string | number | boolean>
    }) => Promise<unknown>
    pluginsSetEnabled: (args: { pluginId: string; enabled: boolean }) => Promise<unknown>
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
    onPluginsChanged: (cb: () => void) => (() => void)
    // Gateway
    gatewayStatus: () => Promise<{ ok: boolean; value?: { running: boolean; pid?: number; port: number; state: string; message?: string } }>
    gatewayStart: () => Promise<{ ok: boolean; value?: { running: boolean; port: number; state: string; message?: string } }>
    gatewayStop: () => Promise<{ ok: boolean; value?: { running: boolean; port: number; state: string; message?: string } }>
    gatewayLogs: (args: { lines?: number }) => Promise<{ ok: boolean; value?: string[] }>
    gatewayConfigGet: () => Promise<{ ok: boolean; value?: { channels: { channel: string; hasConfig: boolean }[]; hasSecrets: boolean } }>
    gatewayConfigSet: (args: { channel: string; values: Record<string, string> }) => Promise<{ ok: boolean; value?: unknown; message?: string }>
    gatewayClearConfig: (args: { channel: string }) => Promise<{ ok: boolean; value?: unknown; message?: string }>
    gatewayWsConnectInfo: () => Promise<{ ok: boolean; value?: { port: number; token: string } | null }>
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
    // Plugin Todo (capability-gated: todo)
    pluginTodoList: (params?: { includeDeleted?: boolean; status?: 'pending' | 'in_progress' | 'completed' | 'deleted' }) => Promise<unknown>
    pluginTodoAdd: (params: {
      subject: string
      description?: string
      activeForm?: string
      blockedBy?: number[]
      owner?: string
      metadata?: Record<string, unknown>
    }) => Promise<unknown>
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
    }) => Promise<unknown>
    pluginTodoRemove: (params: { id: number }) => Promise<unknown>
    // Plugin Ask (capability-gated: askUser)
    pluginAskRaise: (params: { title: string; message?: string; options: string[]; multiSelect?: boolean; timeoutMs?: number }) => Promise<unknown>
    pluginAskAnswer: (params: { askId: string; indices: number[] }) => Promise<unknown>
    pluginAskResult: (askId: string) => Promise<unknown>
    onPluginAskShow: (cb: (payload: { askId: string; title: string; message?: string; options: string[]; multiSelect: boolean }) => void) => (() => void)
    // Workshop (Steam)
    workshopStatus: () => Promise<unknown>
    workshopList: (args: { tag: 'skill' | 'plugin'; page?: number }) => Promise<unknown>
    workshopInstall: (args: { itemId: string; kind: 'skill' | 'plugin'; reinstall?: boolean }) => Promise<unknown>
    workshopUnsubscribe: (args: { itemId: string; kind: 'skill' | 'plugin' }) => Promise<unknown>
    workshopSync: () => Promise<unknown>
    workshopUpload: (args: {
      kind: 'skill' | 'plugin'
      slug: string
      title?: string
      description?: string
      changeNote?: string
      visibility?: 0 | 1 | 2
      previewPath?: string
      extraTags?: string[]
    }) => Promise<unknown>
    // Memory
    memoryList: () => Promise<unknown>
    memoryRemove: (args: { target: 'user' | 'memory' | 'failure'; content: string }) => Promise<unknown>
    memoryReplace: (args: {
      target: 'user' | 'memory' | 'failure'
      content: string
      newText: string
    }) => Promise<unknown>
    // Harness (evolution tab)
    harnessStats: () => Promise<{ ok: boolean; value?: HarnessStats; message?: string }>
    harnessRefinements: (limit?: number) => Promise<{ ok: boolean; value?: { refinements: RefinementResult[] }; message?: string; fatiaoCode?: string }>
    harnessRollback: (refinementId: string) => Promise<{ ok: boolean; value?: { rolledBack: string[] }; message?: string; fatiaoCode?: string }>
    harnessEntries: () => Promise<{
      ok: boolean
      value?: { prompt: HarnessEntry[]; skill: HarnessEntry[]; subagent: HarnessEntry[] }
      message?: string
    }>
    harnessRemove: (args: { kind: 'prompt' | 'skill' | 'subagent'; id: string }) => Promise<{
      ok: boolean
      value?: { removed: boolean }
      message?: string
      fatiaoCode?: string
    }>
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
    artifactExport: (params: { id: string; binary?: boolean; ext?: 'pdf' | 'pptx' | 'docx' }) => Promise<unknown>
    artifactGetImage: (params: { id: string }) => Promise<unknown>
    artifactGetPdf: (params: { id: string }) => Promise<unknown>
    artifactOpenFile: (params: { id: string }) => Promise<unknown>
    artifactSaveFile: (params: { id: string }) => Promise<unknown>
    // deprecated: leftover OfficeEditorShell; preload no longer implements
    officePreview: (params: { id: string }) => Promise<unknown>
    officeScreenshot: (params: { id: string; page: number }) => Promise<unknown>
    officeRead: (params: { id: string; path: string; depth?: number }) => Promise<unknown>
    officeBatch: (params: {
      id: string
      commands: {
        op: 'set' | 'add' | 'remove'
        path?: string
        parent?: string
        type?: string
        from?: string
        before?: string
        after?: string
        index?: number
        props?: Record<string, string>
      }[]
    }) => Promise<unknown>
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
    // Actions
    actionsList: () => Promise<unknown>
    actionsGet: (params: { actionId: string }) => Promise<unknown>
    actionsRemove: (params: { actionId: string }) => Promise<unknown>
    // Automations
    automationsList: () => Promise<unknown>
    automationsUpsert: (params: unknown) => Promise<unknown>
    automationsRemove: (params: { id: string }) => Promise<unknown>
    automationsRemoveRun: (params: { autoId: string; sessionId: string }) => Promise<unknown>
    automationsSetEnabled: (params: { id: string; enabled: boolean }) => Promise<unknown>
    // Browser
    browser: {
      create: (params?: { url?: string }) => Promise<{ ok: boolean; value?: { tabId: string; state: BrowserState }; message?: string; fatiaoCode?: string }>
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
  }
}
