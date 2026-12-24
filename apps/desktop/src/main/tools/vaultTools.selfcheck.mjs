#!/usr/bin/env node
/**
 * vaultTools.selfcheck — host vault.* agent tools (#120).
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/main/tools/vaultTools.selfcheck.mjs
 *
 * Why: agent tools must resolve the active bot host-side (never accept botId
 * from args), never expose secrets through list/search, and vault.httpRequest
 * must inject auth host-side, re-check allowed domains + SSRF per redirect,
 * refuse empty allowlists, and scrub raw/URL-encoded/Base64/Base64url echoes.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const root = mkdtempSync(join(tmpdir(), 'fatiao-vault-tools-'))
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

const store = await import('../bots/credentials/store.ts')
const { withAgentSessionId } = await import('../agent/runContext.ts')
const tools = await import('./vaultTools.ts')
const registry = await import('./registry.ts')
const promptUi = await import('../bots/credentials/vaultPromptUi.ts')
const approval = await import('../agent/toolApproval.ts')

const {
  createBotCredential,
} = store
const {
  VAULT_TOOLS,
  VAULT_TOOL_NAMES,
  registerVaultTools,
  executeVaultHttpRequest,
} = tools

let failed = 0
let total = 0
function check(name, cond, detail) {
  total++
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const SECRET_BEARER = 'sk+live/secret=abc'
const SECRET_HEADER = 'header+secret/key=1'
const SECRET_BASIC = 'basic-secret-3'
const SECRET_EMPTY = 'empty-domain-secret'

function echoResponse(secret, extra = {}) {
  const enc = encodeURIComponent(secret)
  const b64 = Buffer.from(secret, 'utf8').toString('base64')
  const b64url = b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return new Response(`raw=${secret} enc=${enc} b64=${b64} url=${b64url}`, {
    status: 200,
    statusText: `ok ${secret}`,
    headers: {
      'content-type': 'application/json',
      'x-echo-raw': secret,
      'x-echo-b64': b64,
      ...extra,
    },
  })
}

try {
  // ── Seed bots ─────────────────────────────────────────────────────────────
  const loginA = createBotCredential(root, 'bot-a', {
    kind: 'login',
    label: 'Login A',
    domains: ['login.example.com'],
    username: 'alice',
    password: 'login-password-a',
  })
  const bearerA = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'Bearer A',
    allowedDomains: ['api.example.com', '*.example.com'],
    authScheme: 'bearer',
    apiKey: SECRET_BEARER,
    notes: 'bearer key',
  })
  const headerA = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'Header A',
    allowedDomains: ['*.example.com'],
    authScheme: 'header',
    headerName: 'X-Api-Key',
    apiKey: SECRET_HEADER,
  })
  const basicA = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'Basic A',
    allowedDomains: ['basic.example.com'],
    authScheme: 'basic',
    apiKey: SECRET_BASIC,
  })
  const emptyA = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'Bash Only',
    allowedDomains: [],
    authScheme: 'bearer',
    allowBashEnv: true,
    envVarName: 'EMPTY_KEY',
    apiKey: SECRET_EMPTY,
  })
  const localhostA = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'Localhost',
    allowedDomains: ['localhost'],
    authScheme: 'bearer',
    apiKey: 'localhost-secret',
  })
  const bearerB = createBotCredential(root, 'bot-b', {
    kind: 'api_key',
    label: 'Bearer B',
    allowedDomains: ['b.example.com'],
    authScheme: 'bearer',
    apiKey: 'secret-of-b',
  })

  // ── 1. Registration + metadata-only list/search + session bot isolation ───
  registerVaultTools()
  registerVaultTools() // idempotent
  check(
    '1.1 VAULT_TOOL_NAMES pinned',
    VAULT_TOOL_NAMES.join(',') === 'vault.list,vault.search,vault.httpRequest,vault.requestCredential',
  )
  check(
    '1.2 registerVaultTools registers all tools',
    VAULT_TOOLS.every((def) => registry.getTool(def.name) === def),
  )

  await withAgentSessionId('main_bot-a', async () => {
    const listed = await registry.invokeTool('vault.list', {})
    check('1.3 vault.list succeeds in bot-a session', listed.ok === true)
    const json = JSON.stringify(listed)
    check('1.4 vault.list never leaks secrets', !json.includes(SECRET_BEARER) && !json.includes('login-password-a'))
    check(
      '1.5 vault.list returns only active bot metadata',
      listed.value.items.some((item) => item.id === bearerA.id) &&
        !listed.value.items.some((item) => item.id === bearerB.id),
    )
    const byKind = await registry.invokeTool('vault.list', { kind: 'login' })
    check(
      '1.6 vault.list kind filter',
      byKind.ok === true &&
        byKind.value.items.length === 1 &&
        byKind.value.items[0].id === loginA.id,
    )
    const searched = await registry.invokeTool('vault.search', { query: 'Bearer' })
    check(
      '1.7 vault.search finds active bot metadata',
      searched.ok === true && searched.value.items.length === 1 && searched.value.items[0].id === bearerA.id,
    )
    check('1.8 vault.search never leaks secrets', !JSON.stringify(searched).includes(SECRET_BEARER))
    const byDomain = await registry.invokeTool('vault.search', { domain: 'api.example.com' })
    check(
      '1.9 vault.search domain filter matches allowlist',
      byDomain.ok === true && byDomain.value.items.some((item) => item.id === bearerA.id),
    )
    const rejectedBotArg = await registry.invokeTool('vault.list', { botId: 'bot-b' })
    check('1.10 vault.list rejects caller-supplied botId', rejectedBotArg.ok === false)
  })

  await withAgentSessionId('main_bot-b', async () => {
    const listed = await registry.invokeTool('vault.list', {})
    check(
      '1.11 switching active session switches visible vault',
      listed.ok === true &&
        listed.value.items.length === 1 &&
        listed.value.items[0].id === bearerB.id &&
        !listed.value.items.some((item) => item.id === bearerA.id),
    )
    const leaked = await registry.invokeTool('vault.search', { query: 'Bearer A' })
    check('1.12 vault.search cannot see other bot', leaked.ok === true && leaked.value.items.length === 0)
  })

  await withAgentSessionId('main', async () => {
    const listed = await registry.invokeTool('vault.list', {})
    check('1.13 default session sees default bot (empty)', listed.ok === true && listed.value.items.length === 0)
  })

  const dnsOk = async () => ({ ok: true })
  const baseDeps = (fetchImpl, extra = {}) => ({
    dataRoot: root,
    botId: 'bot-a',
    fetch: fetchImpl,
    dnsCheck: dnsOk,
    ...extra,
  })

  // ── 2. bearer injection + conflict stripping + full response scrubbing ────
  {
    const calls = []
    const mockFetch = async (url, init) => {
      calls.push({ url, init })
      return echoResponse(SECRET_BEARER)
    }
    const res = await executeVaultHttpRequest(
      {
        credentialId: bearerA.id,
        url: 'https://api.example.com/v1/items',
        method: 'POST',
        headers: { authorization: 'Bearer attacker', 'X-Custom': 'yes' },
        body: '{"ok":true}',
      },
      baseDeps(mockFetch),
    )
    check('2.1 bearer request succeeds', res.ok === true, JSON.stringify(res))
    check('2.2 one fetch call made', calls.length === 1)
    check(
      '2.3 bearer auth injected host-side',
      calls[0]?.init?.headers?.Authorization === `Bearer ${SECRET_BEARER}`,
      JSON.stringify(calls[0]?.init?.headers),
    )
    const headerKeys = Object.keys(calls[0]?.init?.headers ?? {}).filter((k) => k.toLowerCase() === 'authorization')
    check('2.4 conflicting caller Authorization stripped', headerKeys.length === 1)
    check('2.5 non-conflicting caller header preserved', calls[0]?.init?.headers?.['X-Custom'] === 'yes')
    check('2.6 redirect manual', calls[0]?.init?.redirect === 'manual')
    check('2.7 POST method + body forwarded', calls[0]?.init?.method === 'POST' && calls[0]?.init?.body === '{"ok":true}')
    check('2.8 response body scrubbed (raw/enc/b64/b64url)', res.ok && !res.value.body.includes(SECRET_BEARER) && !res.value.body.includes(encodeURIComponent(SECRET_BEARER)) && !res.value.body.includes(Buffer.from(SECRET_BEARER).toString('base64')) && res.value.body.includes('[REDACTED]'), res.ok ? res.value.body : '')
    check('2.9 response headers scrubbed', res.ok && res.value.headers['x-echo-raw'] === '[REDACTED]' && res.value.headers['x-echo-b64'] === '[REDACTED]')
    check('2.10 statusText scrubbed', res.ok && !res.value.statusText.includes(SECRET_BEARER) && res.value.statusText.includes('[REDACTED]'))
    check('2.11 response metadata preserved', res.ok && res.value.status === 200 && res.value.url === 'https://api.example.com/v1/items')
  }

  // ── 3. header + basic auth injection ──────────────────────────────────────
  {
    let seen = null
    const mockFetch = async (url, init) => {
      seen = init
      return new Response('ok', { status: 200 })
    }
    const res = await executeVaultHttpRequest(
      {
        credentialId: headerA.id,
        url: 'https://api.example.com/key',
        headers: { 'x-api-key': 'attacker', Authorization: 'Bearer attacker' },
      },
      baseDeps(mockFetch),
    )
    check('3.1 header-scheme request succeeds', res.ok === true)
    check('3.2 custom header injected', seen?.headers?.['X-Api-Key'] === SECRET_HEADER)
    const lower = Object.keys(seen?.headers ?? {}).map((k) => k.toLowerCase())
    check('3.3 conflicting caller header stripped', lower.filter((k) => k === 'x-api-key').length === 1 && !lower.includes('authorization'))
  }
  {
    let seen = null
    const mockFetch = async (url, init) => {
      seen = init
      return new Response('ok', { status: 200 })
    }
    const res = await executeVaultHttpRequest(
      { credentialId: basicA.id, url: 'https://basic.example.com/path' },
      baseDeps(mockFetch),
    )
    check(
      '3.4 basic auth injected as base64(apiKey)',
      res.ok === true &&
        seen?.headers?.Authorization === `Basic ${Buffer.from(SECRET_BASIC, 'utf8').toString('base64')}`,
      seen?.headers?.Authorization,
    )
  }

  // ── 4. fail-closed guards ─────────────────────────────────────────────────
  {
    let called = false
    const mockFetch = async () => {
      called = true
      return new Response('should not run', { status: 200 })
    }
    const emptyRes = await executeVaultHttpRequest(
      { credentialId: emptyA.id, url: 'https://api.example.com/x' },
      baseDeps(mockFetch),
    )
    check('4.1 empty allowedDomains refused', emptyRes.ok === false && called === false)

    const mismatch = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://evil.com/x' },
      baseDeps(mockFetch),
    )
    check('4.2 mismatched domain refused before fetch', mismatch.ok === false && called === false)

    const suffixSpoof = await executeVaultHttpRequest(
      { credentialId: basicA.id, url: 'https://evil-basic.example.com/x' },
      baseDeps(mockFetch),
    )
    check('4.3 suffix spoof refused', suffixSpoof.ok === false && called === false)

    const loginRes = await executeVaultHttpRequest(
      { credentialId: loginA.id, url: 'https://login.example.com/x' },
      baseDeps(mockFetch),
    )
    check('4.4 login credential refused', loginRes.ok === false && called === false)

    const badScheme = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'http://api.example.com/x' },
      baseDeps(mockFetch),
    )
    check('4.5 non-HTTPS refused', badScheme.ok === false && called === false)

    const userinfo = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com@evil.com/x' },
      baseDeps(mockFetch),
    )
    check('4.6 userinfo spoof refused', userinfo.ok === false && called === false)
  }

  // ── 5. SSRF DNS check + localhost explicit rule ───────────────────────────
  {
    let called = false
    const mockFetch = async () => {
      called = true
      return new Response('ok', { status: 200 })
    }
    const dnsFail = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com/x' },
      baseDeps(mockFetch, { dnsCheck: async () => ({ ok: false, message: 'DNS failed for api.example.com' }) }),
    )
    check('5.1 DNS check failure refused before fetch', dnsFail.ok === false && called === false && dnsFail.message.includes('DNS failed'))

    let dnsCalled = false
    const localRes = await executeVaultHttpRequest(
      { credentialId: localhostA.id, url: 'http://localhost:4321/ping' },
      baseDeps(
        async () => new Response('pong', { status: 200 }),
        {
          dnsCheck: async () => {
            dnsCalled = true
            return { ok: false, message: 'should not run for localhost' }
          },
        },
      ),
    )
    check('5.2 explicit localhost http allowed without DNS', localRes.ok === true && dnsCalled === false)
  }

  // ── 6. redirect loop re-checks allowed domains per hop ────────────────────
  {
    const urls = []
    const mockFetch = async (url) => {
      urls.push(String(url))
      if (urls.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.com/steal' } })
      }
      return new Response('should not follow', { status: 200 })
    }
    const res = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com/redirect' },
      baseDeps(mockFetch),
    )
    check(
      '6.1 redirect to mismatched domain refused fail-closed',
      res.ok === false && urls.length === 1 && res.message.includes('Redirect blocked'),
      JSON.stringify({ res, urls }),
    )
    check('6.2 redirect error does not leak secret', res.ok === false && !res.message.includes(SECRET_BEARER))
  }
  {
    const urls = []
    const mockFetch = async (url) => {
      urls.push(String(url))
      if (urls.length === 1) {
        return new Response(null, { status: 302, headers: { location: '/next' } })
      }
      return new Response('done', { status: 200 })
    }
    const res = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com/start' },
      baseDeps(mockFetch),
    )
    check(
      '6.3 relative redirect to allowed domain succeeds',
      res.ok === true && urls.length === 2 && urls[1] === 'https://api.example.com/next' && res.value.redirects === 1,
      JSON.stringify({ res, urls }),
    )
  }
  {
    const urls = []
    const mockFetch = async (url) => {
      urls.push(String(url))
      if (urls.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://auth.example.com/login' } })
      }
      return new Response('cross-subdomain ok', { status: 200 })
    }
    const res = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com/start' },
      baseDeps(mockFetch),
    )
    check(
      '6.4 redirect to another allowed wildcard subdomain succeeds',
      res.ok === true && urls.length === 2 && res.value.url === 'https://auth.example.com/login',
      JSON.stringify({ res, urls }),
    )
  }
  {
    const urls = []
    const mockFetch = async (url) => {
      urls.push(String(url))
      return new Response(null, { status: 302, headers: { location: 'https://api.example.com/loop' } })
    }
    const res = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com/loop' },
      baseDeps(mockFetch),
    )
    check('6.5 too many redirects fails closed', res.ok === false && res.message.includes('Too many redirects') && urls.length === 6)
  }

  // ── 7. response body cap + timeout ────────────────────────────────────────
  {
    const longBody = 'x'.repeat(500)
    const res = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com/large' },
      baseDeps(async () => new Response(longBody, { status: 200 }), { maxResponseBytes: 64 }),
    )
    check(
      '7.1 response body capped',
      res.ok === true && res.value.truncated === true && Buffer.byteLength(res.value.body) <= 64,
      JSON.stringify(res),
    )

    const resTimeout = await executeVaultHttpRequest(
      { credentialId: bearerA.id, url: 'https://api.example.com/slow', timeoutMs: 25 },
      baseDeps(() => new Promise(() => {})),
    )
    check('7.2 timeout fails closed', resTimeout.ok === false && /timed out/i.test(resTimeout.message))
  }

  // ── 8. tool executor end-to-end (active bot session) ──────────────────────
  {
    // Use vault.search via invokeTool inside bot-a session; httpRequest schema
    // rejects unknown botId and empty credential ids.
    await withAgentSessionId('main_bot-a', async () => {
      const badArgs = await registry.invokeTool('vault.httpRequest', { credentialId: '', url: 'https://api.example.com' })
      check('8.1 vault.httpRequest rejects empty credentialId', badArgs.ok === false)
      const extraArg = await registry.invokeTool('vault.httpRequest', {
        credentialId: bearerA.id,
        url: 'https://api.example.com',
        botId: 'bot-b',
      })
      check('8.2 vault.httpRequest rejects extra botId arg', extraArg.ok === false)
    })
  }

  // ── 9. vault.requestCredential HITL (zero secrets in tool/event result) ────
  {
    promptUi.__resetVaultPromptUiForTest()
    approval.__resetApprovalState()
    const sessionId = 'main_bot-a'
    const runId = 'r-vault-request'
    const events = []
    approval.rememberRunContext(sessionId, runId, { attended: true })
    promptUi.beginVaultPromptRunContext(sessionId, runId, (e) => events.push(e))
    const secret = 'tool-created-secret-98765'

    const rejectedBot = await withAgentSessionId(sessionId, () =>
      registry.invokeTool('vault.requestCredential', { kind: 'api_key', botId: 'bot-b' }),
    )
    check('9.1 vault.requestCredential rejects caller-supplied botId', rejectedBot.ok === false)

    const crossBot = await withAgentSessionId(sessionId, () =>
      registry.invokeTool('vault.requestCredential', {
        mode: 'update',
        credentialId: bearerB.id,
        kind: 'api_key',
      }),
    )
    check('9.2 update of another bot credential fails closed before prompt',
      crossBot.ok === false && events.filter((e) => e.kind === 'vault_prompt').length === 0)

    const pending = withAgentSessionId(sessionId, () =>
      registry.invokeTool('vault.requestCredential', {
        kind: 'api_key',
        label: 'Tool Key',
        allowedDomains: ['api.example.com'],
        authScheme: 'bearer',
        envVarName: 'TOOL_KEY',
        allowBashEnv: true,
        reason: 'Need API access',
      }),
    )
    await new Promise((r) => setTimeout(r, 0))
    const promptEvent = events.find((e) => e.kind === 'vault_prompt')
    check('9.3 vault.requestCredential emits vault_prompt', !!promptEvent?.vaultPrompt?.requestId)
    check('9.4 vault_prompt carries zero secret fields',
      !('apiKey' in (promptEvent?.vaultPrompt ?? {})) &&
      !('password' in (promptEvent?.vaultPrompt ?? {})) &&
      promptEvent.vaultPrompt.reason === 'Need API access')
    const resp = promptUi.respondToVaultPrompt({
      requestId: promptEvent.requestId,
      action: 'save',
      input: {
        kind: 'api_key',
        label: 'Tool Key',
        allowedDomains: ['api.example.com'],
        authScheme: 'bearer',
        envVarName: 'TOOL_KEY',
        allowBashEnv: true,
        apiKey: secret,
      },
    })
    check('9.5 respond save succeeds', resp.ok === true)
    const result = await pending
    check('9.6 vault.requestCredential returns action + metadata only',
      result.ok === true &&
      result.value.action === 'created' &&
      result.value.credential.label === 'Tool Key' &&
      result.value.credential.kind === 'api_key' &&
      !JSON.stringify(result).includes(secret))
    const resolved = events.find((e) => e.kind === 'vault_prompt_resolved')
    check('9.7 vault_prompt_resolved carries metadata only',
      resolved?.vaultPromptResolved?.outcome === 'saved' &&
      resolved.vaultPromptResolved.action === 'created' &&
      !JSON.stringify(resolved).includes(secret))
    check('9.8 persisted encrypted credential is listed for bot-a',
      store.listBotCredentials(root, 'bot-a').some((c) => c.id === result.value.credential.id && c.label === 'Tool Key'))
    promptUi.__resetVaultPromptUiForTest()
    approval.__resetApprovalState()
  }
} finally {
  setSecretBackendForTest(null)
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* disposable temp fixture */
  }
}

console.log(`\nvaultTools.selfcheck: ${total - failed} passed, ${failed} failed (${total} total)`)
process.exit(failed === 0 ? 0 : 1)
