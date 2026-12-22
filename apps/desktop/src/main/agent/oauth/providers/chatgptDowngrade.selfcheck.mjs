/**
 * Selfcheck for chatgptDowngrade.ts — engine-id mapping, model downgrade
 * comparison, header/SSE passive inspection stream, and active probe hard +
 * behavioral decision paths.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/chatgptDowngrade.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  CHATGPT_PROBE_COOLDOWN_MS,
  CHATGPT_AUTO_PROBE_INTERVAL_MS,
  CHATGPT_PROBE_MAX_ATTEMPTS,
  CHATGPT_PROBE_FLAGSHIP_MODELS,
  CHATGPT_CANDY_PROBE_PROMPT,
  hasStandalone21,
  mapEngineIdToModelName,
  isModelDowngraded,
  inspectCodexHeadersForDowngrade,
  extractEngineIdsFromText,
  createCodexResponseInspectorStream,
  runChatgptDowngradeProbe,
} from './chatgptDowngrade.ts'

let pass = 0
let fail = 0
async function check(name, fn) {
  try { await fn(); pass++; console.log(`✓ ${name}`) }
  catch (err) { fail++; console.error(`✗ ${name}: ${err?.stack ?? err}`) }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

async function pipeThroughInspector(chunks, opts) {
  const obs = []
  const stream = createCodexResponseInspectorStream({ ...opts, onObservation: (o) => obs.push(o) })
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const outChunks = []
  const readPromise = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      outChunks.push(value)
    }
  })()
  for (const c of chunks) await writer.write(typeof c === 'string' ? enc.encode(c) : c)
  await writer.close()
  await readPromise
  return { obs, out: outChunks.map((c) => dec.decode(c)).join('') }
}

await check('cooldown constant is 10 minutes', async () => {
  assert.equal(CHATGPT_PROBE_COOLDOWN_MS, 10 * 60 * 1000)
})

await check('mapEngineIdToModelName maps known compact ids and strips build suffixes', async () => {
  assert.equal(mapEngineIdToModelName('gpt56lun'), 'gpt-5.6-luna')
  assert.equal(mapEngineIdToModelName('gpt56sol'), 'gpt-5.6-sol')
  assert.equal(mapEngineIdToModelName('gpt62sol'), 'gpt-6.2-sol')
  assert.equal(mapEngineIdToModelName('gpt63ast'), 'gpt-6.3-astra')
  assert.equal(mapEngineIdToModelName('gpt54mini'), 'gpt-5.4-mini')
  assert.equal(mapEngineIdToModelName('gpt54'), 'gpt-5.4')
  assert.equal(mapEngineIdToModelName('gpt53codex'), 'gpt-5.3-codex')
  assert.equal(mapEngineIdToModelName('gpt52'), 'gpt-5.2')
  assert.equal(mapEngineIdToModelName('gpt-6.3-astra-2026-10-01'), 'gpt-6.3-astra')
  assert.equal(mapEngineIdToModelName('custom-model-a1b2c3d4'), 'custom-model')
  assert.equal(mapEngineIdToModelName('my-model_20250101'), 'my-model')
})

await check('isModelDowngraded: snapshots/aliases same, weaker models downgraded', async () => {
  assert.equal(isModelDowngraded('gpt-6.3-astra', 'gpt-6.3-astra-2026-10-01'), false)
  assert.equal(isModelDowngraded('gpt-6.2-sol', 'gpt62sol'), false)
  assert.equal(isModelDowngraded('gpt-5.6-luna', 'gpt56lun'), false)
  assert.equal(isModelDowngraded('gpt-6.3-astra', 'gpt-5.6-luna'), true)
  assert.equal(isModelDowngraded('gpt-6.2-sol', 'gpt56lun'), true)
  assert.equal(isModelDowngraded('gpt-6.3-astra', 'gpt-5.4-mini'), true)
  assert.equal(isModelDowngraded('gpt-6.3-astra', 'gpt-5.3-codex-spark'), true)
  assert.equal(isModelDowngraded('gpt-6.3-astra', 'gpt-4o-mini'), true)
})

await check('inspectCodexHeadersForDowngrade ignores faster-model header on its own', async () => {
  // Live-verified healthy responses carry both headers while serving the
  // requested model, so headers alone must never classify as downgraded.
  const h1 = new Headers({ 'x-codex-safety-buffering-faster-model': 'gpt-5.6-luna', 'x-codex-safety-buffering-enabled': '1' })
  assert.equal(inspectCodexHeadersForDowngrade('gpt-6.3-astra', h1), null)
  const h1b = new Headers({ 'x-codex-safety-buffering-faster-model': 'gpt-5.6-luna' })
  assert.equal(inspectCodexHeadersForDowngrade('gpt-6.3-astra', h1b), null, 'faster-model without enabled is also null')
  const h2 = new Headers({ 'x-codex-safety-buffering-faster-model': 'gpt-6.3-astra' })
  assert.equal(inspectCodexHeadersForDowngrade('gpt-6.3-astra', h2), null)
  assert.equal(inspectCodexHeadersForDowngrade('gpt-6.3-astra', new Headers()), null)
})

await check('extractEngineIdsFromText handles string, array, nested, partial JSON', async () => {
  assert.deepEqual(extractEngineIdsFromText('{"engine_ids":"gpt56lun"}'), ['gpt56lun'])
  assert.deepEqual(extractEngineIdsFromText('{"timing_metrics":{"engine_ids":["gpt63ast","gpt56sol"]}}'), ['gpt63ast', 'gpt56sol'])
  assert.deepEqual(extractEngineIdsFromText('{"engine_ids": "gpt62sol, gpt54"}'), ['gpt62sol', 'gpt54'])
  assert.deepEqual(extractEngineIdsFromText('{"engine_ids": ["gpt63ast"'), ['gpt63ast'])
  assert.doesNotThrow(() => extractEngineIdsFromText('not json {{'))
})

await check('inspector stream is pass-through and emits healthy despite faster-model header', async () => {
  for (const requestedModel of ['gpt-6-astra', 'gpt-6.3-astra']) {
    const chunks = [`data: {"type":"response.created","response":{"model":"${requestedModel}"}}\n\n`,
      `data: {"type":"response.completed","response":{"model":"${requestedModel}"}}\n\n`]
    const { obs, out } = await pipeThroughInspector(chunks, {
      requestedModel,
      headers: new Headers({
        'x-codex-safety-buffering-enabled': 'true',
        'x-codex-safety-buffering-faster-model': 'gpt-6-luna',
      }),
      source: 'passive',
    })
    assert.equal(out, chunks.join(''), 'bytes forwarded untouched')
    assert.equal(obs.length, 1)
    assert.equal(obs[0].kind, 'healthy', `${requestedModel}: faster-model header must not downgrade`)
    assert.equal(obs[0].actualModel, requestedModel)
    assert.equal(obs[0].source, 'passive')
    assert.ok(obs[0].observedAt)
  }
})

await check('inspector stream detects engine_ids across split chunks and response.model fallback', async () => {
  const split = [
    'data: {"type":"response.completed","timing_metrics":{"eng',
    'ine_ids":"gpt56lun"},"response":{"model":"gpt-5.6-luna"}}\n\n',
  ]
  const r1 = await pipeThroughInspector(split, { requestedModel: 'gpt-6.3-astra', headers: new Headers() })
  assert.equal(r1.out, split.join(''))
  assert.equal(r1.obs.length, 1)
  assert.equal(r1.obs[0].kind, 'downgraded')
  assert.equal(r1.obs[0].actualModel, 'gpt-5.6-luna')

  const r2 = await pipeThroughInspector([
    'data: {"type":"response.created","response":{"model":"gpt-5.3-codex-spark"}}\n\n',
    'data: {"type":"response.completed","response":{"model":"gpt-5.3-codex-spark"}}\n\n',
  ], { requestedModel: 'gpt-6.3-astra', headers: new Headers() })
  assert.equal(r2.obs.length, 1)
  assert.equal(r2.obs[0].kind, 'downgraded')
  assert.equal(r2.obs[0].actualModel, 'gpt-5.3-codex-spark')

  const r3 = await pipeThroughInspector([
    'data: {"type":"response.completed","timing_metrics":{"engine_ids":["gpt63ast"]},"response":{"model":"gpt-6.3-astra"}}\n\n',
  ], { requestedModel: 'gpt-6.3-astra', headers: new Headers() })
  assert.equal(r3.obs.length, 1)
  assert.equal(r3.obs[0].kind, 'healthy')
  assert.equal(r3.obs[0].actualModel, 'gpt-6.3-astra')

  const r4 = await pipeThroughInspector(['data: {"type":"response.output_text.delta","delta":"hi"}\n\n'], {
    requestedModel: 'gpt-6.3-astra', headers: new Headers(),
  })
  assert.equal(r4.obs.length, 0, 'no verified model evidence -> no observation')

  const r5 = await pipeThroughInspector(['not valid json {{{{'], { requestedModel: 'gpt-6.3-astra', headers: new Headers() })
  assert.equal(r5.out, 'not valid json {{{{', 'malformed data does not interrupt stream')
  assert.equal(r5.obs.length, 0)
})

function probeResponse(sseText, headers = {}) {
  return new Response(sseText, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } })
}

await check('auto probe interval + flagship model constants', async () => {
  assert.equal(CHATGPT_AUTO_PROBE_INTERVAL_MS, 72 * 60 * 60 * 1000)
  assert.equal(CHATGPT_PROBE_MAX_ATTEMPTS, 3)
  assert.deepEqual([...CHATGPT_PROBE_FLAGSHIP_MODELS], ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-5.4', 'gpt-5.3-codex'])
})

await check('hasStandalone21 only matches 21 not adjacent to ascii digits', async () => {
  for (const text of ['21', '答案是21个', '最少取出 21 个', '答案：21。', '最少21。', '19或21']) {
    assert.equal(hasStandalone21(text), true, `expected true for ${JSON.stringify(text)}`)
  }
  for (const text of ['121', '210', '215', '3214', '20', '']) {
    assert.equal(hasStandalone21(text), false, `expected false for ${JSON.stringify(text)}`)
  }
})

function sse(events) {
  return events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('')
}
function answerResponse(answer, model = 'gpt-6.3-astra', reasoningTokens = 20, headers = {}) {
  return probeResponse(
    sse([
      { type: 'response.created', response: { model } },
      { type: 'response.output_text.delta', delta: answer },
      {
        type: 'response.completed',
        response: {
          model,
          usage: { output_tokens_details: { reasoning_tokens: reasoningTokens } },
        },
      },
    ]),
    headers,
  )
}

await check('active probe request shape: candy prompt + low reasoning', async () => {
  let captured
  const result = await runChatgptDowngradeProbe({
    requestedModel: 'gpt-6.3-astra',
    forwardRequest: async (req) => {
      captured = req
      return answerResponse('1059?? 答案是21个', 'gpt-6.3-astra', 300, {
        'x-codex-safety-buffering-enabled': 'true',
        'x-codex-safety-buffering-faster-model': 'gpt-6-luna',
      })
    },
  })
  assert.equal(captured.method, 'POST')
  assert.equal(captured.path, '/responses')
  assert.equal(captured.headers['content-type'], 'application/json')
  assert.equal(captured.headers['accept'], 'text/event-stream')
  assert.equal(captured.headers['x-fatiao-internal-probe'], '1')
  const body = JSON.parse(dec.decode(captured.body))
  assert.equal(body.model, 'gpt-6.3-astra')
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.equal(body.reasoning.effort, 'low')
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
  assert.equal(body.input[0].role, 'user')
  assert.equal(body.input[0].content[0].type, 'input_text')
  assert.equal(body.input[0].content[0].text, CHATGPT_CANDY_PROBE_PROMPT)
  assert.ok(CHATGPT_CANDY_PROBE_PROMPT.includes('五角星形   7      6      4'))
  assert.equal(result.downgraded, false, 'standalone 21 answer is healthy even with fast ttft/low reasoning')
  assert.equal(result.actualModel, 'gpt-6.3-astra')
  assert.equal(result.reasoningTokens, 300)
})

await check('active probe: standalone 21 answer healthy even with low reasoning tokens and fast ttft', async () => {
  let tick = 0
  const times = [1000, 1100]
  const r = await runChatgptDowngradeProbe({
    requestedModel: 'gpt-6.3-astra',
    nowMs: () => times[Math.min(tick++, times.length - 1)],
    forwardRequest: async () => answerResponse('答案是21个', 'gpt-6.3-astra', 10),
  })
  assert.equal(r.downgraded, false)
  assert.equal(r.actualModel, 'gpt-6.3-astra')
  assert.equal(r.ttftMs, 100)
  assert.equal(r.reasoningTokens, 10)
  assert.equal(r.reason, undefined)
})

await check('active probe: wrong candy answer is downgraded immediately without retry', async () => {
  for (const answer of ['20', '121', '210']) {
    let calls = 0
    const r = await runChatgptDowngradeProbe({
      requestedModel: 'gpt-6.3-astra',
      maxAttempts: 3,
      retryDelayMs: 0,
      forwardRequest: async () => {
        calls++
        return answerResponse(answer, 'gpt-6.3-astra', 500)
      },
    })
    assert.equal(calls, 1, `wrong answer ${JSON.stringify(answer)} must not retry`)
    assert.equal(r.downgraded, true)
    assert.equal(r.reason, 'probe_candy_wrong_answer')
    assert.equal(r.actualModel, undefined, 'wrong answer omits actualModel')
  }
})

await check('active probe: transient network error retries then succeeds', async () => {
  let calls = 0
  const r = await runChatgptDowngradeProbe({
    requestedModel: 'gpt-6.3-astra',
    maxAttempts: 3,
    retryDelayMs: 0,
    forwardRequest: async () => {
      calls++
      if (calls < 3) throw new Error('network flake')
      return answerResponse('21')
    },
  })
  assert.equal(calls, 3)
  assert.equal(r.downgraded, false)
})

await check('active probe: HTTP 502/429 retries then succeeds', async () => {
  for (const status of [502, 429]) {
    let calls = 0
    const r = await runChatgptDowngradeProbe({
      requestedModel: 'gpt-6.3-astra',
      maxAttempts: 3,
      retryDelayMs: 0,
      forwardRequest: async () => {
        calls++
        if (calls === 1) return new Response('busy', { status })
        return answerResponse('21')
      },
    })
    assert.equal(calls, 2, `HTTP ${status} retries once then succeeds`)
    assert.equal(r.downgraded, false)
  }
})

await check('active probe: broken stream retries then succeeds', async () => {
  let calls = 0
  const r = await runChatgptDowngradeProbe({
    requestedModel: 'gpt-6.3-astra',
    maxAttempts: 3,
    retryDelayMs: 0,
    forwardRequest: async () => {
      calls++
      if (calls === 1) {
        return new Response(new ReadableStream({
          start(controller) { controller.error(new Error('broken stream')) },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return answerResponse('21')
    },
  })
  assert.equal(calls, 2)
  assert.equal(r.downgraded, false)
})

await check('active probe: empty completion retries then succeeds', async () => {
  let calls = 0
  const r = await runChatgptDowngradeProbe({
    requestedModel: 'gpt-6.3-astra',
    maxAttempts: 3,
    retryDelayMs: 0,
    forwardRequest: async () => {
      calls++
      if (calls === 1) return probeResponse(sse([{ type: 'response.created', response: { model: 'gpt-6.3-astra' } }]))
      return answerResponse('21')
    },
  })
  assert.equal(calls, 2)
  assert.equal(r.downgraded, false)
})

await check('active probe: non-retryable HTTP 401/403 throws immediately', async () => {
  for (const status of [401, 403, 400]) {
    let calls = 0
    await assert.rejects(
      () => runChatgptDowngradeProbe({
        requestedModel: 'gpt-6.3-astra',
        maxAttempts: 3,
        retryDelayMs: 0,
        forwardRequest: async () => {
          calls++
          return new Response('nope', { status })
        },
      }),
      /failed with HTTP|nope|HTTP/,
    )
    assert.equal(calls, 1, `HTTP ${status} must not retry`)
  }
})

await check('active probe: exhausted empty/network retries throw', async () => {
  let emptyCalls = 0
  await assert.rejects(
    () => runChatgptDowngradeProbe({
      requestedModel: 'gpt-6.3-astra',
      maxAttempts: 2,
      retryDelayMs: 0,
      forwardRequest: async () => {
        emptyCalls++
        return probeResponse(sse([{ type: 'response.created', response: { model: 'gpt-6.3-astra' } }]))
      },
    }),
    /empty completion/,
  )
  assert.equal(emptyCalls, 2)

  let netCalls = 0
  await assert.rejects(
    () => runChatgptDowngradeProbe({
      requestedModel: 'gpt-6.3-astra',
      maxAttempts: 3,
      retryDelayMs: 0,
      forwardRequest: async () => {
        netCalls++
        throw new Error('network down')
      },
    }),
    /network down/,
  )
  assert.equal(netCalls, 3)
})

await check('active probe: aborted signal throws immediately without retry', async () => {
  let calls = 0
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => runChatgptDowngradeProbe({
      requestedModel: 'gpt-6.3-astra',
      maxAttempts: 3,
      retryDelayMs: 0,
      signal: ac.signal,
      forwardRequest: async () => {
        calls++
        return answerResponse('21')
      },
    }),
  )
  assert.equal(calls, 0)
})

await check('active probe: hard engine_ids and response.model mismatches return on attempt 1', async () => {
  let calls1 = 0
  const r1 = await runChatgptDowngradeProbe({
    requestedModel: 'gpt-6.3-astra',
    maxAttempts: 3,
    retryDelayMs: 0,
    forwardRequest: async () => {
      calls1++
      return probeResponse(
        sse([{
          type: 'response.completed',
          timing_metrics: { engine_ids: 'gpt56lun' },
          response: { model: 'gpt-5.6-luna', usage: { output_tokens_details: { reasoning_tokens: 300 } } },
        }]),
      )
    },
  })
  assert.equal(calls1, 1)
  assert.equal(r1.downgraded, true)
  assert.equal(r1.actualModel, 'gpt-5.6-luna')
  assert.equal(r1.reason, 'engine_ids_downgrade')

  let calls2 = 0
  const r2 = await runChatgptDowngradeProbe({
    requestedModel: 'gpt-6.3-astra',
    maxAttempts: 3,
    retryDelayMs: 0,
    forwardRequest: async () => {
      calls2++
      return probeResponse(
        sse([
          { type: 'response.created', response: { model: 'gpt-5.4-mini' } },
          {
            type: 'response.completed',
            response: {
              model: 'gpt-5.4-mini',
              usage: { completion_tokens_details: { reasoning_tokens: 300 } },
            },
          },
        ]),
      )
    },
  })
  assert.equal(calls2, 1)
  assert.equal(r2.downgraded, true)
  assert.equal(r2.actualModel, 'gpt-5.4-mini')
  assert.equal(r2.reason, 'response_model_mismatch')
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail > 0 ? 1 : 0)
