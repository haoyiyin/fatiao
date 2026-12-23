// why: The in-chat vault prompt card is a security boundary: it must only show
//      prompts for the active session, never leak a typed secret into the next
//      request, send create vs update payloads without dropping an existing
//      secret when left blank, and mount in BOTH composers without adding a
//      document-level keydown listener.
// run: node --import tsx apps/desktop/src/renderer/src/chat/vaultPromptCard.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(HERE, ...parts), 'utf8')

const {
  parseDomainInput,
  applyVaultPromptLog,
  rehydrateVaultPromptQueue,
  mergeVaultPromptQueues,
  createVaultPromptForm,
  validateVaultPromptForm,
  buildVaultPromptPayload,
} = await import('./VaultPromptCard.tsx')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const loginReq = {
  requestId: 'req_1',
  botId: 'bot_a',
  mode: 'create',
  kind: 'login',
  label: 'Intranet',
  domains: ['intranet.example.com'],
  username: 'alice',
  reason: 'Sign in to the dashboard',
}

const updateKeyReq = {
  requestId: 'req_2',
  botId: 'bot_a',
  mode: 'update',
  kind: 'api_key',
  credentialId: 'cred_9',
  existingLabel: 'Billing API',
  label: 'Billing API',
  allowedDomains: ['api.billing.example.com'],
  authScheme: 'header',
  headerName: 'X-API-Key',
  allowBashEnv: true,
  envVarName: 'BILLING_API_KEY',
}

check('domain parser matches the shared normalization', () => {
  assert.deepEqual(parseDomainInput('Example.com, https://app.example.com/x\nEXAMPLE.com'), ['example.com', 'app.example.com'])
})

check('queue reducer is session-scoped and handles resolved/terminal events', () => {
  let q = []
  q = applyVaultPromptLog(q, { sessionId: 'other', kind: 'vault_prompt', vaultPrompt: { ...loginReq, requestId: 'x' } }, 'sess_1')
  assert.equal(q.length, 0, 'other-session prompt must be ignored')
  q = applyVaultPromptLog(q, { sessionId: 'sess_1', kind: 'vault_prompt', vaultPrompt: loginReq }, 'sess_1')
  q = applyVaultPromptLog(q, { sessionId: 'sess_1', kind: 'vault_prompt', vaultPrompt: loginReq }, 'sess_1')
  assert.equal(q.length, 1, 'duplicate requestId must not enqueue twice')
  const q2 = applyVaultPromptLog(q, { sessionId: 'sess_1', kind: 'vault_prompt', vaultPrompt: { ...loginReq, requestId: 'req_2' } }, 'sess_1')
  assert.equal(q2.length, 2)
  const afterResolved = applyVaultPromptLog(q2, { sessionId: 'sess_1', kind: 'vault_prompt_resolved', requestId: 'req_1', vaultPromptResolved: { requestId: 'req_1', outcome: 'saved' } }, 'sess_1')
  assert.deepEqual(afterResolved.map((p) => p.requestId), ['req_2'])
  for (const kind of ['done', 'cancelled', 'error']) {
    assert.deepEqual(applyVaultPromptLog(afterResolved, { sessionId: 'sess_1', kind }, 'sess_1'), [], `${kind} must clear pending`)
  }
  assert.deepEqual(applyVaultPromptLog([], { sessionId: 'sess_1', kind: 'vault_prompt', vaultPrompt: loginReq }, null), [])
})

check('form prefill copies non-secret fields and starts with an empty secret', () => {
  const form = createVaultPromptForm(loginReq)
  assert.equal(form.label, 'Intranet')
  assert.equal(form.domains, 'intranet.example.com')
  assert.equal(form.username, 'alice')
  assert.equal(form.secret, '')
  const keyForm = createVaultPromptForm(updateKeyReq)
  assert.equal(keyForm.authScheme, 'header')
  assert.equal(keyForm.headerName, 'X-API-Key')
  assert.equal(keyForm.allowBashEnv, true)
  assert.equal(keyForm.envVarName, 'BILLING_API_KEY')
  assert.equal(keyForm.secret, '')
})

check('create validation requires a secret; update validation allows blank secret', () => {
  const createForm = createVaultPromptForm(loginReq)
  assert.equal(validateVaultPromptForm(createForm).ok, false)
  assert.ok(validateVaultPromptForm(createForm).errors.includes('secret'))
  const updateForm = createVaultPromptForm(updateKeyReq)
  assert.equal(validateVaultPromptForm(updateForm).ok, true)
})

check('create payload includes kind + secret; update payload omits blank secret and clears null fields', () => {
  const createForm = { ...createVaultPromptForm(loginReq), secret: 'pw' }
  assert.deepEqual(buildVaultPromptPayload(loginReq, createForm), {
    kind: 'login',
    label: 'Intranet',
    domains: ['intranet.example.com'],
    username: 'alice',
    password: 'pw',
  })
  const updateForm = createVaultPromptForm(updateKeyReq)
  const patch = buildVaultPromptPayload(updateKeyReq, updateForm)
  assert.equal('kind' in patch, false, 'update payload must not carry kind')
  assert.equal('apiKey' in patch, false, 'blank update secret must preserve stored secret')
  assert.equal('password' in patch, false)
  assert.equal(patch.authScheme, 'header')
  assert.equal(patch.headerName, 'X-API-Key')
  assert.equal(patch.allowBashEnv, true)
  assert.equal(patch.envVarName, 'BILLING_API_KEY')
  const rotated = buildVaultPromptPayload(updateKeyReq, { ...updateForm, secret: 'k-new' })
  assert.equal(rotated.apiKey, 'k-new')
  const cleared = buildVaultPromptPayload(updateKeyReq, { ...updateForm, authScheme: 'bearer', envVarName: '' })
  assert.equal(cleared.headerName, null)
  assert.equal(cleared.envVarName, null)
})

const src = read('VaultPromptCard.tsx')
const composerSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')
const css = readFileSync(join(HERE, '..', 'App.css'), 'utf8')

check('card uses masked Input.Password and saves directly through vaultPromptRespond', () => {
  assert.ok(src.includes('<Input.Password'), 'secret input must be Input.Password')
  assert.ok(src.includes('window.api.vaultPromptRespond({'), 'missing direct vault IPC call')
  assert.ok(src.includes("action: 'save'") && src.includes("action: 'cancel'"))
  assert.ok(src.includes("window.api.onAgentLog("), 'must subscribe to agent log')
  assert.ok(src.includes('Encrypted locally') || src.includes('vault.prompt.notice'), 'security notice key missing')
  assert.ok(src.includes('LockOutlined') && src.includes('SafetyCertificateOutlined'))
})

check('active request change resets the whole form (zero secret draft leak)', () => {
  assert.ok(src.includes('setForm(createVaultPromptForm(req))') && src.includes('}, [requestId])'), 'form reset must key on requestId')
  assert.ok(src.includes('setForm(null)'), 'clearing active request must reset form')
  assert.ok(src.includes('secret: \'\''), 'createVaultPromptForm must start with an empty secret')
  assert.ok(src.includes('setForm(null)'), 'session change must clear the form')
})

check('card never adds a document-level keydown listener', () => {
  assert.ok(!/document\.addEventListener\(\s*['"]keydown/.test(src))
})

check('card is mounted immediately before the input dock in BOTH ChatComposer and NewTaskPage', () => {
  const tag = '<VaultPromptCard sessionId={store.activeSessionId} locale={locale} />'
  for (const [name, fileSrc] of [['ChatComposer', composerSrc], ['NewTaskPage', newTaskSrc]]) {
    assert.ok(fileSrc.includes("import VaultPromptCard from './VaultPromptCard'"), `${name}: import missing`)
    const at = fileSrc.indexOf('className="ft-input-dock-scroll"')
    assert.ok(at > 0, `${name}: input dock missing`)
    const cardAt = fileSrc.indexOf(tag)
    assert.ok(cardAt > 0, `${name}: card not mounted`)
    assert.ok(cardAt < at, `${name}: card must be mounted before .ft-input-dock-scroll`)
    const between = fileSrc.slice(cardAt + tag.length, at)
    assert.match(between, /^\s*<div\s*$/, `${name}: card must be immediately before .ft-input-dock-scroll`)
    assert.ok(!fileSrc.slice(at).includes(tag), `${name}: card must NOT be inside .ft-input-dock-scroll (102px clipping regression)`)
  }
})

check('vault prompt CSS stays on semantic --ft tokens with no hex or shadows', () => {
  const block = css.slice(css.indexOf('.ft-vault-prompt-card'))
  assert.ok(block.length > 100, 'vault prompt CSS missing')
  assert.deepEqual(block.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], 'bare hex in vault prompt CSS')
  assert.ok(!/box-shadow\s*:/.test(block))
  assert.ok(!/rgba?\(|hsla?\(/.test(block))
  assert.ok(!/--ft-[a-z-]+\s*:/.test(block))
  const rule = css.match(/\.ft-vault-prompt-card\s*\{([^}]*)\}/)
  assert.ok(rule, 'vault prompt rule missing')
  assert.match(rule[1], /(?:^|;|\s)max-height\s*:/, 'vault prompt CSS must bound max-height')
  assert.match(rule[1], /(?:^|;|\s)overflow\s*:\s*hidden\b/, 'vault prompt CSS must hide overflow so head/actions stay pinned')
  const fieldsRule = css.match(/\.ft-vault-prompt-fields\s*\{([^}]*)\}/)
  assert.ok(fieldsRule, 'vault prompt fields rule missing')
  assert.match(fieldsRule[1], /(?:^|;|\s)overflow-y\s*:\s*auto\b/, 'fields must scroll vertically when bounded')
  assert.match(fieldsRule[1], /(?:^|;|\s)min-height\s*:\s*0\b/, 'fields must shrink inside the flex card')
  const actionsRule = css.match(/\.ft-vault-prompt-actions\s*\{([^}]*)\}/)
  assert.ok(actionsRule, 'vault prompt actions rule missing')
  assert.match(actionsRule[1], /(?:^|;|\s)flex-shrink\s*:\s*0\b/, 'actions must stay pinned and not shrink')
})

check('rehydrate restores an unresolved vault_prompt from replayed events', () => {
  const events = [
    { sessionId: 'sess_1', kind: 'vault_prompt', vaultPrompt: loginReq },
    { sessionId: 'other', kind: 'vault_prompt', vaultPrompt: { ...loginReq, requestId: 'other_1' } },
  ]
  const replayed = rehydrateVaultPromptQueue(events, 'sess_1')
  assert.deepEqual(replayed.map((p) => p.requestId), ['req_1'])
  assert.equal(replayed[0].sessionId, 'sess_1')
})

check('rehydrate drops resolved and terminal-replayed prompts', () => {
  const base = [
    { sessionId: 'sess_1', kind: 'vault_prompt', vaultPrompt: loginReq },
    { sessionId: 'sess_1', kind: 'vault_prompt', vaultPrompt: { ...loginReq, requestId: 'req_2' } },
  ]
  const resolved = rehydrateVaultPromptQueue(
    [
      ...base,
      { sessionId: 'sess_1', kind: 'vault_prompt_resolved', requestId: 'req_1', vaultPromptResolved: { requestId: 'req_1' } },
    ],
    'sess_1',
  )
  assert.deepEqual(resolved.map((p) => p.requestId), ['req_2'])
  for (const kind of ['done', 'cancelled', 'error']) {
    const after = rehydrateVaultPromptQueue([...base, { sessionId: 'sess_1', kind }], 'sess_1')
    assert.deepEqual(after, [], `${kind} replay must clear pending prompts`)
  }
})

check('merge deduplicates live + replayed and omits live-resolved requestIds', () => {
  const replayed = [
    { sessionId: 'sess_1', requestId: 'req_1', request: loginReq },
    { sessionId: 'sess_1', requestId: 'req_2', request: { ...loginReq, requestId: 'req_2' } },
  ]
  const live = [
    { sessionId: 'sess_1', requestId: 'req_2', request: { ...loginReq, requestId: 'req_2' } },
    { sessionId: 'sess_1', requestId: 'req_3', request: { ...loginReq, requestId: 'req_3' } },
  ]
  const merged = mergeVaultPromptQueues(replayed, live, new Set(['req_1']))
  assert.deepEqual(merged.map((p) => p.requestId), ['req_2', 'req_3'])
})

check('card calls agentSubscribe on session mount/change', () => {
  assert.ok(/window\.api\.agentSubscribe\?\.\(\{\s*sessionId\s*\}\)/.test(src), 'must rehydrate via agentSubscribe')
  assert.ok(src.includes('rehydrateVaultPromptQueue(res.value.events, sessionId)'), 'must replay events through helper')
  assert.ok(src.includes('mergeVaultPromptQueues(replayed, prev, liveResolvedIds)'), 'must merge with live queue')
})

check('NEG: dropping the session filter leaks another session prompt', () => {
  // demonstrates the filter really exists in the live helper
  const leaked = applyVaultPromptLog([], { sessionId: 'sess_2', kind: 'vault_prompt', vaultPrompt: loginReq }, 'sess_1')
  assert.equal(leaked.length, 0)
})

console.log(`\nvaultPromptCard.selfcheck.mjs: ${passed} passed / ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
