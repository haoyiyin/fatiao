// Selfcheck for the chat-card media preview containment + compact footer geometry.
//
// Pure-CSS/source gate over App.css + ArtifactChatCard.tsx. The live DOM facts are
// asserted by rendererClicksE2e's media panes.
//
// Contract under test:
//   * media images letterbox (`object-fit: contain`) and never upscale (inline imgW/imgH
//     come from computeMediaCardSize, CSS caps the stage at 280x220);
//   * the footer is a real block BELOW the media stage (no absolute filename overlay);
//   * non-media cards are compact horizontal bubbles (fit-content, max 320px);
//   * user-bubble attachment groups align flex-end with width:auto (not locked to 440px);
//   * `container-type: inline-size` / `aspect-ratio: 16/9` are gone from the card.
//
// Run: node --import tsx apps/desktop/src/renderer/src/chat/imageThumbContain.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cssFile = join(here, '..', 'App.css')
const cardFile = join(here, 'ArtifactChatCard.tsx')
const css = readFileSync(cssFile, 'utf8')
const cardSrc = readFileSync(cardFile, 'utf8')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function rule(cssText, sel) {
  const m = new RegExp(esc(sel) + '\\s*\\{([^}]*)\\}').exec(cssText)
  return m ? m[1] : null
}

function cssProblems(c) {
  const fails = []
  const card = rule(c, '.ft-artifact-card')
  if (!card) return ['missing .ft-artifact-card rule']
  if (/container-type\s*:/.test(card)) fails.push('.ft-artifact-card must not use container-type (collapses under flex-end)')
  if (/aspect-ratio\s*:\s*16\s*\/\s*9/.test(card)) fails.push('.ft-artifact-card still has the locked 16:9 aspect-ratio')
  if (/(?:^|[;\n])\s*width:\s*100%/.test(card)) fails.push('.ft-artifact-card must hug its content (width: 100% stretches the old box)')
  if (/max-width:\s*440px/.test(card)) fails.push('.ft-artifact-card still pins max-width 440px')
  if (!/width:\s*fit-content/.test(card)) fails.push('.ft-artifact-card must use width: fit-content')

  const media = rule(c, '.ft-artifact-card--media')
  if (!media) fails.push('missing .ft-artifact-card--media rule')
  else if (!/max-width:\s*min\(280px,\s*100%\)/.test(media)) {
    fails.push('.ft-artifact-card--media must cap at min(280px, 100%)')
  }

  const bubble = rule(c, '.ft-artifact-card--bubble')
  if (!bubble) fails.push('missing .ft-artifact-card--bubble rule')
  else {
    if (!/flex-direction:\s*row/.test(bubble)) fails.push('.ft-artifact-card--bubble must be a horizontal row')
    if (!/width:\s*fit-content/.test(bubble)) fails.push('.ft-artifact-card--bubble must use width: fit-content')
    if (!/max-width:\s*min\(320px,\s*100%\)/.test(bubble)) fails.push('.ft-artifact-card--bubble must cap at min(320px, 100%)')
  }

  const loading = rule(c, '.ft-artifact-card-media--loading')
  if (!loading) fails.push('missing .ft-artifact-card-media--loading placeholder rule')
  else {
    if (!/width:\s*100%/.test(loading) || !/height:\s*120px/.test(loading)) {
      fails.push('media loading placeholder must fill the card root width at 120px height')
    }
  }

  const img = rule(c, '.ft-artifact-card-media img')
  if (!img) fails.push('missing .ft-artifact-card-media img rule')
  else {
    if (!/display:\s*block/.test(img)) fails.push('media image must be display: block')
    if (!/object-fit:\s*contain/.test(img)) fails.push('media image must letterbox (object-fit: contain)')
    if (!/max-width:\s*100%/.test(img)) fails.push('media image must clamp with max-width: 100%')
    if (/object-fit:\s*cover/.test(img)) fails.push('media image must not crop (object-fit: cover is back)')
  }

  const footer = rule(c, '.ft-artifact-card-footer')
  if (!footer) fails.push('missing .ft-artifact-card-footer rule')
  else if (!/border-top:\s*var\(--ft-/.test(footer)) fails.push('media footer must be a below-stage bar (border-top divider)')

  const name = rule(c, '.ft-artifact-card-name')
  if (!name) fails.push('missing .ft-artifact-card-name rule')
  else {
    if (!/text-overflow:\s*ellipsis/.test(name) || !/overflow:\s*hidden/.test(name)) {
      fails.push('.ft-artifact-card-name must ellipsis-truncate')
    }
    if (/position:\s*absolute/.test(name)) fails.push('.ft-artifact-card-name must not be an absolute overlay')
    if (/pointer-events:\s*none/.test(name)) fails.push('.ft-artifact-card-name must not be pointer-events:none (no overlay contract)')
  }

  const size = rule(c, '.ft-artifact-card-size')
  if (!size) fails.push('missing .ft-artifact-card-size rule')

  const save = rule(c, '.ft-artifact-card-save')
  if (!save) fails.push('missing .ft-artifact-card-save rule')
  else if (!/pointer-events:\s*auto/.test(save)) fails.push('.ft-artifact-card-save must be clickable (pointer-events: auto)')

  const group = rule(c, '.ft-artifact-card-group')
  if (!group) fails.push('missing .ft-artifact-card-group rule')
  else if (!/align-items:\s*flex-start/.test(group)) {
    fails.push('.ft-artifact-card-group must align-items: flex-start (cards hug left width)')
  }

  const userGroup = rule(c, '.ft-bubble-wrap-user .ft-attachment-card-group')
  if (!userGroup) fails.push('missing .ft-bubble-wrap-user .ft-attachment-card-group rule')
  else {
    if (!/align-items:\s*flex-end/.test(userGroup)) fails.push('user attachment group must align-items: flex-end')
    if (!/width:\s*auto/.test(userGroup)) fails.push('user attachment group must use width: auto')
    if (!/max-width:\s*100%/.test(userGroup)) fails.push('user attachment group must clamp with max-width: 100%')
    if (/width:\s*440px/.test(userGroup)) fails.push('user attachment group must not be locked to 440px')
  }
  return fails
}

const cssFails = cssProblems(css)
assert(cssFails.length === 0, `App.css guards: ${cssFails.join('; ')}`)

function cardProblems(src) {
  const out = []
  if (!/computeMediaCardSize\(/.test(src)) out.push('card no longer computes media size via computeMediaCardSize (no-upscale contract)')
  if (!/Math\.min\(1,/.test(readFileSync(join(here, 'cardMediaSize.ts'), 'utf8'))) {
    out.push('computeMediaCardSize lost the Math.min(1, ...) no-upscale clamp')
  }
  if (!/ft-artifact-card-media ft-artifact-card-media--loading/.test(src) && !/ft-artifact-card-media--loading/.test(src)) {
    out.push('loading placeholder class is missing — media collapses before onLoad/onPageSize')
  }
  if (!s0HasFooterAfterStage(src)) out.push('media footer is not below the media stage')
  if (/className="ft-artifact-card-name"/.test(src) === false) out.push('card lost ft-artifact-card-name')
  if (!/className="ft-artifact-card-size"/.test(src)) out.push('card lost ft-artifact-card-size')
  if (!/data-ft-artifact-save=\{artifact\.id\}/.test(src)) out.push('card lost data-ft-artifact-save')
  if (!/ft-artifact-card ft-artifact-card--bubble/.test(src)) out.push('card lost the compact file bubble mode class')
  if (!/const cardStyle:\s*CSSProperties\s*=\s*\{\s*width:\s*mediaSize\s*\?\s*`\$\{mediaSize\.boxW\}px`\s*:\s*'180px'\s*\}/.test(src)) {
    out.push('media card root does not bind width from mediaSize.boxW (180px loading)')
  }
  if (!/className="ft-artifact-card ft-artifact-card--media"[\s\S]{0,200}style=\{cardStyle\}/.test(src)) {
    out.push('media card root lacks style={cardStyle} (long footer filename can widen past boxW)')
  }
  return out
}
function s0HasFooterAfterStage(src) {
  const stage = src.indexOf('ft-artifact-card-media')
  const footer = src.indexOf('ft-artifact-card-footer')
  return stage >= 0 && footer > stage
}

const cardFails = cardProblems(cardSrc)
assert(cardFails.length === 0, `ArtifactChatCard.tsx guards: ${cardFails.join('; ')}`)

// Negative controls: each mutation must turn the guard red BY NAME.
function ncCss(label, from, to, expectedToken) {
  const mutated = css.replace(from, to)
  assert(mutated !== css, `NEGCTL setup (${label}): mutation was a no-op`)
  const fails = cssProblems(mutated)
  assert(
    fails.some((f) => f.includes(expectedToken)),
    `NEGCTL ${label}: expected guard failure containing "${expectedToken}", got ${fails.join('; ')}`,
  )
  console.log(`NEGCTL ${label} -> ${fails.find((f) => f.includes(expectedToken))}`)
}
ncCss('container-type restored', 'display: flex;\n  flex-direction: column;\n  align-items: stretch;\n  width: fit-content;', 'display: flex;\n  flex-direction: column;\n  align-items: stretch;\n  width: fit-content;\n  container-type: inline-size;', 'container-type')
ncCss('16:9 lock restored', 'width: fit-content;\n  max-width: 100%;\n  box-sizing: border-box;\n  overflow: hidden;', 'width: fit-content;\n  max-width: 100%;\n  aspect-ratio: 16 / 9;\n  box-sizing: border-box;\n  overflow: hidden;', '16:9')
ncCss('user group 440 lock restored', 'align-items: flex-end;\n  width: auto;\n  max-width: 100%;', 'align-items: flex-end;\n  width: 440px;\n  max-width: 100%;', '440px')
ncCss('assistant group stretches again', '.ft-artifact-card-group {\n  display: flex;\n  flex-direction: column;\n  align-items: flex-start;', '.ft-artifact-card-group {\n  display: flex;\n  flex-direction: column;\n  align-items: stretch;', 'align-items: flex-start')
ncCss('image crops again', 'object-fit: contain;', 'object-fit: cover;', 'object-fit: cover')
ncCss('footer loses divider', '  padding: 6px 8px;\n  border-top: var(--ft-border);\n  background: var(--ft-bg-surface);\n}\n.ft-artifact-card-name', '  padding: 6px 8px;\n  border-top: 0;\n  background: var(--ft-bg-surface);\n}\n.ft-artifact-card-name', 'below-stage bar')
ncCss('loading placeholder collapses', 'width: 100%;\n  height: 120px;', 'width: 0;\n  height: 0;', '120px height')

{
  const mutated = cardSrc.replaceAll('computeMediaCardSize', 'rawScale')
  assert(mutated !== cardSrc, 'NEGCTL setup: computeMediaCardSize removal was a no-op')
  const fails = cardProblems(mutated)
  assert(fails.some((f) => f.includes('computeMediaCardSize')), 'NEGCTL raw-scale must fail by name')
  console.log(`NEGCTL raw-scale -> ${fails.find((f) => f.includes('computeMediaCardSize'))}`)
}
{
  const mutated = cardSrc.replace('ft-artifact-card-media--loading', 'ft-artifact-card-media')
  assert(mutated !== cardSrc, 'NEGCTL setup: loading class removal was a no-op')
  const fails = cardProblems(mutated)
  assert(fails.some((f) => f.includes('loading placeholder')), 'NEGCTL loading removal must fail by name')
  console.log(`NEGCTL loading-class-dropped -> ${fails.find((f) => f.includes('loading placeholder'))}`)
}

console.log(`PASSED ${n} assertions`)
