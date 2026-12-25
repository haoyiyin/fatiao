/**
 * Chat file card contract (scaled media preview + compact file bubble).
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/chat/ArtifactChatCard.selfcheck.mjs
 *
 * Guards the two-card-mode contract on the real ArtifactChatCard.tsx:
 *   - media cards use computeMediaCardSize (no upscaling) and a footer below the stage
 *   - non-media/failed-media cards render the compact file bubble preserving extensions
 *   - slides-project entries keep isSlidesEntryPath + subscribeArtifactChanged/thumbDataUrl
 *   - save action + filename + size spans stay present and stop propagation
 * Each regression family has an in-memory negative control that turns the guard red by name.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cardFile = join(here, 'ArtifactChatCard.tsx')
const cssFile = join(here, '..', 'App.css')
const cardSrc = readFileSync(cardFile, 'utf8')
const css = readFileSync(cssFile, 'utf8')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

/** Same shape as the renderer helper (also exercised directly via source regex). */
function isSlidesEntryPath(p) {
  if (!p) return false
  const nrm = String(p).replace(/\\/g, '/')
  return /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(nrm)
}

assert(isSlidesEntryPath('coffee-shop/slides/coffee/index.tsx') === true, 'posix slides entry is a slides path')
assert(isSlidesEntryPath('coffee-shop\\slides\\coffee\\index.tsx') === true, 'win32 slides entry is a slides path')
assert(isSlidesEntryPath('slides/coffee/index.tsx') === true, 'cwd-rooted slides entry is a slides path')
assert(isSlidesEntryPath('notes.txt') === false, 'plain text is not a slides path')
assert(isSlidesEntryPath('Component.tsx') === false, 'bare tsx is not a slides path')
assert(isSlidesEntryPath(undefined) === false, 'missing path is not a slides path')

function checkCard(s) {
  const fails = []

  if (!/export function isSlidesEntryPath/.test(s)) fails.push('missing export function isSlidesEntryPath')
  if (!s.includes('slides\\/[^/]+\\/index\\.tsx')) fails.push('isSlidesEntryPath lost slides/<id>/index.tsx shape')

  // Subscription to artifact:changed (slides thumb upgrade path).
  if (!/import \{ subscribeArtifactChanged \}/.test(s)) {
    fails.push('card does not subscribe via subscribeArtifactChanged (artifact:changed refresh)')
  }
  if (!s.includes('onArtifactChanged')) {
    fails.push('card lost the onArtifactChanged contract reference')
  }
  if (!s.includes('artifact:changed')) {
    fails.push('card lost artifact:changed re-read documentation/handler')
  }
  if (!s.includes("raw['thumbDataUrl']")) {
    fails.push('artifact:changed handler does not look for thumbDataUrl')
  }
  if (!s.includes('setThumbImgSrc(next)')) {
    fails.push('artifact:changed handler never upgrades thumbImgSrc from thumbDataUrl')
  }
  if (!/setFallbackKnown\(false\)/.test(s)) {
    fails.push('slides thumb upgrade does not clear the failed-media fallback')
  }

  // Mode routing uses the pure helper and never locks to the old 16:9/440 box.
  if (!s.includes('classifyChatCardMode(')) fails.push('card does not classify media vs bubble via classifyChatCardMode')
  if (!s.includes('computeMediaCardSize(')) fails.push('card does not scale media with computeMediaCardSize')
  if (!s.includes('formatArtifactBytes(')) fails.push('card does not format file bytes via formatArtifactBytes')
  if (!s.includes('resolveBubbleFileName(')) fails.push('card does not resolve bubble filenames via resolveBubbleFileName')
  if (/maxWidth:\s*440/.test(s)) fails.push('card still pins inline maxWidth: 440 (old rigid box)')
  if (s.includes('aspect-ratio') || s.includes('ft-artifact-card-thumb')) {
    fails.push('card still references the old 16:9 thumbnail face')
  }
  if (s.includes('intersectionObserver') || s.includes('IntersectionObserver')) {
    fails.push('card still mounts an intersection-gated iframe thumbnail')
  }
  if (/\biframe\b/.test(s)) fails.push('card still renders an iframe thumbnail instead of bubble/media')

  // Bubble contract.
  if (!s.includes('ft-artifact-card ft-artifact-card--bubble')) {
    fails.push('missing compact file bubble class ft-artifact-card--bubble')
  }
  if (!s.includes('<FileOutlined')) fails.push('bubble does not render the default FileOutlined icon')
  if (!/className="ft-artifact-card-name"[^>]*>\s*\{bubbleName\}/.test(s)) {
    fails.push('bubble filename does not render the extension-preserving bubbleName')
  }
  if (!/className="ft-artifact-card-size">\{sizeLabel\}/.test(s)) {
    fails.push('bubble/file metadata bar is missing the ft-artifact-card-size span')
  }

  // Media contract: footer is AFTER the media stage (not overlaying pixels).
  if (!s.includes('ft-artifact-card ft-artifact-card--media')) {
    fails.push('missing media card class ft-artifact-card--media')
  }
  if (!s.includes('ft-artifact-card-media')) fails.push('missing media stage container')
  if (!s.includes('ft-artifact-card-footer')) fails.push('missing compact bottom metadata bar ft-artifact-card-footer')
  const stageIdx = s.indexOf('className={`ft-artifact-card-media')
  const footerIdx = s.indexOf('className="ft-artifact-card-footer"')
  if (stageIdx < 0 || footerIdx < 0 || stageIdx > footerIdx) {
    fails.push('media footer is not rendered below the media stage')
  }
  if (!/className="ft-artifact-card-name" title=\{displayTitle\}/.test(s)) {
    fails.push('media footer missing filename ft-artifact-card-name displayTitle')
  }
  if (!s.includes('onPageSize={onPdfPageSize}')) fails.push('media PdfThumb does not report page size')
  if (!s.includes('onError={onMediaError}')) fails.push('media img/PdfThumb does not degrade on error')
  if (!s.includes('onImageLoad') || !s.includes('naturalWidth')) {
    fails.push('media image does not measure natural dimensions for no-upscale sizing')
  }
  if (!/style=\{imgStyle\}/.test(s)) fails.push('media image does not render at its computed imgW x imgH')
  if (!/const cardStyle:\s*CSSProperties\s*=\s*\{\s*width:\s*mediaSize\s*\?\s*`\$\{mediaSize\.boxW\}px`\s*:\s*'180px'\s*\}/.test(s)) {
    fails.push('media card root does not bind width from mediaSize.boxW (180px loading)')
  }
  if (!/className="ft-artifact-card ft-artifact-card--media"[\s\S]{0,200}style=\{cardStyle\}/.test(s)) {
    fails.push('media card root is missing style={cardStyle} width lock')
  }
  if (!/width:\s*'100%',\s*height:\s*`\$\{mediaSize\.boxH\}px`/.test(s)) {
    fails.push('media stage does not fill the card root width with boxH height')
  }
  if (/position:\s*'absolute',\s*width:\s*1,\s*height:\s*1/.test(s)) {
    fails.push('pre-load image style still clamps width/height to 1px')
  }
  if (!s.includes('ft-artifact-card-media--loading')) {
    fails.push('media loading placeholder state is missing (collapses before load)')
  }

  // Save action / keyboard click contract.
  if (!/data-ft-artifact-save=\{artifact\.id\}/.test(s)) {
    fails.push('missing quick save button (data-ft-artifact-save)')
  }
  if (!s.includes('e.stopPropagation()')) fails.push('save click does not stop propagation (would open detail panel)')
  if (!s.includes('artifactSaveFile') || !s.includes('artifactExport')) {
    fails.push('quick save is not wired to artifactSaveFile/artifactExport')
  }
  if (!/artifact\.format === 'pdf'/.test(s) || !/artifact\.format === 'office'/.test(s)) {
    fails.push('downloadable format gate should cover image/file/office/pdf')
  }
  if (!s.includes("t(locale, 'artifact.action.saveAs')")) {
    fails.push('quick save does not reuse artifact.action.saveAs')
  }
  if (!s.includes('useSettings') || !/return settings\?\.locale \|\| 'zh'/.test(s)) {
    fails.push('card locale does not read settings with zh fallback')
  }
  if (!s.includes('onCardKeyDown') || !s.includes("e.key === 'Enter' || e.key === ' '")) {
    fails.push('bubble/card lost Enter/Space keyboard open access')
  }
  return fails
}

const cardFails = checkCard(cardSrc)
assert(cardFails.length === 0, `ArtifactChatCard.tsx guards: ${cardFails.join('; ')}`)

// ---- negative controls: each mutation must turn the guard red by name ----
function mutateCard(label, from, to, expectedToken) {
  const mutated = cardSrc.replaceAll(from, to)
  assert(mutated !== cardSrc, `NEGCTL setup (${label}): mutation was a no-op`)
  const fails = checkCard(mutated)
  assert(
    fails.some((f) => f.includes(expectedToken)),
    `NEGCTL ${label}: expected failure containing "${expectedToken}", got ${fails.join('; ')}`,
  )
  console.log(`NEGCTL ${label} -> ${fails.find((f) => f.includes(expectedToken))}`)
}

mutateCard('dropped artifact:changed subscription', "import { subscribeArtifactChanged } from '../state/artifactEvents'", "import { /* dropped */ } from '../state/artifactEvents'", 'subscribeArtifactChanged')
mutateCard('dropped thumbDataUrl upgrade', 'setThumbImgSrc(next)', 'void next', 'thumbImgSrc')
mutateCard('dropped bubble class', 'ft-artifact-card ft-artifact-card--bubble', 'ft-artifact-card', 'ft-artifact-card--bubble')
mutateCard('dropped FileOutlined icon', '<FileOutlined className="ft-artifact-card-icon" aria-hidden="true" />', '', 'FileOutlined')
mutateCard('dropped data-ft-artifact-save', 'data-ft-artifact-save={artifact.id}', 'data-save={artifact.id}', 'data-ft-artifact-save')
mutateCard('dropped save stopPropagation', 'e.stopPropagation()', 'void 0', 'stop propagation')
mutateCard('extension-stripping bubble name', 'resolveBubbleFileName(artifact.title, sourcePath ?? undefined, fileName)', 'displayArtifactTitle(artifact.title, sourcePath ?? undefined)', 'resolveBubbleFileName')
mutateCard('old 440 lock back', '<div\n      ref={rootRef}\n      className="ft-artifact-card ft-artifact-card--media"', '<div\n      ref={rootRef}\n      style={{ maxWidth: 440 }}\n      className="ft-artifact-card ft-artifact-card--media"', 'maxWidth: 440')
mutateCard('dropped footer', 'ft-artifact-card-footer', 'ft-artifact-card-band', 'ft-artifact-card-footer')
mutateCard('dropped media loading placeholder', 'ft-artifact-card-media--loading', 'ft-artifact-card-media', 'loading placeholder')
mutateCard('dropped card width lock', 'style={cardStyle}', '', 'style={cardStyle}')

// CSS contract halves that belong with this card gate.
assert(/\.ft-artifact-card-group\s*\{[^}]*align-items:\s*flex-start/.test(css), 'App.css must align assistant artifact groups to flex-start')
assert(/\.ft-artifact-card\s*\{[^}]*container-type:\s*inline-size/.test(css) === false, 'App.css must NOT use container-type on .ft-artifact-card')
assert(/\.ft-artifact-card\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/.test(css) === false, 'App.css must NOT lock .ft-artifact-card to 16:9')
assert(/\.ft-bubble-wrap-user\s+\.ft-attachment-card-group\s*\{[^}]*align-items:\s*flex-end/.test(css), 'user attachment group must align flex-end')
assert(/\.ft-bubble-wrap-user\s+\.ft-attachment-card-group\s*\{[^}]*width:\s*auto/.test(css), 'user attachment group must be width:auto')
assert(/\.ft-bubble-wrap-user\s+\.ft-attachment-card-group\s*\{[^}]*width:\s*440px/.test(css) === false, 'user attachment group must not be locked to 440px')
assert(/\.ft-artifact-card--bubble\s*\{[^}]*max-width:\s*min\(320px,\s*100%\)/.test(css), 'bubble must be max-width min(320px, 100%)')
assert(/\.ft-artifact-card--bubble\s*\{[^}]*min-height:\s*40px/.test(css), 'bubble must set min-height 40px so save-button and plain bubbles share one height')
assert(/\.ft-artifact-card--bubble\s*\{[^}]*box-sizing:\s*border-box/.test(css), 'bubble must use border-box so padding stays inside the 40px min-height')
assert(/\.ft-artifact-card-media--loading\s*\{[^}]*width:\s*100%[^}]*height:\s*120px/.test(css), 'loading media placeholder must fill the 180px root at height 120px')
assert(/\.ft-artifact-card-footer\s*\{[^}]*border-top:/.test(css), 'media footer must sit below the stage with a divider')

console.log(`PASSED ${n} assertions`)
