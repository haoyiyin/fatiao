#!/usr/bin/env node
/**
 * chat/composerToolbarLayout.selfcheck.mjs — the flat composer's control layout.
 *
 * NEW in the 2026-10-26 flat-UI rework (L4b). Nothing pinned this shape before, and the
 * shape is exactly what the rework is about, so it gets its own source-contract gate:
 *
 *   1. TOOLBAR ORDER — inside `.ft-composer-card`, one row
 *      `.ft-composer-toolbar` = `.ft-composer-toolbar-left`
 *      (`+` → attach → `@`)
 *      + `.ft-composer-toolbar-right` (model → `conversation.input.right` → send).
 *      Round-2 decisions #2/#3 removed the toolbar's plugin strip; #272 then moved
 *      PermissionControls OUT of the card, so the left group is the input actions
 *      only and NO picker is inside the card at all.
 *   2. OUTSIDE LINE — ProjectSelect + PermissionControls + ContextUsageBar live in
 *      `.ft-composer-outside`, a SIBLING of the card under `.ft-composer-frame`
 *      (decision 4 of the spec puts them under it). #272 order: `ProjectSelect`
 *      (only when it is shown) → `PermissionControls` → the gauge on the right.
 *   3. SEAT MENU — ONE seat (`conversation.input.left`) is queried (`useSlotEntries`,
 *      unconditional), filtered down to occupied entries, and every row renders the
 *      seat's REAL occupant through `HostSlotOutlet` (`opts={{ filterId: entry.id }}`)
 *      beside an icon + plugin name (round-2 decision #4), with an empty state.
 *   4. THE PANEL CLOSES ON AN OUTSIDE CLICK (wave-3 D2 reversed the wave-2 decision) and
 *      Esc / the `+` button / its own close button still close it — but a click INSIDE
 *      the panel must NOT: a plugin action started from a row (voice-input's mic
 *      recording) keeps running while the panel stays open. So: no `hideAction` hack,
 *      plain controlled `open` + `onOpenChange`, and the `openChange(false)` branch
 *      refuses closes whose event target is inside `.ft-composer-seatmenu-panel`.
 *   5. ICONS — every toolbar control carries an icon component (decision 2), and
 *      EVERY DROPDOWN ROW carries a leading icon in a 16px slot (wave-3 D1). The
 *      model picker's glyph is the brain (round-2 decision #5), not a star.
 *   6. both composer mounts (ChatComposer / NewTaskPage) emit the SAME structure.
 *   7. `.ft-composer-inline-slots` is GONE from both composer mounts (round-2
 *      decisions #2/#3). The wrapper count stays 2 (`composer.bar` + `input.right`),
 *      which is what the absence buys: the left strip was the only third one.
 *   8. the context gauge's LABEL is never lighter than --ft-text-secondary (wave-3 D3:
 *      an 11px 0.35-alpha label measured below readable contrast on the light theme).
 *   9. (#272) the `@` pickup: the mention popover paints ONLY from an explicit picker
 *      state — never from the candidate list (an empty query matches every peer bot, so
 *      the full bot list used to float above an idle composer), the `@` button TOGGLES
 *      that state without writing into the draft, and picking a row inserts `@<name> `.
 *      The typed `@query` path and its ↑/↓/Enter/Esc keys stay pinned.
 *
 * Every inverted pair carries a NEG mutation check: the same predicate is fed a
 * deliberately broken copy of the source and must reject it, so a gate that silently
 * stopped looking at anything cannot stay green.
 *
 * Run: node apps/desktop/src/renderer/src/chat/composerToolbarLayout.selfcheck.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(HERE, name), 'utf8')

const chatSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')
const seatMenuSrc = read('ComposerSeatMenu.tsx')
const barSrc = read('ContextUsageBar.tsx')
/**
 * #238 — the model dropdown stopped being an antd `Select` and became the custom
 * listbox in `ModelPicker.tsx`, so that every row can host the per-model thinking
 * level control. The row shape this file polices therefore lives THERE now, while
 * the permission picker (unchanged) still lives in `ChatComposer.tsx`.
 */
const modelPickerSrc = read('ModelPicker.tsx')
/** The renderer stylesheet — one level up from this file (chat/ -> src/App.css). */
const cssSrc = readFileSync(join(HERE, '..', 'App.css'), 'utf8')
/**
 * #272 — the popover itself. It must refuse to paint unless the caller says the picker
 * is OPEN: gating on `candidates` alone is the defect that floated the bot list.
 */
const popoverSrc = readFileSync(join(HERE, '..', 'bots', 'BotMentionPopover.tsx'), 'utf8')

let passed = 0
let failed = 0
const check = (name, fn) => {
  try {
    const detail = fn()
    passed++
    console.log(`ok ${passed} - ${name}${detail === undefined || detail === true ? '' : ` (${detail})`}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

/** NEG half of an inverted pair: `predicate(mutated)` MUST throw. */
function neg(name, predicate, mutated) {
  let accepted = true
  let reason = ''
  try {
    predicate(mutated)
  } catch (e) {
    accepted = false
    reason = e && e.message ? e.message : ''
  }
  check(`NEG - ${name}`, () => {
    if (accepted) throw new Error('the mutated source was accepted (the predicate looks at nothing)')
    return reason.slice(0, 80)
  })
}

const need = (cond, msg) => {
  if (!cond) throw new Error(msg)
}

/** Count a `ft-*` class as its OWN token (`ft-composer-toolbar` != `ft-composer-toolbar-left`). */
const countClass = (src, cls) => (src.match(new RegExp(`(?<![\\w-])${cls}(?![\\w-])`, 'g')) ?? []).length

/** TS/TSX comments may mention a class without emitting it. */
const stripTsComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

/**
 * Blank out comments **in place** (same length, indices preserved) so a `>` or `<`
 * quoted in a prose comment ("… a `/>>` here …") cannot terminate a tag scan. Quote
 * aware, so a `//` inside a string literal is left alone.
 */
function blankComments(src) {
  const out = src.split('')
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    if (quote) {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') out[i++] = ' '
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      out[i++] = ' '
      out[i++] = ' '
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] !== '\n') out[i] = ' '
        i++
      }
      if (i < src.length) {
        out[i++] = ' '
        out[i++] = ' '
      }
      continue
    }
    i++
  }
  return out.join('')
}

/**
 * End index (inclusive) of the JSX tag that starts at `at`, ignoring `>` inside quoted
 * attribute values and `{}` expressions. Icons here are written with explicit closing
 * tags (`prefix={<BrainIcon />}`, and formerly `<StarOutlined></StarOutlined>`)
 * to stay safe for FIRST-`/>` slicers,
 * so this slicer is brace/quote aware and immune to either style.
 */
function tagEnd(rawSrc, at) {
  const src = blankComments(rawSrc)
  need(src[at] === '<', `tagEnd: index ${at} is not a '<'`)
  let brace = 0
  let quote = null
  for (let i = at; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      continue
    }
    if (c === '{') brace++
    else if (c === '}') brace--
    else if (c === '>' && brace === 0) return i
  }
  throw new Error(`tagEnd: unterminated tag at ${at}`)
}

/** Bounds [start, end) of the whole JSX element opening at `at`. */
function jsxBounds(rawSrc, at) {
  const src = blankComments(rawSrc)
  const openEnd = tagEnd(src, at)
  const openText = src.slice(at, openEnd + 1)
  if (/\/\s*>$/.test(openText)) return [at, openEnd + 1]
  const name = /^<\s*([A-Za-z][\w.]*)/.exec(openText)?.[1]
  need(name !== undefined, `jsxBounds: cannot read a tag name at ${at}`)
  let depth = 0
  let i = at
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    need(lt >= 0, `jsxBounds: no closing </${name}> for ${at}`)
    const te = tagEnd(src, lt)
    const text = src.slice(lt, te + 1)
    if (new RegExp(`^</${name}[\\s>]`).test(text)) {
      depth--
      if (depth === 0) return [at, te + 1]
    } else if (new RegExp(`^<${name}[\\s/>]`).test(text) && !/\/\s*>$/.test(text)) {
      depth++
    }
    i = te + 1
  }
  throw new Error(`jsxBounds: no closing </${name}> for ${at}`)
}

/** Opening tag enclosing the first occurrence of `needle`. */
function openTagOf(rawSrc, needle) {
  const src = blankComments(rawSrc)
  const at = src.indexOf(needle)
  need(at >= 0, `'${needle}' not found`)
  const start = src.lastIndexOf('<', at)
  need(start >= 0, `no '<' before '${needle}'`)
  return src.slice(start, tagEnd(src, start) + 1)
}

/** Every opening tag enclosing an occurrence of `needle`, in source order. */
function allOpenTagsOf(rawSrc, needle) {
  const src = blankComments(rawSrc)
  const out = []
  let from = 0
  for (;;) {
    const at = src.indexOf(needle, from)
    if (at < 0) break
    const start = src.lastIndexOf('<', at)
    const end = tagEnd(src, start)
    out.push(src.slice(start, end + 1))
    from = end + 1
  }
  return out
}

/**
 * [start, end) of the whole JSX element enclosing the first `needle` in the RAW source.
 * Comments are blanked in place (same length), so these indices are valid on the raw
 * text too — which is what the NEG mutations need in order to edit the real source.
 */
function elementRange(rawSrc, needle) {
  const src = blankComments(rawSrc)
  const at = src.indexOf(needle)
  need(at >= 0, `'${needle}' not found`)
  return jsxBounds(src, src.lastIndexOf('<', at))
}

/** The whole JSX element enclosing the first occurrence of `needle`. */
function elementOf(rawSrc, needle) {
  const src = blankComments(rawSrc)
  const at = src.indexOf(needle)
  need(at >= 0, `'${needle}' not found`)
  const start = src.lastIndexOf('<', at)
  const [s, e] = jsxBounds(src, start)
  return src.slice(s, e)
}

/**
 * The model row JSX in ModelPicker.tsx — the `<div role="option">` element, i.e. the
 * descendant of the listbox that carries the option's icon slot, label and trailing
 * per-model level control. This is the successor of the old antd `optionRender` block
 * for the model Select (`#238` replaced that Select with the custom listbox).
 */
function modelPickerRowJsx(rawPicker = modelPickerSrc) {
  const src = stripTsComments(rawPicker)
  if (!src.includes('role="option"')) return undefined
  return elementOf(src, 'role="option"')
}

/** The `const <name> = ( … )` literal in a composer source. */
function constLiteral(rawSrc, name) {
  const src = blankComments(rawSrc)
  const head = src.indexOf(`const ${name} = (`)
  need(head >= 0, `no \`const ${name} = (\` block`)
  const open = src.indexOf('(', head)
  let depth = 0
  let quote = null
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return src.slice(open + 1, i)
    }
  }
  throw new Error(`unterminated \`const ${name} = (\``)
}

/** Ordered `ft-*` class tokens emitted by a JSX literal (consecutive dupes collapsed). */
function classSequence(src) {
  const seq = []
  for (const m of stripTsComments(src).matchAll(/ft-[A-Za-z0-9-]+/g)) {
    if (seq[seq.length - 1] !== m[0]) seq.push(m[0])
  }
  return seq
}

const COMPOSERS = [
  ['ChatComposer', chatSrc],
  ['NewTaskPage', newTaskSrc],
]

/* ── 1. toolbar order ────────────────────────────────────────────────────── */

/**
 * Ordered control list, as [label, needle]. #272 — the card's left group is the input
 * actions only: `+` → Attachment → `@` bot-mention; the right group is unchanged.
 * PermissionControls is deliberately NOT in this list: it lives on the outside line
 * under the card now (`outsideLeftShape` pins `ProjectSelect` → `PermissionControls`),
 * which is why the main chat — where that outside picker is hidden — simply starts
 * with permission there.
 */
const TOOLBAR_ORDER = [
  ['the `+` seat-menu trigger', '<ComposerSeatMenu'],
  ['the attach button', 'ft-composer-upload-corner'],
  ['the `@` bot-mention button', 'ft-composer-mention'],
  ['the model Select', 'className="ft-composer-model"'],
  ['the conversation.input.right strip', 'name="conversation.input.right"'],
  ['the send button', 'ft-composer-send'],
]

/**
 * #267 #17 / #272 — the `@` trigger: a flat, sibling-sized icon button carrying the `@`
 * glyph (no antd icon asset), immediately RIGHT of `ft-composer-upload-corner` in
 * `.ft-composer-toolbar-left`, gated on there being a peer bot. #272 — it TOGGLES a
 * picker state instead of seeding the draft with `@` the way
 * #267 did: that wrote a character the user never typed, so cancelling the picker left a
 * stray `@` behind. #284 wraps the `@` <Button> in <BotMentionPopover> (antd Popover
 * trigger="click"): the popover owns the click and drives the picker through
 * onOpenChange={handleMentionOpenChange}; the button itself carries no onClick/setText.
 * PermissionControls is no longer a toolbar sibling (it moved to the
 * outside line), so its absence here is part of the contract too.
 */
function mentionTriggerShape(rawSrc) {
  const src = stripTsComments(rawSrc)
  const at = src.indexOf('className="ft-composer-toolbar-btn ft-composer-mention"')
  need(at >= 0, 'the toolbar lost the `@` bot-mention button (.ft-composer-mention)')
  const start = src.lastIndexOf('<Button', at)
  need(start >= 0, 'the `@` trigger is not a toolbar <Button>')
  const tag = src.slice(start, tagEnd(src, start) + 1)
  const bodyStart = tagEnd(src, start) + 1
  const bodyEnd = src.indexOf('</Button>', bodyStart)
  need(bodyEnd > bodyStart, 'the `@` trigger never closes')
  const body = src.slice(bodyStart, bodyEnd)
  need(/<span className="ft-composer-mention-glyph"[^>]*>@<\/span>/.test(body), 'the `@` trigger body is not the `@` glyph')
  need(/\btype="text"/.test(tag), 'the `@` trigger must be a flat `type="text"` button like its siblings')
  need(!/\bicon=\{/.test(tag), 'the `@` trigger must not use an antd icon asset (it renders the `@` glyph)')
  need(/aria-label=\{\s*t\(locale, 'mention\.title'\)\s*\}/.test(tag), 'the `@` trigger must carry a translatable aria-label')
  need(/title=\{\s*t\(locale, 'mention\.title'\)\s*\}/.test(tag), 'the `@` trigger must carry a translatable title')
  // #284 — the button is wrapped in <BotMentionPopover>: the popover (trigger="click")
  // owns the click and toggles via handleMentionOpenChange; the button itself must not
  // carry an onClick (and never setText). It still advertises the picker state.
  const popoverStart = src.lastIndexOf('<BotMentionPopover', start)
  need(popoverStart >= 0 && popoverStart < start, 'the `@` button must be wrapped in <BotMentionPopover> (#284 inline mention chips)')
  const popoverTag = src.slice(popoverStart, tagEnd(src, popoverStart) + 1)
  need(/open=\{mentionOpen\}/.test(popoverTag), 'the BotMentionPopover wrapping the `@` button must receive open={mentionOpen}')
  need(/onOpenChange=\{handleMentionOpenChange\}/.test(popoverTag), 'the BotMentionPopover wrapping the `@` button must toggle through onOpenChange={handleMentionOpenChange}')
  need(!/setText/.test(popoverTag), 'the BotMentionPopover wrapper must never write into the draft (setText)')
  need(/^\s*<\/Button>\s*<\/BotMentionPopover>/.test(src.slice(bodyEnd)), 'the `@` button must close immediately inside </BotMentionPopover>')
  need(!/\bonClick=/.test(tag), 'the `@` button must carry no onClick: the wrapping BotMentionPopover owns the click (handleMentionOpenChange), not a seed-the-draft opener')
  need(/aria-expanded=\{mentionOpen\}/.test(tag), 'the `@` trigger must mirror the picker state (aria-expanded={mentionOpen})')
  need(/aria-haspopup="listbox"/.test(tag), 'the `@` trigger must advertise the listbox it opens')
  need(!/setText/.test(tag), 'the `@` trigger must never write into the draft (setText): opening the picker leaves the text untouched')

  const leftAt = src.indexOf('className="ft-composer-toolbar-left"')
  const leftEnd = leftAt >= 0 ? src.indexOf('ft-composer-toolbar-right"', leftAt) : -1
  need(leftAt >= 0 && leftEnd > leftAt, 'the toolbar lost its left/right groups')
  const leftGroup = src.slice(leftAt, leftEnd)
  const attachAt = leftGroup.indexOf('ft-composer-upload-corner')
  const mentionAt = leftGroup.indexOf('ft-composer-mention')
  need(attachAt >= 0, 'the left group lost the attachment button')
  need(mentionAt > attachAt, 'the `@` trigger must sit AFTER Attachment in the left group')
  // Nothing else may sit between Attachment and `@` (only the mention button's guard).
  const between = leftGroup.slice(attachAt + 'ft-composer-upload-corner'.length, mentionAt)
  need(
    !/<ComposerSeatMenu|<PermissionControls|<ModelPicker|<Select/.test(between),
    'another control crept in between Attachment and the `@` button',
  )
  need(
    /\(peerBots\?\.length \?\? 0\) > 0/.test(between),
    'the `@` trigger must be gated on there being a peer bot to mention',
  )
  // #272: the left group is `+` → attach → `@`, and it opens with the `+` trigger.
  need(!leftGroup.includes('<PermissionControls'), 'PermissionControls must NOT sit in the card toolbar any more (#272 moved it to the outside line)')
  const plusAt = leftGroup.indexOf('<ComposerSeatMenu')
  need(plusAt >= 0, 'the left group lost the `+` seat-menu trigger')
  need(plusAt < attachAt, 'the left group must open with the `+` trigger (#272: no picker leads it)')
  need(!leftGroup.includes('<ProjectSelect'), 'Select Project must NOT live in the toolbar (#267 #17)')
  return true
}

/**
 * Layout predicate for one composer source: one card, one toolbar, the controls in
 * order, split into a left and a right group at the agreed boundary.
 */
function toolbarShape(rawSrc) {
  const src = stripTsComments(rawSrc)
  const card = elementOf(src, 'className="ft-composer-card"')
  need(!card.includes('ft-composer-outside'), 'the outside line is nested inside the card')

  for (const cls of ['ft-composer-toolbar', 'ft-composer-toolbar-left', 'ft-composer-toolbar-right']) {
    const times = countClass(card, cls)
    need(times === 1, `expected exactly one ${cls} in the card, found ${times}`)
  }
  const toolbar = elementOf(card, 'className="ft-composer-toolbar"')
  need(!toolbar.includes('ft-composer-outside'), 'the outside line is inside the toolbar')

  const left = elementOf(card, 'className="ft-composer-toolbar-left"')
  const right = elementOf(card, 'className="ft-composer-toolbar-right"')
  need(card.indexOf('ft-composer-toolbar-left') < card.indexOf('ft-composer-toolbar-right'), 'the left group must come before the right group')

  let prev = -1
  let prevName = ''
  for (const [name, needle] of TOOLBAR_ORDER) {
    const at = card.indexOf(needle)
    need(at >= 0, `the toolbar lost ${name} (${needle})`)
    need(at > prev, `${name} must come after ${prevName} in the toolbar row`)
    prev = at
    prevName = name
  }

  for (const needle of ['<ComposerSeatMenu', 'ft-composer-upload-corner', 'ft-composer-mention']) {
    need(left.includes(needle), `${needle} must sit in .ft-composer-toolbar-left`)
  }
  for (const needle of ['className="ft-composer-model"', 'name="conversation.input.right"', 'ft-composer-send']) {
    need(right.includes(needle), `${needle} must sit in .ft-composer-toolbar-right`)
  }
  // The toolbar must not hoist the model picker or the send button out of their groups.
  need(!left.includes('className="ft-composer-model"'), 'the model Select is in the LEFT group')
  need(!left.includes('ft-composer-send'), 'the send button is in the LEFT group')
  // #272 — no picker lives in the card at all: permission moved to the outside line.
  need(!card.includes('<PermissionControls'), 'PermissionControls must NOT sit inside the card (#272: it belongs on the .ft-composer-outside-left line)')
  need(!right.includes('ft-composer-mention'), 'the `@` trigger is in the RIGHT group')

  return card
}

for (const [label, src] of COMPOSERS) {
  check(`${label}: one toolbar row, order + -> attach -> @ | model -> input.right -> send`, () => {
    toolbarShape(src)
    return true
  })
  check(`${label}: the \`@\` bot-mention button is a flat 28px icon button immediately right of Attachment`, () =>
    mentionTriggerShape(stripTsComments(src)),
  )
}

{
  // NEG: swap two controls and the very same predicate must reject the source.
  const broken = chatSrc.replace(
    /(\s*)\{modelTaken \? \(/,
    '$1{false && modelTaken ? (',
  )
  neg('a toolbar whose model picker moved into the left group', toolbarShape, (() => {
    const leftAt = chatSrc.indexOf('className="ft-composer-toolbar-left"')
    const leftOpenEnd = chatSrc.indexOf('>', leftAt) + 1
    return chatSrc.slice(0, leftOpenEnd) + '<Select className="ft-composer-model" />' + chatSrc.slice(leftOpenEnd)
  })())
  void broken
}

// ── #272 — the `@` trigger and the picker-free left group ────────────────────
{
  /** Insert `markup` right after the opening tag of `.ft-composer-toolbar-left`. */
  const intoLeftGroup = (src, markup) => {
    const at = src.indexOf('className="ft-composer-toolbar-left"')
    need(at >= 0, 'no left group in the mutation target')
    const openEnd = src.indexOf('>', at) + 1
    return src.slice(0, openEnd) + markup + src.slice(openEnd)
  }

  for (const [label, src] of COMPOSERS) {
    // NEG: the pre-#272 card carried PermissionControls INSIDE the toolbar's left group.
    neg(`${label}: PermissionControls back inside the card toolbar`, toolbarShape,
      intoLeftGroup(src, '<PermissionControls value={null} locale={locale} onChange={() => {}} />'))
    // NEG: a control back between Attachment and the `@` button.
    neg(`${label}: a control squeezed between Attachment and the \`@\` button`, mentionTriggerShape,
      src.replace(
        '{(peerBots?.length ?? 0) > 0 && (',
        '<ComposerSeatMenu locale={locale} sessionId={store.activeSessionId} />\n          {(peerBots?.length ?? 0) > 0 && (',
      ))
    // NEG: the `@` button's glyph stripped to an empty body.
    neg(`${label}: an \`@\` trigger with no glyph`, mentionTriggerShape,
      src.replace(/<span className="ft-composer-mention-glyph" aria-hidden="true">@<\/span>/, ''))
    // NEG: the peer-bot guard dropped (the picker would open with nothing to list).
    neg(`${label}: an \`@\` trigger that ignores the peer-bot list`, mentionTriggerShape,
      src.replace('{(peerBots?.length ?? 0) > 0 && (', '{(true) && ('))
    // NEG: the `@` button no longer carries its own toolbar class.
    neg(`${label}: an unclassed \`@\` button`, mentionTriggerShape,
      src.replace('className="ft-composer-toolbar-btn ft-composer-mention"', 'className="ft-composer-toolbar-btn"'))
    // NEG: the `@` button hoisted LEFT of Attachment (their class names swapped, so
    // the attachment class now belongs to the later tag and `@` comes first).
    neg(`${label}: an \`@\` button placed left of Attachment`, mentionTriggerShape, (() => {
      const marker = '__FT_MENTION_CLASS__'
      return src
        .replace('className="ft-composer-toolbar-btn ft-composer-mention"', `className="ft-composer-toolbar-btn ${marker}"`)
        .replace('className="ft-composer-toolbar-btn ft-composer-upload-corner"', 'className="ft-composer-toolbar-btn ft-composer-mention"')
        .replace(`className="ft-composer-toolbar-btn ${marker}"`, 'className="ft-composer-toolbar-btn ft-composer-upload-corner"')
    })())
    // NEG: the `@` glyph swapped for an antd icon asset (sibling geometry lost).
    neg(`${label}: an \`@\` trigger that uses an antd icon instead of the glyph`, mentionTriggerShape,
      src.replace(
        /<span className="ft-composer-mention-glyph" aria-hidden="true">@<\/span>/,
        '<PlusOutlined />',
      ))
    // NEG: the `@` button loses its flat `type="text"` (it would paint as a filled button).
    neg(`${label}: an \`@\` trigger that is not a flat text button`, mentionTriggerShape,
      src.replace(
        /<Button\n(\s*)type="text"\n(\s*)className="ft-composer-toolbar-btn ft-composer-mention"/,
        '<Button\n$1className="ft-composer-toolbar-btn ft-composer-mention"',
      ))
    // NEG (#284): the button seeds the draft again via its own onClick — the exact
    // pre-#272 defect where clicking `@` wrote a character the user never typed.
    neg(`${label}: an \`@\` trigger that seeds the draft again`, mentionTriggerShape,
      src.replace(
        'aria-haspopup="listbox"',
        'aria-haspopup="listbox" onClick={() => { chipInputRef.current?.setText(\'@\') }}',
      ))
    // NEG (#284): the button unwrapped from its BotMentionPopover (the popover owns the click).
    neg(`${label}: an \`@\` button unwrapped from BotMentionPopover`, mentionTriggerShape,
      src.replace('<BotMentionPopover', '<span data-unwrapped'))
    // NEG (#284): the wrapper no longer toggles through handleMentionOpenChange.
    neg(`${label}: an \`@\` wrapper that does not use handleMentionOpenChange`, mentionTriggerShape,
      src.replace('onOpenChange={handleMentionOpenChange}', 'onOpenChange={() => {}}'))
    // NEG (#272): the trigger stops advertising the picker state.
    neg(`${label}: an \`@\` trigger with no aria-expanded mirror`, mentionTriggerShape,
      src.replace('aria-expanded={mentionOpen}', ''))
  }
}

/* ── 2. the outside line is a sibling of the card under the frame ─────────── */

function outsideShape(rawSrc) {
  const src = stripTsComments(rawSrc)
  const card = constLiteral(src, 'card')
  const outside = constLiteral(src, 'outside')
  const frame = constLiteral(src, 'framed')
  need(!card.includes('<ProjectSelect'), 'ProjectSelect is inside the card again')
  need(!card.includes('<ContextUsageBar'), 'ContextUsageBar is inside the card again')
  need(outside.includes('className="ft-composer-outside"'), 'no .ft-composer-outside in the outside line')
  need(outside.includes('<ProjectSelect'), 'the outside line lost ProjectSelect')
  need(outside.includes('<ContextUsageBar'), 'the outside line lost the context gauge')
  const outsideLeft = elementOf(outside, 'className="ft-composer-outside-left"')
  const outsideRight = elementOf(outside, 'className="ft-composer-outside-right"')
  need(outsideLeft.includes('<ProjectSelect'), 'ProjectSelect must sit in .ft-composer-outside-left')
  need(outsideRight.includes('<ContextUsageBar'), 'ContextUsageBar must sit in .ft-composer-outside-right')
  need(!outsideLeft.includes('<ContextUsageBar'), 'the gauge is in the LEFT group')
  need(!outsideRight.includes('<ProjectSelect'), 'the project picker is in the RIGHT group')
  need(frame.includes('className="ft-composer-frame"'), 'no .ft-composer-frame wrapper')
  need(frame.includes('{card}'), 'the frame does not render {card}')
  need(frame.includes('{outside}'), 'the frame does not render {outside}')
  need(frame.indexOf('{card}') < frame.indexOf('{outside}'), 'the outside line must render BELOW the card')
  need(!outside.includes('ft-composer-toolbar'), 'the toolbar leaked onto the outside line')
  outsideLeftShape(card, outside)
  return true
}

/**
 * #272 — the outside line's left group, in order: `ProjectSelect` (a regular session)
 * → `PermissionControls` (second from the left). The project picker is rendered under
 * `!isMainChat(...)`, so on the main chat it disappears and permission is leftmost
 * without any other change — that conditional is part of the contract, not an
 * implementation detail: dropping it would put a project picker on the main chat.
 * Both literals come from the SAME (possibly mutated) source, so the NEG halves below
 * really re-read the moved-in-card case instead of the shipped file.
 */
function outsideLeftShape(cardLiteral, outsideLiteral) {
  const outsideLeft = elementOf(outsideLiteral, 'className="ft-composer-outside-left"')
  const permAt = outsideLeft.indexOf('<PermissionControls')
  need(permAt >= 0, 'PermissionControls must sit on the outside line under the card (#272)')
  need(
    !cardLiteral.includes('<PermissionControls'),
    'PermissionControls must not be in the card as well (one owner: the outside line)',
  )
  const projectAt = outsideLeft.indexOf('<ProjectSelect')
  need(projectAt >= 0, 'the outside line lost ProjectSelect')
  need(projectAt < permAt, 'PermissionControls must sit to the RIGHT of Select Project (second from the left)')
  need(
    /\{\s*!isMainChat\([^)]*\)\s*&&/.test(outsideLeft.slice(0, projectAt)),
    'the project picker must stay gated on !isMainChat(...) so the main chat starts with permission',
  )
  // Only the project picker's guarded block may precede the permission picker.
  const head = outsideLeft.slice(outsideLeft.indexOf('>') + 1, projectAt)
  need(
    (head.match(/<[A-Z]/g) ?? []).length === 0,
    'nothing but the project picker may precede PermissionControls in the outside-left group',
  )
  return true
}

for (const [label, src] of COMPOSERS) {
  check(`${label}: ProjectSelect -> PermissionControls + ContextUsageBar sit on the outside line under the card`, () =>
    outsideShape(src),
  )
}
neg('an outside line nested into the card', outsideShape, chatSrc.replace(
  'const outside = (',
  'const outsideNested = (',
).replace('{outside}', '{outsideNested}'))
neg('a card that swallows the project picker', outsideShape, (() => {
  const [start, end] = elementRange(chatSrc, 'className="ft-composer-card"')
  const closeAt = end - '</div>'.length
  return chatSrc.slice(0, closeAt) + '<ProjectSelect />' + chatSrc.slice(closeAt)
})())
neg('an outside-left group with PermissionControls left of Select Project', outsideShape, (() => {
  const marker = '__FT_PERM__'
  return chatSrc
    .replace('<PermissionControls', `<PermissionControls ${marker}`)
    .replace('<ProjectSelect', '<PermissionControls value={null} locale={locale} onChange={() => {}} /><ProjectSelect')
    .replace(`<PermissionControls ${marker}`, '<PermissionControls')
})())
neg('an outside line that dropped PermissionControls (it would be nowhere at all)', outsideShape, (() => {
  const [start, end] = elementRange(chatSrc, '<PermissionControls')
  return chatSrc.slice(0, start) + chatSrc.slice(end)
})())
neg('a project picker that stopped hiding on the main chat', outsideShape, chatSrc.replace(
  /\{\s*!isMainChat\([^)]*\)\s*&&\s*\(/,
  '{(true) && (',
))

/* ── 3. every toolbar control carries an icon ─────────────────────────────── */

/** Icon component names imported by a source file. */
function importedIcons(src) {
  const out = new Set()
  for (const m of stripTsComments(src).matchAll(/import\s*\{([^}]+)\}\s*from\s*'@ant-design\/icons'/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0].trim()
      if (name) out.add(name)
    }
  }
  return out
}

const ICONS = {
  ChatComposer: importedIcons(chatSrc),
  NewTaskPage: importedIcons(newTaskSrc),
  ComposerSeatMenu: importedIcons(seatMenuSrc),
}

/** The icon element (`icon={…}` or `prefix={…}`) of a control tag, if any. */
const iconOf = (tag) => {
  const m = /\b(?:icon|prefix)=\{\s*<([A-Z][\w]*)/.exec(tag)
  return m ? m[1] : null
}

/**
 * @param src       the composer source under test
 * @param pickerSrc the model-picker source under test (defaults to the shipped
 *                  one; the NEG half passes a mutated copy, which is the only way
 *                  "strip the glyph" can mean anything now that #238 moved the
 *                  glyph into ModelPicker.tsx)
 */
function toolbarIcons(label, src, pickerSrc = modelPickerSrc) {
  const icons = ICONS[label]
  // `imported` is the set of icons imported by the file that OWNS the control.
  const icon = (tag, owner, cond, imported = icons) => {
    need(tag !== null, `${owner} tag not found`)
    const name = iconOf(tag)
    need(name !== null, `${owner} carries no icon/prefix icon`)
    need(cond(name), `${owner} icon is ${name}`)
    need(imported.has(name), `${owner} icon ${name} is not imported from @ant-design/icons`)
  }

  // `+` — rendered by ComposerSeatMenu, which owns both the trigger and the popover.
  const plusTags = allOpenTagsOf(seatMenuSrc, 'ft-composer-plus')
  need(plusTags.length === 1, `expected one .ft-composer-plus trigger, found ${plusTags.length}`)
  icon(plusTags[0], 'the `+` trigger', (n) => n === 'PlusOutlined', ICONS.ComposerSeatMenu)
  need(ICONS.ComposerSeatMenu.has('PlusOutlined'), 'ComposerSeatMenu must import PlusOutlined')
  // …and every composer mounts it inside the toolbar's left group (already asserted above).

  // attach — the paperclip, on its own toolbar button class.
  icon(openTagOf(src, 'ft-composer-upload-corner'), 'the attach button', (n) => n === 'PaperClipOutlined')

  // permission — the shield lives on the shared PermissionControls select, which is
  // DEFINED in ChatComposer.tsx and imported by NewTaskPage.tsx, so the icon comes from
  // ChatComposer's import table whichever composer mounts it. #272: it is mounted on the
  // outside line (under the card) now, next to Select Project — not in the toolbar.
  const permTag = openTagOf(chatSrc, 'className="ft-composer-permission"')
  icon(permTag, 'PermissionControls', (n) => n === 'SafetyCertificateOutlined', ICONS.ChatComposer)
  need(src.includes('<PermissionControls'), `${label} must mount PermissionControls on the outside line`)
  need(
    elementOf(constLiteral(src, 'outside'), 'className="ft-composer-outside-left"').includes('<PermissionControls'),
    `${label}: PermissionControls must sit in .ft-composer-outside-left (#272)`,
  )

  // model — the model picker renders a per-vendor glyph (falling back to the brain
  // for unknown vendors) on the picker itself (or the seat occupant takes the slot).
  // #238 moved the markup into `ModelPicker.tsx`, so the glyph is asserted in the
  // file that now owns it — both halves, so losing it anywhere in the chain is red.
  const modelTags = allOpenTagsOf(src, 'className="ft-composer-model"')
  need(modelTags.length === 1, `expected one model picker, found ${modelTags.length}`)
  need(/^<ModelPicker\b/.test(modelTags[0]), `the model control must be the ModelPicker listbox, got ${modelTags[0].slice(0, 40)}`)
  need(
    /import \{ ModelPicker \} from '\.\/ModelPicker'/.test(src),
    `${label} must import ModelPicker from ./ModelPicker`,
  )
  need(
    /import \{ ModelVendorIcon \} from '\.\/ModelVendorIcon'/.test(pickerSrc),
    'ModelPicker must import ModelVendorIcon from ./ModelVendorIcon',
  )
  need(
    /className="ft-model-picker-prefix"[\s\S]{0,240}?<ModelVendorIcon\b[\s\S]{0,220}?providerId=\{selected\?\.providerId\}[\s\S]{0,120}?value=\{selected\?\.value\}[\s\S]{0,120}?label=\{selected\?\.label\}/.test(stripTsComments(pickerSrc)),
    'the model picker prefix slot must render <ModelVendorIcon /> for the selected model',
  )
  // …and the star it replaced is gone from the whole file, prefix and rows alike.
  need(!src.includes('StarOutlined'), `${label} still references StarOutlined (decision #5 replaced it with the brain)`)

  // send / stop — one button, two icons (running vs idle), both must be imported.
  const sendTags = allOpenTagsOf(src, 'ft-composer-send')
  need(sendTags.length >= 1, 'no .ft-composer-send button')
  const sendIcons = new Set(sendTags.map((t) => iconOf(t)))
  need(!sendIcons.has(null), `a .ft-composer-send button has no icon: ${sendTags.filter((t) => iconOf(t) === null).join(' | ')}`)
  for (const name of sendIcons) {
    need(icons.has(name), `send icon ${name} is not imported from @ant-design/icons`)
  }
  need(icons.has('SendOutlined'), `${label} must import SendOutlined (send)`)
  // ChatComposer also renders a STOP button while a run is live; NewTaskPage only ever
  // sends. So the stop icon is required exactly where the stop path exists.
  if (src.includes("'chat.stop'")) {
    need(sendIcons.has('BorderOutlined'), `${label} has a stop path but its stop button has no BorderOutlined icon`)
    need(icons.has('BorderOutlined'), `${label} must import BorderOutlined (stop)`)
  }
  return true
}

for (const [label, src] of COMPOSERS) {
  check(`${label}: every toolbar control carries an icon`, () => toolbarIcons(label, src))
}
neg('an attach button with the icon stripped', (src) => toolbarIcons('ChatComposer', src), chatSrc.replace(
  'icon={<PaperClipOutlined />}',
  '',
))
// #238: the glyph moved with the markup into ModelPicker.tsx, so the mutation is
// applied to the picker source and fed through the same predicate.
neg('a model picker with the glyph stripped', (mutatedPicker) =>
  toolbarIcons('ChatComposer', chatSrc, mutatedPicker), modelPickerSrc.replace(
  /<ModelVendorIcon[\s\S]*?\/>/,
  '',
))
neg('a model picker whose vendor icon import is wrong', (mutatedPicker) =>
  toolbarIcons('ChatComposer', chatSrc, mutatedPicker), modelPickerSrc.replace(
  "import { ModelVendorIcon } from './ModelVendorIcon'",
  "import { ModelVendorIcon } from './BrainIcon'",
))

/* ── 4. both composer mounts emit the same structure ──────────────────────── */

/** Both composers must emit the same `ft-*` class order inside the card. */
function sameCardShape(chatText, newTaskText) {
  const a = classSequence(constLiteral(stripTsComments(chatText), 'card')).join(' ')
  const b = classSequence(constLiteral(stripTsComments(newTaskText), 'card')).join(' ')
  need(a === b, `card class order differs:\n  ChatComposer: ${a}\n  NewTaskPage: ${b}`)
  return a.split(' ').length
}

check('ChatComposer and NewTaskPage mount a structurally identical card', () => {
  return sameCardShape(chatSrc, newTaskSrc)
})
neg('a card whose toolbar groups were reordered', (src) => sameCardShape(chatSrc, src), newTaskSrc
  .replace('"ft-composer-toolbar-left"', '"ft-composer-toolbar-TMP"')
  .replace('"ft-composer-toolbar-right"', '"ft-composer-toolbar-left"')
  .replace('"ft-composer-toolbar-TMP"', '"ft-composer-toolbar-right"'))

/* ── 5. the toolbar strip is GONE from both composer mounts ───────────────── */

/**
 * Round-2 decisions #2/#3: no plugin glyph inside the toolbar. The strip used to be
 * the horizontal cap for `conversation.input.left`; the seat now renders only inside
 * the `+` panel, so the class must not be emitted at all and the left outlet must not
 * be mounted by either composer. Wrapper count stays 2 (`composer.bar` +
 * `input.right`) — the strip was the third one.
 */
function noInlineStrip(rawSrc) {
  const src = stripTsComments(rawSrc)
  need(
    !src.includes('ft-composer-inline-slots'),
    'the deleted toolbar strip (.ft-composer-inline-slots) is back in the DOM',
  )
  need(!src.includes('seatMenuOpen'), 'the dead seat-menu hidden-class plumbing is back')
  need(
    !src.includes('name="conversation.input.left"'),
    'the composer must not mount the conversation.input.left outlet — it lives in the `+` panel',
  )
  const wrappers = (src.match(/ft-slot-scroll-x/g) ?? []).length
  need(wrappers === 2, `expected 2 ft-slot-scroll-x wrappers (composer.bar + input.right), found ${wrappers}`)
  return true
}

for (const [label, src] of COMPOSERS) {
  check(`${label}: the toolbar carries no plugin strip (seats live in the \`+\` panel)`, () =>
    noInlineStrip(src),
  )
}
neg('the deleted inline seat strip coming back', noInlineStrip, chatSrc.replace(
  '<ComposerSeatMenu',
  '<div className="ft-composer-inline-slots" />\n          <ComposerSeatMenu',
))

/* ── 6. the seat menu: ONE seat, occupied entries only, real occupants ─────── */

/** Seats the panel must NOT list any more (round-2 decision #3 keeps the dock out). */
const PANEL_RETIRED_SEATS = [
  'conversation.input.model',
  'conversation.input.right',
  'conversation.input.overlay',
  'conversation.composer.bar',
  'conversation.input.dock',
]

/**
 * Round-2 decisions #1/#3/#4: the panel is a ONE-section list of
 * `conversation.input.left`, and each row is `icon → plugin name → the plugin's own
 * component`. The dock keeps its own position above the composer, so it must not be
 * queryable from here; the other four seats were host chrome doubled up in a panel.
 */
function seatMenuShape(src) {
  // Exactly one seat is queried — the toolbar seat.
  const calls = src.split('useSlotEntries(').length - 1
  need(calls === 1, `expected exactly one useSlotEntries call in the panel, found ${calls}`)
  need(
    src.includes("useSlotEntries('conversation.input.left')"),
    'the panel must query conversation.input.left',
  )
  for (const seat of PANEL_RETIRED_SEATS) {
    need(!src.includes(`'${seat}'`), `the panel must not query ${seat} any more (decision #3)`)
  }

  // One SEATS entry, and its label key is the toolbar seat's.
  const seatsAt = src.indexOf('const SEATS = [')
  need(seatsAt >= 0, 'no SEATS table')
  const seatsBlock = src.slice(seatsAt, src.indexOf('] as const', seatsAt))
  need(
    (seatsBlock.match(/seat:/g) ?? []).length === 1,
    `SEATS must hold exactly one seat, found ${(seatsBlock.match(/seat:/g) ?? []).length}`,
  )
  need(seatsBlock.includes("'conversation.input.left'"), 'SEATS lost conversation.input.left')
  // The panel no longer prints a per-seat heading (user decision 2026-10-27: rows are
  // control + name, nothing else), so SEATS carries the seat alone.
  need(!seatsBlock.includes('labelKey'), 'SEATS grew a heading key again — the panel has no seat headings')

  // The occupied-entry filter + the per-seat empty rule stay (hooks order is fixed).
  need(
    /\.filter\(\(section\) => section\.entries\.length > 0\)/.test(src),
    'the sections are not filtered down to occupied seats',
  )
  need(!/entries\.length\s*===\s*0\s*&&/.test(src), 'an empty seat section must not be rendered conditionally per seat')

  // Each row renders the seat's REAL occupant (decision 9), filtered to that entry,
  // beside the icon + name chrome of decision #4.
  need(/<HostSlotOutlet/.test(src), 'no HostSlotOutlet in the panel — a proxy button is not allowed')
  need(/name=\{section\.seat\}/.test(src), 'the outlet must render the section seat')
  need(/opts=\{\{\s*filterId:\s*entry\.id\s*\}\}/.test(src), 'the outlet must be filtered to one entry (opts.filterId)')
  need(/section\.entries\.map\(\(entry\) =>/.test(src), 'each entry must render one row')
  for (const cls of [
    'ft-composer-seatmenu-row-icon',
    'ft-composer-seatmenu-row-label',
    'ft-composer-seatmenu-row-status',
    'ft-composer-seatmenu-row-action',
  ]) {
    need(src.includes(cls), `the row lost its ${cls} slot`)
  }
  // User decision 2026-10-27: a row is `glyph + name` laid out like a sidebar nav
  // item, and the WHOLE row is the control — it forwards its press to the plugin's
  // own widget, which is parked (visually hidden) in the row's action slot. No panel
  // head (title + close) either.
  need(!/ft-composer-seatmenu-head/.test(src), 'the panel head (title + close) came back')
  need(!/CloseOutlined/.test(src), 'the panel close button came back')
  need(/import \{ composerSeatIcon \} from '\.\/composerSeatIcons'/.test(src),
    'the row glyph must come from ./composerSeatIcons')
  need(/composerSeatIcon\(entry\.slug\)/.test(src), 'the glyph must be resolved from the plugin slug')
  need(/ft-composer-seatmenu-row-status/.test(src), 'the row lost its trailing status slot')
  need(!/min-width:\s*240px/.test(cssSrc), 'the seat-menu panel must not force a 240px floor')
  need(/width:\s*max-content/.test(cssSrc), 'the seat-menu panel must hug its rows (width: max-content)')
  need(/role="button"/.test(src), 'the row itself must be a role="button"')
  need(/runOccupant\(e\.currentTarget\)/.test(src), 'the row must forward its press to the plugin control')
  need(
    /const name = entry\.label \?\? pluginNames\[entry\.slug\] \?\? entry\.slug \?\? entry\.id/.test(src),
    'the row name must fall back label → pluginsList name → slug → id',
  )

  // Empty state + dialog semantics + the seat labels.
  need(/ft-composer-seatmenu-empty/.test(src), 'the panel lost its empty state')
  need(/role="dialog"/.test(src), 'the panel must be a role="dialog"')
  need(/aria-label=\{title\}/.test(src), 'the dialog must be labelled with composer.seatMenu.title')
  for (const key of ['composer.seatMenu.title', 'composer.seatMenu.empty']) {
    need(src.includes(key), `the panel does not use ${key}`)
  }
  return true
}

check('the seat menu lists ONE seat (input.left), occupied entries only', () => seatMenuShape(seatMenuSrc))
neg('a seat menu that renders every seat even when empty', seatMenuShape, seatMenuSrc.replace(
  '].filter((section) => section.entries.length > 0)',
  ']',
))
neg('the dock seat creeping back into the panel', seatMenuShape, seatMenuSrc.replace(
  "const left = useSlotEntries('conversation.input.left')",
  "const left = useSlotEntries('conversation.input.left')\n  const dock = useSlotEntries('conversation.input.dock')",
))

/* ── 7. the panel closes on an outside click, but not on a row click ──────── */

/** Body of the FIRST `onOpenChange={…}` arrow function in the seat menu source. */
function openChangeBody(src) {
  const cbAt = src.indexOf('onOpenChange={')
  need(cbAt >= 0, 'no onOpenChange handler')
  const open = src.indexOf('{', src.indexOf('(', cbAt))
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  return ''
}

/**
 * Wave-3 D2 contract: plain outside-click close (no `hideAction`), while a click that
 * happened INSIDE the panel (`.ft-composer-seatmenu-panel`) is ignored.
 */
function panelOutsideClickCloses(src) {
  // The rc-trigger closer must be back on: the `hideAction` escape hatch is gone.
  need(!/hideAction/.test(src), 'the seat menu still overrides rc-trigger hideAction — an outside click would not close it')
  need(!/FlatPopover/.test(src), 'the hideAction-typed FlatPopover shim must be gone (plain antd Popover)')
  need(/<Popover\b/.test(src), 'the panel must mount antd Popover directly')
  need(/open=\{open\}/.test(src), 'the open state must be fully controlled')
  need(/trigger="click"/.test(src), 'the panel opens from a click on the + button')
  need(/placement="topLeft"/.test(src), 'the panel opens topLeft, above the + button')
  need(/overlayClassName="ft-composer-seatmenu"/.test(src), 'the popover overlay class must be .ft-composer-seatmenu')

  // The inside-click guard: the close branch must consult the panel class.
  const cbBody = openChangeBody(src)
  need(/ft-composer-seatmenu-panel/.test(src), 'the panel class must be a named constant the guard can match on')
  need(/isInsidePanel|closest\(/.test(src), 'the outside-click guard must test the event target against the panel class')
  need(/if \(next\)/.test(cbBody) || /next\s*&&/.test(cbBody), 'onOpenChange must gate on `next` being true')
  need(/applyOpen\(false\)/.test(cbBody), 'onOpenChange must be able to CLOSE the panel (outside click)')
  need(/return/.test(cbBody), 'the close branch must bail out for inside-panel interactions')
  // The inside test has to be reachable from the close branch, not just declared.
  const guardAt = cbBody.search(/isInsidePanel|insideRef/)
  need(guardAt >= 0, 'the close branch never consults the inside-panel guard')
  need(cbBody.indexOf('applyOpen(false)') > guardAt, 'the inside-panel guard must come BEFORE the close call')

  // The three explicit close paths stay.
  need(/if \(openRef\.current\) applyOpen\(false\)/.test(src), 'the + button must toggle the panel closed')
  // User decision 2026-10-27: no close button in the panel head — the `+` button
  // (toggle), Esc and an outside click are the three ways out.
  need(!/ft-composer-seatmenu-close/.test(src), 'the panel close button came back')
  need(/e\.key !== 'Escape'/.test(src), 'Esc must close the panel')
  need(/window\.addEventListener\('keydown', onKeyDown, true\)/.test(src), 'the Esc handler must be a capture-phase window listener')
  return true
}

check('the `+` panel closes on an outside click but not on a click inside it', () => panelOutsideClickCloses(seatMenuSrc))
neg('the hideAction escape hatch coming back (outside click would not close)', panelOutsideClickCloses, seatMenuSrc.replace(
  'trigger="click"',
  'trigger="click"\n      hideAction={[]}',
))
neg('an outside-click guard that disappears (row clicks would close the panel)', panelOutsideClickCloses, seatMenuSrc
  .replace(/if \(insideRef\.current \|\| isInsidePanel\([^)]*\)\) return/, '')
  .replace(/if \(insideRef\.current\) return/, ''))
neg('an onOpenChange that only ever opens (no close path at all)', panelOutsideClickCloses, seatMenuSrc
  .replace(/\n\s*applyOpen\(false\)\n\s*\}\}/, '\n      }}'))

/* ── 8. accessibility of the trigger + icon-only buttons ─────────────────── */

check('the `+` trigger keeps title + aria-label and the panel has no close button', () => {
  const plus = openTagOf(seatMenuSrc, 'ft-composer-plus')
  need(/title=\{title\}/.test(plus), 'the `+` button lost its title')
  need(/aria-label=\{title\}/.test(plus), 'the `+` button lost its aria-label')
  need(/aria-haspopup="dialog"/.test(plus), 'the `+` button must advertise the dialog')
  need(/aria-expanded=\{open\}/.test(plus), 'the `+` button must mirror its expanded state')
  for (const [label, src] of COMPOSERS) {
    const attach = openTagOf(src, 'ft-composer-upload-corner')
    need(/title=\{t\(locale, 'composer\.upload'\)\}/.test(attach), `${label}: the attach button lost its title`)
    need(/aria-label=\{t\(locale, 'composer\.upload'\)\}/.test(attach), `${label}: the attach button lost its aria-label`)
    for (const tag of allOpenTagsOf(src, 'ft-composer-send')) {
      need(/title=\{t\(locale, '(?:composer\.send|chat\.stop)'\)\}/.test(tag), `${label}: a send/stop button lost its title`)
      need(/aria-label=\{t\(locale, '(?:composer\.send|chat\.stop)'\)\}/.test(tag), `${label}: a send/stop button lost its aria-label`)
    }
  }
  return true
})
neg('a `+` trigger without aria-expanded', (src) => {
  const plus = openTagOf(src, 'ft-composer-plus')
  need(/aria-expanded=\{open\}/.test(plus), 'the `+` button must mirror its expanded state')
}, seatMenuSrc.replace('aria-expanded={open}', ''))

/* ── 9. the gauge keeps its linear-bar hooks on the outside line ──────────── */

check('the outside line mounts the linear ContextUsageBar, not the deleted ring', () => {
  for (const [label, src] of COMPOSERS) {
    need(src.includes('ContextUsageBar'), `${label} does not mount ContextUsageBar`)
    need(!src.includes('ContextUsageRing'), `${label} still references the deleted ContextUsageRing`)
    const tag = openTagOf(src, '<ContextUsageBar')
    need(/usage=/.test(tag), `${label}: the gauge needs a usage prop`)
    need(/selectedWindow=/.test(tag), `${label}: the gauge needs the selected model's window`)
    need(/locale=/.test(tag), `${label}: the gauge needs the locale`)
  }
  need(/ft-context-bar-track/.test(barSrc) && /ft-context-bar-fill/.test(barSrc), 'the gauge lost its track/fill hooks')
  return true
})
neg('the deleted ContextUsageRing coming back', (src) => {
  need(!src.includes('ContextUsageRing'), 'ContextUsageRing must stay deleted')
}, `${chatSrc}\n// <ContextUsageRing usage={null} />\n`)

/* ── 10. every dropdown row carries an icon (wave-3 D1) ───────────────────── */

/** CSS comments can mention a token without using it — strip them before testing. */
const stripCssComments = (cssText) => cssText.replace(/\/\*[\s\S]*?\*\//g, '')

/** Rule body of the FIRST rule whose selector list starts with `selector`. */
function cssRuleBody(cssText, selector) {
  const at = cssText.indexOf(selector)
  if (at < 0) return null
  const open = cssText.indexOf('{', at)
  if (open < 0) return null
  const close = cssText.indexOf('}', open)
  return close < 0 ? null : cssText.slice(open + 1, close)
}

/**
 * The optionRender blocks of one composer source, keyed by the Select they belong to:
 * `{ permission, model }` (either may be absent — PermissionControls lives in
 * ChatComposer.tsx and is merely MOUNTED by NewTaskPage.tsx). A block is attributed to
 * the `className="ft-composer-…"` that precedes it inside the same JSX tag.
 */
function optionRenders(src) {
  const src2 = stripTsComments(src)
  const out = {}
  let from = 0
  for (;;) {
    const at = src2.indexOf('optionRender={', from)
    if (at < 0) break
    // The attribute value IS the brace group right after `optionRender=`.
    const open = at + 'optionRender='.length
    let depth = 0
    let end = -1
    for (let i = open; i < src2.length; i++) {
      if (src2[i] === '{') depth++
      else if (src2[i] === '}') {
        depth--
        if (depth === 0) { end = i + 1; break }
      }
    }
    need(end > 0, 'unterminated optionRender block')
    const before = src2.slice(src2.lastIndexOf('<', at), at)
    const cls = [...before.matchAll(/className="(ft-composer-[^"]+)"/g)].pop()?.[1] ?? ''
    if (cls.includes('ft-composer-permission')) out.permission = src2.slice(at, end)
    else if (cls.includes('ft-composer-model')) out.model = src2.slice(at, end)
    from = end
  }
  return out
}

/**
 * Every dropdown row in both composers: a leading icon element inside the fixed
 * `.ft-composer-option-icon` slot, then the label. Rows also carry the
 * `.ft-composer-option` flex wrapper the CSS targets.
 */
function dropdownRowsHaveIcons(src, { requirePermission = false, modelPicker = modelPickerSrc } = {}) {
  const { permission } = optionRenders(src)
  // PermissionControls is DEFINED in ChatComposer.tsx and only mounted by NewTaskPage.tsx,
  // so the two-line permission rows are asserted where the component lives.
  if (requirePermission) {
    need(permission !== undefined, 'no optionRender on the permission Select (D1: every option gets an icon)')
  }
  // #238: the model rows are no longer an antd `optionRender` — they are the rows of the
  // custom `ModelPicker` listbox, so that is the source the D1 row contract is read from.
  const model = modelPickerRowJsx(modelPicker)
  need(model !== undefined, 'no optionRender on the model Select (D1: every option gets an icon)')
  for (const [name, body] of [['permission', permission], ['model', model]]) {
    if (body === undefined) continue
    need(/\bft-composer-option\b/.test(body), `${name} optionRender does not use .ft-composer-option`)
    need(/\bft-composer-option-icon\b/.test(body), `${name} optionRender has no .ft-composer-option-icon slot`)
    need(/\bft-composer-option-label\b/.test(body), `${name} optionRender has no .ft-composer-option-label`)
    // The icon slot must actually contain an imported ant icon component or the
    // local vendor-glyph component.
    const iconSlot = body.slice(body.indexOf('ft-composer-option-icon'))
    const iconName = /<([A-Z][A-Za-z0-9]*(?:Outlined|Filled|TwoTone)|ModelVendorIcon)\s*\/?>/.exec(iconSlot)
    need(iconName !== null, `${name} optionRender's icon slot is empty — a row without an icon is the D1 defect`)
    const names = new Set()
    for (const m of iconSlot.matchAll(/<([A-Z][A-Za-z0-9]*Outlined)/g)) names.add(m[1])
    for (const n of names) {
      need(ICONS.ChatComposer.has(n), `row icon ${n} is not imported from @ant-design/icons`)
    }
  }
  // Both icon names required by the brief are actually rendered somewhere.
  if (permission !== undefined) {
    need(/ThunderboltOutlined/.test(permission), 'the skip permission row must use ThunderboltOutlined')
    need(/SafetyCertificateOutlined/.test(permission), 'the auto permission row must use SafetyCertificateOutlined')
    // Row shape: permission is TWO-line (label + desc).
    need(/ft-composer-option-desc/.test(permission), 'the permission rows must keep their 11px description line')
  }
  // Model rows carry the vendor glyph (falling back to the brain in the component),
  // and the add-model row keeps the plus.
  need(
    /import \{ ModelVendorIcon \} from '\.\/ModelVendorIcon'/.test(stripTsComments(modelPicker)),
    'ModelPicker must import ModelVendorIcon from ./ModelVendorIcon',
  )
  need(/<ModelVendorIcon\b/.test(model), 'the model rows must use ModelVendorIcon')
  need(/<PlusOutlined\s*\/>/.test(model), 'the add-model row must use PlusOutlined')
  // Models stay single-line (no description line under the name).
  need(!/ft-composer-option-desc/.test(model), 'model rows must stay single-line (no description line)')
  return true
}

for (const [label, src] of COMPOSERS) {
  check(`${label}: every dropdown row carries a leading icon in the 16px slot`, () =>
    dropdownRowsHaveIcons(src, { requirePermission: label === 'ChatComposer' }),
  )
}
neg('a permission dropdown whose rows lost the icon slot', (src) => dropdownRowsHaveIcons(src), chatSrc.replace(
  'className="ft-composer-option-icon" aria-hidden="true">',
  'aria-hidden="true">',
))
neg(
  'a model dropdown whose add-model row lost its icon',
  (mutatedPicker) => dropdownRowsHaveIcons(chatSrc, { modelPicker: mutatedPicker }),
  modelPickerSrc.replace('<PlusOutlined />', ''),
)
neg(
  'a model dropdown whose rows lost the vendor glyph',
  (mutatedPicker) => dropdownRowsHaveIcons(chatSrc, { modelPicker: mutatedPicker }),
  modelPickerSrc.replace(
    /<ModelVendorIcon\s+providerId=\{option\.providerId\}[\s\S]*?\/>/,
    '',
  ),
)

/* ── 11. the dropdown panels + option rows are flat (wave-3 D1 CSS) ───────── */

function dropdownOptionCss(rawCss) {
  const cssText = stripCssComments(rawCss)
  const opt = cssRuleBody(cssText, '.ft-composer-option {')
  need(opt !== null, 'no `.ft-composer-option` rule in App.css')
  need(/display:\s*flex/.test(opt), '.ft-composer-option must be a flex row')
  need(/gap:\s*8px/.test(opt), '.ft-composer-option needs an 8px gap')
  need(/padding:\s*6px\s+8px/.test(opt), '.ft-composer-option needs 6px 8px padding')
  need(/border-radius:\s*8px/.test(opt), '.ft-composer-option needs an 8px radius')

  const icon = cssRuleBody(cssText, '.ft-composer-option-icon {')
  need(icon !== null, 'no `.ft-composer-option-icon` rule in App.css')
  need(/flex:\s*0\s+0\s+16px/.test(icon), '.ft-composer-option-icon must be a fixed 16px slot (flex: 0 0 16px)')
  need(/width:\s*16px/.test(icon), '.ft-composer-option-icon must be 16px wide')
  need(/font-size:\s*14px/.test(icon), '.ft-composer-option-icon glyphs must be 14px')
  need(/color:\s*inherit/.test(icon), 'the row icon must be monochrome (color: inherit / currentColor)')
  need(!/#[0-9a-fA-F]{3,8}\b/.test(icon) && !/rgba?\(/.test(icon), 'the row icon must not introduce a new colour')

  const panel = cssRuleBody(
    cssText,
    '.ft-composer-model-dropdown .ant-select-item,\n.ft-composer-permission-dropdown .ant-select-item',
  ) ?? cssRuleBody(cssText, '.ft-composer-model-dropdown .ant-select-item,')
  need(panel !== null, 'no `.ft-composer-model-dropdown/.ft-composer-permission-dropdown .ant-select-item` rule')
  need(/border-radius:\s*8px/.test(panel), 'dropdown option items must be 8px (measured 6px before D1)')
  need(/box-shadow:\s*none/.test(panel), 'dropdown option items must not cast a shadow')
  return true
}

check('the dropdown panels use flat 8px option rows with a 16px icon slot', () => dropdownOptionCss(cssSrc))
neg('a dropdown item radius left at 6px', dropdownOptionCss, cssSrc.replace(
  '.ft-composer-model-dropdown .ant-select-item,\n.ft-composer-permission-dropdown .ant-select-item {\n  border-radius: 8px;',
  '.ft-composer-model-dropdown .ant-select-item,\n.ft-composer-permission-dropdown .ant-select-item {\n  border-radius: 6px;',
))
neg('an option row without its 16px icon slot', dropdownOptionCss, cssSrc.replace(
  /\.ft-composer-option-icon \{[^}]*\}/,
  '.ft-composer-option-icon { display: inline-flex; }',
))

/* ── 10b. the composer toolbar aligns on one 28px line ─────────────────────── */

function toolbarAlignmentCss(rawCss) {
  const cssText = stripCssComments(rawCss)
  const model = cssRuleBody(cssText, '.ft-composer-card .ft-composer-model {')
  need(model !== null, 'no `.ft-composer-card .ft-composer-model` rule')
  need(/display:\s*inline-flex/.test(model), '.ft-composer-model must be inline-flex')
  need(/align-items:\s*center/.test(model), '.ft-composer-model must centre its trigger')
  for (const [label, selector] of [
    ['.ft-model-picker-trigger', '.ft-model-picker-trigger {'],
    ['.ft-thinking-picker-trigger', '.ft-thinking-picker-trigger {'],
  ]) {
    const body = cssRuleBody(cssText, selector)
    need(body !== null, `no ${label} rule`)
    need(/height:\s*28px/.test(body), `${label} must be 28px tall`)
    need(/box-sizing:\s*border-box/.test(body), `${label} must use border-box`)
    need(/padding:\s*0\s+6px/.test(body), `${label} must use 0 6px padding`)
    need(/line-height:\s*1\b/.test(body), `${label} must set line-height 1`)
    need(/white-space:\s*nowrap/.test(body), `${label} must stay on one line`)
  }
  const sendBase = cssRuleBody(cssText, '.ft-composer-card .ft-composer-send.ant-btn {')
  need(sendBase !== null, 'no `.ft-composer-card .ft-composer-send.ant-btn` base rule')
  need(/height:\s*28px/.test(sendBase), '.ft-composer-send base rule must be 28px tall')
  need(/width:\s*28px/.test(sendBase), '.ft-composer-send base rule must be 28px wide')
  const sendBodies = [...cssText.matchAll(/([^{}]*\.ft-composer-send[^{}]*)\{([^}]*)\}/g)]
  need(sendBodies.length >= 1, 'no .ft-composer-send rule in App.css')
  for (const [, selector, body] of sendBodies) {
    need(!/height:\s*34px/.test(body), `stale 34px send override in ${selector.trim()}`)
  }
  need(!cssText.includes('.ft-thinking-picker-icon'), 'obsolete .ft-thinking-picker-icon rule must be gone')
  need(
    /\.ft-composer-toolbar-right\s*>\s*\.ft-slot-scroll-x:empty\s*\{\s*display:\s*none;?\s*\}/.test(cssText),
    'empty conversation.input.right slot must collapse',
  )
  return true
}

check('the composer toolbar controls align on one 28px line', () => toolbarAlignmentCss(cssSrc))
neg('a model picker wrapper back to block display', toolbarAlignmentCss, cssSrc.replace(
  '.ft-composer-card .ft-composer-model {\n  display: inline-flex;',
  '.ft-composer-card .ft-composer-model {\n  display: block;',
))
neg('a thinking trigger left at 34px', toolbarAlignmentCss, cssSrc.replace(
  '.ft-thinking-picker-trigger {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n  max-width: 11em;\n  min-width: 0;\n  height: 28px;',
  '.ft-thinking-picker-trigger {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n  max-width: 11em;\n  min-width: 0;\n  height: 34px;',
))
neg('a stale 34px send button override', toolbarAlignmentCss, cssSrc.replace(
  '.ft-composer-card .ft-composer-send.ant-btn {\n  height: 28px;',
  '.ft-composer-card .ft-composer-send.ant-btn {\n  height: 34px;',
))

check('the permission Select carries its own popup class', () => {
  const tag = openTagOf(chatSrc, 'className="ft-composer-permission"')
  need(/popupClassName="ft-composer-permission-dropdown"/.test(tag), 'the permission Select must carry popupClassName="ft-composer-permission-dropdown"')
  // #238: the model picker is no longer an antd Select and has no `popupClassName`
  // prop, but its listbox must keep the very same popup class the presets target, or
  // every `.ft-composer-model-dropdown` rule silently stops applying.
  for (const [label, src] of COMPOSERS) {
    need(allOpenTagsOf(src, 'className="ft-composer-model"').length === 1, `${label}: expected one model picker`)
  }
  need(
    /className="ft-model-picker-list ft-composer-model-dropdown"/.test(modelPickerSrc),
    'the model listbox lost ft-composer-model-dropdown',
  )
  // The permission dropdown class must be a real CSS target, not a dead hook.
  need(cssSrc.includes('.ft-composer-permission-dropdown .ant-select-item'), 'no CSS rule for .ft-composer-permission-dropdown')
  return true
})
neg('a permission Select without its popup class', (src) => {
  const tag = openTagOf(src, 'className="ft-composer-permission"')
  need(/popupClassName="ft-composer-permission-dropdown"/.test(tag), 'missing popupClassName')
}, chatSrc.replace('popupClassName="ft-composer-permission-dropdown"', ''))

/* ── 12. the gauge label never drops below readable contrast (wave-3 D3) ──── */

/** Resolve one `--ft-*` token's value from the App.css :root / [data-theme] blocks. */
function colourToken(cssText, token) {
  const m = new RegExp(`\\${token}:\\s*([^;]+);`).exec(cssText)
  return m ? m[1].trim() : null
}

/** Lowest alpha a raw `rgba()`/`rgb()` colour is allowed to use in this ramp. */
const MIN_LABEL_ALPHA = 0.5

function labelContrast(rawCss) {
  const cssText = stripCssComments(rawCss)
  // The label rule itself: no muted colour, no raw low-alpha colour.
  const label = cssRuleBody(cssText, '.ft-context-bar-label {')
  need(label !== null, 'no `.ft-context-bar-label` rule')
  need(/font-size:\s*11px/.test(label), 'the label stays 11px')
  need(/color:\s*var\(--ft-text(?:-secondary)?\)/.test(label), 'the label must resolve to a text token')
  need(!/--ft-text-muted/.test(label), 'the label must never be --ft-text-muted (0.35 alpha, unreadable at 11px)')
  need(!/opacity:\s*0?\.\d/.test(label), 'the label must not be dimmed with opacity')

  // The idle / ok ramp steps: no raw alpha below MIN_LABEL_ALPHA anywhere.
  for (const state of ['.ft-context-bar-idle {', '.ft-context-bar-ok {']) {
    const body = cssRuleBody(cssText, state)
    need(body !== null, `no ${state.replace(' {', '')} rule`)
    need(!/--ft-text-muted/.test(body), `${state} uses --ft-text-muted — the label would be unreadable`)
    const lowAlpha = [...body.matchAll(/rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/g)]
      .map((m) => Number(m[1]))
      .filter((a) => Number.isFinite(a) && a < MIN_LABEL_ALPHA)
    need(lowAlpha.length === 0, `${state} carries a raw alpha below ${MIN_LABEL_ALPHA}: ${lowAlpha.join(', ')}`)
    need(/color:\s*var\(--ft-text(?:-secondary)?\)/.test(body), `${state} must resolve to a text token`)
    need(/opacity:\s*0?\.\d/.test(body) === false, `${state} must not dim the whole gauge with opacity`)
  }

  // The 0.35-grade muted value that shipped for the idle state must be gone.
  const muted = colourToken(cssText, '--ft-text-muted')
  need(muted !== null && /0\.35/.test(muted), 'the --ft-text-muted token is expected to still be the 0.35 rung (untouched by D3)')
  for (const state of ['.ft-context-bar-idle {', '.ft-context-bar-ok {']) {
    need(!cssRuleBody(cssText, state).includes('--ft-text-muted'), `${state} must not inherit the 0.35 rung`)
  }

  // Geometry + level names stay untouched.
  const track = cssRuleBody(cssText, '.ft-context-bar-track {')
  // 56px (was 44): on the Win11 device a 44px track + `0%` read as a stray glyph at
  // the card's right edge; the wider track gives the gauge a visible body.
  need(/width:\s*56px/.test(track) && /height:\s*4px/.test(track), 'the track must be 56x4')
  need(/border-radius:\s*var\(--ft-radius-pill\)/.test(track), 'the track must stay a 999px pill')
  need(/background:\s*var\(--ft-bg-hover\)/.test(track), 'the track keeps --ft-bg-hover')
  const fill = cssRuleBody(cssText, '.ft-context-bar-fill {')
  need(/background:\s*currentColor/.test(fill), 'the fill stays currentColor')
  for (const level of ['idle', 'ok', 'warn', 'over']) {
    need(cssText.includes(`.ft-context-bar-${level} {`), `the level name ft-context-bar-${level} must stay`)
  }
  return true
}

check('the context-gauge label is never lighter than --ft-text-secondary', () => labelContrast(cssSrc))
neg('an idle label back at the 0.35-grade muted colour', labelContrast, cssSrc.replace(
  /\.ft-context-bar-idle \{\n  color: var\(--ft-text-secondary\);/,
  '.ft-context-bar-idle {\n  color: var(--ft-text-muted);',
))
neg('an idle state that dims the whole gauge with opacity', labelContrast, cssSrc.replace(
  /\.ft-context-bar-idle \{\n  color: var\(--ft-text-secondary\);/,
  '.ft-context-bar-idle {\n  opacity: 0.6;\n  color: var(--ft-text-secondary);',
))

/* ── 13. #272 — the `@` picker: explicit open state, no auto-show, @name insert ── */

/** Body `{ … }` of `const <name> = useCallback( … => { … })`, brace balanced. */
function callbackBody(rawSrc, name) {
  const src = blankComments(rawSrc)
  const head = src.indexOf(`const ${name} = useCallback(`)
  need(head >= 0, `no \`const ${name} = useCallback(\` block`)
  const arrow = src.indexOf('=> {', head)
  need(arrow >= 0, `\`${name}\` has no block body`)
  const open = src.indexOf('{', arrow)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  throw new Error(`unterminated \`${name}\` body`)
}

/**
 * #272 — the mention picker contract, in three parts:
 *   (a) AUTO-SHOW: the popover may paint ONLY from an explicit picker state. It used to
 *       be rendered straight from the candidate list, and an empty query matches EVERY
 *       peer bot — so the whole bot list floated above an idle composer.
 *   (b) BUTTON (#284): the `@` Button is wrapped in <BotMentionPopover>; the popover's
 *       click drives handleMentionOpenChange, which toggles that state and must not write
 *       into the draft (the #267 opener seeded `@`, leaving a stray character behind).
 *   (c) PICK + KEYS (#284): picking a row strips the trailing trigger with
 *       `stripMentionTrigger(textRef.current)` and inserts a structured chip via
 *       `insertMention({ botId: bot.id, name: bot.name })`; the typed `@query` path and
 *       ↑/↓/Enter/Esc keep driving the same state.
 */
function mentionPickerShape(rawSrc) {
  const src = stripTsComments(rawSrc)

  // (a) closed by default (`null`), opened only by the two triggers. The state is the bare
  // `@query`, not a wrapper object: nothing downstream cares which trigger opened it.
  need(/useState<string \| null>\(null\)/.test(src), 'the mention picker state must start CLOSED (useState<string | null>(null))')
  need(
    /const mentionOpen = mentionPicker !== null && mentionList\.length > 0/.test(src),
    'mentionOpen must be derived from the picker state (AND a non-empty list), never from the list alone',
  )
  need(
    /import \{ BotMentionPopover \} from '\.\.\/bots\/BotMentionPopover'/.test(src),
    'the composer must use the shared bots/BotMentionPopover',
  )
  const popover = openTagOf(src, '<BotMentionPopover')
  need(/open=\{mentionOpen\}/.test(popover), 'the popover must receive the open state (open={mentionOpen})')
  need(/onOpenChange=\{handleMentionOpenChange\}/.test(popover), 'the popover must toggle through onOpenChange={handleMentionOpenChange} (#284)')
  need(/candidates=\{mentionList\}/.test(popover), 'the popover must receive the candidate list')
  need(/onPick=\{pickMention\}/.test(popover), 'the popover must pick through onPick={pickMention} (#284)')

  // (b) #284: the wrapper's open-change handler only toggles; no draft mutation of any kind.
  const toggle = callbackBody(src, 'handleMentionOpenChange')
  need(
    /setMentionPicker\(nextOpen \? '' : null\)/.test(toggle),
    "handleMentionOpenChange must setMentionPicker(nextOpen ? '' : null) — open with an empty query (every peer bot), close otherwise",
  )
  need(/setMentionIndex\(0\)/.test(toggle), 'handleMentionOpenChange must reset the cursor with setMentionIndex(0)')
  need(!/setText/.test(toggle), 'handleMentionOpenChange must not write into the draft (setText) — opening and cancelling leaves the text alone')
  need(!/['"`]@['"`]/.test(toggle), 'handleMentionOpenChange must not insert a literal `@` character')
  need(/if \(nextOpen\) chipInputRef\.current\?\.focus\(\)/.test(toggle), 'handleMentionOpenChange must focus chipInputRef.current when opening, to keep the caret in the composer')

  // (c) #284: pick strips the trailing trigger and inserts a structured chip.
  const pick = callbackBody(src, 'pickMention')
  need(/stripMentionTrigger\(textRef\.current\)/.test(pick), 'picking a row must strip the trailing trigger with stripMentionTrigger(textRef.current)')
  need(/insertMention\(\{ botId: bot\.id, name: bot\.name \}\)/.test(pick), 'picking a row must insert a structured chip via insertMention({ botId: bot.id, name: bot.name })')
  need(/stripMentionTrigger\(textRef\.current\)[\s\S]*?insertMention\(\{ botId: bot\.id, name: bot\.name \}\)/.test(pick), 'picking a row must strip the trailing trigger BEFORE inserting the mention chip')
  need(/setMentionPicker\(null\)/.test(pick), 'picking a row must close the picker')

  const change = callbackBody(src, 'handleTextChange')
  need(/mentionToken\(v\)/.test(change), 'typing must still be read as a mention token')
  need(
    /setMentionPicker\(token \? token\.query : null\)/.test(change),
    'typing `@query` must open the FILTERED picker and any other keystroke must close it',
  )

  const keys = callbackBody(src, 'handleMentionKeys')
  need(/ArrowDown/.test(keys) && /ArrowUp/.test(keys), 'the picker lost its ↑/↓ navigation')
  need(/mentionMove\(/.test(keys), 'the picker cursor must move through mentionMove')
  need(/pickMention\(mentionList\[mentionIndex\] \?\? mentionList\[0\]\)/.test(keys), 'Enter must pick the highlighted mention')
  need(/setMentionPicker\(null\)/.test(keys), 'Esc must close the picker without touching the draft')
  need(/onKeyDownCapture=\{handleMentionKeys\}/.test(src), 'the mention keys must be captured on the composer (capture phase beats the chip input)')
  return true
}

for (const [label, src] of COMPOSERS) {
  check(`${label}: the \`@\` picker only paints from an explicit open state and inserts a mention chip`, () =>
    mentionPickerShape(src),
  )
}

/**
 * #272 — the popover itself is the last line of defence: it must bail out on `!open`,
 * or a caller that hands over an unfiltered list paints the whole bot list untriggered.
 * `open` defaults to true so the group composer (which filters its candidates and passes
 * none) keeps working unchanged.
 */
function popoverOpenGate(raw) {
  const src = stripTsComments(raw)
  need(/open = true/.test(src), 'the popover must declare an `open` prop that defaults to true (the group mount passes none)')
  need(
    /if \(!open \|\| candidates\.length === 0\) return null/.test(src),
    'the popover must bail out on `!open`; gating on `candidates` alone is the floating-bot-list defect',
  )
  return true
}
check('the mention popover refuses to paint unless the caller says it is open', () => popoverOpenGate(popoverSrc))
neg('a popover that paints whenever it has candidates (the untriggered floating list)', mentionPickerShape, chatSrc
  .replace('open={mentionOpen}', 'open'))
neg('an `@` trigger that seeds the draft with `@`', mentionPickerShape, chatSrc.replace(
  "setMentionPicker(nextOpen ? '' : null)",
  "chipInputRef.current?.setText('@')\n    setMentionPicker(nextOpen ? '' : null)",
))
neg('a pick that never inserts the mention', mentionPickerShape, chatSrc.replace(
  'input?.insertMention({ botId: bot.id, name: bot.name })',
  'input?.focus()',
))
neg('a pick that never strips the trailing trigger', mentionPickerShape, chatSrc.replace(
  'const stripped = stripMentionTrigger(textRef.current)',
  'const stripped = textRef.current',
))
neg('an open handler that never focuses the chip input', mentionPickerShape, chatSrc.replace(
  'if (nextOpen) chipInputRef.current?.focus()',
  'void nextOpen',
))
neg('a typed `@` that never opens the picker', mentionPickerShape, chatSrc.replace(
  'setMentionPicker(token ? token.query : null)',
  'setMentionPicker(null)',
))
neg('a popover component that only looks at its candidate list', popoverOpenGate, popoverSrc.replace(
  'if (!open || candidates.length === 0) return null',
  'if (candidates.length === 0) return null',
))
neg('a popover whose `open` prop lost its default (the group mount would render nothing)', popoverOpenGate,
  popoverSrc.replace('open = true,', 'open,'))

console.log(`\nchat/composerToolbarLayout.selfcheck: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
