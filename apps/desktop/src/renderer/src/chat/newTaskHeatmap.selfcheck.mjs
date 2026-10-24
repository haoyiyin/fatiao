#!/usr/bin/env node
/**
 * chat/newTaskHeatmap.selfcheck.mjs — the new-chat hero shows the usage heatmap again,
 * smaller and fainter than the Activity page's copy, and inert.
 *
 * WHY this exists: the heatmap was moved off the hero onto the Activity page when that
 * page landed, which left the first screen the user ever sees with no sense of "did I
 * use this thing this week". Requirement: put it back under the hero composer, at 0.8
 * scale and 0.85 opacity, **without** a click-through (the clickable copy stays on the
 * Activity page). One component, two mounts — so the two mounts must differ ONLY in
 * size-related styling, never in props.
 *
 * Plain node, source-string assertions only:
 *   node apps/desktop/src/renderer/src/chat/newTaskHeatmap.selfcheck.mjs
 *
 * Gates:
 *   1. NewTaskPage imports and renders <TaskHeatmap locale={locale} />.
 *   2. It is mounted BELOW the composer (after `.ft-composer`), inside the hero page
 *      wrapper — i.e. it is the last thing on the page, not above the title.
 *   3. The wrapper is the agreed size-related styling: maxWidth 720 / margin 24px auto 0 /
 *      opacity 0.85 / scale(.8) / transformOrigin top center.
 *   4. Both mounts pass the SAME props (only `locale`) — all difference lives in size.
 *   5. The hero mount is inert: no onClick / no session dispatch in its subtree, while the
 *      Activity page keeps its interactive copy.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pageSrc = readFileSync(resolve(here, 'NewTaskPage.tsx'), 'utf8')
const activitySrc = readFileSync(resolve(here, '..', 'activity', 'ActivityPage.tsx'), 'utf8')

let passed = 0
function check(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } else {
    console.error(`FAIL - ${name}${detail === undefined ? '' : ` — ${detail}`}`)
    process.exitCode = 1
  }
}

// ── 1. imported + rendered ────────────────────────────────────────────────────
check(
  'NewTaskPage imports TaskHeatmap from ./TaskHeatmap',
  /import \{ TaskHeatmap \} from '\.\/TaskHeatmap'/.test(pageSrc),
)
const renderAt = pageSrc.indexOf('<TaskHeatmap')
check('NewTaskPage renders <TaskHeatmap …>', renderAt > 0)
const renderTag = renderAt > 0 ? pageSrc.slice(renderAt, pageSrc.indexOf('/>', renderAt) + 2) : ''
check('the hero mount passes locale={locale}', /locale=\{locale\}/.test(renderTag), renderTag)

// ── 2. mounted below the composer / last on the page ─────────────────────────
check(
  'the heatmap mount sits AFTER the composer block (under the input, not over the title)',
  renderAt > pageSrc.indexOf('<div className="ft-composer">') &&
    renderAt > pageSrc.indexOf('<h2 className="ft-hero-title">') &&
    renderAt > pageSrc.lastIndexOf('<HostSlotOutlet name="conversation.composer.dock"'),
)
// It must be a direct child of the page wrapper, i.e. after the composer div is closed.
// The mount is self-closing, so "the end of the mount" is the end of its tag.
const mountEnd = pageSrc.indexOf('/>', renderAt) + 2
const tail = pageSrc.slice(mountEnd)
check(
  'it is the last block of the page (only closing tags follow — no content after it)',
  /^\s*<\/div>\s*<\/div>\s*\)\s*\}\s*$/.test(tail),
  JSON.stringify(tail.slice(0, 80)),
)

// ── 3. the size-related wrapper ──────────────────────────────────────────────
const wrapperAt = pageSrc.indexOf("style={{ width: '100%', maxWidth: 720, margin: '24px auto 0', opacity: 0.85, transform: 'scale(.8)', transformOrigin: 'top center' }}")
check('the wrapper carries the agreed size-only inline style', wrapperAt > 0)
check('the wrapper encloses the heatmap', wrapperAt > 0 && wrapperAt < renderAt)

// ── 4. both mounts differ only in size (same props) ──────────────────────────
const actAt = activitySrc.indexOf('<TaskHeatmap')
const actTag = actAt > 0 ? activitySrc.slice(actAt, activitySrc.indexOf('/>', actAt) + 2) : ''
check('ActivityPage still mounts TaskHeatmap', actAt > 0)
check(
  'both mounts pass exactly the same props (only locale = no behavioural drift)',
  actTag.replace(/\s+/g, ' ') === renderTag.replace(/\s+/g, ' '),
  `activity=${actTag.replace(/\s+/g, ' ')} hero=${renderTag.replace(/\s+/g, ' ')}`,
)
check('the hero mount passes no extra props (no height / onDayClick / etc.)', /^<TaskHeatmap locale=\{locale\} \/>$/.test(renderTag.trim()), renderTag)

// ── 5. the hero copy is inert; the activity copy stays interactive ───────────
// Walk the hero wrapper only (from `wrapperAt` to the heatmap's close tag).
const heroSlice = wrapperAt > 0 ? pageSrc.slice(wrapperAt, pageSrc.indexOf('/>', renderAt) + 2) : ''
check('the hero heatmap has no onClick handler', !/onClick/.test(heroSlice))
check('the hero heatmap does not dispatch a session/artifact switch', !/dispatch\(/.test(heroSlice) && !/session\/select/.test(heroSlice))
check(
  'the Activity page keeps its own (interactive) copy — the hero addition did not replace it',
  /<TaskHeatmap locale=\{locale\} \/>/.test(activitySrc),
)

console.log(`\nnewTaskHeatmap.selfcheck.mjs: ${passed} passed / ${process.exitCode ? '1+' : '0'} failed`)
if (process.exitCode) process.exit(process.exitCode)
