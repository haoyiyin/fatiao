#!/usr/bin/env node
/**
 * Issue #8 — bidirectional chat reactions (renderer/preload half).
 *
 * Why this gate exists: the tapback UI has three contracts that are easy to
 * break silently — (1) the preload bridge names the exact Lane 2A channels,
 * (2) the picker is PORTALLED because `.ft-slot-scroll-x` clips popups, and
 * Escape is handled per-component (never a second document keydown owner),
 * (3) reaction persistence is a PER-ACTOR ui-event patch carrying `__loc` and
 * `__entryId`, so one actor's toggle cannot erase the sibling's slot on reload.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/renderer/src/chat/messageReactions.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeReactionPickerPosition } from './ReactionBar.tsx'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(resolve(here, rel), 'utf8')

const preloadSrc = read('../../../preload/index.ts')
const envSrc = read('../env.d.ts')
const harnessSrc = read('../harness.tsx')
const sessionTypesSrc = read('../types/session.ts')
const sessionContextSrc = read('../state/SessionContext.tsx')
const bridgeSrc = read('../hooks/useAgentBridge.ts')
const bubbleSrc = read('MessageBubble.tsx')
const reactionBarSrc = read('ReactionBar.tsx')
const appCss = read('../App.css')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`ok - ${name}`)
  } catch (e) {
    fail += 1
    console.log(`FAIL ${name}: ${e?.message ?? e}`)
  }
}

// ── 1. picker geometry (pure helper imported from the shipped component) ───
check('picker sits 6px below a normal anchor by default', () => {
  assert.deepEqual(
    computeReactionPickerPosition(
      { left: 100, top: 500, right: 140, bottom: 528 },
      { width: 280, height: 36 },
      { width: 1000, height: 800 },
    ),
    { left: 100, top: 534 },
  )
})

check('picker flips 6px above when below would exceed the viewport bottom', () => {
  assert.deepEqual(
    computeReactionPickerPosition(
      { left: 100, top: 752, right: 140, bottom: 780 },
      { width: 280, height: 36 },
      { width: 1000, height: 800 },
    ),
    { left: 100, top: 710 },
  )
})

check('picker clamps inside a narrow viewport (both edges)', () => {
  assert.deepEqual(
    computeReactionPickerPosition(
      { left: 90, top: 500, right: 130, bottom: 528 },
      { width: 280, height: 36 },
      { width: 100, height: 800 },
    ),
    { left: 8, top: 534 },
  )
  assert.deepEqual(
    computeReactionPickerPosition(
      { left: 350, top: 500, right: 390, bottom: 528 },
      { width: 280, height: 36 },
      { width: 400, height: 800 },
    ),
    { left: 112, top: 534 },
  )
})

// ── 2. preload / env / harness bridge names the Lane 2A channels exactly ────
check('preload exposes onMessageReaction on message:reaction', () => {
  assert.match(preloadSrc, /onMessageReaction:\s*\(cb: \(payload: unknown\) => void\): \(\(\) => void\) => \{/)
  assert.match(preloadSrc, /ipcRenderer\.on\('message:reaction', handler\)/)
  assert.match(preloadSrc, /ipcRenderer\.removeListener\('message:reaction', handler\)/)
})
check('preload exposes messageReactionAck on message:reaction:ack', () => {
  assert.match(
    preloadSrc,
    /messageReactionAck:\s*\(payload: \{ id: string; applied: boolean; messageId\?: string; reason\?: string \}\): Promise<unknown> =>/,
  )
  assert.match(preloadSrc, /ipcRenderer\.invoke\('message:reaction:ack', payload\)/)
})
check('preload exposes agentReactToMessage on agent:reactToMessage', () => {
  assert.match(
    preloadSrc,
    /agentReactToMessage:\s*\(payload: \{ sessionId: string; messageId: string; entryId\?: string; emoji: string; messagePreview\?: string;/,
  )
  assert.match(preloadSrc, /ipcRenderer\.invoke\('agent:reactToMessage', payload\)/)
})
check('env.d.ts mirrors the three bridge signatures', () => {
  assert.match(envSrc, /onMessageReaction: \(cb: \(payload: unknown\) => void\) => \(\(\) => void\)/)
  assert.match(
    envSrc,
    /messageReactionAck: \(payload: \{ id: string; applied: boolean; messageId\?: string; reason\?: string \}\) => Promise<unknown>/,
  )
  assert.match(envSrc, /agentReactToMessage: \(payload: \{ sessionId: string; messageId: string;/)
})
check('harness has no-op stubs so the mounted editors keep booting', () => {
  assert.match(harnessSrc, /onMessageReaction: \(\) => \(\) => \{\}/)
  assert.match(harnessSrc, /messageReactionAck: async \(\) => \(\{ ok: true \}\)/)
  assert.match(harnessSrc, /agentReactToMessage: async \(\) => \(\{ ok: true \}\)/)
})

// ── 3. session types + durable per-actor persistence ────────────────────────
check('Message carries optional reactions and the action carries reactionsPatch', () => {
  assert.match(sessionTypesSrc, /reactions\?: MessageReactions/)
  assert.match(sessionTypesSrc, /reactions\?: MessageReactions \| null/)
  assert.match(sessionTypesSrc, /reactionsPatch\?: MessageReactionsPatch/)
  assert.match(sessionTypesSrc, /skipUiEvent\?: boolean/)
})
check("DURABLE_MESSAGE_FIELDS includes 'reactions'", () => {
  assert.match(
    sessionContextSrc,
    /const DURABLE_MESSAGE_FIELDS = \[[\s\S]*?'reactions'[\s\S]*?\] as const/,
  )
})
check('SessionContext mirrors only the named actor patch + entryId locator', () => {
  assert.match(sessionContextSrc, /if \(action\.reactions !== undefined\) patch\.reactions = action\.reactions \?\? undefined/)
  assert.match(sessionContextSrc, /if \(action\.skipUiEvent !== true\) \{/)
  assert.match(sessionContextSrc, /patch\.reactions = action\.reactionsPatch/)
  assert.match(sessionContextSrc, /patch\.__entryId = target\.entryId/)
  assert.match(sessionContextSrc, /patch\.__loc = loc/)
})

// ── 4. live bridge applies agent -> user reactions and acks ─────────────────
check('useAgentBridge subscribes, picks a user target, patches, and acks', () => {
  assert.match(
    bridgeSrc,
    /import \{[^}]*applyReactionChange[^}]*buildReactionUiPatch[^}]*pickReactionTarget[^}]*\} from '@fatiao\/shared'/,
  )
  assert.match(bridgeSrc, /const subscribe = window\.api\.onMessageReaction/)
  assert.match(bridgeSrc, /p\?\.actor !== 'agent'/)
  assert.match(bridgeSrc, /pickReactionTarget\(session\.messages, \{/)
  assert.match(bridgeSrc, /role: 'user'/)
  assert.match(bridgeSrc, /applyReactionChange\(target\.reactions, 'agent', p\.emoji, ts\)/)
  assert.match(bridgeSrc, /buildReactionUiPatch\(next, 'agent'\)/)
  assert.match(bridgeSrc, /skipUiEvent: p\.persisted === true/)
  assert.match(bridgeSrc, /window\.api\.messageReactionAck\(\{/)
  assert.match(bridgeSrc, /'unknown-session'/)
  assert.match(bridgeSrc, /'no-target'/)
})
check('the bridge does not gain a second reply/prompt path for reactions', () => {
  assert.doesNotMatch(bridgeSrc, /formatUserReactionPrompt/)
})

// ── 4b. live target resolution: entryId first, then messagesBack ────────────
function hasLiveReactionFallback(source) {
  const start = source.indexOf('const explicitMessageId')
  const end = source.indexOf('const target = picked', start)
  if (start === -1 || end === -1 || end <= start) return false
  const block = source.slice(start, end)
  const explicitAt = block.indexOf("pickReactionTarget(session.messages, { messageId: explicitMessageId, role: 'user' })")
  const entryAt = block.indexOf("pickReactionTarget(session.messages, { entryId, role: 'user' })")
  const fallbackAt = block.indexOf(') ??')
  const backAt = block.indexOf("pickReactionTarget(session.messages, { messagesBack: messagesBack ?? 0, role: 'user' })")
  if (explicitAt === -1 || entryAt === -1 || fallbackAt === -1 || backAt === -1) return false
  if (!(explicitAt < entryAt && entryAt < fallbackAt && fallbackAt < backAt)) return false
  // An explicit messageId miss must never be retargeted positionally.
  return !block.slice(explicitAt, entryAt).includes('messagesBack')
}

check('useAgentBridge falls back entryId -> messagesBack only when messageId is absent', () => {
  assert.equal(hasLiveReactionFallback(bridgeSrc), true)
})
check('negative control — dropping the messagesBack fallback reds the bridge reader', () => {
  assert.equal(
    hasLiveReactionFallback(
      bridgeSrc.replace(
        "pickReactionTarget(session.messages, { messagesBack: messagesBack ?? 0, role: 'user' })",
        'null',
      ),
    ),
    false,
  )
})
check('negative control — an explicit messageId joining the positional fallback fails', () => {
  const mutated = bridgeSrc.replace(
    "? pickReactionTarget(session.messages, { messageId: explicitMessageId, role: 'user' })",
    "? pickReactionTarget(session.messages, { messageId: explicitMessageId, role: 'user' }) ?? pickReactionTarget(session.messages, { messagesBack: messagesBack ?? 0, role: 'user' })",
  )
  assert.equal(hasLiveReactionFallback(mutated), false)
})

// ── 4c. reaction ui-events are flushed immediately, not after the debounce ──
function hasImmediateReactionFlush(source) {
  const start = source.indexOf("} else if (action.type === 'message/update') {")
  const end = source.indexOf("} else if (action.type === 'artifact/append'", start)
  if (start === -1 || end === -1 || end <= start) return false
  const branch = source.slice(start, end)
  const queueAt = branch.indexOf("queueUiEvent(action.sessionId, 'msg', action.messageId, patch)")
  const guardAt = branch.indexOf('action.reactionsPatch !== undefined', queueAt)
  const flushAt = branch.lastIndexOf('flushUiQueue()')
  return queueAt !== -1 && guardAt > queueAt && flushAt > guardAt
}

check('SessionContext flushes the ui-event queue immediately for reaction patches', () => {
  assert.equal(hasImmediateReactionFlush(sessionContextSrc), true)
  assert.match(sessionContextSrc, /if \(action\.reactionsPatch !== undefined\) \{[\s\S]{0,220}flushUiQueue\(\)/)
})
check('negative control — removing the immediate reaction flush reds the context reader', () => {
  const mutated = sessionContextSrc.replace(
    'if (action.reactionsPatch !== undefined) {\n            if (uiTimerRef.current != null) {',
    'if (false) {\n            if (uiTimerRef.current != null) {',
  )
  assert.notEqual(mutated, sessionContextSrc, 'the negative control must mutate the reaction flush guard')
  assert.equal(hasImmediateReactionFlush(mutated), false)
})

// ── 5. bubble wiring ────────────────────────────────────────────────────────
check('MessageBubble renders badges and the picker trigger', () => {
  assert.match(bubbleSrc, /import \{ ReactionBadges, ReactionPickerButton \} from '\.\/ReactionBar'/)
  assert.match(bubbleSrc, /<ReactionBadges\s+reactions=\{message\.reactions\}/)
  assert.match(bubbleSrc, /onToggleUserReaction=\{handleUserReaction\}/)
  assert.match(bubbleSrc, /<ReactionPickerButton/)
  assert.match(bubbleSrc, /onOpenChange=\{setReactionPickerOpen\}/)
  assert.match(bubbleSrc, /activeEmoji=\{message\.reactions\?\.user\?\.emoji\}/)
})
check('MessageBubble user reaction toggles, patches one actor, and fires the host call', () => {
  assert.match(bubbleSrc, /const handleUserReaction = \(emoji: string\): void => \{/)
  assert.match(bubbleSrc, /applyReactionChange\(message\.reactions, 'user', emoji, Date\.now\(\), \{ toggle: true \}\)/)
  assert.match(bubbleSrc, /const uiPatch = buildReactionUiPatch\(next, 'user'\)/)
  assert.match(bubbleSrc, /reactionsPatch: uiPatch/)
  assert.match(bubbleSrc, /window\.api\.agentReactToMessage\?\.\(\{/)
  assert.match(bubbleSrc, /messagePreview: body\.slice\(0, 300\)/)
  // The renderer already dispatched `reactionsPatch` and flushed
  // ui-events.jsonl, so the host call must not append the ui-event twice.
  assert.match(bubbleSrc, /window\.api\.agentReactToMessage\?\.\(\{[\s\S]{0,500}?alreadyPersisted: true,/)
  assert.match(bubbleSrc, /hovered \|\| focused \|\| reactionPickerOpen/)
})
check('assistant action strip is kept visible while the picker is open', () => {
  const pickerAt = bubbleSrc.indexOf('<ReactionPickerButton')
  const actionAt = bubbleSrc.lastIndexOf('hovered || focused || reactionPickerOpen', pickerAt)
  assert.ok(actionAt > 0 && actionAt < pickerAt, 'picker must live inside the reactionPickerOpen-gated action row')
})

// ── 6. ReactionBar portal + escape ownership ────────────────────────────────
check('ReactionBar portals the picker and uses the shared palette', () => {
  assert.match(reactionBarSrc, /import \{ createPortal \} from 'react-dom'/)
  assert.match(reactionBarSrc, /import \{ TAPBACK_EMOJIS, type MessageReactions \} from '@fatiao\/shared'/)
  assert.match(reactionBarSrc, /createPortal\(/)
  assert.match(reactionBarSrc, /TAPBACK_EMOJIS\.map\(/)
  assert.match(reactionBarSrc, /className="ft-reaction-picker"/)
  assert.match(reactionBarSrc, /role="menuitem"/)
  assert.match(reactionBarSrc, /data-reaction-choice=\{emoji\}/)
})
check('ReactionBar has no document keydown listener; Escape is React onKeyDown', () => {
  assert.doesNotMatch(reactionBarSrc, /document\.addEventListener\('keydown'/)
  assert.match(reactionBarSrc, /const onTriggerKeyDown = \(event: KeyboardEvent<HTMLButtonElement>\): void => \{/)
  assert.match(reactionBarSrc, /const onPickerKeyDown = \(event: KeyboardEvent<HTMLDivElement>\): void => \{/)
  assert.match(reactionBarSrc, /event\.key !== 'Escape'/)
  assert.match(reactionBarSrc, /triggerRef\.current\?\.focus\(\)/)
})
check('ReactionBar repositions on resize/scroll and closes on outside pointerdown', () => {
  assert.match(reactionBarSrc, /window\.addEventListener\('resize', onReposition\)/)
  assert.match(reactionBarSrc, /window\.addEventListener\('scroll', onReposition, true\)/)
  assert.match(reactionBarSrc, /document\.addEventListener\('pointerdown', onPointerDown, true\)/)
  assert.match(reactionBarSrc, /pickerRef\.current\?\.contains\(target\)/)
})

// ── 7. CSS: flat, token-only, compact badges, crisp picker ──────────────────
const cssNoComments = appCss.replace(/\/\*[\s\S]*?\*\//g, '')

/** Collect every top-level rule whose selector mentions `.ft-reaction-`.
 *  Slicing from the first reaction selector to EOF swallowed unrelated sections
 *  added later in App.css (e.g. `.ft-sharing-bar`), turning their border rules
 *  into false reaction-CSS failures. This keeps the reaction gate strict over
 *  every reaction rule while ignoring neighbouring sections. */
function extractReactionCss(cssText) {
  const rules = []
  let i = 0
  while (i < cssText.length) {
    const open = cssText.indexOf('{', i)
    if (open < 0) break
    const selector = cssText.slice(i, open).trim()
    let depth = 1
    let j = open + 1
    while (j < cssText.length && depth > 0) {
      if (cssText[j] === '{') depth++
      else if (cssText[j] === '}') depth--
      j++
    }
    if (!selector.startsWith('@') && /\.ft-reaction-/.test(selector)) {
      rules.push(`${selector} ${cssText.slice(open, j)}`)
    }
    i = j
  }
  return rules.join('\n')
}

const reactionCss = extractReactionCss(cssNoComments)

function declaredTokens(selector) {
  const at = cssNoComments.indexOf(selector)
  assert.notEqual(at, -1, `${selector} block must exist`)
  const open = cssNoComments.indexOf('{', at)
  const close = cssNoComments.indexOf('}', open)
  const body = cssNoComments.slice(open + 1, close)
  return new Set([...body.matchAll(/(--ft-[a-z-]+)\s*:/g)].map((m) => m[1]))
}

function validateReactionCss(block) {
  assert.ok(block.length > 500, 'reaction CSS block is missing')
  const shadows = block.match(/box-shadow:[^;]*;/g) ?? []
  assert.deepEqual(
    shadows.filter((s) => !/box-shadow:\s*none\s*;/.test(s)),
    [],
    'reaction CSS must be shadow-free',
  )
  const radii = [...block.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1].trim())
  for (const radius of radii) {
    assert.ok(
      /^(var\(--ft-radius-(sm|md|lg|pill)\)|0|inherit)$/.test(radius),
      `unexpected radius form: ${radius}`,
    )
  }
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block), false, 'no hex colours in reaction CSS')
  const colours = [...block.matchAll(/(?<![-\w])(?:color|background):\s*([^;]+);/g)]
    .map((m) => m[1].trim())
    .filter(
      (v) =>
        v !== '' &&
        !/^var\(--ft-[a-z-]+\)$/.test(v) &&
        !['transparent', 'none', 'inherit'].includes(v),
    )
  assert.deepEqual(colours, [], `raw colours in reaction CSS: ${colours.join(' ')}`)
  assert.equal(
    /border:\s*(?:\d|1px)/.test(block),
    false,
    'border must use the var(--ft-border) / var(--ft-border-strong) shorthands',
  )
}

check('reaction CSS obeys the flat/token rules', () => {
  validateReactionCss(reactionCss)
})
check('every token used by reaction CSS is theme-safe (:root + light parity)', () => {
  const rootTokens = declaredTokens(':root')
  const lightTokens = declaredTokens('[data-theme="light"]')
  const used = new Set([...reactionCss.matchAll(/var\((--ft-[a-z-]+)\)/g)].map((m) => m[1]))
  // Colour/background tokens must exist in BOTH blocks. Radius tokens are
  // geometry, declared once in :root and deliberately theme-neutral (the token
  // ladder comment says so), so they only need the :root declaration.
  const THEME_NEUTRAL = /^--ft-radius-/
  const missing = [...used].filter(
    (token) => !rootTokens.has(token) || (!lightTokens.has(token) && !THEME_NEUTRAL.test(token)),
  )
  assert.deepEqual(missing, [], `theme-parity tokens missing: ${missing.join(' ')}`)
})
check('agent badge uses the strong border token for light-theme contrast', () => {
  assert.match(reactionCss, /\.ft-reaction-badge--agent\s*\{[^}]*border:\s*var\(--ft-border-strong\);/)
})

check('badges are compact + right-aligned; the picker is fixed and crisp', () => {
  assert.match(reactionCss, /\.ft-reaction-badge\s*\{[^}]*height:\s*24px;/)
  assert.match(reactionCss, /\.ft-reaction-badge\s*\{[^}]*padding:\s*0 8px;/)
  assert.match(reactionCss, /\.ft-reaction-badge\s*\{[^}]*border-radius:\s*var\(--ft-radius-pill\);/)
  assert.match(reactionCss, /\.ft-reaction-badge\s*\{[^}]*font-size:\s*13px;/)
  assert.match(reactionCss, /\.ft-bubble-wrap-user \.ft-reaction-badges\s*\{[^}]*justify-content:\s*flex-end;/)
  assert.match(reactionCss, /\.ft-reaction-picker\s*\{[^}]*position:\s*fixed;/)
  assert.match(reactionCss, /\.ft-reaction-picker\s*\{[^}]*z-index:\s*1200;/)
  assert.match(reactionCss, /\.ft-reaction-picker\s*\{[^}]*background:\s*var\(--ft-bg-elevated\);/)
  assert.match(reactionCss, /\.ft-reaction-picker\s*\{[^}]*border-radius:\s*var\(--ft-radius-pill\);/)
})

// ── 8. negative controls: the guards must go red when the shape is broken ───
function validateWiring({ preload, bridge, context, bubble, reactionBar }) {
  assert.match(preload, /onMessageReaction:/)
  assert.match(preload, /messageReactionAck:/)
  assert.match(preload, /agentReactToMessage:/)
  assert.match(bridge, /onMessageReaction/)
  assert.match(bridge, /pickReactionTarget\(session\.messages/)
  assert.match(bridge, /messageReactionAck/)
  assert.match(context, /'reactions'/)
  assert.match(context, /reactionsPatch/)
  assert.match(context, /__entryId/)
  assert.match(bubble, /ReactionBadges/)
  assert.match(bubble, /ReactionPickerButton/)
  assert.match(bubble, /agentReactToMessage/)
  assert.match(reactionBar, /createPortal\(/)
  assert.match(reactionBar, /TAPBACK_EMOJIS/)
  assert.doesNotMatch(reactionBar, /document\.addEventListener\('keydown'/)
}

check('negative control — missing preload reaction channel fails', () => {
  assert.throws(() =>
    validateWiring({
      preload: preloadSrc.replace('onMessageReaction:', 'onReaction:'),
      bridge: bridgeSrc,
      context: sessionContextSrc,
      bubble: bubbleSrc,
      reactionBar: reactionBarSrc,
    }),
  )
})
check('negative control — missing reactionsPatch / entryId persistence fails', () => {
  assert.throws(() =>
    validateWiring({
      preload: preloadSrc,
      bridge: bridgeSrc,
      context: sessionContextSrc.replaceAll('reactionsPatch', 'reactions').replaceAll('__entryId', '__loc'),
      bubble: bubbleSrc,
      reactionBar: reactionBarSrc,
    }),
  )
})
check('negative control — dropping the portal fails', () => {
  assert.throws(() =>
    validateWiring({
      preload: preloadSrc,
      bridge: bridgeSrc,
      context: sessionContextSrc,
      bubble: bubbleSrc,
      reactionBar: reactionBarSrc.replaceAll('createPortal(', 'renderInline('),
    }),
  )
})
check('negative control — reintroducing a document keydown owner fails', () => {
  const mutated = reactionBarSrc.replace(
    'export function ReactionPickerButton(',
    "document.addEventListener('keydown', () => {})\nexport function ReactionPickerButton(",
  )
  assert.throws(() => validateWiring({
    preload: preloadSrc,
    bridge: bridgeSrc,
    context: sessionContextSrc,
    bubble: bubbleSrc,
    reactionBar: mutated,
  }))
})
check('negative control — CSS shadow / raw radius / raw colour are rejected', () => {
  assert.throws(() => validateReactionCss(`${reactionCss}\n.ft-reaction-x { box-shadow: 0 2px 8px #000; }\n`))
  assert.throws(() =>
    validateReactionCss(reactionCss.replace('border-radius: var(--ft-radius-pill);', 'border-radius: 6px;')),
  )
  assert.throws(() =>
    validateReactionCss(reactionCss.replace('background: var(--ft-bg-surface);', 'background: rgba(0,0,0,0.2);')),
  )
  assert.throws(() =>
    validateReactionCss(reactionCss.replace('border: var(--ft-border);', 'border: 1px solid var(--ft-border);')),
  )
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
