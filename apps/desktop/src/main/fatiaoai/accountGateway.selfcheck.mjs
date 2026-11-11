#!/usr/bin/env node
/**
 * accountGateway.selfcheck — the host loopback gateway contract.
 *
 * run: node --import tsx apps/desktop/src/main/fatiaoai/accountGateway.selfcheck.mjs
 *
 * The runtime points at `http://127.0.0.1:<port>/<secret>/v1`; this gate proves
 * the boundary properties with a REAL node:http listener and a fake upstream
 * fetch (no network, no credentials):
 *
 *   ① only the random prefix is routable (another local process guessing the
 *      port still cannot spend the signed-in user's quota);
 *   ② GET /v1/models is rewritten to <gatewayBaseUrl>/models and carries the
 *      account access token — the runtime's `Bearer public` is replaced, never
 *      forwarded;
 *   ③ POST /v1/chat/completions streams the upstream body through, and the
 *      shipped `auto` model id is resolved to the account's first plan model;
 *   ④ a 401 upstream triggers exactly ONE refresh, then a retry with the new
 *      token (single-use rotation stays in main);
 *   ⑤ a revoked/signed-out account answers 401 without calling upstream;
 *   ⑥ health exposes signed-in state only (no token).
 */
import assert from 'node:assert/strict'
import { startAccountGateway } from './accountGateway.ts'

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + String(detail).slice(0, 300) : ''}`)
  }
}

const SECRET = 'selfcheck-prefix'
const UPSTREAM = 'https://gateway.fatiaoai.test/v1'

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function main() {
  const seen = []
  let signedIn = true
  let tokenNow = 'ACCESS-1'
  let refreshCalls = []

  const account = {
    isSignedIn: () => signedIn,
    getAccessToken: async () => {
      if (!signedIn) throw new Error('signed out')
      return tokenNow
    },
    refreshIfAccessTokenMatches: async (used) => {
      refreshCalls.push(used)
      tokenNow = 'ACCESS-2'
      return tokenNow
    },
    gatewayBaseUrl: () => UPSTREAM,
    modelAlias: () => 'mimo-v2.6-flash',
  }

  let mode = 'ok'
  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.authorization ?? init.headers?.Authorization
    seen.push({
      url,
      method: init.method,
      auth,
      headers: init.headers,
      body: init.body
        ? typeof init.body === 'string'
          ? init.body
          : new TextDecoder().decode(init.body)
        : undefined,
    })
    if (mode === 'revoked') return jsonResponse(401, { error: { code: 'E_TOKEN_EXPIRED' } })
    if (mode === 'first-401' && auth === 'Bearer ACCESS-1') {
      return jsonResponse(401, { error: { code: 'E_TOKEN_EXPIRED' } })
    }
    if (mode === 'stream') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n'))
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'content-length': '999' } })
    }
    return jsonResponse(200, { ok: true, path: new URL(url).pathname })
  }

  const gateway = await startAccountGateway({ account, fetchImpl, secret: SECRET })
  try {
    // ① random-prefix routing
    {
      const res = await fetch(`http://127.0.0.1:${new URL(gateway.baseUrl).port}/not-the-prefix/v1/models`)
      check('① wrong/absent prefix answers 404', res.status === 404, String(res.status))
      const health = await fetch(`${gateway.baseUrl.replace('/v1', '')}/v1/_fatiao-ai/health`)
      const body = await health.json()
      check('① health reports signed-in + no token', health.status === 200 && body.signedIn === true && !/access|token/i.test(JSON.stringify(body)), JSON.stringify(body))
    }

    // ② models path + injected Authorization
    {
      seen.length = 0
      const res = await fetch(`${gateway.baseUrl}/models`, {
        headers: { authorization: 'Bearer public', 'x-caller': 'runtime' },
      })
      const body = await res.json()
      check('② models is routed to the gateway base URL', seen[0]?.url === `${UPSTREAM}/models`, seen[0]?.url)
      check('② account access token is injected', seen[0]?.auth === 'Bearer ACCESS-1', seen[0]?.auth)
      check('② runtime Bearer public never reaches upstream', seen[0]?.auth !== 'Bearer public')
      seen.length = 0
      const passthrough = await fetch(`${gateway.baseUrl}/models`, { headers: { 'x-caller': 'runtime' } })
      check('② non-credential headers pass through', passthrough.status === 200 && seen[0]?.headers?.['x-caller'] === 'runtime', JSON.stringify(seen[0]?.headers))
      check('② response body passes through', body.ok === true && body.path === '/v1/models', JSON.stringify(body))
    }

    // ③ chat + auto alias + streaming
    {
      seen.length = 0
      mode = 'stream'
      const res = await fetch(`${gateway.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer public' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
      const text = await res.text()
      check('③ chat path is rewritten under /v1', seen[0]?.url === `${UPSTREAM}/chat/completions`, seen[0]?.url)
      check('③ auto is resolved to the first account model', JSON.parse(seen[0]?.body ?? '{}').model === 'mimo-v2.6-flash', seen[0]?.body)
      check('③ streaming bytes pass through', text.includes('data: {"delta":"hi"}') && text.includes('[DONE]'), text)
      const headers = Object.fromEntries(res.headers)
      check('③ decompressed body drops stale content-encoding/length', !headers['content-encoding'] && !headers['content-length'], JSON.stringify(headers))
    }

    // ④ 401 → refresh once → retry
    {
      seen.length = 0
      refreshCalls = []
      mode = 'first-401'
      tokenNow = 'ACCESS-1'
      const res = await fetch(`${gateway.baseUrl}/models`)
      check('④ 401 triggers one refresh with the spent token', refreshCalls.length === 1 && refreshCalls[0] === 'ACCESS-1', JSON.stringify(refreshCalls))
      check('④ retry uses the rotated token', seen.length === 2 && seen[1].auth === 'Bearer ACCESS-2', JSON.stringify(seen.map((s) => s.auth)))
      check('④ retried request succeeds', res.status === 200, String(res.status))
    }

    // ⑤ signed-out / revoked
    {
      seen.length = 0
      mode = 'revoked'
      signedIn = false
      const res = await fetch(`${gateway.baseUrl}/models`)
      const body = await res.json()
      check('⑤ signed-out answers 401 without upstream', res.status === 401 && seen.length === 0, `${res.status} ${seen.length}`)
      check('⑤ 401 body carries a code, not a token', body.error?.message === 'E_FATIAO_ACCOUNT_SIGNED_OUT')
    }
  } finally {
    await gateway.close()
  }

  console.log(`\n${checks - failed}/${checks} checks passed`)
  if (failed > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
