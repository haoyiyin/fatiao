/// <reference types="vite/client" />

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
    agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[]; modelOverride?: { providerId: string; modelId: string }; permissionMode?: 'default' | 'full' }) => Promise<unknown>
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
    // Settings
    settingsGet: () => Promise<unknown>
    settingsSet: (patch: { agentSandbox?: boolean; agentMemory?: boolean; sandboxNetwork?: 'locked' | 'open'; sandboxHardening?: boolean }) => Promise<unknown>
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
    // Workflow
    workflowList: () => Promise<unknown>
    workflowGet: (params: { workflowId?: string; sessionId?: string }) => Promise<unknown>
    workflowApply: (params: {
      sessionId?: string
      workflowId?: string
      mode: 'replace' | 'patch'
      workflow?: unknown
      ops?: unknown[]
    }) => Promise<unknown>
    workflowRun: (params: {
      workflowId?: string
      sessionId?: string
      mode?: 'sandbox' | 'real'
    }) => Promise<unknown>
    workflowCancel: (params: {
      workflowId?: string
      sessionId?: string
      runId?: string
    }) => Promise<unknown>
    workflowSubscribe: (params: {
      workflowId?: string
      sessionId?: string
    }) => Promise<unknown>
    workflowDelete: (params: { id: string }) => Promise<unknown>
    workflowApproveCodeNodes: (params: { workflowId?: string; sessionId?: string }) => Promise<unknown>
    workflowExportTemplate: (params: { workflowId: string }) => Promise<unknown>
    workflowImportTemplate: () => Promise<unknown>
    onWorkflowChanged: (cb: (payload: unknown) => void) => (() => void)
    onWorkflowLog: (cb: (payload: unknown) => void) => (() => void)
    // Automations
    automationsList: () => Promise<unknown>
    automationsUpsert: (params: {
      id?: string
      name?: string
      workflowId?: string
      enabled?: boolean
      schedule?:
        | { kind: 'interval'; intervalMs: number }
        | { kind: 'daily'; dailyAt: string; timeZone?: string }
        | { kind: 'once'; at: string; timeZone?: string }
        | { kind: 'weekly'; days: number[]; at: string; timeZone?: string }
      maxRuns?: number | null
      notes?: string
    }) => Promise<unknown>
    automationsRemove: (params: { id: string }) => Promise<unknown>
    automationsSetEnabled: (params: { id: string; enabled: boolean }) => Promise<unknown>
    // Hooks
    hooksList: () => Promise<unknown>
    hooksUpsert: (params: {
      id?: string
      workflowId?: string
      enabled?: boolean
      source?: {
        kind: 'fileWatch'
        paths: string[]
        debounceMs: number
      } | {
        kind: 'hotkey'
        accelerator: string
      } | {
        kind: 'imap'
        config?: unknown
      } | {
        kind: 'webhook'
        token?: string
        port?: number
      }
    }) => Promise<unknown>
    hooksRemove: (params: { id: string }) => Promise<unknown>
    hooksToggle: (params: { id: string; enabled: boolean }) => Promise<unknown>
    hooksSetImapConfig: (params: {
      host: string
      port: number
      user: string
      password: string
    }) => Promise<unknown>
    hooksGetImapConfig: () => Promise<unknown>
    // Session
    sessionEnsureDir: (payload: { sessionId: string; firstMessage: string }) => Promise<unknown>
    sessionDeleteDir: (payload: { sessionId: string }) => Promise<unknown>
    sessionGetDir: (payload: { sessionId: string }) => Promise<unknown>
    // Skills
    skillsList: () => Promise<unknown>
    skillsRemove: (args: { skillId: string }) => Promise<unknown>
    skillsImportDir: () => Promise<unknown>
    skillsInstallGithub: (args: { url: string }) => Promise<unknown>
    // Memory
    memoryList: () => Promise<unknown>
    memoryRemove: (args: { target: 'user' | 'memory' | 'failure'; content: string }) => Promise<unknown>
    memoryReplace: (args: {
      target: 'user' | 'memory' | 'failure'
      content: string
      newText: string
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
    artifactExport: (params: { id: string; binary?: boolean; ext?: 'pdf' | 'pptx' }) => Promise<unknown>
    artifactGetImage: (params: { id: string }) => Promise<unknown>
    artifactGetPdf: (params: { id: string }) => Promise<unknown>
    onArtifactChanged: (cb: (payload: unknown) => void) => (() => void)
    // Actions
    actionsList: () => Promise<unknown>
    actionsGet: (params: { actionId: string }) => Promise<unknown>
    actionsRemove: (params: { actionId: string }) => Promise<unknown>
  }
}
