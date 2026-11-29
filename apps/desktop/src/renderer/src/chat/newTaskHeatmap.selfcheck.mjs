#!/usr/bin/env node
/**
 * chat/newTaskHeatmap.selfcheck.mjs — the new-chat hero shows the usage heatmap.
 *
 * WHY this exists: the heatmap was moved off the hero onto the Activity page when that
 * page landed, which left the first screen the user ever sees with no sense of "did I
 * use this thing this week". Requirement: put it back under the hero title, at full
 * scale / 0.85 opacity, **without** a click-through (the clickable copy stays on the
 * Activity page).
 *
 * #209: DOM order is the layout truth — on every hero mount the heatmap lives INSIDE
 * `.ft-hero`, at the head of the hero branch and BEFORE `.ft-composer`. The old pin said
 * the opposite ("after the composer block, last block of the page") and was the baggage
 * of the QA-1026 placement; it is inverted here, nothing was deleted.
 *
 * #267 #18: the hero tagline (`hero.noSelection.title` + `.ft-hero-sub`) was removed on
 * every bot, so the two anchors those assertions used are gone. The heatmap is now the
 * FIRST child of the hero branch. The pins were re-anchored on the branch itself — the
 * empty-session branch conditional in MessageList and the `.ft-hero` open tag in
 * NewTaskPage (the `.ft-chat-messages` wrapper, and `.ft-hero-title`/`.ft-hero-sub` on
 * the preview empty state, must stay outside it) — not relaxed: the mount must still be
 * inside `.ft-hero` and before the composer. Same assertions, new anchors.
 *
 * QA-1026 §2: there are now TWO hero mounts — the `+` new-task page and the empty
 * session hero that the sidebar `+` actually opens (MessageList). Both render the SAME
 * shared wrapper (`chat/HeroHeatmap.tsx`), otherwise the size styling drifts.
 *
 * QA-174 §2: the wrapper stopped carrying an inline `transform: scale(.8)`; a transform
 * keeps the untransformed 249px of layout height reserved, so the hero overflowed and the
 * title was clipped above the fold at 800x560. The size/scale contract now lives in the
 * `.ft-hero-heatmap` rule in App.css (`zoom: var(--ft-hero-hm-scale)`), and HeroHeatmap
 * only opts into that class. The pin below was moved with it — one assertion replaced,
 * none deleted (see heroAboveFold.selfcheck.mjs for the layout-height proof).
 *
 * #177: the default knob is now 1 (was 0.8) — the hero should not shrink the panel on
 * a desktop window; the @media (max-height: 700px) notch (0.62) still compresses the
 * 800x560 minimum. CELL 16 / PITCH 20 / `--ft-hm-pitch: 20px` are frozen either way.
 *
 * Plain node, source-string assertions only:
 *   node apps/desktop/src/renderer/src/chat/newTaskHeatmap.selfcheck.mjs
 *
 * Gates:
 *   1. `HeroHeatmap` exists once and owns the agreed size-only wrapper contract.
 *   2. NewTaskPage mounts it inside `.ft-hero`, ahead of the composer (since #267 #18 the
 *      hero has no tagline, so the heatmap is the first thing in that block).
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
const cssSrc = read('../App.css').replace(/\/\*[\s\S]*?\*\//g, '')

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
const wrapBody = /\.ft-hero-heatmap\s*\{([^}]*)\}/.exec(cssSrc)?.[1] ?? ''
check(
  'HeroHeatmap opts into the single shared wrapper class (`.ft-hero-heatmap`)',
  /className="ft-hero-heatmap"/.test(heroSrc),
  heroSrc.slice(heroSrc.indexOf('<div')),
)
check(
  'the size-only wrapper style lives in App.css `.ft-hero-heatmap` (max-width 720 / margin auto / opacity .85 / zoom var(--ft-hero-hm-scale))',
  /(?:^|;)\s*max-width\s*:\s*720px/.test(wrapBody) &&
    /(?:^|;)\s*margin\s*:[^;]*auto/.test(wrapBody) &&
    /(?:^|;)\s*opacity\s*:\s*0?\.85/.test(wrapBody) &&
    /(?:^|;)\s*zoom\s*:\s*var\(\s*--ft-hero-hm-scale\s*\)/.test(wrapBody) &&
    /--ft-hero-hm-scale\s*:\s*1(?:\.0)?\s*(?:;|$)/.test(wrapBody),
  wrapBody.replace(/\s+/g, ' ').trim(),
)
check(
  'the default hero heatmap scale is 1 (#177, was 0.8) and the short-window notch is still 0.62',
  /--ft-hero-hm-scale\s*:\s*1(?:\.0)?\s*(?:;|$)/.test(wrapBody) &&
    /@media \(max-height: 700px\)[\s\S]*--ft-hero-hm-scale\s*:\s*0\.62/.test(cssSrc),
  String(/--ft-hero-hm-scale\s*:\s*[^;]+/.exec(wrapBody)),
)
check(
  'the wrapper no longer rescales with a bare transform (it would keep reserving the old height)',
  !/(?:^|;)\s*transform\s*:\s*scale/.test(wrapBody) && !/transform\s*:\s*['"]scale\(/.test(heroSrc),
)
check('no page re-declares the wrapper/scale (single source of truth)', !pageSrc.includes('scale(.8)') && !listSrc.includes('scale(.8)'))

// ── 2. NewTaskPage mount ─────────────────────────────────────────────────────
check('NewTaskPage imports HeroHeatmap from ./HeroHeatmap', /import \{ HeroHeatmap \} from '\.\/HeroHeatmap'/.test(pageSrc))
const renderAt = pageSrc.indexOf('<HeroHeatmap')
const heroOpenAt = pageSrc.indexOf('<div className="ft-hero">')
const composerAt = pageSrc.indexOf('<div className="ft-composer">')
check('NewTaskPage renders <HeroHeatmap …>', renderAt > 0)
const heroTag = tagAt(pageSrc, renderAt)
check('the NewTaskPage mount passes locale={locale} only', /^<HeroHeatmap locale=\{locale\} \/>$/.test(heroTag.trim()), heroTag)
check(
  'the NewTaskPage mount sits INSIDE `.ft-hero` and BEFORE the composer block (#209)',
  heroOpenAt > 0 &&
    composerAt > 0 &&
    renderAt > heroOpenAt &&
    renderAt < composerAt &&
    // nothing but the hero's own comments may precede the mount in that block
    !/<h2 className="ft-hero-title">|<p className="ft-hero-sub">/.test(pageSrc.slice(heroOpenAt + 1, renderAt)),
  JSON.stringify({ heroOpenAt, renderAt, composerAt }),
)
const mountEnd = pageSrc.indexOf('/>', renderAt) + 2
// Slice the hero block: from its open tag up to the composer block that follows it.
// The hero's closing </div> is the last one in that slice, so requiring the tag there
// means "inside `.ft-hero`", not merely "somewhere above the composer".
const heroBlockSrc = heroOpenAt > 0 && composerAt > heroOpenAt ? pageSrc.slice(heroOpenAt, composerAt) : ''
check(
  'the tag sits INSIDE the `.ft-hero` block (hero open tag up to the </div> before ft-composer)',
  /<HeroHeatmap locale=\{locale\} \/>/.test(heroBlockSrc) &&
    heroBlockSrc.lastIndexOf('</div>') > heroBlockSrc.indexOf('<HeroHeatmap'),
  JSON.stringify(heroBlockSrc.slice(-120)),
)

// ── 3. MessageList empty-hero mount (what the sidebar `+` opens) ─────────────
check('MessageList imports HeroHeatmap from ./HeroHeatmap', /import \{ HeroHeatmap \} from '\.\/HeroHeatmap'/.test(listSrc))
const listAt = listSrc.indexOf('<HeroHeatmap')
check('MessageList mounts <HeroHeatmap …>', listAt > 0)
const listTag = tagAt(listSrc, listAt)
check('the MessageList mount passes locale={locale} only', /^<HeroHeatmap locale=\{locale\} \/>$/.test(listTag.trim()), listTag)
// The empty-session hero branch — `!active || (no messages && !running)`, isPreview
// handled separately above it. It used to be located by `hero.noSelection.title`;
// #267 #18 removed that tagline, so the branch conditional is the anchor now.
const heroBranchAt = listSrc.indexOf('active.messages.length === 0 && !active.running')
// Inside the branch, `if (isPreview)` returns the plain empty state and the non-preview
// path falls through to the `.ft-hero` + heatmap mount.
const previewBranchAt = listSrc.indexOf('if (isPreview) {', heroBranchAt)
check(
  'the MessageList mount is inside the empty-session hero branch',
  heroBranchAt > 0 && listAt > heroBranchAt,
)
check(
  'that branch is the one gated on `!isPreview` (preview gets the textless empty state)',
  previewBranchAt > heroBranchAt && listAt > previewBranchAt,
)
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
