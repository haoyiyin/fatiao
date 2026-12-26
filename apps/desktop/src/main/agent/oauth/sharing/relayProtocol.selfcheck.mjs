/**
 * Selfcheck: bidirectional relay protocol adapter — all 6
 * (openai|anthropic) x (openai-completions|anthropic-messages|openai-responses)
 * pairs, streaming & non-streaming, tool calls, usage, abort, size cap,
 * error mapping, and ACP tool_calls usage chunk.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/relayProtocol.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { executeRelayDispatch, RelayDispatchError, MAX_RELAY_RESPONSE_BYTES, translateToResponses, translateOpenAIToAnthropic, translateAnthropicToOpenAI, sanitizeRelayError } from './relayProtocol.ts'
import { cacheThinkingSignature, lookupThinkingSignature, clearThinkingSignatureCache } from './relayProtocol.ts'

let n = 0
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++ }
const ok = (v, m) => { assert.ok(v, m); n++ }
const deep = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++ }

function sseRes(frames, status = 200) {
  const body = frames.map((f) => (f.endsWith('\n\n') ? f : f + '\n\n')).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}
function jsonRes(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } }) }

async function run({ vendor, nativeApi, stream, body, responder, catalogModelId = 'cat-model', upstreamModelId = 'up-1' }) {
  const chunks = []
  let seenPath = '', seenBody = null
  const result = await executeRelayDispatch({
    vendor, nativeApi, catalogModelId, upstreamModelId,
    requestBody: body, signal: new AbortController().signal,
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async ({ path, body: b }) => { seenPath = path; seenBody = JSON.parse(new TextDecoder().decode(b)); return responder(path, seenBody) },
    onChunk: (f) => chunks.push(f),
  })
  return { result, chunks, seenPath, seenBody }
}

const anthReq = { model: 'cat-model', system: 'sys', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, stream: false }
const oaiReq = { model: 'cat-model', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }], stream: false }

// 1 openai -> openai-completions passthrough non-stream
{
  const { result, seenBody, seenPath } = await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: false, body: oaiReq,
    responder: () => jsonRes({ id: 'x', choices: [{ message: { role: 'assistant', content: 'yo' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } } }) })
  eq(seenPath, '/v1/chat/completions'); eq(seenBody.model, 'up-1')
  deep(result.usage, { input_tokens: 8, output_tokens: 5, cache_read_tokens: 2, cache_write_tokens: 0 })
  eq(result.body.choices[0].message.content, 'yo')
}
// 1b streaming passthrough + [DONE] stripped, usage chunk passed
{
  const { chunks, result, seenBody } = await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: true, body: { ...oaiReq, stream: true },
    responder: () => sseRes(['data: {"id":"x","choices":[{"delta":{"content":"h"}}]}', 'data: {"id":"x","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}', 'data: [DONE]']) })
  eq(seenBody.stream_options.include_usage, true)
  ok(chunks.length === 2 && !chunks.some((c) => c.includes('[DONE]')), 'DONE stripped')
  eq(result.usage.input_tokens, 3)
}
// 2 anthropic -> anthropic-messages passthrough non-stream + stream
{
  const { result } = await run({ vendor: 'anthropic', nativeApi: 'anthropic-messages', stream: false, body: anthReq,
    responder: () => jsonRes({ id: 'm', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } }) })
  deep(result.usage, { input_tokens: 7, output_tokens: 4, cache_read_tokens: 1, cache_write_tokens: 2 })
  const s = await run({ vendor: 'anthropic', nativeApi: 'anthropic-messages', stream: true, body: { ...anthReq, stream: true },
    responder: () => sseRes(['event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":7,"output_tokens":0}}}', 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"h"}}', 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}', 'event: message_stop\ndata: {"type":"message_stop"}']) })
  ok(s.chunks.some((c) => c.includes('message_stop')), 'anthropic passthrough keeps message_stop')
  eq(s.result.usage.output_tokens, 4)
}
// 3 openai -> anthropic-messages (request translation + response translation, tool call)
{
  const { result, seenBody, seenPath } = await run({ vendor: 'openai', nativeApi: 'anthropic-messages', stream: false,
    body: { model: 'cat-model', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'res' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }], stream: false },
    responder: () => jsonRes({ id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'f', input: { a: 2 } }], stop_reason: 'tool_use', usage: { input_tokens: 9, output_tokens: 3 } }) })
  eq(seenPath, '/v1/messages'); eq(seenBody.system, 'S'); eq(seenBody.model, 'up-1')
  ok(seenBody.messages.some((m) => m.content.some((b) => b.type === 'tool_result')), 'tool_result translated')
  ok(seenBody.messages.some((m) => m.content.some((b) => b.type === 'tool_use')), 'tool_use translated')
  eq(result.body.choices[0].message.tool_calls[0].function.name, 'f')
  eq(result.usage.input_tokens, 9)
}
// 3b openai -> anthropic streaming
{
  const { chunks, result } = await run({ vendor: 'openai', nativeApi: 'anthropic-messages', stream: true, body: { ...oaiReq, stream: true },
    responder: () => sseRes(['data: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":5}}}', 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"h"}}', 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}', 'data: {"type":"message_stop"}']) })
  // Anthropic frames use event: name; our fake frames omitted it — parser handles data-only too.
  ok(chunks.some((c) => c.includes('"content":"h"')), 'anthropic text -> chat chunk')
  eq(result.usage.input_tokens, 5)
}
// 3c openai vendor + anthropic-messages streaming emits an initial assistant role delta
{
  const { chunks, result } = await run({ vendor: 'openai', nativeApi: 'anthropic-messages', stream: true, body: { ...oaiReq, stream: true },
    responder: () => sseRes([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":5}}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ]) })
  const parsed = chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)))
  const roleChunks = parsed.filter((ch) => ch.choices?.[0]?.delta?.role === 'assistant')
  eq(roleChunks.length, 1)
  eq(roleChunks[0].choices[0].delta.content, '')
  const roleIdx = parsed.findIndex((ch) => ch.choices?.[0]?.delta?.role === 'assistant')
  const contentIdx = parsed.findIndex((ch) => ch.choices?.[0]?.delta?.content === 'hello')
  ok(roleIdx >= 0 && contentIdx > roleIdx, 'assistant role delta precedes content delta')
  ok(parsed.some((ch) => ch.choices?.[0]?.finish_reason === 'stop'), 'finish chunk preserved')
  ok(parsed.some((ch) => ch.usage && ch.usage.completion_tokens === 2), 'usage chunk preserved')
  eq(result.usage.input_tokens, 5)
}
// 4 anthropic -> openai-completions non-stream (tool_use out)
{
  const { result, seenBody } = await run({ vendor: 'anthropic', nativeApi: 'openai-completions', stream: false, body: anthReq,
    responder: () => jsonRes({ id: 'x', choices: [{ message: { content: 'yo', tool_calls: [{ id: 'c', type: 'function', function: { name: 'g', arguments: '{"x":1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 6, completion_tokens: 2 } }) })
  eq(seenBody.system, undefined); eq(seenBody.messages[0].role, 'system')
  eq(result.body.content.find((b) => b.type === 'tool_use').name, 'g')
  eq(result.body.stop_reason, 'tool_use')
}
// 4b anthropic -> openai streaming: openai SSE upstream -> anthropic chunks
{
  const { chunks, result } = await run({ vendor: 'anthropic', nativeApi: 'openai-completions', stream: true, body: { ...anthReq, stream: true },
    responder: () => sseRes(['data: {"id":"x","choices":[{"delta":{"content":"A"}}]}', 'data: {"id":"x","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":1}}']) })
  ok(chunks.some((c) => c.includes('message_start')), 'chat->anthropic message_start')
  ok(chunks.some((c) => c.includes('message_stop')), 'chat->anthropic message_stop synthesized')
  eq(result.usage.input_tokens, 4)
}
// 5 openai -> openai-responses non-stream aggregated
const responsesFrames = [
  'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call1","name":"f","arguments":""}}',
  'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"call1","delta":"{\\"a\\":1}"}',
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}',
  'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","usage":{"input_tokens":11,"output_tokens":6,"input_tokens_details":{"cached_tokens":3}}}}',
]
{
  const { result, seenPath } = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: false, body: oaiReq, responder: () => sseRes(responsesFrames) })
  eq(seenPath, '/responses')
  eq(result.body.choices[0].message.tool_calls[0].function.name, 'f')
  deep(result.usage, { input_tokens: 8, output_tokens: 6, cache_read_tokens: 3, cache_write_tokens: 0 })
}
{
  const { chunks, result } = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: true, body: { ...oaiReq, stream: true }, responder: () => sseRes(responsesFrames) })
  ok(chunks.some((c) => c.includes('"content":"hi"')), 'responses text -> chat chunk')
  ok(chunks.some((c) => c.includes('tool_calls')), 'responses fn -> tool_calls chunk')
  ok(!chunks.some((c) => c.includes('[DONE]')), 'no DONE chunk')
  eq(result.usage.output_tokens, 6)
}
// 6 anthropic -> openai-responses
{
  const { result, seenBody } = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: false, body: anthReq, responder: () => sseRes(responsesFrames) })
  eq(seenBody.instructions, 'sys')
  eq(result.body.content.find((b) => b.type === 'tool_use').name, 'f')
  const s = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: true, body: { ...anthReq, stream: true }, responder: () => sseRes(responsesFrames) })
  ok(s.chunks.some((c) => c.includes('message_stop')), 'responses -> anthropic message_stop')
  ok(s.chunks.some((c) => c.includes('text_delta') && c.includes('hi')), 'responses -> anthropic text_delta')
}
// error mapping
async function expectCode(code, responder, vendor = 'openai', nativeApi = 'openai-completions', body = oaiReq) {
  let err
  try { await run({ vendor, nativeApi, stream: false, body, responder }) } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, `RelayDispatchError for ${code}`)
  eq(err.code, code)
}
await expectCode('busy', () => jsonRes({}, 429))
await expectCode('invalid_request', () => jsonRes({}, 400))
await expectCode('provider_unavailable', () => jsonRes({}, 401))
await expectCode('provider_unavailable', () => jsonRes({}, 404))
await expectCode('provider_unavailable', () => jsonRes({ error: { message: 'model_not_supported' } }, 400))
await expectCode('upstream_timeout', () => jsonRes({}, 408))
await expectCode('invalid_request', () => jsonRes({}, 422))
await expectCode('upstream_error', () => jsonRes({}, 418))
await expectCode('upstream_error', () => jsonRes({}, 503))
// 401 refresh-once then success
{
  let calls = 0
  const chunks = []
  const res = await executeRelayDispatch({
    vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq,
    signal: new AbortController().signal, getCredential: async () => ({ access: 'old' }),
    refreshCredentialOnce: async () => ({ access: 'new' }),
    callAdapter: async () => { calls++; return calls === 1 ? jsonRes({}, 401) : jsonRes({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
    onChunk: (f) => chunks.push(f),
  })
  eq(calls, 2); eq(res.usage.input_tokens, 1)
}
// abort propagation
{
  const ctrl = new AbortController(); ctrl.abort()
  let err
  try { await executeRelayDispatch({ vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq, signal: ctrl.signal, getCredential: async () => ({}), callAdapter: async ({ signal }) => { assert.ok(signal.aborted); return jsonRes({}) } }) } catch (e) { err = e }
  ok(err && (err.code === 'cancelled' || err.code === 'upstream_timeout'), 'abort maps to cancelled/timeout')
}
// max size
{
  let err
  try {
    await executeRelayDispatch({ vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq, signal: new AbortController().signal, getCredential: async () => ({}), callAdapter: async () => new Response('x'.repeat(1024), { status: 200 }), maxBytes: 10 })
  } catch (e) { err = e }
  eq(err.code, 'response_too_large')
}
// missing usage on stream -> upstream_error (never fabricate)
await expectCode('upstream_error', () => sseRes(['data: {"id":"x","choices":[{"delta":{"content":"hi"}}]}']), 'openai', 'openai-completions', { ...oaiReq, stream: true })
// ACP tool_calls usage chunk: read pool source and assert usage send is outside else-branch; behavioral shape mirrors pool output.
{
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../../acp/acpSessionPool.ts', import.meta.url), 'utf8')
  // usage chunk must appear AFTER the tool_calls branch closes (not nested in else)
  const toolIdx = src.indexOf("'tool_calls'")
  const usageIdx = src.indexOf('if (withUsage && outcome.usage)', toolIdx)
  ok(usageIdx > toolIdx, 'ACP usage chunk exists after tool_calls branch')
  const slice = src.slice(toolIdx, usageIdx)
  ok(slice.includes('} else {', ), 'else branch present before dedented usage')
  // the dedented usage block is NOT inside else: it follows the else close
  ok(src.slice(0, usageIdx).trimEnd().endsWith('}'), 'usage dedented after else close')
}
eq(MAX_RELAY_RESPONSE_BYTES, 4 * 1024 * 1024)
// reasoning_effort / thinking budget / include / prompt_cache_key forwarding
{
  const out = translateToResponses({ messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high', prompt_cache_key: 'pc-1' }, 'up', 'openai')
  eq(out.reasoning.effort, 'high')
  ok(out.include.includes('reasoning.encrypted_content'), 'responses include encrypted reasoning')
  eq(out.prompt_cache_key, 'pc-1')
  const derived = translateToResponses({ messages: [{ role: 'user', content: 'hi' }], session_id: 'sess-abc' }, 'up', 'openai')
  eq(derived.prompt_cache_key, 'sess-abc', 'session id derives stable prompt_cache_key')
  const nestedReasoning = translateToResponses({ messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'medium' } }, 'up', 'openai')
  eq(nestedReasoning.reasoning.effort, 'medium')

  const low = translateToResponses({ system: 's', messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 1024 } }, 'up', 'anthropic')
  eq(low.reasoning.effort, 'low')
  const medium = translateToResponses({ system: 's', messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 4096 } }, 'up', 'anthropic')
  eq(medium.reasoning.effort, 'medium')
  const high = translateToResponses({ system: 's', messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 16000 } }, 'up', 'anthropic')
  eq(high.reasoning.effort, 'high')
  const cfg = translateToResponses({ system: 's', messages: [{ role: 'user', content: 'hi' }], output_config: { effort: 'high' } }, 'up', 'anthropic')
  eq(cfg.reasoning.effort, 'high')
}
// translateAnthropicToOpenAI: prompt_cache_key and reasoning_effort forwarding
{
  const explicit = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], prompt_cache_key: 'pc-anth-1' }, 'up')
  eq(explicit.prompt_cache_key, 'pc-anth-1', 'anthropic->openai forwards explicit prompt_cache_key')
  const derived = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], metadata: { user_id: 'user-anth-1' } }, 'up')
  eq(derived.prompt_cache_key, 'user-anth-1', 'anthropic->openai derives prompt_cache_key from metadata.user_id')
  const fromSession = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], session_id: 'sess-anth-1' }, 'up')
  eq(fromSession.prompt_cache_key, 'sess-anth-1', 'anthropic->openai derives prompt_cache_key via deriveRelaySessionKey')

  const fromConfig = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], output_config: { effort: 'high' } }, 'up')
  eq(fromConfig.reasoning_effort, 'high', 'anthropic->openai forwards output_config.effort')
  const fromBudgetLow = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 1024 } }, 'up')
  eq(fromBudgetLow.reasoning_effort, 'low', 'anthropic->openai maps thinking budget 1024 to low')
  const fromBudgetMedium = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 4096 } }, 'up')
  eq(fromBudgetMedium.reasoning_effort, 'medium', 'anthropic->openai maps thinking budget 4096 to medium')
  const fromBudgetHigh = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 16000 } }, 'up')
  eq(fromBudgetHigh.reasoning_effort, 'high', 'anthropic->openai maps thinking budget 16000 to high')

  const bare = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: 'hi' }] }, 'up')
  eq(bare.prompt_cache_key, undefined, 'anthropic->openai omits prompt_cache_key when absent')
  eq(bare.reasoning_effort, undefined, 'anthropic->openai omits reasoning_effort when absent')
  ok(!('prompt_cache_key' in bare), 'anthropic->openai does not set prompt_cache_key key')
  ok(!('reasoning_effort' in bare), 'anthropic->openai does not set reasoning_effort key')
}
// preserve historical encrypted reasoning items
{
  const item = { type: 'reasoning', encrypted_content: 'enc-123', summary: [{ type: 'summary_text', text: 'x' }] }
  const out = translateToResponses({
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', reasoning: [item] },
      { role: 'user', content: 'again' },
    ],
  }, 'up', 'openai')
  ok(out.input.some((i) => i.type === 'reasoning' && i.encrypted_content === 'enc-123'), 'encrypted reasoning item preserved')
  const out2 = translateToResponses({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', reasoning_items: [item] }] }, 'up', 'openai')
  ok(out2.input.some((i) => i.type === 'reasoning' && i.encrypted_content === 'enc-123'), 'reasoning_items preserved')
}
// OpenAI-protocol client calling Anthropic: response caches signature, next turn restores it
{
  clearThinkingSignatureCache()
  const sessionKey = 'sess-relay-sig'
  const first = await run({
    vendor: 'openai', nativeApi: 'anthropic-messages', stream: false,
    body: { model: 'cat-model', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, prompt_cache_key: sessionKey },
    responder: () => jsonRes({
      id: 'm1',
      content: [
        { type: 'thinking', thinking: 'relay thought', signature: 'sig-relay-1' },
        { type: 'text', text: 'answer' },
      ],
      usage: { input_tokens: 5, output_tokens: 3 },
    }),
  })
  eq(first.result.usage.input_tokens, 5)
  eq(lookupThinkingSignature(sessionKey, 'relay thought'), 'sig-relay-1', 'anthropic response signature cached')
  const second = await run({
    vendor: 'openai', nativeApi: 'anthropic-messages', stream: false,
    body: {
      model: 'cat-model',
      max_tokens: 100,
      prompt_cache_key: sessionKey,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'answer', reasoning_content: 'relay thought' },
        { role: 'user', content: 'again' },
      ],
    },
    responder: () => jsonRes({ id: 'm2', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 2 } }),
  })
  const assistant = second.seenBody.messages.find((m) => m.role === 'assistant')
  const thinkingBlock = assistant.content.find((b) => b.type === 'thinking')
  ok(thinkingBlock, 'reasoning_content translated to thinking block')
  eq(thinkingBlock.thinking, 'relay thought')
  eq(thinkingBlock.signature, 'sig-relay-1', 'cached signature restored on next turn')
}
// onUpstreamResponse callback observes 429 and 200 responses with provider id
{
  const seen = []
  let err
  try {
    await executeRelayDispatch({
      vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u',
      requestBody: oaiReq, signal: new AbortController().signal, getCredential: async () => ({}),
      providerId: 'prov-x',
      callAdapter: async () => jsonRes({}, 429),
      onUpstreamResponse: (info) => { seen.push({ providerId: info.providerId, status: info.status, headers: info.headers, hasResponse: info.response instanceof Response }) },
    })
  } catch (e) { err = e }
  eq(err?.code, 'busy')
  eq(seen.length, 1)
  eq(seen[0].providerId, 'prov-x')
  eq(seen[0].status, 429)
  ok(seen[0].headers instanceof Headers)
  eq(seen[0].hasResponse, true)

  const seen2 = []
  const okRes = await executeRelayDispatch({
    vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u',
    requestBody: oaiReq, signal: new AbortController().signal, getCredential: async () => ({}),
    providerId: 'prov-y',
    callAdapter: async () => jsonRes({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    onUpstreamResponse: async (info) => { seen2.push(info.status) },
  })
  eq(okRes.usage.input_tokens, 1)
  deep(seen2, [200])
}
// Merging consecutive tool/user messages (Issue #61)
{
  const translated = translateOpenAIToAnthropic({
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'b', arguments: '{}' } },
        { id: 'c3', type: 'function', function: { name: 'c', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: 'r1' },
      { role: 'tool', tool_call_id: 'c2', content: 'r2' },
      { role: 'tool', tool_call_id: 'c3', content: 'r3' },
    ],
  }, 'claude-sonnet-5-5')
  const userTurn = translated.messages[2]
  eq(translated.messages.length, 3, 'parallel tool results produce ONE user message')
  eq(userTurn.role, 'user')
  eq(userTurn.content.length, 3, 'all 3 tool_result blocks in one user message')
  deep(userTurn.content.map((b) => b.tool_use_id), ['c1', 'c2', 'c3'], 'tool_result order preserved')
  ok(userTurn.content.every((b) => b.type === 'tool_result'), 'all blocks are tool_result')
}
{
  const translated = translateOpenAIToAnthropic({
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'b', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: 'r1' },
      { role: 'tool', tool_call_id: 'c2', content: 'r2' },
      { role: 'user', content: 'follow up' },
    ],
  }, 'claude-sonnet-5-5')
  const userTurn = translated.messages[2]
  eq(translated.messages.length, 3, 'tool results + trailing user text merge into ONE user message')
  eq(userTurn.role, 'user')
  deep(userTurn.content.map((b) => b.type), ['tool_result', 'tool_result', 'text'], 'tool_result blocks precede trailing text')
  eq(userTurn.content[2].text, 'follow up')
}
// DeepSeek thinking-mode assistant tool_use injection (Issue #61)
for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
  const translated = translateOpenAIToAnthropic({
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } }] },
    ],
  }, model)
  const assistant = translated.messages[1]
  eq(assistant.content[0].type, 'thinking', `${model}: thinking block prepended`)
  eq(assistant.content[0].thinking, '')
  ok(assistant.content.some((b) => b.type === 'tool_use'), `${model}: tool_use retained after thinking`)
}
{
  const translated = translateOpenAIToAnthropic({
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } }] },
    ],
  }, 'claude-sonnet-5-5')
  const assistant = translated.messages[1]
  ok(!assistant.content.some((b) => b.type === 'thinking'), 'non-DeepSeek model does not inject empty thinking block')
}
// assistant reasoning_content + tool_calls keeps single thinking block + cached signature
{
  clearThinkingSignatureCache()
  const sessionKey = 'sess-think-sig'
  cacheThinkingSignature(sessionKey, 'deep thought', 'sig-think-1')
  const translated = translateOpenAIToAnthropic({
    prompt_cache_key: sessionKey,
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'calling', reasoning_content: 'deep thought', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } }] },
    ],
  }, 'deepseek-flash')
  const assistant = translated.messages[1]
  const thinkBlocks = assistant.content.filter((b) => b.type === 'thinking')
  eq(thinkBlocks.length, 1, 'no duplicate thinking block when reasoning_content present')
  eq(thinkBlocks[0].thinking, 'deep thought')
  eq(thinkBlocks[0].signature, 'sig-think-1', 'cached signature preserved')
}
// HTTP 400 preserves invalid_request code while carrying sanitized upstream reason
{
  let err
  try {
    await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: false, body: oaiReq,
      responder: () => jsonRes({ error: { message: 'messages.2.content: field\n  required' } }, 400) })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, '400 throws RelayDispatchError')
  eq(err.code, 'invalid_request')
  ok(err.message.startsWith('invalid_request:'), 'message carries invalid_request prefix')
  ok(err.message.includes('messages.2.content'), 'message carries sanitized upstream detail')
  ok(!/\n/.test(err.message), 'upstream detail whitespace collapsed')
}

// Codex Responses duplicate ghost tool calls: output_item.added/done keyed by id (fc_*) while
// function_call_arguments.* carries item_id (fc_*), not call_id (call_*).
const codexToolFrames = [
  'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"ping","arguments":""}}',
  'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"msg\\":\\"hi\\"}"}',
  'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"ping","arguments":"{\\"msg\\":\\"hi\\"}"}}',
  'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"ping","arguments":"{\\"msg\\":\\"hi\\"}"}],"usage":{"input_tokens":11,"output_tokens":6}}}',
]
{
  const { result } = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: false, body: oaiReq, responder: () => sseRes(codexToolFrames) })
  const tcs = result.body.choices[0].message.tool_calls
  eq(tcs.length, 1, 'codex non-stream OpenAI has exactly one tool call (no ghost duplicate)')
  eq(tcs[0].id, 'call_1')
  eq(tcs[0].function.name, 'ping')
  eq(tcs[0].function.arguments, '{"msg":"hi"}')
}
{
  const { result } = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: false, body: anthReq, responder: () => sseRes(codexToolFrames) })
  const toolBlocks = result.body.content.filter((b) => b.type === 'tool_use')
  eq(toolBlocks.length, 1, 'codex non-stream Anthropic has exactly one tool_use block (no ghost duplicate)')
  eq(toolBlocks[0].id, 'call_1')
  eq(toolBlocks[0].name, 'ping')
}
// Parallel Codex Responses streaming: two items with distinct item ids vs call ids.
const codexParallelFrames = [
  'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"ping","arguments":""}}',
  'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"pong","arguments":""}}',
  'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"a\\":1}"}',
  'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_2","delta":"{\\"b\\":2}"}',
  'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"a\\":1}"}',
  'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_2","arguments":"{\\"b\\":2}"}',
  'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"ping","arguments":"{\\"a\\":1}"}}',
  'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"pong","arguments":"{\\"b\\":2}"}}',
  'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r2","status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"ping","arguments":"{\\"a\\":1}"},{"type":"function_call","id":"fc_2","call_id":"call_2","name":"pong","arguments":"{\\"b\\":2}"}],"usage":{"input_tokens":11,"output_tokens":6}}}',
]
{
  const { chunks } = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: true, body: { ...oaiReq, stream: true }, responder: () => sseRes(codexParallelFrames) })
  const parsed = chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)))
  const deltaChunks = parsed.filter((ch) => Array.isArray(ch.choices?.[0]?.delta?.tool_calls))
  const first = deltaChunks.flatMap((ch) => ch.choices[0].delta.tool_calls).filter((tc) => tc.function?.arguments === '{"a":1}')
  const second = deltaChunks.flatMap((ch) => ch.choices[0].delta.tool_calls).filter((tc) => tc.function?.arguments === '{"b":2}')
  eq(first.length, 1)
  eq(first[0].index, 0, 'first parallel item uses tool index 0')
  eq(second.length, 1)
  eq(second[0].index, 1, 'second parallel item delta uses tool index 1 (not 0)')
}
{
  const { chunks } = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: true, body: { ...anthReq, stream: true }, responder: () => sseRes(codexParallelFrames) })
  const starts = chunks
    .filter((c) => c.startsWith('event: content_block_start'))
    .map((c) => JSON.parse(c.split('\n').find((l) => l.startsWith('data: ')).slice(6)).content_block)
    .filter((b) => b.type === 'tool_use')
  eq(starts.length, 2, 'parallel codex stream emits exactly 2 tool_use blocks')
  deep(starts.map((b) => b.id), ['call_1', 'call_2'])
  deep(starts.map((b) => b.name), ['ping', 'pong'])
  ok(starts.every((b) => b.name !== ''), 'no empty-name duplicate tool_use block')
}
// Anthropic client stream translated to openai-completions requests usage and propagates it in message_delta.
{
  const { chunks, result, seenBody } = await run({
    vendor: 'anthropic', nativeApi: 'openai-completions', stream: true, body: { ...anthReq, stream: true },
    responder: () => sseRes([
      'data: {"id":"x","choices":[{"delta":{"content":"A"}}]}',
      'data: {"id":"x","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":1}}',
    ]),
  })
  deep(seenBody.stream_options, { include_usage: true }, 'anthropic->openai-completions streaming requests include_usage')
  eq(result.usage.input_tokens, 4)
  eq(result.usage.output_tokens, 1)
  const messageDelta = chunks
    .filter((c) => c.startsWith('event: message_delta'))
    .map((c) => JSON.parse(c.split('\n').find((l) => l.startsWith('data: ')).slice(6)))
    .pop()
  ok(messageDelta, 'message_delta emitted')
  eq(messageDelta.usage.input_tokens, 4)
  eq(messageDelta.usage.output_tokens, 1)
}


// openai-responses hardening: stateless store:false + disabled reasoning omission
{
  const out = translateToResponses({ messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }, 'up', 'openai')
  eq(out.store, false, 'responses request sets store:false')
  const none = translateToResponses({ messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' }, 'up', 'openai')
  eq(none.reasoning, undefined, 'reasoning_effort none omits reasoning')
  const off = translateToResponses({ messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'off' }, 'up', 'openai')
  eq(off.reasoning, undefined, 'reasoning_effort off omits reasoning')
  const disabled = translateToResponses({ system: 's', messages: [{ role: 'user', content: 'hi' }], output_config: { effort: 'disabled' } }, 'up', 'anthropic')
  eq(disabled.reasoning, undefined, 'output_config disabled omits reasoning')
  const stored = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: false, body: oaiReq, responder: () => sseRes(responsesFrames) })
  eq(stored.seenBody.store, false, 'executed responses upstream body carries store:false')
}

// response.incomplete terminal events: usage extraction + length/max_tokens finish
{
  const incompleteTextFrames = [
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}',
    'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"r-inc","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":12,"output_tokens":7}}}',
  ]
  const oaiNon = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: false, body: oaiReq, responder: () => sseRes(incompleteTextFrames) })
  eq(oaiNon.result.body.choices[0].finish_reason, 'length', 'incomplete OpenAI non-stream maps to length')
  eq(oaiNon.result.body.choices[0].message.content, 'partial')
  deep(oaiNon.result.usage, { input_tokens: 12, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0 }, 'incomplete OpenAI non-stream extracts real usage')

  const oaiStream = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: true, body: { ...oaiReq, stream: true }, responder: () => sseRes(incompleteTextFrames) })
  const oaiChunks = oaiStream.chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)))
  ok(oaiChunks.some((c) => c.choices?.[0]?.finish_reason === 'length'), 'incomplete OpenAI stream emits finish_reason length')
  eq(oaiStream.result.usage.input_tokens, 12, 'incomplete OpenAI stream usage input')
  eq(oaiStream.result.usage.output_tokens, 7, 'incomplete OpenAI stream usage output')

  const anthNon = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: false, body: anthReq, responder: () => sseRes(incompleteTextFrames) })
  eq(anthNon.result.body.stop_reason, 'max_tokens', 'incomplete Anthropic non-stream maps to max_tokens')
  eq(anthNon.result.body.content.find((b) => b.type === 'text')?.text, 'partial')
  deep(anthNon.result.usage, { input_tokens: 12, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0 }, 'incomplete Anthropic non-stream extracts real usage')

  const anthStream = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: true, body: { ...anthReq, stream: true }, responder: () => sseRes(incompleteTextFrames) })
  const anthEvents = anthStream.chunks
    .filter((c) => c.startsWith('event: message_delta'))
    .map((c) => JSON.parse(c.split('\n').find((l) => l.startsWith('data: ')).slice(6)))
  ok(anthEvents.some((e) => e.delta?.stop_reason === 'max_tokens'), 'incomplete Anthropic stream emits stop_reason max_tokens')
  eq(anthStream.result.usage.output_tokens, 7, 'incomplete Anthropic stream usage output')
  ok(anthStream.chunks.some((c) => c.includes('"text":"partial"') || c.includes('text_delta') && c.includes('partial')), 'incomplete Anthropic stream emits partial text')

  // status:'incomplete' on response.completed also counts as incomplete
  const statusIncompleteFrames = [
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r-inc2","status":"incomplete","output":[{"type":"function_call","call_id":"call_1","name":"f","arguments":"{}"}],"usage":{"input_tokens":3,"output_tokens":4}}}',
  ]
  const toolOai = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: false, body: oaiReq, responder: () => sseRes(statusIncompleteFrames) })
  eq(toolOai.result.body.choices[0].finish_reason, 'tool_calls', 'incomplete with tool calls keeps tool_calls')
  eq(toolOai.result.body.choices[0].message.tool_calls[0].function.name, 'f')
  const toolAnth = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: false, body: anthReq, responder: () => sseRes(statusIncompleteFrames) })
  eq(toolAnth.result.body.stop_reason, 'tool_use', 'incomplete with tool calls keeps tool_use')
  const toolOaiStream = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: true, body: { ...oaiReq, stream: true }, responder: () => sseRes(statusIncompleteFrames) })
  const toolChunks = toolOaiStream.chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)))
  ok(toolChunks.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls'), 'incomplete stream with tool calls keeps tool_calls finish')
}

// Relay usage carve-out: cached input tokens are carved out of inclusive OpenAI/Responses prompt counts.
{
  const heavyFrames = [
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r-heavy","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":1264,"input_tokens_details":{"cached_tokens":1152},"output_tokens":45}}}',
  ]
  const oaiNon = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: false, body: oaiReq, responder: () => sseRes(heavyFrames) })
  deep(oaiNon.result.usage, { input_tokens: 112, output_tokens: 45, cache_read_tokens: 1152, cache_write_tokens: 0 }, 'responses heavy cache usage carved')
  deep(oaiNon.result.body.usage, { prompt_tokens: 1264, completion_tokens: 45, total_tokens: 1309, prompt_tokens_details: { cached_tokens: 1152 } }, 'responses heavy cache OpenAI non-stream usage inclusive')
  const oaiStream = await run({ vendor: 'openai', nativeApi: 'openai-responses', stream: true, body: { ...oaiReq, stream: true }, responder: () => sseRes(heavyFrames) })
  const oaiUsageChunk = oaiStream.chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6))).find((c) => c.usage)
  ok(oaiUsageChunk, 'responses heavy cache stream usage chunk emitted')
  deep(oaiUsageChunk.usage, { prompt_tokens: 1264, completion_tokens: 45, total_tokens: 1309, prompt_tokens_details: { cached_tokens: 1152 } }, 'responses heavy cache OpenAI stream usage inclusive')
  const anthNon = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: false, body: anthReq, responder: () => sseRes(heavyFrames) })
  eq(anthNon.result.body.usage.input_tokens, 112, 'responses heavy cache Anthropic non-stream input uncached')
  eq(anthNon.result.body.usage.cache_read_input_tokens, 1152, 'responses heavy cache Anthropic non-stream cache read')
  const anthStream = await run({ vendor: 'anthropic', nativeApi: 'openai-responses', stream: true, body: { ...anthReq, stream: true }, responder: () => sseRes(heavyFrames) })
  const anthDelta = anthStream.chunks.filter((c) => c.startsWith('event: message_delta')).map((c) => JSON.parse(c.split('\n').find((l) => l.startsWith('data: ')).slice(6))).pop()
  ok(anthDelta, 'responses heavy cache Anthropic stream message_delta emitted')
  eq(anthDelta.usage.input_tokens, 112, 'responses heavy cache Anthropic stream input uncached')
  eq(anthDelta.usage.cache_read_input_tokens, 1152, 'responses heavy cache Anthropic stream cache read')
}
// DeepSeek prompt_cache_hit_tokens fallback
{
  const { result } = await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: false, body: oaiReq,
    responder: () => jsonRes({ id: 'x', choices: [{ message: { role: 'assistant', content: 'yo' }, finish_reason: 'stop' }], usage: { prompt_tokens: 200, prompt_cache_hit_tokens: 150, completion_tokens: 5 } }) })
  deep(result.usage, { input_tokens: 50, output_tokens: 5, cache_read_tokens: 150, cache_write_tokens: 0 }, 'deepseek prompt_cache_hit_tokens carved')
}
// 100% cache hit and cached_tokens > prompt_tokens clamping
{
  const full = await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: false, body: oaiReq,
    responder: () => jsonRes({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 100 } } }) })
  deep(full.result.usage, { input_tokens: 0, output_tokens: 1, cache_read_tokens: 100, cache_write_tokens: 0 }, '100% cache hit leaves zero uncached input')
  eq(full.result.body.usage.prompt_tokens, 100)
  eq(full.result.body.usage.prompt_tokens_details.cached_tokens, 100)
  const clamped = await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: false, body: oaiReq,
    responder: () => jsonRes({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 80 } } }) })
  deep(clamped.result.usage, { input_tokens: 0, output_tokens: 1, cache_read_tokens: 50, cache_write_tokens: 0 }, 'cached_tokens > prompt_tokens clamps cache read to prompt')
}
// Anthropic -> OpenAI translation emits inclusive prompt_tokens = input + cache_read + cache_write
{
  const { result } = await run({ vendor: 'openai', nativeApi: 'anthropic-messages', stream: false, body: oaiReq,
    responder: () => jsonRes({ id: 'm', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } }) })
  deep(result.body.usage, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 1 } }, 'anthropic -> openai inclusive prompt usage')
}
// Two-step stream usage merge: 100%-cache-hit update overwrites prior uncached input; output-only delta preserves input
{
  const { result } = await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: true, body: { ...oaiReq, stream: true },
    responder: () => sseRes([
      'data: {"id":"x","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":20}}}',
      'data: {"id":"x","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":100}}}',
    ]) })
  deep(result.usage, { input_tokens: 0, output_tokens: 2, cache_read_tokens: 100, cache_write_tokens: 0 }, '100% cache hit update clears prior input_tokens')
  const mergedInput = await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: true, body: { ...oaiReq, stream: true },
    responder: () => sseRes([
      'data: {"id":"x","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":20}}}',
      'data: {"id":"x","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":80}}}',
    ]) })
  deep(mergedInput.result.usage, { input_tokens: 20, output_tokens: 2, cache_read_tokens: 80, cache_write_tokens: 0 }, 'new input update replaces prior input trio')
  const anth = await run({ vendor: 'anthropic', nativeApi: 'anthropic-messages', stream: true, body: { ...anthReq, stream: true },
    responder: () => sseRes([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":7,"output_tokens":0,"cache_read_input_tokens":3}}}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ]) })
  deep(anth.result.usage, { input_tokens: 7, output_tokens: 4, cache_read_tokens: 3, cache_write_tokens: 0 }, 'output-only Anthropic message_delta preserves input counters')
}

// ── #69 relay hardening for Kimi (openai-completions) & MiniMax (anthropic-messages) ──
const parseAnthEvents = (chunks) => chunks
  .filter((c) => c.startsWith('event: '))
  .map((c) => {
    const lines = c.split('\n')
    const event = lines.find((l) => l.startsWith('event: '))?.slice(7) ?? ''
    const dataLine = lines.find((l) => l.startsWith('data: '))?.slice(6) ?? '{}'
    return { event, data: JSON.parse(dataLine) }
  })
const frameOf = (obj) => `data: ${JSON.stringify(obj)}`
const mmEventFrames = (opts = {}) => [
  `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_m', type: 'message', role: 'assistant', model: 'MiniMax-M4', content: [], usage: { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: 10, cache_creation_input_tokens: 3 } } })}`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think' } })}`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } })}`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":"x"}' } })}`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}`,
  `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: opts.stopReason === null ? {} : { stop_reason: opts.stopReason ?? 'tool_use' }, usage: { output_tokens: 4 } })}`,
  `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
]

// 1. openai-completions -> anthropic streaming multi-chunk tool_calls + trailing usage after finish_reason
{
  const { chunks, result } = await run({
    vendor: 'anthropic', nativeApi: 'openai-completions', stream: true,
    catalogModelId: 'kimi-k3.1-pro', upstreamModelId: 'k3.1-pro',
    body: { ...anthReq, stream: true, tools: [{ name: 'get_weather', description: 'w', input_schema: { type: 'object' } }] },
    responder: () => sseRes([
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] }),
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] }),
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] }),
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } } }),
    ]),
  })
  const events = parseAnthEvents(chunks)
  const toolStarts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use')
  eq(toolStarts.length, 1, 'multi-chunk tool_calls produce a single tool_use block')
  eq(toolStarts[0].data.content_block.id, 'call_1')
  eq(toolStarts[0].data.content_block.name, 'get_weather')
  const toolIdx = toolStarts[0].data.index
  const argDeltas = events.filter((e) => e.event === 'content_block_delta' && e.data.index === toolIdx && e.data.delta?.type === 'input_json_delta')
  eq(argDeltas.map((e) => e.data.delta.partial_json).join(''), '{"city":"Paris"}', 'continuation chunks concatenate input_json_delta')
  const messageDeltas = events.filter((e) => e.event === 'message_delta')
  eq(messageDeltas.length, 1, 'message_delta emitted once at EOF')
  eq(messageDeltas[0].data.delta.stop_reason, 'tool_use')
  eq(messageDeltas[0].data.usage.input_tokens, 60, 'trailing usage chunk populates uncached input_tokens')
  eq(messageDeltas[0].data.usage.cache_read_input_tokens, 40, 'trailing usage chunk populates cached tokens')
  eq(messageDeltas[0].data.usage.output_tokens, 20)
  eq(events.filter((e) => e.event === 'message_stop').length, 1, 'message_stop emitted once at EOF')
  deep(result.usage, { input_tokens: 60, output_tokens: 20, cache_read_tokens: 40, cache_write_tokens: 0 })
}

// 2. anthropic -> openai-completions: tool_result-only user turn emits no empty user message; thinking -> reasoning_content
{
  const body = {
    model: 'kimi-k3.1-pro', system: 'sys', max_tokens: 100, stream: false,
    tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'reason step' },
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' }] },
    ],
  }
  const { seenBody } = await run({
    vendor: 'anthropic', nativeApi: 'openai-completions', stream: false,
    catalogModelId: 'kimi-k3.1-pro', upstreamModelId: 'k3.1-pro',
    body,
    responder: () => jsonRes({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
  })
  ok(!seenBody.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.length === 0), 'tool_result-only user turn does not emit empty user message')
  eq(seenBody.messages.filter((m) => m.role === 'tool').length, 1, 'tool_result emitted as tool message')
  const assistant = seenBody.messages.find((m) => m.role === 'assistant')
  ok(assistant, 'assistant message translated')
  eq(assistant.reasoning_content, 'reason step', 'assistant thinking maps to reasoning_content')
  eq(assistant.content, 'checking', 'assistant thinking not concatenated into content')
  eq(assistant.tool_calls?.[0]?.function?.name, 'lookup')
  const direct = translateAnthropicToOpenAI({ messages: [{ role: 'user', content: [{ type: 'thinking', thinking: 'note' }] }] }, 'up')
  eq(direct.messages[0].content, 'note', 'non-assistant thinking keeps prior text behavior')
}

// 3. openai-completions streaming passthrough rewrites upstream model to catalog + carves cache usage
{
  const passthrough = await run({
    vendor: 'openai', nativeApi: 'openai-completions', stream: true,
    catalogModelId: 'kimi-k3.1-pro', upstreamModelId: 'k3.1-pro',
    body: { ...oaiReq, stream: true },
    responder: () => sseRes([
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [{ index: 0, delta: { content: 'hi' } }] }),
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [], usage: { prompt_tokens: 200, completion_tokens: 5, prompt_cache_hit_tokens: 150 } }),
    ]),
  })
  const parsed = passthrough.chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)))
  ok(parsed.every((c) => c.model === 'kimi-k3.1-pro'), 'passthrough streaming chunks rewrite upstream model to catalog')
  deep(passthrough.result.usage, { input_tokens: 50, output_tokens: 5, cache_read_tokens: 150, cache_write_tokens: 0 }, 'prompt_cache_hit_tokens carved in passthrough stream')

  const cachedShadow = await run({
    vendor: 'openai', nativeApi: 'openai-completions', stream: true,
    catalogModelId: 'kimi-k3.1-pro', upstreamModelId: 'k3.1-pro',
    body: { ...oaiReq, stream: true },
    responder: () => sseRes([
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [{ index: 0, delta: { content: 'hi' } }] }),
      frameOf({ id: 'x', model: 'k3.1-pro', choices: [], usage: { prompt_tokens: 80, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 30 } } }),
    ]),
  })
  deep(cachedShadow.result.usage, { input_tokens: 50, output_tokens: 3, cache_read_tokens: 30, cache_write_tokens: 0 }, 'cached_tokens carved in passthrough stream')
  ok(
    cachedShadow.chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6))).every((c) => c.model === 'kimi-k3.1-pro'),
    'usage-only passthrough chunk also rewrites model',
  )
}

// 4. anthropic-messages (MiniMax shape) <-> openai & anthropic, non-stream + stream, thinking/tools/cache usage
{
  const nonStream = await run({
    vendor: 'openai', nativeApi: 'anthropic-messages', stream: false,
    catalogModelId: 'minimax-m4', upstreamModelId: 'MiniMax-M4',
    body: { ...oaiReq, stream: false, tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] },
    responder: () => jsonRes({
      id: 'msg_m', type: 'message', role: 'assistant', model: 'MiniMax-M4',
      content: [
        { type: 'thinking', thinking: 'mm thought', signature: 'sig-mm' },
        { type: 'text', text: 'answer' },
        { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 3 },
    }),
  })
  eq(nonStream.seenBody.model, 'MiniMax-M4')
  eq(nonStream.result.body.model, 'minimax-m4')
  eq(nonStream.result.body.choices[0].message.reasoning_content, 'mm thought')
  eq(nonStream.result.body.choices[0].message.content, 'answer')
  eq(nonStream.result.body.choices[0].message.tool_calls[0].id, 'toolu_1')
  eq(nonStream.result.body.choices[0].finish_reason, 'tool_calls')
  deep(nonStream.result.usage, { input_tokens: 20, output_tokens: 4, cache_read_tokens: 10, cache_write_tokens: 3 }, 'MiniMax non-stream cache usage extracted')
  eq(nonStream.result.body.usage.prompt_tokens, 33)
  eq(nonStream.result.body.usage.prompt_tokens_details.cached_tokens, 10)

  const streamWithTool = await run({
    vendor: 'openai', nativeApi: 'anthropic-messages', stream: true,
    catalogModelId: 'minimax-m4', upstreamModelId: 'MiniMax-M4',
    body: { ...oaiReq, stream: true },
    responder: () => sseRes(mmEventFrames({ stopReason: 'tool_use' })),
  })
  const parsedStream = streamWithTool.chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)))
  ok(parsedStream.some((c) => c.choices?.[0]?.delta?.reasoning_content === 'think'), 'MiniMax stream emits reasoning_content')
  const toolDeltaChunks = parsedStream.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])
  ok(toolDeltaChunks.some((tc) => tc.id === 'toolu_1' && tc.function?.name === 'lookup'), 'MiniMax stream emits tool_calls id/name')
  ok(toolDeltaChunks.some((tc) => String(tc.function?.arguments ?? '').includes('{"q":"x"}')), 'MiniMax stream emits tool_calls arguments delta')
  ok(parsedStream.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls'), 'MiniMax stream maps stop_reason tool_use to tool_calls')
  const usageChunk = parsedStream.find((c) => c.usage)
  deep(usageChunk.usage, { prompt_tokens: 33, completion_tokens: 4, total_tokens: 37, prompt_tokens_details: { cached_tokens: 10 } }, 'MiniMax stream usage includes cache tokens')
  deep(streamWithTool.result.usage, { input_tokens: 20, output_tokens: 4, cache_read_tokens: 10, cache_write_tokens: 3 }, 'MiniMax stream cache usage extracted')

  const streamFallback = await run({
    vendor: 'openai', nativeApi: 'anthropic-messages', stream: true,
    catalogModelId: 'minimax-m4', upstreamModelId: 'MiniMax-M4',
    body: { ...oaiReq, stream: true },
    responder: () => sseRes(mmEventFrames({ stopReason: null })),
  })
  const parsedFallback = streamFallback.chunks.filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)))
  ok(parsedFallback.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls'), 'message_stop fallback derives tool_calls from toolIndexByKey')
  deep(streamFallback.result.usage, { input_tokens: 20, output_tokens: 4, cache_read_tokens: 10, cache_write_tokens: 3 })

  const anthBody = { model: 'minimax-m4', system: 's', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] }
  const anthNon = await run({
    vendor: 'anthropic', nativeApi: 'anthropic-messages', stream: false,
    catalogModelId: 'minimax-m4', upstreamModelId: 'MiniMax-M4',
    body: anthBody,
    responder: () => jsonRes({
      id: 'msg_m', type: 'message', role: 'assistant', model: 'MiniMax-M4',
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'text', text: 'hi' },
        { type: 'tool_use', id: 'toolu_1', name: 'f', input: { a: 1 } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 3 },
    }),
  })
  eq(anthNon.seenBody.model, 'MiniMax-M4')
  eq(anthNon.result.body.model, 'minimax-m4')
  eq(anthNon.result.body.content.find((b) => b.type === 'thinking')?.thinking, 'plan')
  eq(anthNon.result.body.content.find((b) => b.type === 'tool_use')?.name, 'f')
  deep(anthNon.result.usage, { input_tokens: 20, output_tokens: 4, cache_read_tokens: 10, cache_write_tokens: 3 }, 'Anthropic passthrough non-stream cache usage extracted')

  const anthStream = await run({
    vendor: 'anthropic', nativeApi: 'anthropic-messages', stream: true,
    catalogModelId: 'minimax-m4', upstreamModelId: 'MiniMax-M4',
    body: { ...anthBody, stream: true },
    responder: () => sseRes(mmEventFrames({ stopReason: 'tool_use' })),
  })
  const anthStreamEvents = parseAnthEvents(anthStream.chunks)
  const anthStart = anthStreamEvents.find((e) => e.event === 'message_start')
  eq(anthStart?.data?.message?.model, 'minimax-m4', 'Anthropic SSE passthrough rewrites message_start.model to catalog id')
  deep(anthStart?.data?.message?.usage, { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: 10, cache_creation_input_tokens: 3 }, 'Anthropic SSE passthrough preserves message_start usage')
  ok(anthStream.chunks.some((c) => c.includes('message_stop')), 'anthropic passthrough keeps message_stop')
  ok(anthStream.chunks.some((c) => c.includes('tool_use') && c.includes('toolu_1')), 'anthropic passthrough keeps tool_use block')
  ok(anthStream.chunks.some((c) => c.includes('thinking_delta')), 'anthropic passthrough keeps thinking_delta')
  const anthStartIdx = anthStreamEvents.findIndex((e) => e.event === 'message_start')
  const anthDeltaIdx = anthStreamEvents.findIndex((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'thinking_delta')
  ok(anthStartIdx === 0 && anthDeltaIdx > anthStartIdx, 'Anthropic SSE passthrough preserves subsequent events in order')
  deep(anthStream.result.usage, { input_tokens: 20, output_tokens: 4, cache_read_tokens: 10, cache_write_tokens: 3 }, 'Anthropic passthrough stream cache usage extracted')
}

// D1: structured diagnostic metadata on RelayDispatchError
{
  const statusCases = [
    { status: 401, body: {}, code: 'provider_unavailable', errorClass: 'oauth_unauthorized', retryable: false, message: 'provider_unavailable: upstream 401' },
    { status: 403, body: {}, code: 'provider_unavailable', errorClass: 'oauth_forbidden', retryable: false, message: 'provider_unavailable: upstream 403' },
    { status: 429, body: {}, code: 'busy', errorClass: 'upstream_rate_limited', retryable: true, message: 'busy: upstream 429' },
    { status: 400, body: { error: { message: 'model_not_supported' } }, code: 'provider_unavailable', errorClass: 'provider_400', retryable: true },
    { status: 400, body: { error: { message: 'Could not read request body.', type: 'invalid_request' } }, code: 'upstream_error', errorClass: 'upstream_body_read_400', retryable: true, messageContains: 'Could not read request body.' },
    { status: 400, body: { error: { message: 'failed to read the request body' } }, code: 'upstream_error', errorClass: 'upstream_body_read_400', retryable: true },
    { status: 400, rawText: 'request body read timeout', code: 'upstream_error', errorClass: 'upstream_body_read_400', retryable: true },
    { status: 400, body: { error: { message: 'bad payload' } }, code: 'invalid_request', errorClass: 'client_400', retryable: false },
    { status: 400, body: { error: { message: 'invalid JSON in request body' } }, code: 'invalid_request', errorClass: 'client_400', retryable: false },
    { status: 502, body: {}, code: 'upstream_error', errorClass: 'upstream_http_error', retryable: true },
  ]
  for (const c of statusCases) {
    let err
    try {
      await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: false, body: oaiReq, responder: () => c.rawText !== undefined ? new Response(c.rawText, { status: c.status, headers: { 'content-type': 'text/plain' } }) : jsonRes(c.body, c.status) })
    } catch (e) { err = e }
    ok(err instanceof RelayDispatchError, `RelayDispatchError metadata ${c.status}/${c.errorClass}`)
    eq(err.code, c.code, `${c.status}/${c.errorClass} code`)
    eq(err.errorClass, c.errorClass, `${c.status}/${c.errorClass} errorClass`)
    eq(err.upstreamStatus, c.status, `${c.status}/${c.errorClass} upstreamStatus`)
    eq(err.retryable, c.retryable, `${c.status}/${c.errorClass} retryable`)
    if (c.message) eq(err.message, c.message, `${c.status}/${c.errorClass} sanitized message`)
    if (c.messageContains) ok(err.message.includes(c.messageContains), `${c.status}/${c.errorClass} message contains ${c.messageContains}`)
  }
}
// missing usage (non-stream and stream)
{
  let err
  try {
    await run({ vendor: 'openai', nativeApi: 'anthropic-messages', stream: false, body: oaiReq,
      responder: () => jsonRes({ id: 'm', content: [{ type: 'text', text: 'hi' }], usage: {} }) })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, 'missing usage non-stream throws')
  eq(err.code, 'upstream_error')
  eq(err.errorClass, 'missing_usage')
  eq(err.upstreamStatus, 200)
  eq(err.retryable, true)
}
{
  let err
  try {
    await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: true, body: { ...oaiReq, stream: true },
      responder: () => sseRes(['data: {"id":"x","choices":[{"delta":{"content":"hi"}}]}']) })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, 'missing usage stream throws')
  eq(err.code, 'upstream_error')
  eq(err.errorClass, 'missing_usage')
  eq(err.upstreamStatus, 200)
  eq(err.retryable, true)
}
// invalid JSON
{
  let err
  try {
    await run({ vendor: 'openai', nativeApi: 'openai-completions', stream: false, body: oaiReq,
      responder: () => new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } }) })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, 'invalid JSON throws')
  eq(err.code, 'upstream_error')
  eq(err.errorClass, 'invalid_json')
  eq(err.upstreamStatus, 200)
  eq(err.retryable, true)
}
// SSE upstream error frame
{
  let err
  try {
    await run({ vendor: 'anthropic', nativeApi: 'anthropic-messages', stream: true, body: { ...anthReq, stream: true },
      responder: () => sseRes(['event: error\ndata: {"type":"error","error":{"message":"boom"}}']) })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, 'SSE error frame throws')
  eq(err.code, 'upstream_error')
  eq(err.errorClass, 'sse_upstream_error')
  eq(err.upstreamStatus, 200)
  eq(err.retryable, true)
}
// timeout on fetch and on stream read
{
  const keepAlive = setInterval(() => {}, 1000)
  try {
    let err
    try {
      await executeRelayDispatch({
        vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u',
        requestBody: oaiReq, signal: new AbortController().signal, timeoutMs: 20, getCredential: async () => ({}),
        callAdapter: async ({ signal }) => new Promise((_, reject) => {
          if (signal.aborted) reject(new Error('aborted'))
          else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
      })
    } catch (e) { err = e }
    ok(err instanceof RelayDispatchError, 'fetch timeout throws')
    eq(err.code, 'upstream_timeout')
    eq(err.errorClass, 'upstream_timeout')
    eq(err.retryable, false)

    let streamErr
    try {
      await executeRelayDispatch({
        vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u',
        requestBody: { ...oaiReq, stream: true }, signal: new AbortController().signal, timeoutMs: 25, getCredential: async () => ({}),
        callAdapter: async () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      })
    } catch (e) { streamErr = e }
    ok(streamErr instanceof RelayDispatchError, 'stream timeout throws')
    eq(streamErr.code, 'upstream_timeout')
    eq(streamErr.errorClass, 'upstream_timeout')
    eq(streamErr.upstreamStatus, 200)
    eq(streamErr.retryable, true)
  } finally {
    clearInterval(keepAlive)
  }
}
// response too large carries metadata
{
  let err
  try {
    await executeRelayDispatch({ vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq, signal: new AbortController().signal, getCredential: async () => ({}), callAdapter: async () => new Response('x'.repeat(1024), { status: 200 }), maxBytes: 10 })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, 'response too large throws')
  eq(err.errorClass, 'response_too_large')
  eq(err.retryable, false)
}

// ── #105 upstream rejection observation (402, 401/403 refresh, 400 quota/account bodies) ──
{
  // 402 maps to insufficient_balance and notifies onUpstreamRejection once.
  const rejections = []
  let err
  try {
    await executeRelayDispatch({
      vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq,
      signal: new AbortController().signal, getCredential: async () => ({ access: 'tok' }),
      callAdapter: async () => jsonRes({ error: { message: 'payment required' } }, 402),
      onUpstreamRejection: (info) => { rejections.push({ status: info.status, bodyText: info.bodyText }) },
    })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, '402 throws RelayDispatchError')
  eq(err.code, 'provider_unavailable')
  eq(err.errorClass, 'insufficient_balance')
  eq(err.retryable, false)
  eq(rejections.length, 1, '402 triggers onUpstreamRejection once')
  eq(rejections[0].status, 402)
  ok(rejections[0].bodyText.includes('payment required'), '402 rejection carries bounded body')
}
{
  // Transient 401 that succeeds after refreshCredentialOnce must NOT call onUpstreamRejection.
  const rejections = []
  let calls = 0
  const res = await executeRelayDispatch({
    vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq,
    signal: new AbortController().signal, getCredential: async () => ({ access: 'old' }),
    refreshCredentialOnce: async () => ({ access: 'new' }),
    callAdapter: async () => {
      calls += 1
      return calls === 1 ? jsonRes({}, 401) : jsonRes({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    },
    onUpstreamRejection: (info) => { rejections.push(info) },
  })
  eq(calls, 2)
  eq(res.body.choices[0].message.content, 'ok')
  eq(rejections.length, 0, 'transient 401 recovered by refresh does not trigger onUpstreamRejection')
}
{
  // 401 after refresh failure surfaces the original status and notifies onUpstreamRejection.
  const rejections = []
  let err
  try {
    await executeRelayDispatch({
      vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq,
      signal: new AbortController().signal, getCredential: async () => ({ access: 'old' }),
      refreshCredentialOnce: async () => { throw new Error('refresh failed') },
      callAdapter: async () => jsonRes({ error: { message: 'unauthorized' } }, 401),
      onUpstreamRejection: (info) => { rejections.push(info) },
    })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, '401 refresh failure throws')
  eq(err.code, 'provider_unavailable')
  eq(err.errorClass, 'oauth_refresh_failed')
  eq(err.retryable, false)
  eq(rejections.length, 1, '401 refresh failure triggers onUpstreamRejection')
  eq(rejections[0].status, 401)
  eq(rejections[0].refreshedFailed, true)
}
for (const status of [401, 403]) {
  // Refresh succeeds but retry still returns 401/403 -> notify with the final status.
  const rejections = []
  let calls = 0
  let err
  try {
    await executeRelayDispatch({
      vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq,
      signal: new AbortController().signal, getCredential: async () => ({ access: 'old' }),
      refreshCredentialOnce: async () => ({ access: 'new' }),
      callAdapter: async () => {
        calls += 1
        return jsonRes({ error: { message: status === 401 ? 'still unauthorized' : 'still forbidden' } }, status)
      },
      onUpstreamRejection: (info) => { rejections.push(info) },
    })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, `${status} retry throws`)
  eq(err.code, 'provider_unavailable')
  eq(err.upstreamStatus, status)
  eq(calls, 2)
  eq(rejections.length, 1, `${status} retry failure triggers onUpstreamRejection`)
  eq(rejections[0].status, status)
}
for (const bodyText of ['insufficient_balance', 'account_suspended', 'subscription_expired']) {
  const rejections = []
  let err
  try {
    await executeRelayDispatch({
      vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq,
      signal: new AbortController().signal, getCredential: async () => ({ access: 'tok' }),
      callAdapter: async () => jsonRes({ error: { message: bodyText } }, 400),
      onUpstreamRejection: (info) => { rejections.push(info) },
    })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, `400 ${bodyText} throws`)
  eq(err.code, 'provider_unavailable', `400 ${bodyText} maps to provider_unavailable`)
  eq(err.errorClass, 'provider_400')
  eq(err.upstreamStatus, 400)
  eq(rejections.length, 1, `400 ${bodyText} triggers onUpstreamRejection`)
  eq(rejections[0].status, 400)
  ok(rejections[0].bodyText.includes(bodyText), `400 rejection carries ${bodyText} body`)
}

// ── relay error cause preservation + credential redaction ──
{
  // undici wraps network failures as TypeError('fetch failed', { cause }) with the real code.
  const err = new TypeError('fetch failed', {
    cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
  })
  const s = sanitizeRelayError(err)
  ok(s.includes('fetch failed'), 'relay error keeps outer message')
  ok(s.includes('ECONNRESET'), 'relay error surfaces cause code ECONNRESET')
  ok(s.includes('socket hang up'), 'relay error surfaces cause message')
  ok(s.endsWith(')') && s.includes('('), 'cause detail is parenthesized')
}
{
  // depth-2/3 cause chains surface diagnostic code; circular causes must terminate.
  const root = Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
  const mid = new TypeError('fetch failed', { cause: root })
  const outer = new Error('upstream call failed')
  outer.cause = mid
  const s = sanitizeRelayError(outer)
  ok(s.includes('UND_ERR_CONNECT_TIMEOUT'), 'depth-3 cause code surfaced')
  ok(s.length <= 240, 'relay error bounded to 240 chars')

  const a = new Error('loop a')
  const b = new Error('loop b')
  a.cause = b
  b.cause = a
  const looped = sanitizeRelayError(a)
  ok(looped.includes('loop a'), 'circular cause keeps outer message')
  ok(looped.length <= 240, 'circular cause terminates bounded')
}
{
  // Secrets inside cause.message must be redacted across the full formatted string.
  const secretCause = new Error(
    'Bearer sk-live-secret999 fatiao_node_secret_token https://api.example.com/v1?access_token=tok123',
  )
  const err = new TypeError('fetch failed', { cause: secretCause })
  const s = sanitizeRelayError(err)
  ok(s.includes('[REDACTED]'), 'secret cause redacted')
  ok(!s.includes('sk-live-secret999'), 'sk secret absent')
  ok(!s.includes('fatiao_node_secret_token'), 'fatiao_node secret absent')
  ok(!s.includes('tok123'), 'query access_token secret absent')
}
{
  // Plain errors without cause stay unchanged (no empty parens).
  const s = sanitizeRelayError(new Error('upstream refused'))
  eq(s, 'upstream refused', 'plain error without cause returns clean message')
  ok(!s.includes('()'), 'no empty parens for simple error')
}
{
  // End-to-end: network failure propagates the cause code into RelayDispatchError.
  let err
  try {
    await executeRelayDispatch({
      vendor: 'openai', nativeApi: 'openai-completions', catalogModelId: 'c', upstreamModelId: 'u', requestBody: oaiReq,
      signal: new AbortController().signal, getCredential: async () => ({}),
      callAdapter: async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })
      },
    })
  } catch (e) { err = e }
  ok(err instanceof RelayDispatchError, 'network failure throws RelayDispatchError')
  eq(err.errorClass, 'network_error')
  ok(err.message.includes('ECONNRESET'), 'RelayDispatchError message preserves cause code')
}

console.log(`relayProtocol.selfcheck: ${n} assertions passed`)
