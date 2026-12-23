#!/usr/bin/env node
// browserFillCredential.selfcheck — browser.fillCredential (#120).
//
// Run (repo root):
//   node --import tsx apps/desktop/src/main/tools/browserFillCredential.selfcheck.mjs
//
// Why: login credential fill must resolve the active bot host-side, fail closed
// on missing/undecryptable/wrong-kind credentials and domain mismatch/phishing,
// fill through CDP, and NEVER leak password bytes in the return value or errors.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const root = mkdtempSync(join(tmpdir(), 'fatiao-browser-fill-'))
process.env.FATIAO_DATA_ROOT = root

const { setSecretBackendForTest } = await import('../agent/credentials/secretBox.ts')
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => Buffer.from(`SEALED:${plain}`, 'utf8'),
  decrypt: (sealed) => {
    const text = sealed.toString('utf8')
    if (!text.startsWith('SEALED:')) throw new Error('bad ciphertext')
    return text.slice('SEALED:'.length)
  },
})

const { createBotCredential } = await import('../bots/credentials/store.ts')
const tools = await import('./browserTools.ts')
const {
  BROWSER_TOOLS,
  BROWSER_TOOL_NAMES,
  executeBrowserFillCredential,
  buildFillCredentialScript,
} = tools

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

const SECRET = 'S3cr3t!pass/xyz+1'
const SECRET_WRONG = 'wrong-kind-secret'

try {
  const login = createBotCredential(root, 'bot-a', {
    kind: 'login',
    label: 'Example Login',
    domains: ['login.example.com', '*.example.com', 'localhost'],
    username: 'alice@example.com',
    password: SECRET,
  })
  const apiKey = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'API Key',
    allowedDomains: ['api.example.com'],
    authScheme: 'bearer',
    apiKey: SECRET_WRONG,
  })
  const botB = createBotCredential(root, 'bot-b', {
    kind: 'login',
    label: 'Bot B Login',
    domains: ['login.example.com'],
    username: 'bob@example.com',
    password: 'bot-b-secret',
  })

  const baseDeps = (overrides = {}) => {
    const calls = { eval: [], send: [], withDebugger: 0, ensure: 0 }
    const deps = {
      dataRoot: root,
      botId: 'bot-a',
      ensureBrowser: () => {
        calls.ensure++
        return { tabId: 't1', created: false }
      },
      getState: () => ({ url: 'https://login.example.com/signin' }),
      withDebugger: async (fn) => {
        calls.withDebugger++
        return await fn()
      },
      cdpEval: async (expression) => {
        calls.eval.push(expression)
        return { filledUsername: true, filledPassword: true, submitted: expression.includes('SUBMIT = true') }
      },
      cdpSend: async (method, params) => {
        calls.send.push({ method, params })
        return {}
      },
      ...overrides,
    }
    return { deps, calls }
  }

  // schema + registration
  const def = BROWSER_TOOLS.find((t) => t.name === 'browser.fillCredential')
  check('1.1 browser.fillCredential is registered', !!def)
  check('1.2 BROWSER_TOOL_NAMES includes browser.fillCredential', BROWSER_TOOL_NAMES.includes('browser.fillCredential'))
  check('1.3 schema accepts credentialId + selectors + submit', def.schema.safeParse({
    credentialId: login.id,
    usernameSelector: '#u',
    usernameRef: 'abc',
    passwordRef: 'def',
    passwordSelector: '#p',
    submit: true,
  }).success === true)
  check('1.4 schema rejects empty credentialId', def.schema.safeParse({ credentialId: '' }).success === false)
  check('1.5 schema rejects caller-supplied botId (strict)', def.schema.safeParse({ credentialId: login.id, botId: 'bot-a' }).success === false)

  // happy path, no submit
  {
    const { deps, calls } = baseDeps()
    const res = await executeBrowserFillCredential({
      credentialId: login.id,
      usernameRef: 'u-ref',
      passwordSelector: 'input#p',
    }, deps)
    check('2.1 happy path returns ok with domain/flags', res.ok === true
      && res.value.credentialId === login.id
      && res.value.label === 'Example Login'
      && res.value.domain === 'login.example.com'
      && res.value.filledUsername === true
      && res.value.filledPassword === true
      && res.value.submitted === false, JSON.stringify(res))
    check('2.2 zero secret bytes in success result', !JSON.stringify(res).includes(SECRET))
    check('2.3 ensureBrowser + debugger lock used once', calls.ensure === 1 && calls.withDebugger === 1)
    check('2.4 CDP script uses native value setter + input/change events', calls.eval.length === 1
      && calls.eval[0].includes('HTMLInputElement.prototype')
      && calls.eval[0].includes("new Event('input'")
      && calls.eval[0].includes("new Event('change'"))
    check('2.5 usernameRef maps to data-fatiao-dom selector', calls.eval[0].includes('[data-fatiao-dom=\\"u-ref\\"]'), calls.eval[0].slice(0, 300))
    check('2.6 passwordSelector honored', calls.eval[0].includes('"input#p"'))
    check('2.7 no key dispatch without submit', calls.send.length === 0)
  }

  // submit=true: JS did not submit -> CDP Enter fallback
  {
    const { deps, calls } = baseDeps({
      cdpEval: async (expression) => {
        calls.eval.push(expression)
        return { filledUsername: true, filledPassword: true, submitted: false }
      },
    })
    const res = await executeBrowserFillCredential({ credentialId: login.id, submit: true }, deps)
    check('3.1 submit without form falls back to CDP Enter', res.ok === true && res.value.submitted === true)
    check('3.2 CDP keyDown/keyUp dispatched', calls.send.length === 2
      && calls.send[0].method === 'Input.dispatchKeyEvent'
      && calls.send[0].params.type === 'keyDown'
      && calls.send[0].params.key === 'Enter'
      && calls.send[1].params.type === 'keyUp')
    check('3.3 zero secret in submit result', !JSON.stringify(res).includes(SECRET))
  }

  // submit=true: JS reports submitted, no extra key events
  {
    const { deps, calls } = baseDeps()
    const res = await executeBrowserFillCredential({ credentialId: login.id, submit: true }, deps)
    check('4.1 JS form submit reported as submitted', res.ok === true && res.value.submitted === true)
    check('4.2 no extra key dispatch when JS submitted', calls.send.length === 0)
  }

  // missing inputs
  {
    const { deps } = baseDeps({
      cdpEval: async () => ({ filledUsername: false, filledPassword: false, submitted: false }),
    })
    const res = await executeBrowserFillCredential({ credentialId: login.id }, deps)
    check('5.1 missing login inputs fail closed', res.ok === false && /not found/i.test(res.message))
    check('5.2 missing inputs error has no secret', !JSON.stringify(res).includes(SECRET))
  }

  // domain checks
  const blockedUrls = [
    ['evil-example.com', 'https://evil-example.com/login'],
    ['suffix spoof subdomain', 'https://example.com.evil.test/login'],
    ['userinfo spoof', 'https://example.com@evil.test/login'],
    ['plain http non-localhost', 'http://login.example.com/signin'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['unrelated host', 'https://evil.test/login'],
  ]
  for (const [label, url] of blockedUrls) {
    const { deps, calls } = baseDeps({ getState: () => ({ url }) })
    const res = await executeBrowserFillCredential({ credentialId: login.id }, deps)
    check(`6 domain blocked: ${label}`, res.ok === false && calls.eval.length === 0, res.ok ? 'unexpected ok' : res.message)
    check(`6b blocked domain error has no secret (${label})`, !JSON.stringify(res).includes(SECRET))
  }
  {
    const { deps } = baseDeps({ getState: () => ({ url: 'http://localhost:8080/login' }) })
    const res = await executeBrowserFillCredential({ credentialId: login.id }, deps)
    check('6.7 explicit localhost HTTP rule allowed', res.ok === true && res.value.domain === 'localhost', JSON.stringify(res))
  }
  {
    const { deps } = baseDeps({ getState: () => ({ url: 'https://api.example.com/v1' }) })
    const res = await executeBrowserFillCredential({ credentialId: login.id }, deps)
    check('6.8 wildcard *.example.com matches subdomain', res.ok === true && res.value.domain === 'api.example.com')
  }
  {
    const { deps, calls } = baseDeps({ getState: () => ({ url: '' }) })
    const res = await executeBrowserFillCredential({ credentialId: login.id }, deps)
    check('6.9 no active page URL fails closed before CDP', res.ok === false && calls.eval.length === 0)
  }

  // credential fail-closed cases
  {
    const { deps, calls } = baseDeps()
    const res = await executeBrowserFillCredential({ credentialId: 'missing-id' }, deps)
    check('7.1 missing credential fails closed', res.ok === false && calls.eval.length === 0)
  }
  {
    const { deps, calls } = baseDeps()
    const res = await executeBrowserFillCredential({ credentialId: apiKey.id }, deps)
    check('7.2 api_key credential refused for login fill', res.ok === false && /login credential/i.test(res.message) && calls.eval.length === 0)
    check('7.3 api_key secret not echoed in error', !JSON.stringify(res).includes(SECRET_WRONG))
  }
  {
    const { deps, calls } = baseDeps()
    const res = await executeBrowserFillCredential({ credentialId: botB.id }, deps)
    check('7.4 cross-bot credential id refused', res.ok === false && calls.eval.length === 0)
  }
  {
    const { deps } = baseDeps({ dataRoot: '' })
    delete process.env.FATIAO_DATA_ROOT
    const res = await executeBrowserFillCredential({ credentialId: login.id }, deps)
    process.env.FATIAO_DATA_ROOT = root
    check('7.5 missing dataRoot fails closed', res.ok === false)
  }

  // error redaction / wrong confession
  {
    const { deps } = baseDeps({
      cdpEval: async () => {
        throw new Error(`CDP failed while typing ${SECRET} / ${encodeURIComponent(SECRET)}`)
      },
    })
    const res = await executeBrowserFillCredential({ credentialId: login.id }, deps)
    check('8.1 CDP error is redacted (raw + encoded)', res.ok === false
      && !res.message.includes(SECRET)
      && !res.message.includes(encodeURIComponent(SECRET))
      && res.message.includes('[REDACTED]'), res.message)
  }
  {
    const script = buildFillCredentialScript({
      username: 'alice',
      password: 'p"w\\x',
      usernameSelector: 'input[name=user]',
      passwordSelector: 'input[name=pass]',
      submit: true,
    })
    check('8.2 script embeds JSON-escaped payload and both event dispatches', script.includes('p\\"w\\\\x') && script.includes('SUBMIT = true'))
  }

  // pure-node script shape check without Electron: no console logging of secret
  check('9.1 browserTools source has no console.log of credential', !/console\.log\([^\n]*password/i.test(
    (await import('node:fs')).readFileSync(new URL('./browserTools.ts', import.meta.url), 'utf8'),
  ))
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n=== Summary ===`)
console.log(`passed ${total - failed}/${total}`)
if (failed > 0) process.exit(1)
