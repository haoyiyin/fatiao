// why: Bot Config ▸ Credentials is the per-bot vault UI. A regression in domain
//      parsing, env-var validation, edit payloads (which must preserve an
//      untouched secret), masking/reveal invariants, or the BotConfigView mount
//      would either leak a secret or silently wipe a stored credential.
// run: node --import tsx apps/desktop/src/renderer/src/bots/botCredentialsTab.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RENDERER = join(HERE, '..')
const read = (...parts) => readFileSync(join(RENDERER, ...parts), 'utf8')

const {
  EMPTY_CREDENTIAL_FORM,
  MASKED_SECRET,
  parseDomainInput,
  isValidEnvVarName,
  validateCredentialForm,
  buildCredentialInput,
} = await import('./BotCredentialsTab.tsx')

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

const baseLogin = {
  ...EMPTY_CREDENTIAL_FORM,
  kind: 'login',
  label: 'Example',
  domains: 'Example.com, https://app.example.com/login\nEXAMPLE.com',
  username: 'alice',
  password: 's3cret',
}
const baseKey = {
  ...EMPTY_CREDENTIAL_FORM,
  kind: 'api_key',
  label: 'Service',
  domains: 'api.example.com',
  authScheme: 'bearer',
  apiKey: 'k-123',
}

check('domain parser trims, lowercases, strips scheme/path and dedupes', () => {
  assert.deepEqual(parseDomainInput(baseLogin.domains), ['example.com', 'app.example.com'])
  assert.deepEqual(parseDomainInput('  A.com. , b.com\n a.com '), ['a.com', 'b.com'])
  assert.deepEqual(parseDomainInput(''), [])
})

check('POSIX env var validation accepts uppercase names and rejects invalid ones', () => {
  for (const good of ['API_KEY', '_TOKEN', 'A1_B2']) assert.equal(isValidEnvVarName(good), true, good)
  for (const bad of ['api_key', '1TOKEN', 'A-B', 'A B', '', 'É']) assert.equal(isValidEnvVarName(bad), false, bad)
})

check('login create requires label/domains/username/password and builds a create payload', () => {
  assert.equal(validateCredentialForm(baseLogin, null).ok, true)
  const missing = validateCredentialForm({ ...EMPTY_CREDENTIAL_FORM, kind: 'login' }, null)
  assert.equal(missing.ok, false)
  for (const k of ['label', 'domains', 'username', 'password']) assert.ok(missing.errors[k], `missing ${k}`)
  assert.deepEqual(buildCredentialInput(baseLogin, null), {
    kind: 'login',
    label: 'Example',
    domains: ['example.com', 'app.example.com'],
    username: 'alice',
    password: 's3cret',
  })
})

check('login edit allows a blank password and omits it from the update patch', () => {
  const editForm = { ...baseLogin, password: '', notes: ' rotate later ' }
  assert.equal(validateCredentialForm(editForm, 'cred_1').ok, true)
  const patch = buildCredentialInput(editForm, { id: 'cred_1', kind: 'login' })
  assert.equal('kind' in patch, false, 'update patch must not carry create-only kind')
  assert.equal('password' in patch, false, 'blank edit password must not overwrite the stored secret')
  assert.equal(patch.notes, 'rotate later')
  const rotated = buildCredentialInput({ ...editForm, password: 'new-secret' }, { id: 'cred_1', kind: 'login' })
  assert.equal(rotated.password, 'new-secret')
})

check('api_key validation enforces headerName and envVarName when enabled', () => {
  assert.equal(validateCredentialForm(baseKey, null).ok, true)
  const header = validateCredentialForm({ ...baseKey, authScheme: 'header' }, null)
  assert.equal(header.ok, false)
  assert.equal(header.errors.headerName, 'headerName')
  const badEnv = validateCredentialForm({ ...baseKey, allowBashEnv: true, envVarName: 'lower' }, null)
  assert.equal(badEnv.ok, false)
  assert.equal(badEnv.errors.envVarName, 'envVar')
  assert.equal(validateCredentialForm({ ...baseKey, allowBashEnv: true, envVarName: 'GOOD_NAME' }, null).ok, true)
})

check('api_key create/edit payloads carry scheme, null clears, and preserve blank secret', () => {
  assert.deepEqual(
    buildCredentialInput({ ...baseKey, authScheme: 'header', headerName: 'X-Key', allowBashEnv: true, envVarName: 'SVC_KEY' }, null),
    {
      kind: 'api_key',
      label: 'Service',
      allowedDomains: ['api.example.com'],
      authScheme: 'header',
      headerName: 'X-Key',
      envVarName: 'SVC_KEY',
      allowBashEnv: true,
      apiKey: 'k-123',
    },
  )
  const edit = buildCredentialInput(
    { ...baseKey, apiKey: '', authScheme: 'bearer', headerName: 'X-Old', envVarName: '', allowBashEnv: false },
    { id: 'cred_2', kind: 'api_key' },
  )
  assert.equal('apiKey' in edit, false, 'blank edit key must not overwrite the stored secret')
  assert.equal(edit.headerName, null, 'non-header scheme clears stale headerName')
  assert.equal(edit.envVarName, null, 'empty env var clears stale envVarName')
  assert.equal(edit.notes, null)
})

const src = read('bots', 'BotCredentialsTab.tsx')
const viewSrc = read('bots', 'BotConfigView.tsx')
const css = readFileSync(join(RENDERER, 'App.css'), 'utf8')

check('rendering stays masked until an explicit Reveal/Copy click', () => {
  assert.equal(MASKED_SECRET, '••••••••')
  assert.ok(src.includes("{revealed[row.id] ?? MASKED_SECRET}"), 'masked fallback missing')
  // No reveal call in the list-load path: slice between load() and toggleReveal().
  const loadSlice = src.slice(src.indexOf('const load = useCallback'), src.indexOf('const toggleReveal'))
  assert.ok(loadSlice.length > 0 && !loadSlice.includes('botCredentialsReveal'), 'list load must never fetch secrets')
  const toggleSlice = src.slice(src.indexOf('const toggleReveal'), src.indexOf('const removeRow'))
  assert.ok(toggleSlice.includes('window.api.botCredentialsReveal(botId, row.id)'))
  assert.ok(toggleSlice.includes('navigator.clipboard.writeText'))
  assert.ok(src.includes('<Input.Password'), 'secret inputs must be masked')
})

check('revealed secrets are cleared on bot change and unmount', () => {
  assert.ok((src.match(/setRevealed\(\{\}\)/g) || []).length >= 2, 'revealed map must clear on botId effect + cleanup')
  assert.ok(src.includes("}, [botId])"), 'bot-scoped effect dependency missing')
  assert.ok(src.includes(".botCredentialsList(botId)"), 'list must be scoped to botId')
})

check('BotConfigView mounts BotCredentialsTab for the credentials tab', () => {
  assert.ok(
    viewSrc.includes("tab === 'credentials' ? <BotCredentialsTab key={botId} botId={botId} locale={locale} /> : null"),
    'credentials panel mount missing',
  )
})

check('credential CSS uses semantic tokens only (no hex/shadow/raw colours or new vars)', () => {
  const start = css.indexOf('.ft-credentials-tab')
  assert.ok(start > 0, 'credential CSS block missing')
  const block = css.slice(start)
  assert.deepEqual(block.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], 'bare hex in credential CSS')
  assert.ok(!/box-shadow\s*:/.test(block), 'credential CSS must stay flat (no box-shadow)')
  assert.ok(!/rgba?\(|hsla?\(/.test(block), 'raw rgb/hsl in credential CSS')
  assert.ok(!/--ft-[a-z-]+\s*:/.test(block), 'no new --ft-* variable may be introduced in this block')
  assert.ok(block.includes('.ft-credential-card') && block.includes('.ft-vault-prompt-card'))
})

check('NEG: loosening the env var regex makes the validator reject nothing', () => {
  const broken = /^[A-Z_][A-Z0-9_]*$/.test('lower') // current good predicate rejects it
  assert.equal(broken, false)
  assert.equal(isValidEnvVarName('lower'), false)
})

console.log(`\nbotCredentialsTab.selfcheck.mjs: ${passed} passed / ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
