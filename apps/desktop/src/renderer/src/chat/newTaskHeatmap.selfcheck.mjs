#!/usr/bin/env node
/**
 * chat/newTaskHeatmap.selfcheck.mjs — the new-chat hero shows the usage heatmap.
 *
 * WHY this exists: the heatmap was moved off the hero onto the Activity page when that
 * page landed, which left the first screen the user ever sees with no sense of "did I
 * use this thing this week". Requirement: put it back under the hero composer, at 0.8
 * scale / 0.85 opacity, **without** a click-through (the clickable copy stays on the
 * Activity page).
 *
 * QA-1026 §2: there are now TWO hero mounts — the `+` new-task page and the empty
 * session hero that the sidebar `+` actually opens (MessageList). Both render the SAME
 * shared wrapper (`chat/HeroHeatmap.tsx`), otherwise the size styling drifts.
 *
 * Plain node, source-string assertions only:
 *   node apps/desktop/src/renderer/src/chat/newTaskHeatmap.selfcheck.mjs
 *
 * Gates:
 *   1. `HeroHeatmap` exists once and owns the agreed size-only wrapper style.
 *   2. NewTaskPage mounts it below the composer, as the last block of the page.
 *   3. MessageList's empty-hero branch mounts it too (the sidebar `+` path), while the
 *      history-preview empty state does not.
 *   4. Neither hero mount passes anything but `locale`; both are inert.
 *   5. The Activity page keeps its own (interactive) TaskHeatmap copy.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(resolve(here, rel), 'utf8')
const pageSrc = read('NewTaskPage.tsx')
const listSrc = read('MessageList.tsx')
const heroSrc = read('HeroHeatmap.tsx')
const heatSrc = read('TaskHeatmap.tsx')
const activitySrc = read('../activity/ActivityPage.tsx')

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

/** Slice a self-closing JSX tag starting at `at`. */
const tagAt = (src, at) => (at > 0 ? src.slice(at, src.indexOf('/>', at) + 2) : '')

// ── 1. the shared wrapper ────────────────────────────────────────────────────
check('chat/HeroHeatmap.tsx imports TaskHeatmap from ./TaskHeatmap', /import \{ TaskHeatmap \} from '\.\/TaskHeatmap'/.test(heroSrc))
check('HeroHeatmap is a component taking only `locale`', /export function HeroHeatmap\(\{ locale \}: \{ locale: string \}\)/.test(heroSrc))
check('HeroHeatmap renders <TaskHeatmap locale={locale} />', /<TaskHeatmap locale=\{locale\} \/>/.test(heroSrc))
check(
  'the size-only wrapper style lives in HeroHeatmap (maxWidth 720 / margin 24px auto 0 / opacity .85 / scale .8 / origin top center)',
  ['maxWidth: 720', "margin: '24px auto 0'", 'opacity: 0.85', "transform: 'scale(.8)'", "transformOrigin: 'top center'"].every((s) => heroSrc.includes(s)),
)
check('no page re-declares the size wrapper (single source of truth)', !pageSrc.includes('scale(.8)') && !listSrc.includes('scale(.8)'))

// ── 2. NewTaskPage mount ─────────────────────────────────────────────────────
check('NewTaskPage imports HeroHeatmap from ./HeroHeatmap', /import \{ HeroHeatmap \} from '\.\/HeroHeatmap'/.test(pageSrc))
const renderAt = pageSrc.indexOf('<HeroHeatmap')
check('NewTaskPage renders <HeroHeatmap …>', renderAt > 0)
const heroTag = tagAt(pageSrc, renderAt)
check('the NewTaskPage mount passes locale={locale} only', /^<HeroHeatmap locale=\{locale\} \/>$/.test(heroTag.trim()), heroTag)
check(
  'the NewTaskPage mount sits AFTER the composer block (under the input, not over the title)',
  renderAt > pageSrc.indexOf('<div className="ft-composer">') &&
    renderAt > pageSrc.indexOf('<h2 className="ft-hero-title">') &&
    renderAt > pageSrc.lastIndexOf('<HostSlotOutlet name="conversation.composer.dock"'),
)
const mountEnd = pageSrc.indexOf('/>', renderAt) + 2
check(
  'it is the last block of the NewTaskPage (only closing tags follow)',
  /^\s*<\/div>\s*\)\s*\}\s*$/.test(pageSrc.slice(mountEnd)),
  JSON.stringify(pageSrc.slice(mountEnd, mountEnd + 80)),
)

// ── 3. MessageList empty-hero mount (what the sidebar `+` opens) ─────────────
check('MessageList imports HeroHeatmap from ./HeroHeatmap', /import \{ HeroHeatmap \} from '\.\/HeroHeatmap'/.test(listSrc))
const listAt = listSrc.indexOf('<HeroHeatmap')
check('MessageList mounts <HeroHeatmap …>', listAt > 0)
const listTag = tagAt(listSrc, listAt)
check('the MessageList mount passes locale={locale} only', /^<HeroHeatmap locale=\{locale\} \/>$/.test(listTag.trim()), listTag)
const heroBranchAt = listSrc.indexOf('hero.noSelection.title')
check('the MessageList mount is inside the empty-session hero branch (after hero.noSelection.title)', heroBranchAt > 0 && listAt > heroBranchAt)
check('the history-preview empty state does NOT get a heatmap', listSrc.indexOf('automation.historyEmpty') < listAt)

// ── 4. hero mounts are inert ─────────────────────────────────────────────────
const heroSlices = [pageSrc.slice(renderAt, mountEnd), listTag]
check('neither hero mount has an onClick', heroSlices.every((s) => !/onClick/.test(s)))
check('neither hero mount dispatches a session/artifact switch', heroSlices.every((s) => !/dispatch\(/.test(s) && !/session\/select/.test(s)))
check('HeroHeatmap takes no click handler of its own', !/onClick|onDayClick/.test(heroSrc))

// ── 5. the Activity page keeps its interactive copy ──────────────────────────
const actAt = activitySrc.indexOf('<TaskHeatmap')
const actTag = tagAt(activitySrc, actAt)
check('ActivityPage still mounts TaskHeatmap', actAt > 0)
check('the Activity mount passes exactly the same props (only locale)', /^<TaskHeatmap locale=\{locale\} \/>$/.test(actTag.trim()), actTag)
check('TaskHeatmap still renders `.ft-heatmap` (the DOM marker the E2E probe looks for)', /ft-heatmap/.test(heatSrc))

console.log(`\nnewTaskHeatmap.selfcheck.mjs: ${passed} passed / ${process.exitCode ? '1+' : '0'} failed`)
if (process.exitCode) process.exit(process.exitCode)
