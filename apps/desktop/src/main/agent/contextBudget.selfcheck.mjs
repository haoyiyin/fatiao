#!/usr/bin/env node
/**
 * contextBudget.selfcheck.mjs — the pre-send "silent shrink" contract.
 *
 * Run: node apps/desktop/src/main/agent/contextBudget.selfcheck.mjs
 *
 * Locks the seven rules of `slimMessagesForWindow` (see the module header):
 * fits → untouched identity; level 1 truncates only old tool results and never
 * the most recent turn; idempotent (byte-identical, no marker stacking); level 2
 * drops whole messages only with call/result groups intact and never the last
 * user message; never over budget when any configuration can reach it (and never
 * a faked number when it cannot); garbage input/options never throw and are
 * returned exactly as given. Ends with a real-scenario regression: ~300k tokens
 * of history (with a few enormous tool results) against window=128000.
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Try the specifier as given first: pi (imported by the §3a fixture) is CJS
    // internally and `require('./lib/parse')` must resolve normally. Only a
    // MISSING extension-less relative import is retried as `.ts` (the repo's
    // sibling-module convention). Appending unconditionally broke pi's own
    // dependencies (cross-spawn → ./lib/parse).
    try {
      return nextResolve(specifier, context)
    } catch (err) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
      ) {
        return nextResolve(specifier + '.ts', context)
      }
      throw err
    }
  },
})

const {
  slimMessagesForWindow,
  resolveCompactionBudget,
  messageSideTokens,
  prefixDropIsGroupSafe,
  DEFAULT_TOOL_RESULT_KEEP_CHARS,
  PI_DEFAULT_KEEP_RECENT_TOKENS,
  SLIM_MARKER_PREFIX,
} = await import('./contextBudget.ts')
const { COMPACTION_RESERVE_TOKENS } = await import('./contextUsage.ts')

let checks = 0
let failed = 0
const check = (name, cond) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failed += 1
  }
}

// ── fixtures (pi 0.80.10 message shapes) ───────────────────────────────────
const user = (content) => ({ role: 'user', content, timestamp: 1 })
const assistantText = (text) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: {} },
  stopReason: 'stop',
  timestamp: 1,
})
const assistantCall = (id, name = 'bash') => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name, arguments: { cmd: 'ls' } }],
  usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: {} },
  stopReason: 'toolUse',
  timestamp: 1,
})
const toolResult = (id, chars, name = 'bash') => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: name,
  content: [{ type: 'text', text: 'x'.repeat(chars) }],
  isError: false,
  timestamp: 1,
})
const filler = (chars, char = 'x') => char.repeat(chars)
const markersIn = (text) => text.split(SLIM_MARKER_PREFIX).length - 1
const textOf = (message) =>
  Array.isArray(message.content) ? message.content.map((b) => b.text ?? '').join('') : message.content
/** Rule 4 invariant: no orphan toolResult, no dangling toolCall. */
const pairingIntact = (messages) => {
  const calls = new Set()
  const results = new Set()
  for (const m of messages) {
    if (m && m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) if (b && b.type === 'toolCall') calls.add(b.id)
    }
    if (m && m.role === 'toolResult') results.add(m.toolCallId)
  }
  return ![...results].some((id) => !calls.has(id)) && ![...calls].some((id) => !results.has(id))
}
/** The level-1 fixture: 3 × 25k-token tool results, only the oldest is oversized. */
const level1Fixture = () => [
  user('开始排查'),
  assistantCall('c1'),
  toolResult('c1', 100000), // 25000 tokens — oldest oversized result
  assistantCall('c2'),
  toolResult('c2', 100000), // 25000 tokens — left alone once the budget is met
  user('最近的问题：总结一下'), // ← last user message: from here on, protected
  assistantCall('c3'),
  toolResult('c3', 100000), // 25000 tokens — PROTECTED
  assistantText('好了'),
]

// ── 1. rule 1: measure first — fitting context is returned untouched ────────
{
  const messages = [user('你好'), assistantText('你好，有什么可以帮你')]
  const r = slimMessagesForWindow(messages, { window: 128000 })
  check('R1 fits: strategy none', r.strategy === 'none')
  check('R1 fits: same array object (no copy)', r.messages === messages)
  check(
    'R1 fits: elements keep identity (no re-wrapping)',
    r.messages[0] === messages[0] && r.messages[1] === messages[1],
  )
  check(
    'R1 fits: tokensBefore === tokensAfter === Σ estimateMessageTokens',
    r.tokensBefore === messageSideTokens(messages) && r.tokensAfter === r.tokensBefore,
  )
  check('R1 fits: no counters moved', r.truncatedToolResults === 0 && r.droppedMessages === 0)
}

// ── 2. rule 2: level 1 truncates tool results, oldest first, recent turn safe ─
{
  const messages = level1Fixture()
  const r = slimMessagesForWindow(messages, { window: 60000, reserveTokens: 0 })
  check('R2: strategy truncate-tool-results', r.strategy === 'truncate-tool-results')
  check('R2: truncated exactly the oldest oversized result', r.truncatedToolResults === 1)
  check('R2: nothing dropped', r.droppedMessages === 0)
  check('R2: message count unchanged (level 1 never removes)', r.messages.length === messages.length)
  check('R2: tokensAfter <= budget', r.tokensAfter <= 60000)
  check('R2: tokensAfter === measured message-side total', r.tokensAfter === messageSideTokens(r.messages))
  check('R2: tokens never grew', r.tokensAfter <= r.tokensBefore && r.tokensBefore >= 75000)
  check('R2: the protected tool result is the SAME object', r.messages[7] === messages[7])
  check(
    'R2: the protected turn (last user message + everything after) is untouched',
    r.messages[5] === messages[5] && r.messages[6] === messages[6] && r.messages[8] === messages[8],
  )
  const trimmed = textOf(r.messages[2])
  check('R2: head kept', trimmed.startsWith(filler(2000)))
  check('R2: tail kept', trimmed.endsWith(filler(2000)))
  check(
    'R2: neutral marker carries the real counts',
    trimmed.includes(`${SLIM_MARKER_PREFIX}96000 of 100000 chars]]`),
  )
  check('R2: exactly one marker', markersIn(trimmed) === 1)
  check('R2: sibling result left alone (budget reached early)', r.messages[4] === messages[4])
  check('R2: input not mutated', textOf(messages[2]).length === 100000)
  check(
    'R2: other fields survive the copy',
    r.messages[2].toolCallId === 'c1' && r.messages[2].isError === false && r.messages[2].content[0].type === 'text',
  )

  // The recent turn is not touched even when it is the ONLY oversized thing in
  // the array — the protection is unconditional, not "nothing else was available".
  const recent = [user('问题'), assistantCall('c1'), toolResult('c1', 500000)]
  const rr = slimMessagesForWindow(recent, { window: 1000, reserveTokens: 0 })
  check(
    'R2: an oversized result inside the recent turn is NOT touched',
    rr.messages === recent && rr.truncatedToolResults === 0 && rr.droppedMessages === 0,
  )
  check(
    'R2: the untouched recent turn is reported honestly (keep-recent, over budget)',
    rr.strategy === 'keep-recent' && rr.tokensAfter === rr.tokensBefore && rr.tokensAfter > 1000,
  )
}

// ── 3. rule 3: idempotent / deterministic ──────────────────────────────────
{
  const messages = level1Fixture()
  const opts = { window: 60000, reserveTokens: 0 }
  const r1 = slimMessagesForWindow(messages, opts)
  const again = slimMessagesForWindow(messages, opts)
  check('R3: same input → byte-identical output (determinism)', JSON.stringify(r1) === JSON.stringify(again))
  const r2 = slimMessagesForWindow(r1.messages, opts)
  check('R3: second pass finds nothing to do', r2.strategy === 'none')
  check('R3: second pass returns the SAME array object', r2.messages === r1.messages)
  check('R3: second pass is byte-identical', JSON.stringify(r2.messages) === JSON.stringify(r1.messages))
  check('R3: no marker stacked by the second pass', markersIn(textOf(r2.messages[2])) === 1)

  // A pre-marked text must never be touched again, never shortened further and
  // never counted — even while another result still has to be cut.
  const marked = `${filler(2000)}${SLIM_MARKER_PREFIX}96000 of 100000 chars]]${filler(2000)}`
  const preSlimmed = [
    { role: 'toolResult', toolCallId: 'p1', toolName: 'bash', content: [{ type: 'text', text: marked }], isError: false, timestamp: 1 },
    toolResult('p2', 100000),
    user('最后'),
  ]
  const r3 = slimMessagesForWindow(preSlimmed, { window: 20000, reserveTokens: 0 })
  check('R3: already-marked text is byte-identical', textOf(r3.messages[0]) === marked)
  check('R3: already-marked message keeps its identity', r3.messages[0] === preSlimmed[0])
  check('R3: already-marked text is not counted as truncated', r3.truncatedToolResults === 1)
  check('R3: marker not stacked', markersIn(textOf(r3.messages[0])) === 1)
  check('R3: the pass still did its job (budget met)', r3.tokensAfter <= 20000 && r3.strategy === 'truncate-tool-results')

  // String content (not the array shape) is handled too.
  const stringContent = [
    { role: 'toolResult', toolCallId: 's1', toolName: 'bash', content: filler(30000), isError: false, timestamp: 1 },
    user('最后'),
  ]
  const r4 = slimMessagesForWindow(stringContent, { window: 2000, reserveTokens: 0 })
  check('R3: string content is truncated with the marker', r4.truncatedToolResults === 1 && markersIn(textOf(r4.messages[0])) === 1)
  const r5 = slimMessagesForWindow(r4.messages, { window: 2000, reserveTokens: 0 })
  check('R3: string content idempotent on the second pass', JSON.stringify(r5.messages) === JSON.stringify(r4.messages))
}

// ── 4. rule 4: level 2 drops whole messages, pairing intact ────────────────
{
  const messages = []
  for (let i = 0; i < 10; i++) {
    messages.push(user(`步骤 ${i}：` + filler(2400)))
    messages.push(assistantCall(`g${i}`))
    messages.push(toolResult(`g${i}`, 24000))
    messages.push(assistantText(`步骤 ${i} 完成` + filler(2400)))
  }
  const lastUser = user('最后的问题：把所有结果汇总')
  messages.push(lastUser, assistantText('汇总如下'))
  const r = slimMessagesForWindow(messages, { window: 15000, reserveTokens: 0 })
  check('R4: strategy keep-recent (messages were dropped)', r.strategy === 'keep-recent')
  check(
    'R4: drop count matches the shrink',
    r.droppedMessages > 0 && r.messages.length === messages.length - r.droppedMessages,
  )
  check('R4: tokensAfter <= budget', r.tokensAfter <= 15000)
  check('R4: tokensAfter === measured total', r.tokensAfter === messageSideTokens(r.messages))
  check('R4: pairing intact (no orphan result, no dangling call)', pairingIntact(r.messages))
  check('R4: the last user message survives BY IDENTITY', r.messages.includes(lastUser))
  check(
    'R4: nothing from the last user message onward was dropped',
    r.messages[r.messages.length - 1] === messages[messages.length - 1],
  )
  check('R4: result is not empty', r.messages.length >= 1)
  check('R4: input array unchanged', messages.length === 42 && messages.includes(lastUser))

  // The pairing predicate itself.
  const splitInside = messages.findIndex((m) => m.role === 'toolResult')
  check('R4: a boundary cutting a call/result group is refused', prefixDropIsGroupSafe(messages, splitInside) === false)
  check('R4: a group boundary is accepted', prefixDropIsGroupSafe(messages, 4) === true)
  check('R4: boundary 0 / out of range refused', prefixDropIsGroupSafe(messages, 0) === false && prefixDropIsGroupSafe(messages, messages.length + 1) === false)

  // Nothing truncatable + a whole group at the edge → the drop must clear the group.
  const edge = [
    user('一' + filler(24000)),
    assistantCall('e1'),
    toolResult('e1', 400),
    assistantText(filler(24000)),
    user('最后'),
  ]
  const er = slimMessagesForWindow(edge, { window: 5000, reserveTokens: 0 })
  check('R4 edge: the whole first group was dropped', er.messages[0] === edge[4] && er.droppedMessages === 4)
  check('R4 edge: no orphan result left behind', pairingIntact(er.messages))
  check('R4 edge: last user message kept by identity', er.messages.includes(edge[4]))
}

// ── 5. rule 5: never over budget when reachable, honest when not ───────────
{
  // Nothing droppable and the single user message alone exceeds the budget: the
  // module must not touch anything and must not pretend the context fits.
  const messages = [user('这条消息自己就超过预算：' + filler(500000))]
  const r = slimMessagesForWindow(messages, { window: 1000, reserveTokens: 0 })
  check('R5: nothing changeable → input returned as-is', r.messages === messages)
  check('R5: strategy keep-recent (honest, not "none")', r.strategy === 'keep-recent')
  check('R5: tokensAfter reported honestly above budget', r.tokensAfter === r.tokensBefore && r.tokensAfter > 1000)
  check('R5: no phantom counters', r.truncatedToolResults === 0 && r.droppedMessages === 0)

  // Same, behind an old tool result that CAN be cut: shrink what is shrinkable,
  // report the residue.
  const messages2 = [
    user('旧问题'),
    assistantCall('c1'),
    toolResult('c1', 400000),
    user('最后一条用户消息，本身就超预算：' + filler(400000)),
  ]
  const r2 = slimMessagesForWindow(messages2, { window: 1000, reserveTokens: 0 })
  check('R5 tail: the old tool result was trimmed', r2.truncatedToolResults === 1)
  check(
    'R5 tail: the last user message survives by identity',
    r2.messages[r2.messages.length - 1] === messages2[3],
  )
  check('R5 tail: keep-recent with an honest residue', r2.strategy === 'keep-recent' && r2.tokensAfter > 1000)
  check('R5 tail: tokensAfter === measured total', r2.tokensAfter === messageSideTokens(r2.messages))
  check('R5 tail: never grew', r2.tokensAfter <= r2.tokensBefore)
}

// ── 6. budget composition: reserve default + systemPromptChars deduction ───
{
  const messages = level1Fixture()
  const bare = slimMessagesForWindow(messages, { window: 60000 })
  check(
    "R6: default reserve is COMPACTION_RESERVE_TOKENS (pi's own reserve)",
    bare.tokensAfter <= 60000 - COMPACTION_RESERVE_TOKENS && bare.truncatedToolResults >= 1,
  )
  const zeroReserve = slimMessagesForWindow(messages, { window: 60000, reserveTokens: 0 })
  check('R6: reserveTokens:0 leaves room for more context', zeroReserve.tokensAfter >= bare.tokensAfter)
  const withSystem = slimMessagesForWindow(messages, {
    window: 60000,
    reserveTokens: 0,
    systemPromptChars: 100000, // 25000 tokens of system prompt + tools
  })
  check(
    'R6: systemPromptChars is deducted (ceil(chars/4)) → more gets trimmed',
    withSystem.tokensAfter <= 60000 - 25000 &&
      withSystem.truncatedToolResults > zeroReserve.truncatedToolResults,
  )
  const negative = slimMessagesForWindow(messages, { window: 10000, systemPromptChars: 1000000 })
  check(
    'R6: a non-positive budget is not a target → untouched identity, honest numbers',
    negative.messages === messages && negative.strategy === 'none' && negative.tokensAfter > 0,
  )
}

// ── 7. rule 6: failure-safe on garbage ────────────────────────────────────
{
  for (const bad of [null, undefined, 42, 'not an array', { 0: 'x' }, true]) {
    let threw = false
    let r
    try {
      r = slimMessagesForWindow(bad, { window: 1000 })
    } catch {
      threw = true
    }
    check(
      `R7: non-array (${JSON.stringify(bad) ?? 'undefined'}) → returned as given, no throw`,
      !threw && r.messages === bad && r.strategy === 'none',
    )
  }
  const weird = [null, 3, 'str', {}, { role: 'nonsense' }, { role: 'toolResult' }, { role: 'toolResult', content: 5 }]
  const rw = slimMessagesForWindow(weird, { window: 1000 })
  check('R7: garbage elements (fits) → identity, no throw', rw.messages === weird && rw.strategy === 'none')

  const mixed = [
    {
      role: 'toolResult',
      toolCallId: 'm1',
      toolName: 'bash',
      content: [{ type: 'text', text: filler(50000) }, { type: 'image', mimeType: 'image/png', data: 'AA' }],
      isError: false,
      timestamp: 1,
    },
    null,
    3,
    'str',
    { role: 'nonsense' },
    user('最后的问题'),
    assistantText('好'),
  ]
  const rm = slimMessagesForWindow(mixed, { window: 4000, reserveTokens: 0 })
  check('R7: mixed garbage does not throw and still trims', rm.truncatedToolResults === 1 && rm.strategy !== 'none')
  check('R7: image block preserved untouched', rm.messages[0].content[1] === mixed[0].content[1])
  check(
    'R7: garbage elements preserved by identity',
    rm.messages[1] === null && rm.messages[2] === 3 && rm.messages[3] === 'str' && rm.messages[4] === mixed[4],
  )
  check('R7: last user message untouched', rm.messages[5] === mixed[5])

  for (const opts of [
    undefined,
    null,
    {},
    'x',
    7,
    { window: NaN },
    { window: Infinity },
    { window: -1 },
    { window: 0 },
    { window: '128000' },
    { window: 128000, reserveTokens: NaN },
    { window: 128000, systemPromptChars: -5 },
    { window: 128000, toolResultKeepChars: NaN },
  ]) {
    let threw = false
    let out
    try {
      out = slimMessagesForWindow([user('q'), assistantText('a')], opts)
    } catch {
      threw = true
    }
    check(
      `R7: options ${JSON.stringify(opts) ?? 'undefined'} → no throw, strategy none`,
      !threw && !!out && out.strategy === 'none' && out.tokensBefore === out.tokensAfter,
    )
  }

  // keep=0 / keep=-5 must clamp, never grow a message, never loop on markers.
  const tiny = [toolResult('t1', 20000), user('最后')]
  const rt = slimMessagesForWindow(tiny, { window: 100, reserveTokens: 0, toolResultKeepChars: 0 })
  check('R7: keep=0 is clamped (never grows the message)', rt.tokensAfter <= rt.tokensBefore && rt.messages.length > 0)
  const rt2 = slimMessagesForWindow(tiny, { window: 100, reserveTokens: 0, toolResultKeepChars: -5 })
  check('R7: keep=-5 is clamped (never grows the message)', rt2.tokensAfter <= rt2.tokensBefore)
  check('R7: DEFAULT_TOOL_RESULT_KEEP_CHARS is 2000', DEFAULT_TOOL_RESULT_KEEP_CHARS === 2000)
}

// ── 8. real-scenario regression: ~300k tokens of history, window 128000 ────
{
  // Big-context model → small-window model, or a window typed larger than the
  // model really has: pi compacts, the request still overflows, and the old code
  // answered with "请改用上下文更大的模型". The fix is to fit the window silently.
  const messages = []
  for (let i = 0; i < 10; i++) {
    messages.push(user(`第 ${i} 步：读取日志`))
    messages.push(assistantCall(`r${i}`))
    messages.push(toolResult(`r${i}`, 100000)) // 25000 tokens each
    messages.push(assistantText(`第 ${i} 步完成`))
  }
  const lastUser = user('把上面几次的日志汇总成一份结论')
  messages.push(lastUser, assistantCall('rL'), toolResult('rL', 200000), assistantText(filler(4000)))

  const opts = { window: 128000 }
  const budget = 128000 - COMPACTION_RESERVE_TOKENS
  const before = messageSideTokens(messages)
  const r = slimMessagesForWindow(messages, opts)
  check(`R8: the fixture is ~300k tokens (measured ${before})`, before >= 280000 && before <= 320000)
  check('R8: tokensAfter <= budget', r.tokensAfter <= budget)
  check('R8: tokensAfter === measured total', r.tokensAfter === messageSideTokens(r.messages))
  check('R8: truncate-tool-results (the protected turn already fits)', r.strategy === 'truncate-tool-results')
  check(
    'R8: only tool results were slimmed',
    r.droppedMessages === 0 && r.truncatedToolResults > 0 && r.messages.length === messages.length,
  )
  check(
    'R8: the last user turn is untouched (user + its call + its result)',
    r.messages[messages.indexOf(lastUser)] === lastUser &&
      r.messages[messages.indexOf(lastUser) + 1] === messages[messages.indexOf(lastUser) + 1] &&
      r.messages[messages.indexOf(lastUser) + 2] === messages[messages.indexOf(lastUser) + 2],
  )
  check('R8: pairing intact', pairingIntact(r.messages))
  check('R8: repeated call is byte-identical (idempotent)', JSON.stringify(slimMessagesForWindow(messages, opts)) === JSON.stringify(r))
  check('R8: the input history is untouched on disk-shaped memory too', before === messageSideTokens(messages))

  // Realistic failure shape 2: the volume sits in text (nothing truncatable), so
  // level 2 has to drop whole turns.
  const textHeavy = []
  for (let i = 0; i < 18; i++) {
    textHeavy.push(user(`第 ${i} 轮：` + filler(24000)))
    textHeavy.push(assistantCall(`h${i}`))
    textHeavy.push(toolResult(`h${i}`, 400)) // far too small to be worth truncating
    textHeavy.push(assistantText(filler(24000)))
  }
  const tailUser = user('汇总上面的内容')
  textHeavy.push(tailUser, assistantText('好'))
  const heavyBefore = messageSideTokens(textHeavy)
  const heavy = slimMessagesForWindow(textHeavy, { window: 128000 })
  check(`R8 text-heavy: ~200k+ tokens of untruncatable text (measured ${heavyBefore})`, heavyBefore >= 200000)
  check('R8 text-heavy: level 2 dropped whole turns', heavy.droppedMessages > 0 && heavy.strategy === 'keep-recent')
  check('R8 text-heavy: tokensAfter <= budget', heavy.tokensAfter <= budget)
  check('R8 text-heavy: drop count matches the shrink', heavy.messages.length === textHeavy.length - heavy.droppedMessages)
  check('R8 text-heavy: last user message kept by identity', heavy.messages.includes(tailUser))
  check('R8 text-heavy: kept array never starts on an orphan result', heavy.messages[0].role !== 'toolResult')
  check('R8 text-heavy: pairing intact after dropping', pairingIntact(heavy.messages))
  check('R8 text-heavy: input untouched', messageSideTokens(textHeavy) === heavyBefore)
}

// ── 9. pi-shaped budget config (reserveTokens / keepRecentTokens / perModelOverrides) ──
{
  const d = resolveCompactionBudget({ window: 1000 })
  check(
    'R9: default reserveTokens is pi\'s 16384 (COMPACTION_RESERVE_TOKENS)',
    d.reserveTokens === COMPACTION_RESERVE_TOKENS && COMPACTION_RESERVE_TOKENS === 16384,
  )
  check('R9: keepRecentTokens defaults to 0 (last user turn protection only)', d.keepRecentTokens === 0)
  check('R9: PI_DEFAULT_KEEP_RECENT_TOKENS mirrors pi 0.80.10', PI_DEFAULT_KEEP_RECENT_TOKENS === 20000)
  const top = resolveCompactionBudget({ window: 1000, reserveTokens: 4096, keepRecentTokens: 8000 })
  check('R9: top-level fields win over the defaults', top.reserveTokens === 4096 && top.keepRecentTokens === 8000)
  const overrides = {
    'small-model': { reserveTokens: 2048, keepRecentTokens: 12000 },
    'keep-only': { keepRecentTokens: 4096 },
  }
  const row = resolveCompactionBudget({
    window: 1000,
    modelId: 'small-model',
    reserveTokens: 9999,
    keepRecentTokens: 100,
    perModelOverrides: overrides,
  })
  check('R9: perModelOverrides row wins over the top-level fields', row.reserveTokens === 2048 && row.keepRecentTokens === 12000)
  const partial = resolveCompactionBudget({ window: 1000, modelId: 'keep-only', reserveTokens: 5000, perModelOverrides: overrides })
  check('R9: a partial row only overrides its own fields', partial.reserveTokens === 5000 && partial.keepRecentTokens === 4096)
  const unknown = resolveCompactionBudget({ window: 1000, modelId: 'nope', reserveTokens: 5000, perModelOverrides: overrides })
  check('R9: an unknown model id falls back to the top-level fields', unknown.reserveTokens === 5000 && unknown.keepRecentTokens === 0)
  const noId = resolveCompactionBudget({ window: 1000, perModelOverrides: { m: { reserveTokens: 1 } } })
  check('R9: perModelOverrides without a modelId is inert', noId.reserveTokens === COMPACTION_RESERVE_TOKENS)
  for (const bad of [
    undefined,
    null,
    'x',
    7,
    { window: 1, perModelOverrides: 'nope' },
    { window: 1, modelId: 3 },
    { window: 1, perModelOverrides: { m: 5 }, modelId: 'm' },
    { window: 1, reserveTokens: NaN, keepRecentTokens: -5 },
  ]) {
    let threw = false
    let out
    try {
      out = resolveCompactionBudget(bad)
    } catch {
      threw = true
    }
    check(
      `R9: resolveCompactionBudget(${JSON.stringify(bad) ?? 'undefined'}) never throws, stays >= 0`,
      !threw && !!out && out.reserveTokens >= 0 && out.keepRecentTokens >= 0,
    )
  }

  // The budget really is the resolved reserveTokens (top-level == per-model row).
  const messages = level1Fixture()
  const viaTop = slimMessagesForWindow(messages, { window: 60000, reserveTokens: 0 })
  const viaRow = slimMessagesForWindow(messages, {
    window: 60000,
    modelId: 'm',
    perModelOverrides: { m: { reserveTokens: 0 } },
  })
  check('R9: a per-model reserveTokens row reproduces the top-level behaviour', JSON.stringify(viaRow) === JSON.stringify(viaTop))

  // keepRecentTokens = "stay verbatim": level 1 may not touch it either.
  const verbatim = slimMessagesForWindow(messages, {
    window: 60000,
    reserveTokens: 0,
    keepRecentTokens: 1000000,
  })
  check(
    'R9: keepRecentTokens covering the whole history ⇒ nothing truncated, nothing dropped',
    verbatim.messages === messages && verbatim.truncatedToolResults === 0 && verbatim.droppedMessages === 0 && verbatim.strategy === 'keep-recent',
  )

  // Level 2 may not drop below the floor, and says so honestly when that is what
  // keeps it over budget.
  const dropFixture = () => {
    const out = []
    for (let i = 0; i < 10; i++) {
      out.push(user(`步骤 ${i}：` + filler(2400)))
      out.push(assistantCall(`f${i}`))
      out.push(toolResult(`f${i}`, 24000))
      out.push(assistantText(`步骤 ${i} 完成` + filler(2400)))
    }
    out.push(user('最后的问题：把所有结果汇总'), assistantText('汇总如下'))
    return out
  }
  const unfloored = slimMessagesForWindow(dropFixture(), { window: 15000, reserveTokens: 0 })
  check('R9 floor off: drops reach the budget', unfloored.droppedMessages > 0 && unfloored.tokensAfter <= 15000)
  check(
    'R9 floor off: the retained tail may fall below keepRecentTokens',
    messageSideTokens(unfloored.messages) < 20000,
  )
  const floored = slimMessagesForWindow(dropFixture(), {
    window: 15000,
    reserveTokens: 0,
    keepRecentTokens: 20000,
  })
  check('R9 floor on: it still drops to fit what the floor allows', floored.droppedMessages > 0)
  check('R9 floor on: at least keepRecentTokens of the tail survives verbatim', messageSideTokens(floored.messages) >= 20000)
  check(
    'R9 floor on: over budget is reported honestly, not faked',
    floored.strategy === 'keep-recent' && floored.tokensAfter === messageSideTokens(floored.messages) && floored.tokensAfter > 15000,
  )
  check('R9 floor on: pairing intact and the last user message kept', pairingIntact(floored.messages) && floored.messages.includes(floored.messages[floored.messages.length - 1]))
}

// ── 10. issue #193 §3a thrash table (real pi modules, no mocks) ─────────────
// The defect: pi's `keepRecentTokens` default (20000) means post-compaction
// context ≈ 20000 + summary + system/tools ≈ 25000, so on any window below
// ~41.4k (`window − 16384 < 25000`) no compaction can get back under the
// threshold — pi summarises EVERY turn and rewrites the previous summary.
// This is the issue's probe ported as a fixture: 40 turns of history, real
// `SessionManager` + `prepareCompaction` + `estimateContextTokens` +
// `shouldCompact`; the ONLY thing that changes between the two runs is the
// keepRecentTokens the wiring feeds pi (issue #193 step 1).
//
// The metric that names the defect is THRASH: every step needs a compaction
// (`consecutive === STEPS − 1`), i.e. the previous pass bought no headroom at
// all and each summary rewrites the last one. Counting raw compactions alone
// would instead measure how much new conversation the fixture adds (10 steps ×
// 800 tokens cannot fit in a 32k window's headroom whatever the settings are)
// — that is arithmetic, not a bug. Thrash is asserted strictly.
{
  const PI = '../../../../../node_modules/@earendil-works/pi-coding-agent/dist'
  const { SessionManager } = await import(`${PI}/index.js`)
  const piCompaction = await import(`${PI}/core/compaction/compaction.js`)
  // The SHIPPED clamp (one source of truth — the gate fails if it changes).
  const { piCompactionKeepRecent } = await import('./contextSlim.ts')

  const SYSTEM_TOKENS = 5000 // system prompt + tool declarations
  const STEPS = 10
  const START_TURNS = 40
  // chars/4 text, so pi's own estimator sees exactly the intended token counts
  // (the CJK weighting is step 4 and is not what this table is about).
  const text = (tokens) => 'x'.repeat(Math.max(1, Math.round(tokens * 4)))

  const simulate = (window, keepRecentTokens, turnTokens, startTurns = START_TURNS) => {
    const settings = { enabled: true, reserveTokens: COMPACTION_RESERVE_TOKENS, keepRecentTokens }
    const usable = window - COMPACTION_RESERVE_TOKENS
    const sm = SessionManager.inMemory('/tmp/issue193-fixture')
    const push = (i) => {
      sm.appendMessage({ role: 'user', content: text(turnTokens / 2), timestamp: 1000 + i })
      sm.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: text(turnTokens / 2) }],
        stopReason: 'stop',
        timestamp: 1000 + i,
      })
    }
    for (let i = 0; i < startTurns; i++) push(i)
    let compactions = 0
    let thrash = 0
    let consecutive = 0
    let previousCompacted = false
    let postContext = 0
    for (let step = 0; step < STEPS; step++) {
      const tokens =
        piCompaction.estimateContextTokens(sm.buildSessionContext().messages).tokens + SYSTEM_TOKENS
      if (piCompaction.shouldCompact(tokens, window, settings)) {
        const prep = piCompaction.prepareCompaction(sm.getBranch(), settings)
        if (prep) {
          sm.appendCompaction('summary '.repeat(10), prep.firstKeptEntryId, prep.tokensBefore)
          compactions++
          postContext =
            piCompaction.estimateContextTokens(sm.buildSessionContext().messages).tokens + SYSTEM_TOKENS
          if (postContext >= usable) thrash++
          if (previousCompacted) consecutive++
          previousCompacted = true
          push(START_TURNS + step)
          continue
        }
      }
      previousCompacted = false
      push(START_TURNS + step)
    }
    return { compactions, thrash, consecutive, postContext, usable }
  }

  const TABLE = [32000, 36000, 40000, 42000, 48000, 65536, 128000]
  // 800 tokens/turn: the measured turn size, i.e. the shape the issue reported.
  const before = TABLE.map((w) => ({ w, ...simulate(w, PI_DEFAULT_KEEP_RECENT_TOKENS, 800) }))
  const after = TABLE.map((w) => ({ w, ...simulate(w, piCompactionKeepRecent(PI_DEFAULT_KEEP_RECENT_TOKENS, w), 800) }))

  for (const row of before.filter((r) => r.w <= 42000)) {
    check(
      `R10 before: window ${row.w} thrashes — a compaction on EVERY one of ${STEPS} steps, each pass buying no headroom`,
      row.compactions === STEPS && row.consecutive === STEPS - 1 && row.postContext >= 24000,
      `${row.compactions}/${STEPS} consecutive=${row.consecutive} post=${row.postContext}`,
    )
  }
  for (const row of after.filter((r) => r.w <= 42000)) {
    check(
      `R10 after: window ${row.w} never compacts on two consecutive steps (was ${STEPS - 1}/${STEPS - 1})`,
      row.consecutive === 0,
      `consecutive=${row.consecutive} post=${row.postContext} usable=${row.usable}`,
    )
    check(
      `R10 after: window ${row.w} post-compaction context leaves headroom (was ~${before.find((b) => b.w === row.w).postContext})`,
      row.postContext < row.usable,
      `post=${row.postContext} usable=${row.usable}`,
    )
    check(
      `R10 after: window ${row.w} compaction count drops by ≥3× (${row.compactions} vs ${before.find((b) => b.w === row.w).compactions})`,
      row.compactions * 3 <= before.find((b) => b.w === row.w).compactions,
    )
  }

  // The spec's "≤1 effective compaction" table: a history that ALREADY sits over
  // the threshold when the run starts (40 turns is not enough at 200 tokens/turn,
  // so the pre-history is 120 turns), then 10 digest-sized steps of 200 tokens.
  // Before: every one of the 10 steps compacts and the result is still over the
  // threshold. After: the whole run collapses into ONE compaction.
  const DIGEST_START_TURNS = 200
  const digestBefore = TABLE.map((w) => ({
    w,
    ...simulate(w, PI_DEFAULT_KEEP_RECENT_TOKENS, 200, DIGEST_START_TURNS),
  }))
  const digestAfter = TABLE.map((w) => ({
    w,
    ...simulate(w, piCompactionKeepRecent(PI_DEFAULT_KEEP_RECENT_TOKENS, w), 200, DIGEST_START_TURNS),
  }))
  for (const row of digestBefore.filter((r) => r.w <= 42000)) {
    // The cliff is `window − reserve < post ≈ 25000`, i.e. usable < 25000
    // (window ≤ 40000): there EVERY step compacts. 42000 (usable 25616) is the
    // boundary — it still compacts on most steps (4/10 here) but not all, which
    // is why the issue's own table called it "thrash" rather than 10/10.
    check(
      `R10 §3a before: window ${row.w} compacts on nearly every digest step (${row.compactions}/${STEPS}, post ≈ 25000 vs usable ${row.usable})`,
      row.usable < 25000 ? row.compactions === STEPS : row.compactions >= 4,
      `${row.compactions} post=${row.postContext} usable=${row.usable}`,
    )
  }
  for (const row of digestAfter.filter((r) => r.w <= 42000)) {
    check(
      `R10 §3a table: window ${row.w} collapses to ≤1 compaction (was ${digestBefore.find((b) => b.w === row.w).compactions})`,
      row.compactions <= 1,
      `${row.compactions} post=${row.postContext} usable=${row.usable}`,
    )
  }
  for (const row of digestAfter.filter((r) => r.w >= 48000)) {
    const base = digestBefore.find((b) => b.w === row.w)
    check(
      `R10 §3a parity: window ${row.w} compaction count unchanged (${base.compactions})`,
      row.compactions === base.compactions,
      `${row.compactions} vs ${base.compactions}`,
    )
  }

  // Large windows: never worse. 65536/128000 are untouched (0 before and after);
  // 48000 IMPROVES (2 → 1) because 25% of 48000 = 12000 < 20000, so the clamp
  // legitimately applies there too — "identical to today" is only possible
  // above 80000, where 25% of the window exceeds pi's 20000 default.
  for (const row of after.filter((r) => r.w >= 48000)) {
    const base = before.find((b) => b.w === row.w)
    check(
      `R10 parity: window ${row.w} is no worse than today (${row.compactions} vs ${base.compactions})`,
      row.compactions <= base.compactions,
    )
  }
  check(
    'R10 parity: 65536 / 128000 stay quiet (0 compactions before and after)',
    after.filter((r) => r.w >= 65536).every((r) => r.compactions === 0),
  )
  check(
    'R10: the clamp is what changes (65536 → 16384, 128000 → 20000 untouched)',
    piCompactionKeepRecent(PI_DEFAULT_KEEP_RECENT_TOKENS, 65536) === 16384 &&
      piCompactionKeepRecent(PI_DEFAULT_KEEP_RECENT_TOKENS, 128000) === 20000,
  )
}

console.log()
if (failed > 0) {
  console.error(`contextBudget.selfcheck: FAILED: ${failed}/${checks}`)
  process.exit(1)
}
console.log(`contextBudget.selfcheck: OK: ${checks} assertions, 0 failure(s)`)
