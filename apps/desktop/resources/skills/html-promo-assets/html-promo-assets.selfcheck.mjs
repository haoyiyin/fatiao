#!/usr/bin/env node
/**
 * html-promo-assets static selfcheck (pure node, no browser, no network).
 *
 * Asserts the contract the skill tells the model to follow, and — the lesson from issue #92 —
 * that nothing the skill ships is unreferenced: every file under the skill is named by SKILL.md.
 *
 *   node apps/desktop/resources/skills/html-promo-assets/html-promo-assets.selfcheck.mjs
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const slug = 'html-promo-assets'
let failed = 0
let passed = 0
const check = (ok, label) => { if (ok) { passed++; console.log(`  ok  ${label}`) } else { failed++; console.log(`FAIL  ${label}`) } }
const read = (p) => readFileSync(join(here, p), 'utf8')
// comments are not code: the templates name the forbidden constructs in their own guidance
const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')

// ── frontmatter (pi drops a skill silently when this is broken) ───────────────
const md = read('SKILL.md')
const fm = md.match(/^---\n([\s\S]*?)\n---/)
check(!!fm, 'SKILL.md starts with a --- frontmatter block')
const front = fm ? fm[1] : ''
const nameLine = front.match(/^name:\s*(.+)$/m)
check(!!nameLine && nameLine[1].trim() === slug, `frontmatter name equals the directory (${slug})`)
const descLine = front.match(/^description:\s*(.+)$/m)
check(!!descLine && descLine[1].trim().length > 40, 'description is a non-empty single line')
const desc = descLine ? descLine[1] : ''
check(desc.length <= 1024, `description under the 1024-char prompt budget (${desc.length})`)
check(!/^description:\s*[^"'][^:]*: /.test(descLine ?? ''), 'description has no bare ": " that would start a nested key')
check(/promo|宣发|海报/.test(desc) && /Not for/.test(desc), 'description states triggers and a boundary (Not for …)')

// ── templates: fixed canvas, offline, static ─────────────────────────────────
const poster = stripComments(read('templates/poster.html'))
check(/width:\s*1920px/.test(poster) && /height:\s*1080px/.test(poster), 'poster template canvas is a fixed 1920×1080 pixel box')
check(!/(https?:)?\/\/[^"'\s)]+\.(png|jpe?g|svg|webp|woff2?)/.test(poster), 'poster template references no external asset URL')
check(!/<link\b/i.test(poster) && !/@import/.test(poster), 'poster template has no <link> / @import (renders offline)')
check(!/@keyframes|animation:/.test(poster), 'poster template carries no animation')

const video = stripComments(read('templates/video.html'))
check(/window\.seek\s*=/.test(video), 'video template exposes window.seek(t)')
check(/width:\s*1920px/.test(video) && /height:\s*1080px/.test(video), 'video template canvas is a fixed 1920×1080 pixel box')
check(!/@keyframes|animation:|transition:/.test(video), 'video template has no CSS animation (a stepper cannot seek it)')

// ── the renderer: zero deps, correct viewport, both capture modes ────────────
const script = read('scripts/render.mjs')
const imports = [...script.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
check(imports.every((s) => s.startsWith('node:')), `render.mjs imports only node: builtins (${imports.length} imports)`)
check(!/require\(|playwright|puppeteer|chrome-remote-interface/.test(script), 'render.mjs pulls in no third-party package')
check(script.includes('Emulation.setDeviceMetricsOverride'), 'render.mjs sets the viewport via Emulation.setDeviceMetricsOverride (--window-size clips)')
check(script.includes('Page.captureScreenshot') && script.includes('Runtime.evaluate'), 'render.mjs captures and seeks over CDP')
check(/remote-allow-origins=\*/.test(script), 'render.mjs launches with --remote-allow-origins=* (else WebSocket 403)')
check(/no Chromium-family browser found/.test(script), 'render.mjs reports a missing browser instead of faking an image')

// ── nothing shipped is unreferenced (issue #92 P4) ──────────────────────────
const walk = (dir) => readdirSync(join(here, dir), { withFileTypes: true }).flatMap((e) => {
  const rel = join(dir, e.name)
  return e.isDirectory() ? walk(rel) : [rel]
})
const shipped = ['scripts', 'templates', 'references']
  .filter((d) => existsSync(join(here, d)))
  .flatMap(walk)
for (const f of shipped) check(md.includes(f.split('\\').join('/')), `SKILL.md names the shipped file ${relative(here, join(here, f))}`)
check(shipped.length === 4, `the skill ships exactly the documented files (${shipped.length})`)
check(!existsSync(join(here, 'scripts', '__pycache__')), 'no __pycache__ committed under scripts/')

// ── the model-facing rules that keep the deliverable honest ─────────────────
check(/artifact\.import/.test(md), 'SKILL.md imports the PNG/MP4 with artifact.import')
check(/vision/.test(md) && /ffprobe/.test(md), 'SKILL.md requires looking at the output (vision + ffprobe) before shipping')
check(/say so and stop|report it/i.test(md), 'SKILL.md says to report a missing browser/ffmpeg instead of faking pixels')

console.log(`\n${passed}/${passed + failed} html-promo-assets selfcheck assertions passed`)
if (failed) process.exit(1)
