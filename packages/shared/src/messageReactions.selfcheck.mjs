#!/usr/bin/env node
// messageReactions selfcheck — run: node --import tsx packages/shared/src/messageReactions.selfcheck.mjs
// Also auto-discovered by apps/desktop/scripts/run-selfchecks.mjs (walk src/**/*.selfcheck.mjs)
//
// Why this gate exists: reactions are persisted as per-actor ui-event patches and
// folded back on reload. A regression here silently loses one actor's tapback,
// resurrects a retracted reaction (the "zombie tapback" bug), or lets a hostile
// payload paint arbitrary text where an emoji belongs. Pure node only.
import assert from 'node:assert/strict'
import {
  REACTION_MAX_EMOJI_LEN,
  REACTION_PREVIEW_MAX_CHARS,
  TAPBACK_EMOJIS,
  applyReactionChange,
  buildReactionUiPatch,
  formatUserReactionPrompt,
  mergeReactionPatch,
  normalizeMessageReactions,
  normalizeReactionEmoji,
  pickReactionTarget,
} from './messageReactions.ts'

function eq(a, b, msg) { assert.deepEqual(a, b, msg) }
function ok(v, msg) { assert.ok(v, msg) }

// ── 1. normalizeReactionEmoji: trim, retract signal, hostile payloads ──────
{
  ok(Array.isArray(TAPBACK_EMOJIS) && TAPBACK_EMOJIS.length === 8, 'palette exported')
  eq(TAPBACK_EMOJIS[0], '👍')
  eq(REACTION_MAX_EMOJI_LEN, 16)
  eq(REACTION_PREVIEW_MAX_CHARS, 240)

  // non-strings are never emojis
  for (const bad of [null, undefined, 0, 42, true, {}, [], Symbol('x')]) {
    eq(normalizeReactionEmoji(bad), null, `non-string rejected: ${String(bad)}`)
  }
  // empty / whitespace-only is the explicit RETRACT signal, not invalid
  eq(normalizeReactionEmoji(''), '')
  eq(normalizeReactionEmoji('   \n\t '), '')
  // valid emoji is trimmed
  eq(normalizeReactionEmoji('  👍  '), '👍')
  eq(normalizeReactionEmoji('❤️'), '❤️')
  // control characters rejected (negative control: a hostile payload)
  eq(normalizeReactionEmoji('a\u0000b'), null, 'NUL rejected')
  eq(normalizeReactionEmoji('👍\u001b[31m'), null, 'ANSI escape rejected')
  eq(normalizeReactionEmoji('\u007f'), null, 'DEL rejected')
  // length caps: code points > 16 rejected
  eq(normalizeReactionEmoji('a'.repeat(REACTION_MAX_EMOJI_LEN)), 'a'.repeat(REACTION_MAX_EMOJI_LEN), '16 code points allowed')
  eq(normalizeReactionEmoji('a'.repeat(REACTION_MAX_EMOJI_LEN + 1)), null, '17 code points rejected')
  // astral emoji: 16 code points = 32 UTF-16 units, allowed; 17 = 34, rejected
  eq(normalizeReactionEmoji('😀'.repeat(16)), '😀'.repeat(16), '16 astral code points allowed (32 UTF-16 units)')
  eq(normalizeReactionEmoji('😀'.repeat(17)), null, '17 astral code points rejected')
  eq(normalizeReactionEmoji('x'.repeat(33)), null, 'over-long UTF-16 rejected')
}

// ── 2. normalizeMessageReactions: tolerant read, actor stamping, ts fallback ─
{
  eq(normalizeMessageReactions(undefined), undefined)
  eq(normalizeMessageReactions(null), undefined)
  eq(normalizeMessageReactions('nope'), undefined)
  eq(normalizeMessageReactions([]), undefined)
  eq(normalizeMessageReactions({}), undefined, 'no slots → undefined')

  eq(
    normalizeMessageReactions({ user: { emoji: '👍', ts: 5 } }),
    { user: { actor: 'user', emoji: '👍', ts: 5 } },
  )
  // actor is stamped from the SLOT, never trusted from the payload
  eq(
    normalizeMessageReactions({ user: { actor: 'agent', emoji: '👍', ts: 1 } }),
    { user: { actor: 'user', emoji: '👍', ts: 1 } },
    'slot name wins over a spoofed actor field',
  )
  eq(
    normalizeMessageReactions({
      user: { emoji: '👍', ts: 1 },
      agent: { emoji: '❤️', ts: 2 },
    }),
    {
      user: { actor: 'user', emoji: '👍', ts: 1 },
      agent: { actor: 'agent', emoji: '❤️', ts: 2 },
    },
  )
  // invalid / missing / negative / NaN ts → 0
  for (const ts of [undefined, null, -1, NaN, Infinity, '5', {}]) {
    eq(
      normalizeMessageReactions({ user: { emoji: '👍', ts } }),
      { user: { actor: 'user', emoji: '👍', ts: 0 } },
      `bad ts falls back to 0: ${String(ts)}`,
    )
  }
  // negative control: invalid emoji slots are DROPPED, never guessed
  eq(normalizeMessageReactions({ user: { emoji: '' } }), undefined, 'empty emoji dropped')
  eq(normalizeMessageReactions({ user: { emoji: '  ' } }), undefined, 'whitespace emoji dropped')
  eq(normalizeMessageReactions({ user: { emoji: 'a\u0000b' } }), undefined, 'control-char emoji dropped')
  eq(normalizeMessageReactions({ user: { emoji: 42 } }), undefined, 'non-string emoji dropped')
  eq(normalizeMessageReactions({ user: 'nope', agent: { emoji: '❤️', ts: 2 } }), {
    agent: { actor: 'agent', emoji: '❤️', ts: 2 },
  }, 'non-record slot dropped, valid sibling kept')
}

// ── 3. applyReactionChange: add / replace / toggle / retract / sibling ─────
{
  const added = applyReactionChange(undefined, 'user', '👍', 10)
  eq(added, { user: { actor: 'user', emoji: '👍', ts: 10 } }, 'add on empty')

  const replaced = applyReactionChange(added, 'user', '🎉', 20)
  eq(replaced, { user: { actor: 'user', emoji: '🎉', ts: 20 } }, 'replace same actor')

  // toggle: same emoji a second time retracts
  eq(applyReactionChange(replaced, 'user', '🎉', 30, { toggle: true }), undefined, 'toggle off last reaction')
  // toggle with a DIFFERENT emoji replaces (does not retract)
  eq(
    applyReactionChange(replaced, 'user', '🔥', 31, { toggle: true }),
    { user: { actor: 'user', emoji: '🔥', ts: 31 } },
    'toggle with another emoji replaces',
  )
  // empty string is an explicit retract even without toggle
  eq(applyReactionChange(replaced, 'user', '', 32), undefined, 'empty string retracts')

  // sibling actor preserved verbatim (the core bidirectional invariant)
  const both = applyReactionChange(added, 'agent', '❤️', 40)
  eq(both, {
    user: { actor: 'user', emoji: '👍', ts: 10 },
    agent: { actor: 'agent', emoji: '❤️', ts: 40 },
  }, 'agent add preserves user')
  eq(applyReactionChange(both, 'user', '', 41), {
    agent: { actor: 'agent', emoji: '❤️', ts: 40 },
  }, 'user retract preserves agent')
  eq(applyReactionChange(both, 'agent', '', 42), {
    user: { actor: 'user', emoji: '👍', ts: 10 },
  }, 'agent retract preserves user')

  // invalid emoji leaves existing untouched (no partial write)
  eq(applyReactionChange(both, 'user', 'a\u0000b', 50), both, 'invalid emoji → unchanged')
  eq(applyReactionChange(null, 'user', 'x'.repeat(17), 50), undefined, 'invalid emoji on empty → undefined')
  // invalid ts is stamped 0, never NaN
  eq(
    applyReactionChange(undefined, 'user', '👍', Number.NaN),
    { user: { actor: 'user', emoji: '👍', ts: 0 } },
  )
  // existing garbage is normalized first
  eq(
    applyReactionChange({ user: { emoji: '' }, agent: { emoji: '👀', ts: 7 } }, 'user', '👍', 1),
    { agent: { actor: 'agent', emoji: '👀', ts: 7 }, user: { actor: 'user', emoji: '👍', ts: 1 } },
    'existing invalid slot dropped before applying',
  )
}

// ── 4. mergeReactionPatch: per-actor merge / retract / full clear ──────────
{
  const base = {
    user: { actor: 'user', emoji: '👍', ts: 1 },
    agent: { actor: 'agent', emoji: '❤️', ts: 2 },
  }
  // merge leaves absent actors untouched
  eq(mergeReactionPatch(base, { user: { emoji: '🎉', ts: 3 } }), {
    user: { actor: 'user', emoji: '🎉', ts: 3 },
    agent: { actor: 'agent', emoji: '❤️', ts: 2 },
  }, 'actor merge keeps sibling')
  // explicit null on an actor retracts only that actor
  eq(mergeReactionPatch(base, { user: null }), { agent: { actor: 'agent', emoji: '❤️', ts: 2 } }, 'null actor retracts')
  eq(mergeReactionPatch(base, { agent: null }), { user: { actor: 'user', emoji: '👍', ts: 1 } }, 'null agent retracts')
  // full clear
  eq(mergeReactionPatch(base, null), undefined, 'top-level null clears everything')
  // retracting the last actor yields undefined (callers delete the key)
  eq(mergeReactionPatch({ user: { emoji: '👍', ts: 1 } }, { user: null }), undefined)
  // empty string in a patch also retracts
  eq(mergeReactionPatch(base, { user: { emoji: '' } }), { agent: { actor: 'agent', emoji: '❤️', ts: 2 } }, 'empty emoji retracts')
  // non-object patch returns normalized existing (a bad event cannot wipe a tapback)
  eq(mergeReactionPatch(base, 'nope'), base, 'non-object patch preserves existing')
  eq(mergeReactionPatch(undefined, 'nope'), undefined, 'non-object patch on empty → undefined')
  eq(mergeReactionPatch(undefined, {}), undefined, 'empty patch on empty → undefined')
  // invalid actor value is ignored (never retracts by accident)
  eq(mergeReactionPatch(base, { user: 'nope' }), base, 'non-object actor value ignored')
  eq(mergeReactionPatch(base, { user: { emoji: 'a\u0000b' } }), base, 'invalid emoji ignored')
  // bad ts in a patch falls back to 0
  eq(
    mergeReactionPatch(undefined, { user: { emoji: '👍', ts: -5 } }),
    { user: { actor: 'user', emoji: '👍', ts: 0 } },
  )
  // pre-existing garbage normalized
  eq(mergeReactionPatch({ user: { emoji: '' } }, { agent: { emoji: '🔥', ts: 9 } }), {
    agent: { actor: 'agent', emoji: '🔥', ts: 9 },
  }, 'invalid existing slot dropped')
}

// ── 5. buildReactionUiPatch: one actor per persisted patch ─────────────────
{
  const next = {
    user: { actor: 'user', emoji: '👍', ts: 1 },
    agent: { actor: 'agent', emoji: '❤️', ts: 2 },
  }
  eq(buildReactionUiPatch(next, 'user'), { user: { actor: 'user', emoji: '👍', ts: 1 } }, 'only the named actor is written')
  eq(buildReactionUiPatch(next, 'agent'), { agent: { actor: 'agent', emoji: '❤️', ts: 2 } })
  // retraction is an explicit null so the fold can distinguish "retract" from
  // "this patch does not talk about that actor"
  eq(buildReactionUiPatch({ agent: next.agent }, 'user'), { user: null }, 'retracted actor → null')
  eq(buildReactionUiPatch(undefined, 'agent'), { agent: null }, 'undefined record → null')
  ok(!('agent' in buildReactionUiPatch(next, 'user')), 'sibling actor is never included')
  // Negative control: a full-record write WOULD clobber the sibling.
  const wholeRecord = next
  eq(buildReactionUiPatch(wholeRecord, 'user'), { user: next.user }, 'not the whole record')
  assert.notDeepEqual(buildReactionUiPatch(wholeRecord, 'user'), { user: next.user, agent: next.agent })
}

// ── 6. pickReactionTarget: joins, hidden turns, fail-closed misses ─────────
{
  const messages = [
    { id: 'u1', role: 'user', content: 'first', createdAt: 1 },
    { id: 'a1', role: 'assistant', content: 'reply one', createdAt: 2 },
    { id: 'u2', role: 'user', content: 'HIDDEN TRIGGER', createdAt: 3, hidden: true },
    { id: 'u3', role: 'user', content: 'third', entryId: 'e3', createdAt: 4 },
    { id: 'a2', role: 'assistant', content: 'reply two', entryId: 'e-a2', createdAt: 5 },
  ]
  eq(pickReactionTarget(messages)?.id, 'u3', 'latest visible user turn')
  eq(pickReactionTarget(messages, { messagesBack: 1 })?.id, 'u1', 'messagesBack 1 skips the hidden turn')
  eq(pickReactionTarget(messages, { messagesBack: 2 }), null, 'messagesBack past the start → null')
  eq(pickReactionTarget(messages, { messagesBack: -5 })?.id, 'u3', 'negative back clamps to 0')
  eq(pickReactionTarget(messages, { messagesBack: 0.9 })?.id, 'u3', 'fractional back floors')
  eq(pickReactionTarget(messages, { role: 'assistant' })?.id, 'a2', 'assistant role')
  eq(pickReactionTarget(messages, { role: 'assistant', messagesBack: 1 })?.id, 'a1', 'assistant messagesBack')
  eq(pickReactionTarget(messages, { role: 'assistant', messagesBack: 2 }), null, 'assistant past the start → null')

  // exact __entryId join; a miss fails closed (never retargets)
  eq(pickReactionTarget(messages, { entryId: 'e3' })?.id, 'u3', 'entryId hit')
  eq(pickReactionTarget(messages, { entryId: 'e-a2' })?.id, 'a2', 'entryId hit on assistant row')
  eq(pickReactionTarget(messages, { entryId: 'nope' }), null, 'entryId miss → null (fail closed)')
  eq(pickReactionTarget(messages, { entryId: '' })?.id, 'u3', 'empty entryId is not an explicit join')

  // explicit messageId matches id OR entryId; a miss fails closed
  eq(pickReactionTarget(messages, { messageId: 'u1' })?.id, 'u1', 'messageId by id')
  eq(pickReactionTarget(messages, { messageId: 'e3' })?.id, 'u3', 'messageId by entryId')
  eq(pickReactionTarget(messages, { messageId: 'missing' }), null, 'messageId miss → null (fail closed)')

  // hidden rows are NEVER targets, even by explicit join
  const hiddenWithEntry = [...messages, { id: 'uh', role: 'user', content: 'hidden', entryId: 'eh', hidden: true }]
  eq(pickReactionTarget(hiddenWithEntry, { entryId: 'eh' }), null, 'hidden row rejected by explicit entryId')
  eq(pickReactionTarget(hiddenWithEntry, { messageId: 'uh' }), null, 'hidden row rejected by explicit messageId')
  eq(pickReactionTarget(hiddenWithEntry)?.id, 'u3', 'hidden row skipped by role search')

  // invalid rows dropped; empty nullish inputs safe
  const junk = [null, 42, {}, { id: '', role: 'user' }, { id: 'ok', role: 'user', content: 'ok' }]
  eq(pickReactionTarget(junk)?.id, 'ok', 'invalid rows filtered')
  eq(pickReactionTarget([]), null)
  eq(pickReactionTarget(null), null)
  eq(pickReactionTarget(undefined), null)
}

// ── 7. formatUserReactionPrompt: preview collapse / truncation / empty ─────
{
  const suffix =
    'If this reaction is simply a light acknowledgement or conversation-closing gesture (such as 👍, 👌, 👏, ✅, or ❤️ when nothing further is needed), reply with exact text "SILENT" and nothing else so no unnecessary follow-up message is sent. Otherwise, respond naturally and concisely in the conversation\'s language.'
  // Conversation-closing tapbacks must not buy a reply (issue #8): the prompt
  // owns the exact sentinel the host's silent hold understands.
  ok(suffix.includes('"SILENT"'), 'the prompt tells the agent to answer a closing reaction with exact "SILENT"')
  ok(suffix.includes('👍') && suffix.includes('❤️'), 'the prompt names the acknowledgement emoji examples')
  eq(
    formatUserReactionPrompt({ emoji: '👍', messagePreview: 'hello there' }),
    `[User reacted with 👍 to your message: "hello there"]\n${suffix}`,
    'short preview',
  )
  eq(
    formatUserReactionPrompt({ emoji: '  👍  ' }),
    `[User reacted with 👍 to your previous message]\n${suffix}`,
    'empty preview falls back to "previous message"; emoji trimmed',
  )
  eq(
    formatUserReactionPrompt({ emoji: '❤️', messagePreview: '  \n\t ' }),
    `[User reacted with ❤️ to your previous message]\n${suffix}`,
    'whitespace-only preview treated as empty',
  )
  // internal whitespace collapsed to one line
  eq(
    formatUserReactionPrompt({ emoji: '😂', messagePreview: 'line one\n\nline two\t end' }),
    `[User reacted with 😂 to your message: "line one line two end"]\n${suffix}`,
    'internal whitespace collapsed',
  )
  // long preview truncated to the cap with a trailing ellipsis
  const long = 'x'.repeat(REACTION_PREVIEW_MAX_CHARS + 50)
  const longPrompt = formatUserReactionPrompt({ emoji: '🎉', messagePreview: long })
  ok(longPrompt.includes('x'.repeat(REACTION_PREVIEW_MAX_CHARS) + '…'), 'long preview truncated with …')
  ok(!longPrompt.includes('x'.repeat(REACTION_PREVIEW_MAX_CHARS + 1)), 'nothing beyond the cap leaks')
  // exactly-at-cap is NOT truncated
  const atCap = 'y'.repeat(REACTION_PREVIEW_MAX_CHARS)
  const atCapPrompt = formatUserReactionPrompt({ emoji: '🎉', messagePreview: atCap })
  ok(atCapPrompt.includes(atCap + '"'), 'exactly at the cap is kept verbatim')
  ok(!atCapPrompt.includes('y'.repeat(REACTION_PREVIEW_MAX_CHARS) + '…'), 'no ellipsis at the cap')
  // invalid emoji falls back to the trimmed raw string (never "null"/"undefined")
  eq(
    formatUserReactionPrompt({ emoji: 'a\u0000b ' , messagePreview: '' }),
    `[User reacted with a\u0000b to your previous message]\n${suffix}`,
    'invalid emoji falls back to the trimmed raw string',
  )
  // messageId is accepted but never leaks into the prompt text
  const withId = formatUserReactionPrompt({ emoji: '👏', messagePreview: 'ok', messageId: 'internal-id' })
  ok(!withId.includes('internal-id'), 'routing id never leaks into prompt text')
}

console.log('messageReactions.selfcheck: all passed')
