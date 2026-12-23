/**
 * Electron host UI for in-chat credential add/update HITL prompts (#120).
 *
 * Mirrors askUserUi.ts / approvalUi.ts lifecycle (run contexts + pending
 * registry + request-scoped emitters) without any Electron runtime import, so
 * plain-node selfchecks can import it. Secrets typed by the user stay on the
 * host: they are written straight into the bot's encrypted vault and NEVER
 * enter AgentEvent payloads, the model context, or transcripts.
 */
import { randomUUID } from 'crypto'
import type { BrowserWindow } from 'electron'
import type { AgentEvent, VaultPromptRequestView, VaultPromptResolvedView } from '../../agent/types'
import { isRunAttended } from '../../agent/toolApproval'
import { redactSecrets } from './redact'
import { createBotCredential, updateBotCredential } from './store'
import type {
  BotCredentialCreateInput,
  BotCredentialMetadata,
  BotCredentialUpdateInput,
} from './types'

export const UNATTENDED_VAULT_PROMPT =
  'unattended run (no human attached): nobody can enter or approve credentials. Do not retry; stop and report that the user must add the credential.'

export interface VaultPromptRequestOpts {
  sessionId: string
  runId?: string
  botId: string
  dataRoot: string
  mode?: 'create' | 'update'
  kind: 'login' | 'api_key'
  credentialId?: string
  existingLabel?: string
  label?: string
  domains?: string[]
  allowedDomains?: string[]
  username?: string
  authScheme?: 'bearer' | 'header' | 'basic'
  headerName?: string
  envVarName?: string
  allowBashEnv?: boolean
  notes?: string
  reason?: string
}

export type VaultPromptResult =
  | { ok: true; action: 'created' | 'updated'; credential: BotCredentialMetadata }
  | { ok: false; cancelled?: true; error?: string; message?: string }

export type VaultPromptRespondParams =
  | {
      requestId: string
      action: 'save'
      input: BotCredentialCreateInput | BotCredentialUpdateInput
    }
  | { requestId: string; action: 'cancel' }

interface RunCtx {
  sessionId: string
  runId: string
  emit: (e: AgentEvent) => void
}

interface PendingVaultPrompt {
  requestId: string
  sessionId: string
  runId: string
  botId: string
  mode: 'create' | 'update'
  kind: 'login' | 'api_key'
  credentialId?: string
  dataRoot: string
  resolve: (result: VaultPromptResult) => void
  emit?: (e: AgentEvent) => void
}

const pending = new Map<string, PendingVaultPrompt>()
const contexts = new Map<string, RunCtx>() // key = sessionId
let getMainWindow: (() => BrowserWindow | null) | null = null

export function setVaultPromptWindowGetter(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

export function beginVaultPromptRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
): void {
  contexts.set(sessionId, { sessionId, runId, emit })
}

export function pendingVaultPromptCount(sessionId?: string): number {
  if (sessionId === undefined) return pending.size
  let n = 0
  for (const entry of pending.values()) {
    if (entry.sessionId === sessionId) n++
  }
  return n
}

export function __resetVaultPromptUiForTest(): void {
  for (const [id, entry] of [...pending]) {
    pending.delete(id)
    entry.resolve({ ok: false, cancelled: true })
  }
  pending.clear()
  contexts.clear()
  getMainWindow = null
}

function inputSecrets(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const o = input as Record<string, unknown>
  const secrets: string[] = []
  for (const key of ['password', 'apiKey']) {
    const value = o[key]
    if (typeof value === 'string' && value.length > 0) secrets.push(value)
  }
  return secrets
}

function emitResolved(entry: PendingVaultPrompt, view: VaultPromptResolvedView): void {
  try {
    entry.emit?.({
      sessionId: entry.sessionId,
      runId: entry.runId,
      kind: 'vault_prompt_resolved',
      ts: Date.now(),
      requestId: entry.requestId,
      vaultPromptResolved: view,
    })
  } catch {
    /* emitter must never break resolution */
  }
}

export function endVaultPromptRunContext(sessionId: string): void {
  for (const [id, entry] of [...pending]) {
    if (entry.sessionId !== sessionId) continue
    pending.delete(id)
    emitResolved(entry, { requestId: id, outcome: 'cancelled' })
    entry.resolve({ ok: false, cancelled: true })
  }
  contexts.delete(sessionId)
}

/**
 * Raise a blocking in-chat credential prompt. Fails closed immediately on
 * unattended runs (no human to type a secret) and when no UI channel exists.
 */
export function requestVaultCredentialPrompt(opts: VaultPromptRequestOpts): Promise<VaultPromptResult> {
  const ctx = contexts.get(opts.sessionId)
  const runId = ctx?.runId ?? opts.runId ?? ''
  if (!runId || !isRunAttended(runId)) {
    return Promise.resolve({ ok: false, error: UNATTENDED_VAULT_PROMPT })
  }
  const window = getMainWindow?.() ?? null
  const emit: ((e: AgentEvent) => void) | undefined =
    ctx?.emit ??
    (window
      ? (e) => {
          try {
            getMainWindow?.()?.webContents.send('agent:log', e)
          } catch {
            /* window may have closed */
          }
        }
      : undefined)
  if (!emit) {
    return Promise.resolve({ ok: false, error: 'no vault prompt UI channel available' })
  }

  const requestId = randomUUID()
  const mode: 'create' | 'update' = opts.mode ?? (opts.credentialId ? 'update' : 'create')
  const view: VaultPromptRequestView = {
    requestId,
    botId: opts.botId,
    mode,
    kind: opts.kind,
    ...(opts.credentialId !== undefined ? { credentialId: opts.credentialId } : {}),
    ...(opts.existingLabel !== undefined ? { existingLabel: opts.existingLabel } : {}),
    ...(opts.label !== undefined ? { label: opts.label } : {}),
    ...(opts.domains !== undefined ? { domains: [...opts.domains] } : {}),
    ...(opts.allowedDomains !== undefined ? { allowedDomains: [...opts.allowedDomains] } : {}),
    ...(opts.username !== undefined ? { username: opts.username } : {}),
    ...(opts.authScheme !== undefined ? { authScheme: opts.authScheme } : {}),
    ...(opts.headerName !== undefined ? { headerName: opts.headerName } : {}),
    ...(opts.envVarName !== undefined ? { envVarName: opts.envVarName } : {}),
    ...(opts.allowBashEnv !== undefined ? { allowBashEnv: opts.allowBashEnv } : {}),
    ...(opts.notes !== undefined ? { notes: opts.notes } : {}),
    ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
  }

  let resolveFn: (result: VaultPromptResult) => void = () => {}
  const promise = new Promise<VaultPromptResult>((resolve) => {
    resolveFn = resolve
  })
  const entry: PendingVaultPrompt = {
    requestId,
    sessionId: opts.sessionId,
    runId,
    botId: opts.botId,
    mode,
    kind: opts.kind,
    ...(opts.credentialId !== undefined ? { credentialId: opts.credentialId } : {}),
    dataRoot: opts.dataRoot,
    resolve: resolveFn,
    emit,
  }
  pending.set(requestId, entry)
  try {
    emit({
      sessionId: opts.sessionId,
      runId,
      kind: 'vault_prompt',
      ts: Date.now(),
      requestId,
      vaultPrompt: view,
    })
  } catch {
    pending.delete(requestId)
    entry.resolve({ ok: false, error: 'vault prompt UI delivery failed' })
    return Promise.resolve({ ok: false, error: 'vault prompt UI delivery failed' })
  }
  return promise
}

export function respondToVaultPrompt(
  params: VaultPromptRespondParams,
): { ok: boolean; message?: string; sessionId?: string } {
  const entry = pending.get(params.requestId)
  if (!entry) return { ok: false, message: 'unknown or expired vault prompt' }

  if (params.action === 'cancel') {
    pending.delete(entry.requestId)
    emitResolved(entry, { requestId: entry.requestId, outcome: 'cancelled' })
    entry.resolve({ ok: false, cancelled: true })
    return { ok: true, sessionId: entry.sessionId }
  }

  const input = params.input
  const secrets = inputSecrets(input)
  try {
    let meta: BotCredentialMetadata
    let action: 'created' | 'updated'
    if (entry.mode === 'update') {
      if (!entry.credentialId) {
        return {
          ok: false,
          message: 'Credential update requires an existing credential id',
          sessionId: entry.sessionId,
        }
      }
      meta = updateBotCredential(
        entry.dataRoot,
        entry.botId,
        entry.credentialId,
        input as BotCredentialUpdateInput,
      )
      action = 'updated'
    } else {
      meta = createBotCredential(
        entry.dataRoot,
        entry.botId,
        input as BotCredentialCreateInput,
      )
      action = 'created'
    }
    pending.delete(entry.requestId)
    emitResolved(entry, {
      requestId: entry.requestId,
      outcome: 'saved',
      action,
      credentialId: meta.id,
      label: meta.label,
      kind: meta.kind,
    })
    entry.resolve({ ok: true, action, credential: meta })
    return { ok: true, sessionId: entry.sessionId }
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    const message = redactSecrets(raw, secrets)
    // Keep the prompt OPEN so the user can correct the input and retry.
    return { ok: false, message, sessionId: entry.sessionId }
  }
}
