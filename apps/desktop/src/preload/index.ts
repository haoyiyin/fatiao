import { contextBridge, ipcRenderer } from 'electron'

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
  agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[]; modelOverride?: { providerId: string; modelId: string }; permissionMode?: 'default' | 'full' }): Promise<unknown> =>
    ipcRenderer.invoke('agent:run', params),
  agentCancel: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:cancel', params),
  agentSubscribe: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:subscribe', params),
  agentAnswer: (params: { requestId: string; value?: string | boolean | null }): Promise<unknown> =>
    ipcRenderer.invoke('agent:answer', params),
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

  // ── Settings ──
  settingsGet: (): Promise<unknown> => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch: { agentSandbox?: boolean; agentMemory?: boolean; sandboxNetwork?: 'locked' | 'open'; sandboxHardening?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('settings:set', patch),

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

  // ── Workflow ──
  workflowList: (): Promise<unknown> => ipcRenderer.invoke('workflow:list'),
  workflowGet: (params: { workflowId?: string; sessionId?: string }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:get', params),
  workflowApply: (params: {
    sessionId?: string
    workflowId?: string
    mode: 'replace' | 'patch'
    workflow?: unknown
    ops?: unknown[]
  }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:apply', params),
  workflowRun: (params: {
    workflowId?: string
    sessionId?: string
    mode?: 'sandbox' | 'real'
  }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:run', params),
  workflowCancel: (params: {
    workflowId?: string
    sessionId?: string
    runId?: string
  }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:cancel', params),
  workflowSubscribe: (params: {
    workflowId?: string
    sessionId?: string
  }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:subscribe', params),
  workflowDelete: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:delete', params),
  workflowApproveCodeNodes: (params: {
    workflowId?: string
    sessionId?: string
  }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:approveCodeNodes', params),
  workflowExportTemplate: (params: { workflowId: string }): Promise<unknown> =>
    ipcRenderer.invoke('workflow:exportTemplate', params),
  workflowImportTemplate: (): Promise<unknown> =>
    ipcRenderer.invoke('workflow:importTemplate'),
  onWorkflowChanged: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('workflow:changed', handler)
    return () => { ipcRenderer.removeListener('workflow:changed', handler) }
  },
  onWorkflowLog: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('workflow:log', handler)
    return () => { ipcRenderer.removeListener('workflow:log', handler) }
  },

  // ── Automations ──
  automationsList: (): Promise<unknown> => ipcRenderer.invoke('automations:list'),
  automationsUpsert: (params: {
    id?: string
    name?: string
    workflowId?: string
    enabled?: boolean
    schedule?: {
      kind: 'interval'
      intervalMs: number
    } | {
      kind: 'daily'
      dailyAt: string
      timeZone?: string
    } | {
      kind: 'once'
      at: string
      timeZone?: string
    } | {
      kind: 'weekly'
      days: number[]
      at: string
      timeZone?: string
    }
    maxRuns?: number | null
    notes?: string
  }): Promise<unknown> =>
    ipcRenderer.invoke('automations:upsert', params),
  automationsRemove: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('automations:remove', params),
  automationsSetEnabled: (params: { id: string; enabled: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('automations:setEnabled', params),

  // ── Hooks ──
  hooksList: (): Promise<unknown> => ipcRenderer.invoke('hooks:list'),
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
    }
  }): Promise<unknown> =>
    ipcRenderer.invoke('hooks:upsert', params),
  hooksRemove: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('hooks:remove', params),
  hooksToggle: (params: { id: string; enabled: boolean }): Promise<unknown> =>
    ipcRenderer.invoke('hooks:toggle', params),
  hooksSetImapConfig: (params: {
    host: string
    port: number
    user: string
    password: string
  }): Promise<unknown> =>
    ipcRenderer.invoke('hooks:setImapConfig', params),
  hooksGetImapConfig: (): Promise<unknown> =>
    ipcRenderer.invoke('hooks:getImapConfig'),

  // ── Session ──
  sessionEnsureDir: (payload: { sessionId: string; firstMessage: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:ensureDir', payload),
  sessionDeleteDir: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:deleteDir', payload),
  sessionGetDir: (payload: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('session:getDir', payload),

  // ── Skills ──
  skillsList: (): Promise<unknown> => ipcRenderer.invoke('skills:list'),
  skillsRemove: (args: { skillId: string }): Promise<unknown> =>
    ipcRenderer.invoke('skills:remove', args),
  skillsImportDir: (): Promise<unknown> =>
    ipcRenderer.invoke('skills:importDir'),
  skillsInstallGithub: (args: { url: string }): Promise<unknown> =>
    ipcRenderer.invoke('skills:installGithub', args),

  // ── Memory (hermes markdown) ──
  memoryList: (): Promise<unknown> => ipcRenderer.invoke('memory:list'),
  memoryRemove: (args: { target: 'user' | 'memory' | 'failure'; content: string }): Promise<unknown> =>
    ipcRenderer.invoke('memory:remove', args),
  memoryReplace: (args: {
    target: 'user' | 'memory' | 'failure'
    content: string
    newText: string
  }): Promise<unknown> => ipcRenderer.invoke('memory:replace', args),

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
  artifactExport: (params: { id: string; binary?: boolean; ext?: 'pdf' | 'pptx' }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:export', params),
  artifactGetImage: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:getImage', params),
  artifactGetPdf: (params: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('artifact:getPdf', params),
  onArtifactChanged: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('artifact:changed', handler)
    return () => { ipcRenderer.removeListener('artifact:changed', handler) }
  },

  // ── Actions ──
  actionsList: (): Promise<unknown> => ipcRenderer.invoke('actions:list'),
  actionsGet: (params: { actionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('actions:get', params),
  actionsRemove: (params: { actionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('actions:remove', params),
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
