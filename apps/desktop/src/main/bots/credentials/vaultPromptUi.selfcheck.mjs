#!/usr/bin/env node
/**
 * vaultPromptUi selfcheck — in-chat HITL credential add/update (#120).
 *
 * Why: the agent may ask the user to create/update a vault credential, but the
 * secret typed in the card must stay on the host: events/results carry ZERO
 * secret bytes, save writes encrypted straight to <dataRoot>/bots/<botId>/,
 * validation failures keep the card open, cross-bot/unknown updates fail closed,
 * cancel + run teardown resolve cleanly, and unattended runs fail closed.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/main/bots/credentials/vaultPromptUi.selfcheck.mjs
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const root = mkdtempSync(join(tmpdir(), 'fatiao-vault-prompt-'))
process.env.FATIAO_DATA_ROOT = root

const { setSecretBackendForTest } = await import('../../agent/credentials/secretBox.ts')
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => Buffer.from(`XOR:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
  decrypt: (sealed) => {
    const text = sealed.toString('utf8')
    if (!text.startsWith('XOR:')) throw new Error('bad ciphertext')
    return Buffer.from(text.slice(4), 'base64').toString('utf8')
  },
})

const store = await import('./store.ts')
const ui = await import('./vaultPromptUi.ts')
const approval = await import('../../agent/toolApproval.ts')

let total = 0
let failed = 0
function check(name, cond, detail) {
  total++
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

function setupRun(sessionId, runId, attended = true) {
  approval.rememberRunContext(sessionId, runId, { attended })
  const events = []
  ui.beginVaultPromptRunContext(sessionId, runId, (e) => events.push(e))
  return events
}

try {
  // ── 1. create flow ───────────────────────────────────────────────────────
  {
    ui.__resetVaultPromptUiForTest()
    approval.__resetApprovalState()
    const events = setupRun('main_bot-a', 'r-create')
    const secret = 'create-secret-ABC-987654'
    const promise = ui.requestVaultCredentialPrompt({
      sessionId: 'main_bot-a',
      botId: 'bot-a',
      dataRoot: root,
      kind: 'api_key',
      label: 'GitHub API',
      allowedDomains: ['api.github.com'],
      authScheme: 'bearer',
      envVarName: 'GITHUB_TOKEN',
      allowBashEnv: true,
      reason: 'create a token',
    })
    await tick()
    const reqEvent = events.find((e) => e.kind === 'vault_prompt')
    check('1.1 emits vault_prompt with requestId', !!reqEvent?.requestId && !!reqEvent?.vaultPrompt)
    check('1.2 request view has zero secret fields',
      !('apiKey' in reqEvent.vaultPrompt) && !('password' in reqEvent.vaultPrompt) &&
      reqEvent.vaultPrompt.botId === 'bot-a' && reqEvent.vaultPrompt.mode === 'create' &&
      reqEvent.vaultPrompt.label === 'GitHub API' && reqEvent.vaultPrompt.reason === 'create a token')
    check('1.3 pending count is 1 before respond', ui.pendingVaultPromptCount('main_bot-a') === 1)

    const resp = ui.respondToVaultPrompt({
      requestId: reqEvent.requestId,
      action: 'save',
      input: {
        kind: 'api_key',
        label: 'GitHub API',
        allowedDomains: ['api.github.com'],
        authScheme: 'bearer',
        envVarName: 'GITHUB_TOKEN',
        allowBashEnv: true,
        apiKey: secret,
      },
    })
    check('1.4 save responds ok', resp.ok === true && resp.sessionId === 'main_bot-a')
    const result = await promise
    check('1.5 tool promise resolves with metadata only',
      result.ok === true && result.action === 'created' &&
      result.credential.kind === 'api_key' && result.credential.label === 'GitHub API' &&
      !JSON.stringify(result).includes(secret))
    const resolved = events.find((e) => e.kind === 'vault_prompt_resolved')
    check('1.6 resolved event carries metadata only',
      resolved?.vaultPromptResolved?.outcome === 'saved' &&
      resolved.vaultPromptResolved.action === 'created' &&
      resolved.vaultPromptResolved.credentialId === result.credential.id &&
      !JSON.stringify(resolved).includes(secret))
    check('1.7 pending cleared', ui.pendingVaultPromptCount() === 0)

    const vaultFile = join(root, 'bots', 'bot-a', 'credentials.enc')
    const rawVault = readFileSync(vaultFile, 'utf8')
    check('1.8 persisted encrypted vault does not contain plaintext secret', !rawVault.includes(secret))
    const reveal = store.revealBotCredentialSecret(root, 'bot-a', result.credential.id)
    check('1.9 persisted secret decrypts to the typed value', reveal.ok === true && reveal.secret === secret)
  }

  // ── 2. update flow + cross-bot fail closed ───────────────────────────────
  {
    ui.__resetVaultPromptUiForTest()
    approval.__resetApprovalState()
    const existing = store.createBotCredential(root, 'bot-a', {
      kind: 'api_key',
      label: 'Old Label',
      allowedDomains: ['api.example.com'],
      authScheme: 'bearer',
      envVarName: 'OLD_ENV',
      allowBashEnv: false,
      apiKey: 'old-secret-111111',
    })
    const events = setupRun('main_bot-a', 'r-update')
    const newSecret = 'new-secret-222222'
    const promise = ui.requestVaultCredentialPrompt({
      sessionId: 'main_bot-a',
      botId: 'bot-a',
      dataRoot: root,
      mode: 'update',
      credentialId: existing.id,
      kind: 'api_key',
      existingLabel: existing.label,
      label: 'New Label',
      allowedDomains: existing.allowedDomains,
      authScheme: existing.authScheme,
      envVarName: 'NEW_ENV',
      allowBashEnv: true,
    })
    await tick()
    const reqEvent = events.find((e) => e.kind === 'vault_prompt')
    check('2.1 update prompt prefills existingLabel + credentialId',
      reqEvent.vaultPrompt.mode === 'update' &&
      reqEvent.vaultPrompt.credentialId === existing.id &&
      reqEvent.vaultPrompt.existingLabel === 'Old Label')
    const resp = ui.respondToVaultPrompt({
      requestId: reqEvent.requestId,
      action: 'save',
      input: { label: 'New Label', apiKey: newSecret, envVarName: 'NEW_ENV', allowBashEnv: true },
    })
    check('2.2 update save responds ok', resp.ok === true)
    const result = await promise
    check('2.3 update metadata in place (same id, new label/kind)',
      result.ok === true && result.action === 'updated' &&
      result.credential.id === existing.id && result.credential.label === 'New Label')
    const reveal = store.revealBotCredentialSecret(root, 'bot-a', existing.id)
    check('2.4 update rotated the secret', reveal.ok === true && reveal.secret === newSecret)
    check('2.5 update did not duplicate the vault entry',
      store.listBotCredentials(root, 'bot-a').filter((c) => c.label === 'New Label').length === 1)

    // cross-bot credentialId: the update must fail closed and keep prompt open
    const other = store.createBotCredential(root, 'bot-b', {
      kind: 'api_key',
      label: 'Other Bot Key',
      allowedDomains: ['api.example.com'],
      authScheme: 'bearer',
      apiKey: 'other-bot-secret-333333',
    })
    const events2 = setupRun('main_bot-b-wrong', 'r-cross')
    const p2 = ui.requestVaultCredentialPrompt({
      sessionId: 'main_bot-b-wrong',
      botId: 'bot-a',
      dataRoot: root,
      mode: 'update',
      credentialId: other.id,
      kind: 'api_key',
      existingLabel: 'Other Bot Key',
    })
    await tick()
    const req2 = events2.find((e) => e.kind === 'vault_prompt')
    const bad = ui.respondToVaultPrompt({
      requestId: req2.requestId,
      action: 'save',
      input: { label: 'Hijack' },
    })
    check('2.6 cross-bot update rejected fail-closed (prompt stays open)',
      bad.ok === false && ui.pendingVaultPromptCount('main_bot-b-wrong') === 1)
    const cancel = ui.respondToVaultPrompt({ requestId: req2.requestId, action: 'cancel' })
    const cancelled = await p2
    check('2.7 cancel after rejection resolves cancelled',
      cancel.ok === true && cancelled.ok === false && cancelled.cancelled === true)
    check('2.8 cross-bot credential untouched',
      store.listBotCredentials(root, 'bot-a').every((c) => c.id !== other.id) &&
      store.listBotCredentials(root, 'bot-b').some((c) => c.id === other.id && c.label === 'Other Bot Key'))
    check('2.9 unknown requestId rejected',
      ui.respondToVaultPrompt({ requestId: 'missing-id', action: 'cancel' }).message ===
      'unknown or expired vault prompt')
  }

  // ── 3. validation retry keeps prompt open ────────────────────────────────
  {
    ui.__resetVaultPromptUiForTest()
    approval.__resetApprovalState()
    const events = setupRun('main_bot-a', 'r-validation')
    const badSecret = 'BAD-SECRET-MUST-NOT-ECHO-999'
    let settled = false
    const promise = ui.requestVaultCredentialPrompt({
      sessionId: 'main_bot-a',
      botId: 'bot-a',
      dataRoot: root,
      kind: 'api_key',
      label: 'Retry Key',
    }).then((r) => {
      settled = true
      return r
    })
    await tick()
    const reqEvent = events.find((e) => e.kind === 'vault_prompt')
    const bad = ui.respondToVaultPrompt({
      requestId: reqEvent.requestId,
      action: 'save',
      input: {
        kind: 'api_key',
        label: 'Retry Key',
        allowedDomains: ['not a valid domain!'],
        authScheme: 'bearer',
        apiKey: badSecret,
      },
    })
    check('3.1 invalid save returns ok:false', bad.ok === false && typeof bad.message === 'string')
    check('3.2 error message is redacted (no secret echoed)', !bad.message.includes(badSecret))
    check('3.3 prompt stays open and unresolved after invalid save',
      ui.pendingVaultPromptCount('main_bot-a') === 1 && settled === false)
    const goodSecret = 'retry-valid-secret-444444'
    const good = ui.respondToVaultPrompt({
      requestId: reqEvent.requestId,
      action: 'save',
      input: {
        kind: 'api_key',
        label: 'Retry Key',
        allowedDomains: ['retry.example.com'],
        authScheme: 'bearer',
        apiKey: goodSecret,
      },
    })
    const result = await promise
    check('3.4 retry with valid input succeeds', good.ok === true && result.ok === true && result.action === 'created')
    check('3.5 pending cleared after successful retry', ui.pendingVaultPromptCount() === 0)
  }

  // ── 4. cancel + session teardown ─────────────────────────────────────────
  {
    ui.__resetVaultPromptUiForTest()
    approval.__resetApprovalState()
    const events = setupRun('main_bot-a', 'r-cancel')
    const promise = ui.requestVaultCredentialPrompt({
      sessionId: 'main_bot-a',
      botId: 'bot-a',
      dataRoot: root,
      kind: 'login',
    })
    await tick()
    const reqEvent = events.find((e) => e.kind === 'vault_prompt')
    const resp = ui.respondToVaultPrompt({ requestId: reqEvent.requestId, action: 'cancel' })
    const result = await promise
    check('4.1 cancel resolves promise cancelled',
      resp.ok === true && result.ok === false && result.cancelled === true)
    const resolved = events.find((e) => e.kind === 'vault_prompt_resolved')
    check('4.2 cancel emits vault_prompt_resolved cancelled',
      resolved?.vaultPromptResolved?.outcome === 'cancelled' && ui.pendingVaultPromptCount() === 0)

    const events2 = setupRun('main_bot-a', 'r-teardown')
    const p2 = ui.requestVaultCredentialPrompt({
      sessionId: 'main_bot-a',
      botId: 'bot-a',
      dataRoot: root,
      kind: 'api_key',
    })
    await tick()
    check('4.3 pending before teardown', ui.pendingVaultPromptCount('main_bot-a') === 1)
    ui.endVaultPromptRunContext('main_bot-a')
    const r2 = await p2
    const resolved2 = events2.find((e) => e.kind === 'vault_prompt_resolved')
    check('4.4 endVaultPromptRunContext cancels pending cleanly',
      r2.ok === false && r2.cancelled === true &&
      resolved2?.vaultPromptResolved?.outcome === 'cancelled' &&
      ui.pendingVaultPromptCount('main_bot-a') === 0)
  }

  // ── 5. unattended / missing context fail closed ───────────────────────────
  {
    ui.__resetVaultPromptUiForTest()
    approval.__resetApprovalState()
    const events = setupRun('main_bot-a', 'r-unattended', false)
    const r = await ui.requestVaultCredentialPrompt({
      sessionId: 'main_bot-a',
      botId: 'bot-a',
      dataRoot: root,
      kind: 'api_key',
    })
    check('5.1 unattended run returns UNATTENDED_VAULT_PROMPT',
      r.ok === false && r.error === ui.UNATTENDED_VAULT_PROMPT)
    check('5.2 unattended creates no pending prompt or event',
      ui.pendingVaultPromptCount() === 0 && events.length === 0)

    const r2 = await ui.requestVaultCredentialPrompt({
      sessionId: 'no-such-session',
      botId: 'bot-a',
      dataRoot: root,
      kind: 'api_key',
    })
    check('5.3 missing run context fails unattended', r2.ok === false && r2.error === ui.UNATTENDED_VAULT_PROMPT)
  }
} finally {
  ui.__resetVaultPromptUiForTest()
  approval.__resetApprovalState()
  setSecretBackendForTest(null)
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* disposable temp fixture */
  }
}

console.log(`\nvaultPromptUi.selfcheck: ${total - failed} passed, ${failed} failed (${total} total)`)
process.exit(failed === 0 ? 0 : 1)
