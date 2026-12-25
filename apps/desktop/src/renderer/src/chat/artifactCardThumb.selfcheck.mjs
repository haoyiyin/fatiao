// Selfcheck for the card face contract (Lane T2 successor: compact media + file bubble).
//
// Source guards on ArtifactChatCard.tsx + App.css, plus real functional checks through
// cardMediaSize.ts and the preserved docCardThumb.ts exports. Negative controls mutate
// the shipped strings in memory and must turn the guard red BY NAME.
//
// Run: node --import tsx apps/desktop/src/renderer/src/chat/artifactCardThumb.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeMediaCardSize, classifyChatCardMode } from './cardMediaSize.ts'

const here = dirname(fileURLToPath(import.meta.url))
const cardFile = join(here, 'ArtifactChatCard.tsx')
const cssFile = join(here, '..', 'App.css')
const src = readFileSync(cardFile, 'utf8')
const css = readFileSync(cssFile, 'utf8')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

const FORBIDDEN = [
  'FormatGlyph',
  'ft-artifact-card-body',
  'ft-artifact-card-arrow',
  'ft-artifact-card-title',
  'previewSnippet',
  '<iframe',
  'sandbox=""',
  'IntersectionObserver',
]

function checkSource(s) {
  const fails = []
  for (const token of FORBIDDEN) {
    if (s.includes(token)) fails.push(`still references ${token} (old thumbnail face should be gone)`)
  }
  if (/(?:maxWidth: 440|maxWidth:\s*440)/.test(s)) fails.push('card root still pins inline maxWidth: 440')
  if (s.includes('aspect-ratio') || s.includes('container-type')) {
    fails.push('card root still locks the old aspect-ratio/container query box')
  }
  if (!/className="ft-artifact-card ft-artifact-card--media"/.test(s)) {
    fails.push('missing media card root class (ft-artifact-card--media)')
  }
  if (!/className="ft-artifact-card ft-artifact-card--bubble"/.test(s)) {
    fails.push('missing compact file bubble root class (ft-artifact-card--bubble)')
  }
  const roles = s.match(/role="button"/g) || []
  if (roles.length < 2) fails.push('both card modes must keep role="button"')
  const tabs = s.match(/tabIndex=\{0\}/g) || []
  if (tabs.length < 2) fails.push('both card modes must keep tabIndex={0}')
  const keydowns = s.match(/onKeyDown=\{onCardKeyDown\}/g) || []
  if (keydowns.length < 2) fails.push('both card modes must keep Enter/Space keyboard open')
  const names = s.match(/className="ft-artifact-card-name"/g) || []
  if (names.length !== 2) fails.push(`expected exactly two ft-artifact-card-name spans (bubble + media footer), got ${names.length}`)
  const sizes = s.match(/className="ft-artifact-card-size"/g) || []
  if (sizes.length !== 2) fails.push(`expected ft-artifact-card-size in both modes, got ${sizes.length}`)
  const saves = s.match(/data-ft-artifact-save=\{artifact\.id\}/g) || []
  if (saves.length !== 2) fails.push(`expected data-ft-artifact-save in both modes, got ${saves.length}`)
  if (!s.includes('<FileOutlined')) fails.push('bubble missing default FileOutlined icon')
  if (!s.includes('ft-artifact-card-footer')) fails.push('media mode missing below-stage footer')
  const stage = s.indexOf('className={`ft-artifact-card-media')
  const footer = s.indexOf('className="ft-artifact-card-footer"')
  if (stage < 0 || footer < 0 || stage > footer) fails.push('media footer must come after the media stage')
  if (!s.includes('computeMediaCardSize')) fails.push('media mode must derive img/box size from computeMediaCardSize')
  if (!s.includes('resolveBubbleFileName')) fails.push('bubble mode must preserve the extension via resolveBubbleFileName')
  return fails
}

function checkCss(c) {
  const fails = []
  const card = c.match(/\.ft-artifact-card\s*\{[\s\S]*?\}/)?.[0] ?? ''
  if (!card) fails.push('no .ft-artifact-card rule in App.css')
  else {
    if (!/display:\s*flex/.test(card)) fails.push('.ft-artifact-card must be a flex card')
    if (!/width:\s*fit-content/.test(card)) fails.push('.ft-artifact-card must hug content (width: fit-content)')
    if (/container-type/.test(card)) fails.push('.ft-artifact-card must not keep container-type')
    if (/aspect-ratio/.test(card)) fails.push('.ft-artifact-card must not keep aspect-ratio 16/9')
  }
  const footer = c.match(/\.ft-artifact-card-footer\s*\{[\s\S]*?\}/)?.[0] ?? ''
  if (!footer) fails.push('no .ft-artifact-card-footer rule in App.css')
  else if (!/border-top:/.test(footer)) fails.push('.ft-artifact-card-footer must have a top divider (below media)')
  const bubble = c.match(/\.ft-artifact-card--bubble\s*\{[\s\S]*?\}/)?.[0] ?? ''
  if (!bubble) fails.push('no .ft-artifact-card--bubble rule in App.css')
  else if (!/flex-direction:\s*row/.test(bubble)) fails.push('.ft-artifact-card--bubble must be a single row')
  const media = c.match(/\.ft-artifact-card--media\s*\{[\s\S]*?\}/)?.[0] ?? ''
  if (!media) fails.push('no .ft-artifact-card--media rule in App.css')
  else if (!/max-width:\s*min\(280px,\s*100%\)/.test(media)) fails.push('.ft-artifact-card--media must cap at 280px')
  const name = c.match(/\.ft-artifact-card-name\s*\{[\s\S]*?\}/)?.[0] ?? ''
  if (!name) fails.push('no .ft-artifact-card-name rule in App.css')
  else if (!/text-overflow:\s*ellipsis/.test(name)) fails.push('.ft-artifact-card-name must ellipsis truncate')
  return fails
}

const origFails = checkSource(src)
assert(origFails.length === 0, `ArtifactChatCard.tsx guards: ${origFails.join('; ')}`)
const cssFails = checkCss(css)
assert(cssFails.length === 0, `App.css guards: ${cssFails.join('; ')}`)

// Real functional checks through the pure helpers.
{
  const wide = computeMediaCardSize(1920, 1080)
  assert(wide && wide.imgW === 280 && wide.imgH === 158 && wide.boxW === 280 && wide.boxH === 158, '1920x1080 scales to 280x158')
  const tiny = computeMediaCardSize(24, 24)
  assert(tiny && tiny.imgW === 24 && tiny.imgH === 24 && tiny.boxW === 120 && tiny.boxH === 48, 'tiny 24x24 stays 24x24 in a 120x48 footprint')
  assert(classifyChatCardMode({ format: 'document' }) === 'bubble', 'document cards take the compact bubble')
  assert(classifyChatCardMode({ format: 'html' }) === 'bubble', 'html cards take the compact bubble')
  assert(classifyChatCardMode({ format: 'file', sourcePath: 'slides/x/index.tsx', hasThumbDataUrl: true }) === 'media', 'slides thumb upgrades to media')
  assert(classifyChatCardMode({ format: 'image' }) === 'media', 'image artifacts stay on the media preview')
}

// Preserved docCardThumb exports (text/code helper gate lives in textCardThumb.selfcheck).
{
  const mod = await import('./docCardThumb.ts')
  assert(typeof mod.textCardThumbHtml === 'function', 'docCardThumb.ts lost textCardThumbHtml export')
  assert(typeof mod.docCardThumbHtml === 'function', 'docCardThumb.ts lost docCardThumbHtml export')
  assert(typeof mod.buildDocCardThumbSrcDoc === 'function', 'docCardThumb.ts lost buildDocCardThumbSrcDoc export')
  assert(typeof mod.deckCardThumbHtml === 'function', 'docCardThumb.ts lost deckCardThumbHtml export')
  assert(mod.docCardThumbHtml({ format: 'document', markdown: '# Hi' }).includes('<h1>'), 'docCardThumb still renders markdown')
}

// Negative controls: mutate in memory, guard must go red by name.
{
  const withGlyph = src.replace('className="ft-artifact-card-icon"', 'className="ft-artifact-card-icon" data-x={<FormatGlyph />}')
  assert(withGlyph !== src, 'NEGCTL setup: FormatGlyph mutation was a no-op')
  const fails = checkSource(withGlyph)
  assert(fails.some((f) => f.includes('FormatGlyph')), `NEGCTL FormatGlyph must red by name (got ${fails.join('; ')})`)
  console.log(`NEGCTL FormatGlyph -> ${fails.find((f) => f.includes('FormatGlyph'))}`)
}
{
  const withIframe = src.replace('className="ft-artifact-card ft-artifact-card--bubble"', 'className="ft-artifact-card ft-artifact-card--bubble"><iframe sandbox="" />')
  assert(withIframe !== src, 'NEGCTL setup: iframe mutation was a no-op')
  const fails = checkSource(withIframe)
  assert(fails.some((f) => f.includes('iframe')), `NEGCTL iframe must red by name (got ${fails.join('; ')})`)
  console.log(`NEGCTL iframe -> ${fails.find((f) => f.includes('iframe'))}`)
}
{
  const noRole = src.replaceAll('role="button"', '')
  assert(noRole !== src, 'NEGCTL setup: role removal was a no-op')
  const fails = checkSource(noRole)
  assert(fails.some((f) => f.includes('role="button"')), `NEGCTL role removal must red by name (got ${fails.join('; ')})`)
  console.log(`NEGCTL role-dropped -> ${fails.find((f) => f.includes('role="button"'))}`)
}
{
  const noSave = src.replaceAll('data-ft-artifact-save={artifact.id}', '')
  assert(noSave !== src, 'NEGCTL setup: save-button removal was a no-op')
  const fails = checkSource(noSave)
  assert(fails.some((f) => f.includes('data-ft-artifact-save')), `NEGCTL save removal must red by name (got ${fails.join('; ')})`)
  console.log(`NEGCTL save-dropped -> ${fails.find((f) => f.includes('data-ft-artifact-save'))}`)
}
{
  const lockedCss = css.replace('width: fit-content;\n  max-width: 100%;\n  box-sizing: border-box;', 'width: fit-content;\n  max-width: 100%;\n  aspect-ratio: 16 / 9;\n  box-sizing: border-box;')
  assert(lockedCss !== css, 'NEGCTL setup: aspect-ratio CSS mutation was a no-op')
  const fails = checkCss(lockedCss)
  assert(fails.some((f) => f.includes('aspect-ratio')), `NEGCTL aspect-ratio -> ${fails.find((f) => f.includes('aspect-ratio'))}`)
  console.log(`NEGCTL aspect-ratio -> ${fails.find((f) => f.includes('aspect-ratio'))}`)
}

console.log(`PASSED ${n} assertions`)
