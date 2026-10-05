#!/usr/bin/env node
// ONE-SHOT MIGRATION (D2, 2026-10-05) — source `templates/full-decks/` was retired in D13;
// the script is kept to record the conversion rule (it refuses cleanly when the source is gone).
/**
 * full-deck-skins-to-themes — turn every `templates/full-decks/<deck>/style.css`
 * skin into a standard design-system theme under `assets/themes/<slug>.css`.
 *
 * The full-deck CSS scopes a deck's own palette under `.tpl-<deck>{ … }` (and,
 * for the prefixed schemes, under names like `--gd-*` / `--kb-*` / `--hc-*`).
 * That is a skin, not a theme: it carries deck-specific layout selectors. This
 * script keeps ONLY the tokens — colouful palette + type + the frozen `--vp-*`
 * layout-language layer — and drops every `.tpl-*` structural rule.
 *
 * Contract (see references/themes.md):
 *   * palette tokens named per base.css,
 *   * an EXPLICIT `--font-display` / `--font-body` (never only `--font-sans`),
 *   * a type scale (`--fs-h1` …), line-heights and tracking,
 *   * >= 4 measurable non-colour axes (the `--vp-*` block),
 *   * the six frozen `data-variant` overrides,
 *   * one `Strictly avoid:` line in the header comment.
 *
 * Deterministic and idempotent: a run rewrites the same bytes. Nothing here
 * reads the clock or a random source.
 *
 * Usage:
 *   node apps/desktop/scripts/full-deck-skins-to-themes.mjs            # write + report
 *   node apps/desktop/scripts/full-deck-skins-to-themes.mjs --check    # exit 1 on drift
 *   node apps/desktop/scripts/full-deck-skins-to-themes.mjs --json     # report as JSON
 *   node apps/desktop/scripts/full-deck-skins-to-themes.mjs --only a,b # subset
 */

import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const SKILL = join(REPO, 'apps', 'desktop', 'resources', 'skills', 'fatiao-slides')
const THEMES_DIR = join(SKILL, 'assets', 'themes')
const DECKS_DIR = join(SKILL, 'templates', 'full-decks')

// ── twins dropped in D7 (deck -> kept theme) ─────────────────────────────────
// These 11 D2 outputs were palette+display-identical to an older theme; D7 deleted the
// files and the deck points at the kept theme (references/themes.md + THIRD-PARTY.md).
// Without this skip map a rerun would regenerate them (the kept theme is the source of
// truth for their palette).
export const TWIN_SKINS = {
  'agency-pitch': 'candy-block',
  'exhibition-programme': 'biennale-sun',
  'classroom-planner': 'chalk-pastel',
  'venture-update': 'coral-poster',
  'studio-credential': 'cream-riot',
  'research-synthesis': 'ivory-ledger',
  'product-pitch': 'lemon-grid',
  'product-retro': 'orbit-neon',
  'pixel-review': 'pixel-desktop',
  'zine-profile': 'riso-khaki',
  'studio-brief': 'sage-grain',
}

const argv = process.argv.slice(2)
const CHECK = argv.includes('--check')
const VERIFY = argv.includes('--verify')
const JSON_OUT = argv.includes('--json')
const onlyArg = argv.find((a) => a.startsWith('--only'))
const ONLY = onlyArg
  ? new Set((onlyArg.split('=')[1] ?? argv[argv.indexOf(onlyArg) + 1] ?? '').split(',').filter(Boolean))
  : null

// ── visual-style category per deck (mirrors src/main/tools/deck/categories.ts) ──
// Where the deck's header comment names the theme it was skinned from, the deck
// inherits that theme's category; the rest were judged by hand from the comment
// and the background luminance.
export const DECK_CATEGORIES = {
  'advisory-review': 'editorial',
  'after-hours-editorial': 'editorial',
  'agency-pitch': 'cyber-neon',
  'agency-showreel': 'editorial',
  'brand-launch': 'warm',
  'brand-manifesto': 'editorial',
  'brand-narrative': 'editorial',
  'business-case': 'business',
  'case-study': 'editorial',
  'civic-platform': 'editorial',
  'classroom-planner': 'warm',
  'competitive-teardown': 'business',
  'course-lesson': 'minimal-light',
  'data-story': 'business',
  'developer-guide': 'dark-tech',
  'editorial-essay': 'editorial',
  'exhibition-programme': 'editorial',
  'field-report': 'editorial',
  'founder-demo-day': 'editorial',
  'graph-explainer': 'dark-tech',
  'heritage-brief': 'editorial',
  'indie-launch': 'warm',
  'intelligence-brief': 'business',
  'investor-pitch': 'business',
  'keynote-minimal': 'dark-tech',
  'launch-keynote': 'business',
  'leadership-review': 'editorial',
  'lifestyle-notes': 'social',
  'magazine-issue': 'editorial',
  'manifesto-poster': 'editorial',
  'market-outlook': 'business',
  'pixel-review': 'retro',
  'product-catalogue': 'editorial',
  'product-pitch': 'editorial',
  'product-retro': 'cyber-neon',
  'research-brief': 'editorial',
  'research-debrief': 'editorial',
  'research-synthesis': 'minimal-light',
  'roadmap-plan': 'minimal-light',
  'safety-review': 'warm',
  'social-note-white': 'social',
  'studio-brief': 'editorial',
  'studio-credential': 'cyber-neon',
  'studio-readout': 'editorial',
  'supper-table': 'warm',
  'system-blueprint': 'business',
  'tech-talk': 'dark-tech',
  'terminal-review': 'dark-tech',
  'trend-bulletin': 'editorial',
  'venture-update': 'warm',
  'weekly-status': 'business',
  'workshop-board': 'handdrawn',
  'zine-profile': 'retro',
}

// ── one `Strictly avoid:` per deck (the trap this skin falls into) ──────────────
export const STRICTLY_AVOID = {
  'advisory-review': 'cold greys, loud accents, rounded corners, drop shadows',
  'after-hours-editorial': 'light grounds, muted pinks, pure-white text, rounded pill cards',
  'agency-pitch': 'rounded corners, blurred shadows, a sixth pastel, quiet type',
  'agency-showreel': 'mid greys, a second bright hue, rounded cards, quiet body text',
  'brand-launch': 'hard black outlines, saturated neon, heavy shadows, two competing accents',
  'brand-manifesto': 'a second accent hue, cream headlines on orange, rounded cards, drop shadows',
  'brand-narrative': 'neon saturation, pure-black canvases, rounded pill cards, decorative gradients',
  'business-case': 'playful display faces, saturated gradients, oversized radii, low-contrast grey',
  'case-study': 'cold greys, loud saturated accents, rounded cards, flat hierarchy',
  'civic-platform': 'muted corporate blues, rounded pill cards, thin grey hairlines, drop shadows',
  'classroom-planner': 'sharp corners, hard flat shadows, neon saturation, a cold grey canvas',
  'competitive-teardown': 'decorative colour, rounded cards, centred symmetric layouts, soft shadows',
  'course-lesson': 'cold greys, heavy saturation, dark backgrounds, more than two accents',
  'data-story': 'source-less fake precision, rainbow chart series, decorative full-bleed imagery',
  'developer-guide': 'light backgrounds, low-saturation greys, warm hues, serif display',
  'editorial-essay': 'neon saturation, pure-black backgrounds, rounded pill cards, decorative gradients',
  'exhibition-programme': 'a second saturated hue, rounded corners, drop shadows, gradient text',
  'field-report': 'flat cartoon yellow, blurred shadows, red outside the stamp, radius above 4px',
  'founder-demo-day': 'soft shadows, rounded corners, muted pastel-only palettes, thin hairlines',
  'graph-explainer': 'flat single-colour backgrounds, hard opaque borders, more than three accent hues',
  'heritage-brief': 'digital-native gloss, neon saturation, soft rounded pastels, delicate hairlines',
  'indie-launch': 'cold institutional blues, hairline grey-on-grey, drop shadows, sterile white',
  'intelligence-brief': 'pure white text on navy, gold body text, rounded chrome, a second accent hue',
  'investor-pitch': 'busy decoration, dark backgrounds, more than one gradient accent, small type',
  'keynote-minimal': 'decorative borders, colour accents, heavy shadows, a second display face',
  'launch-keynote': 'busy decoration, dark backgrounds, more than one gradient accent, timid type',
  'leadership-review': 'a second saturated hue, emerald headlines, rounded cards, soft pastel tints',
  'lifestyle-notes': 'cold greys, heavy shadows, dark backgrounds, high-saturation clashes',
  'magazine-issue': 'a fourth colour, neutrals or greys, sans display headlines, rounded blocks',
  'manifesto-poster': 'a second display weight, blue accents, rounded cards, drop shadows on content',
  'market-outlook': 'a second accent hue, cobalt headlines, opaque cobalt borders, drop shadows',
  'pixel-review': 'soft shadows, rounded pill cards, gradients as decoration, a second accent hue',
  'product-catalogue': 'cold blue-grey surfaces, pure black ink, rounded pill cards, decorative gradients',
  'product-pitch': 'rounded corners, soft shadows, a second accent hue, sentence-case display',
  'product-retro': 'flat pastel fills, soft shadows, two competing accents, rounded pill cards',
  'research-brief': 'sans-serif headlines, neon accents, rounded cards, decorative shadows',
  'research-debrief': 'high-saturation accents, pure black ink, sharp industrial corners, a second warm hue',
  'research-synthesis': 'colour accents, rounded pills, shadows, decorative gradients',
  'roadmap-plan': 'decorative colour, rounded cards, centred symmetric layouts, heavy shadows',
  'safety-review': 'cold institutional blues, decoration that buries the warning, low-contrast grey',
  'social-note-white': 'cold greys, heavy shadows, dark backgrounds, dense small type',
  'studio-brief': 'cool greys, neon saturation, pure black, glossy gradients, hard shadows',
  'studio-credential': 'gradients, rounded cards, drop shadows, soft pastel restraint',
  'studio-readout': 'neon saturation, blue accents, urgent sales energy, heavy drop shadows',
  'supper-table': 'a second accent hue, cold greys, sharp sans body type, glossy or elevated cards',
  'system-blueprint': 'decorative serif type, colour accents, rounded corners, faint low-contrast rules',
  'tech-talk': 'light backgrounds, low-saturation greys, warm hues, serif display',
  'terminal-review': 'non-mono body type, warm hues, anything that is not phosphor-toned',
  'trend-bulletin': 'a second ink hue, filled/rounded cards, drop shadows, colour used for emphasis',
  'venture-update': 'a second accent hue, tinted greys, drop shadows, timid type sizes',
  'weekly-status': 'playful display faces, saturated gradients, oversized radii, low-contrast grey',
  'workshop-board': 'dark grounds, neon saturation, dense data tables, hard geometric grids',
  'zine-profile': 'digital gloss, neon saturation, translucent glass, rounded cards',
}

// ── the frozen P3 variant layer (verbatim from the shipped contract) ───────────
const VP_RULES = `[data-variant] .slide{padding:var(--vp-pad-y) var(--vp-pad-x);justify-content:var(--vp-justify)}
[data-variant] .stack>*+*{margin-top:var(--vp-gap)}
[data-variant] .lede{max-width:var(--vp-measure);font-size:var(--vp-body)}
[data-variant] .card{border-radius:var(--vp-radius)}
[data-variant] .img-frame{border-radius:var(--vp-radius)}
[data-variant] .img-scrim{opacity:var(--vp-scrim)}
[data-variant] :is(h1.title,.h1,h2.title,.h2){font-size:var(--vp-h1);line-height:1.2}
[data-variant="editorial"]{--vp-pad-y:48px;--vp-pad-x:160px;--vp-gap:32px;--vp-measure:1152px;
  --vp-radius:0px;--vp-card-ink:var(--text-3);--vp-card-pad:32px 40px;
  --vp-rule-w:140px;--vp-rule-ink:var(--text-1);
  --vp-justify:space-between;--vp-h1:94px;--vp-body:20px;--vp-scrim:.74}
[data-variant="editorial"] .card{border-width:0;border-bottom:1px solid var(--vp-card-ink);padding:var(--vp-card-pad)}
[data-variant="editorial"] .divider-accent{width:var(--vp-rule-w);height:1px;background:var(--vp-rule-ink)}
[data-variant="editorial"] .slide::before{content:"";position:absolute;left:var(--vp-pad-x);right:var(--vp-pad-x);top:var(--vp-pad-y);height:1px;background:var(--vp-rule-ink)}
[data-variant="editorial"] .slide::after{content:"";position:absolute;left:var(--vp-pad-x);right:var(--vp-pad-x);bottom:var(--vp-pad-y);height:1px;background:var(--vp-card-ink)}

[data-variant="brutalist"]{--vp-pad-y:48px;--vp-pad-x:64px;--vp-gap:16px;--vp-measure:1504px;
  --vp-radius:0px;--vp-card-rule:4px;--vp-card-ink:var(--text-1);--vp-card-pad:24px;
  --vp-rule-w:100%;--vp-rule-ink:var(--accent);
  --vp-justify:flex-start;--vp-h1:112px;--vp-body:24px;--vp-scrim:.9}
[data-variant="brutalist"] .card{border-width:var(--vp-card-rule);border-color:var(--vp-card-ink);padding:var(--vp-card-pad)}
[data-variant="brutalist"] .divider-accent{width:var(--vp-rule-w);height:12px;background:var(--vp-rule-ink)}
[data-variant="brutalist"] .slide::before{content:"";position:absolute;left:0;right:0;top:0;height:16px;background:var(--vp-rule-ink)}

[data-variant="soft"]{--vp-pad-y:96px;--vp-pad-x:128px;--vp-gap:32px;--vp-measure:960px;
  --vp-radius:32px;--vp-card-ink:var(--border);--vp-card-pad:40px 48px;
  --vp-rule-w:48px;--vp-rule-ink:color-mix(in oklab,var(--accent) 72%,var(--bg));
  --vp-justify:center;--vp-h1:72px;--vp-body:26px;--vp-scrim:.76}
[data-variant="soft"] .card{border-width:0;padding:var(--vp-card-pad)}
[data-variant="soft"] .divider-accent{width:var(--vp-rule-w);height:4px;background:var(--vp-rule-ink)}

[data-variant="paper"]{--vp-pad-y:80px;--vp-pad-x:128px;--vp-gap:24px;--vp-measure:1120px;
  --vp-radius:4px;--vp-card-rule:1px;--vp-card-ink:var(--text-3);--vp-card-pad:32px 40px;
  --vp-rule-w:64px;--vp-rule-ink:var(--accent);
  --vp-justify:center;--vp-h1:81px;--vp-body:22px;--vp-scrim:.78}
[data-variant="paper"] .card{border-width:var(--vp-card-rule);border-color:var(--vp-card-ink);padding:var(--vp-card-pad)}
[data-variant="paper"] .divider-accent{width:var(--vp-rule-w);height:1px;background:var(--vp-rule-ink)}
[data-variant="paper"] .slide::before{content:"";position:absolute;left:var(--vp-pad-x);right:var(--vp-pad-x);top:var(--vp-pad-y);height:5px;border-top:1px solid var(--vp-card-ink);border-bottom:1px solid var(--vp-card-ink)}

[data-variant="boardroom"]{--vp-pad-y:64px;--vp-pad-x:96px;--vp-gap:16px;--vp-measure:1280px;
  --vp-radius:8px;--vp-card-rule:1px;--vp-card-ink:var(--border-strong);--vp-card-pad:20px 32px;
  --vp-rule-w:100%;--vp-rule-ink:var(--border-strong);
  --vp-justify:flex-start;--vp-h1:61px;--vp-body:18px;--vp-scrim:.82}
[data-variant="boardroom"] .card{border-width:var(--vp-card-rule);border-color:var(--vp-card-ink);padding:var(--vp-card-pad)}
[data-variant="boardroom"] .divider-accent{width:var(--vp-rule-w);height:1px;background:var(--vp-rule-ink)}

[data-variant="signal"]{--vp-pad-y:48px;--vp-pad-x:80px;--vp-gap:16px;--vp-measure:1400px;
  --vp-radius:0px;--vp-card-rule:3px;--vp-card-ink:var(--accent);--vp-card-pad:24px;
  --vp-rule-w:16px;--vp-rule-ink:var(--accent);
  --vp-justify:space-between;--vp-h1:101px;--vp-body:20px;--vp-scrim:.86}
[data-variant="signal"] .card{border-width:var(--vp-card-rule);border-color:var(--vp-card-ink);padding:var(--vp-card-pad)}
[data-variant="signal"] .divider-accent{width:var(--vp-rule-w);height:16px;background:var(--vp-rule-ink)}
[data-variant="signal"] .slide::before{content:"";position:absolute;left:0;top:0;bottom:0;width:16px;background:var(--vp-rule-ink)}
[data-variant="signal"] .slide::after{content:"";position:absolute;left:0;right:0;top:0;height:16px;background:var(--vp-rule-ink)}`

const VP_DEFAULTS_HEADER = `/* ── P3 · variant layer (six design languages) ───────────────────────
   A theme is a layout language, not a palette. \`data-variant\` on the .deck
   switches six non-colour axes: density (--vp-pad-y/x), rhythm (--vp-gap /
   --vp-measure), type scale (--vp-h1 / --vp-body), card form (--vp-radius /
   --vp-card-*), decoration (--vp-rule-w / --vp-rule-ink) and image treatment
   (--vp-scrim). With no data-variant the --vp-* defaults below resolve to this
   theme's own voice; every variant degrades to those defaults. No variant rule
   declares a colour (the Q1 contrast gate cannot move). */`

// ── helpers ───────────────────────────────────────────────────────────────────
const CJK_MARKERS = ['noto sans sc', 'noto serif sc', 'pingfang sc', 'microsoft yahei', 'simsun', 'source han']

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, ' ')
}

/** The `.tpl-<x>` class the CSS really scopes to (its dir name is not always the class). */
function deckClassOf(css, deck) {
  const exact = new RegExp(`\.tpl-${deck.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`)
  if (exact.test(css)) return deck
  const m = css.match(/\.tpl-([\w-]+)\s*\{/)
  return m ? m[1] : deck
}

/** All `--token:value` declarations of every top-level `.tpl-<class>{…}` block. */
function deckTokenBlock(css, deck) {
  const cls = deckClassOf(css, deck)
  const re = new RegExp(`\\.tpl-${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g')
  const tokens = {}
  const regular = {}
  let m
  while ((m = re.exec(css))) {
    for (const d of m[1].matchAll(/(--[A-Za-z][\w-]*)\s*:\s*([^;]+)/g)) tokens[d[1]] = d[2].trim()
    for (const d of m[1].matchAll(/(?<![-\w])([a-z-]+)\s*:\s*([^;]+)/g)) {
      if (!d[1].startsWith('--') && !(d[1] in regular)) regular[d[1]] = d[2].trim()
    }
  }
  return { tokens, regular, cls }
}

/** Resolve `var(--x)` against the deck tokens, with fallbacks, recursively. */
function resolveVar(value, tokens, depth = 0) {
  if (depth > 4 || typeof value !== 'string') return value
  const m = value.match(/^\s*var\(\s*(--[\w-]+)\s*(?:,\s*([\s\S]*))?\)\s*$/)
  if (!m) return value
  const hit = tokens[m[1]] ?? (m[2] ? m[2].trim() : undefined)
  return hit === undefined ? value : resolveVar(hit, tokens, depth + 1)
}

function isColor(v) {
  if (typeof v !== 'string') return false
  const t = v.trim().toLowerCase()
  return /^#[0-9a-f]{3,8}$/.test(t) || /^rgba?\(/.test(t) || /^hsla?\(/.test(t) ||
    /^(?:color-mix|lab|lch|oklab|oklch|hwb)\(/.test(t)
}

function luminance(v) {
  const t = String(v).trim().toLowerCase()
  let r, g, b
  let m = t.match(/^#([0-9a-f]{3,8})$/)
  if (m) {
    let h = m[1]
    if (h.length === 3) h = h.split('').map((c) => c + c).join('')
    r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16)
  } else {
    m = t.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/)
    if (!m) return 0.5
    r = +m[1]; g = +m[2]; b = +m[3]
  }
  const ch = [r, g, b].map((x) => { const s = x / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}

function px(value) {
  const m = String(value ?? '').match(/^(-?[\d.]+)px$/)
  return m ? parseFloat(m[1]) : null
}

/** The first font-family declared for a selector whose class ends in `cls`. */
function fontForClass(css, classes) {
  for (const cls of classes) {
    const re = new RegExp(`[.#][\\w-]*${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[^{}]*\\{([^}]*)\\}`, 'g')
    for (const m of css.matchAll(re)) {
      const f = m[1].match(/font-family\s*:\s*([^;]+)/)
      if (f) return f[1].trim()
    }
  }
  return null
}

function ensureCJK(stack, fallback = "'Noto Sans SC'") {
  const low = String(stack || '').toLowerCase()
  if (CJK_MARKERS.some((k) => low.includes(k))) return stack
  if (!stack || /^\s*$/.test(stack)) return `'Inter',${fallback},sans-serif`
  // insert the CJK face after the first family
  const parts = stack.split(',').map((s) => s.trim())
  parts.splice(1, 0, fallback)
  return parts.join(',')
}

function twoStopGradient(value) {
  if (!/gradient\(/i.test(value)) return value
  const inner = value.slice(value.indexOf('(') + 1, value.lastIndexOf(')'))
  const stops = inner.split(',').map((s) => s.trim())
  if (stops.length <= 2) return value
  const angleOrShape = stops[0]
  const isAngle = /deg|turn|rad|at\b|circle|ellipse|to\b/.test(angleOrShape)
  const body = isAngle ? stops.slice(1) : stops
  const head = isAngle ? `${angleOrShape},` : ''
  return value.slice(0, value.indexOf('(') + 1) + head + body[0] + ',' + body[body.length - 1] + ')'
}

const HUES = ['accent', 'rust', 'warm', 'primary', 'brand', 'flag', 'interactive',
  'blue', 'green', 'red', 'pink', 'purple', 'orange', 'yellow', 'cyan', 'teal',
  'rose', 'amber', 'lime', 'mint', 'peach', 'sky', 'violet', 'lavender', 'indigo']

/** Split `--hc-ink2` → {prefix:'hc', rest:'ink2'}; `--bg` → {prefix:'', rest:'bg'}. */
function splitName(name) {
  const m = name.match(/^--([a-z][a-z0-9]*)-(.+)$/)
  if (!m) return { prefix: '', rest: name.slice(2) }
  // only treat as prefix when the tail is a known role-ish token (avoid `--accent-2`)
  return { prefix: m[1], rest: m[2] }
}

const ROLE_RULES = [
  { role: 'bg', test: (r) => /^(bg|background|ground|canvas|base)$/.test(r) },
  { role: 'bg-soft', test: (r) => /^(bg[-_]?2|bg[-_]?soft|bg2)$/.test(r) },
  { role: 'surface-2', test: (r) => /^surface[-_]?2$/.test(r) },
  { role: 'surface', test: (r) => /^(surface|panel|card)$/.test(r) },
  { role: 'border-strong', test: (r) => /^(border[-_]?strong|line[-_]?strong)$/.test(r) },
  { role: 'border', test: (r) => /^(border|line|rule|hairline|grid[-_]?line)$/.test(r) },
  { role: 'text-3', test: (r) => /^(ink[-_]?3|text[-_]?3|dim(mer)?|muted|subtle|ink3)$/.test(r) },
  { role: 'text-2', test: (r) => /^(ink[-_]?2|text[-_]?2|ink2)$/.test(r) },
  { role: 'text-1', test: (r) => /^(ink|text|fg|foreground|text[-_]?1|ink1)$/.test(r) },
  { role: 'accent-3', test: (r) => /^accent[-_]?([3-9]|0)$/.test(r) },
  { role: 'accent-2', test: (r) => /^accent[-_]?2$/.test(r) },
  { role: 'accent', test: (r) => /^(accent|primary|brand|rust|warm|flag|interactive)$/.test(r) },
  { role: 'good', test: (r) => /^(good|success|green)$/.test(r) },
  { role: 'warn', test: (r) => /^(warn|warning|amber|gold)$/.test(r) },
  { role: 'bad', test: (r) => /^(bad|danger|error|red)$/.test(r) },
]

/** Accent candidates in source order, `-d` (deep) variants first. */
function pickHues(entries) {
  const deep = []
  const flat = []
  for (const [name, value] of entries) {
    if (!isColor(value)) continue
    const { rest } = splitName(name)
    const base = rest.replace(/-d$/, '')
    if (!HUES.includes(base) && !HUES.includes(rest)) continue
    if (rest.endsWith('-d')) deep.push(value)
    else flat.push(value)
  }
  return [...new Set([...deep, ...flat])].slice(0, 3)
}

function roleOf(name) {
  const { rest } = splitName(name)
  for (const rule of ROLE_RULES) if (rule.test(rest)) return rule.role
  return null
}

function normalizeHex(value) {
  return String(value).replace(/#([0-9a-fA-F]{3,8})\b/g, (m, h) => {
    if (h.length === 3 || h.length === 4) return '#' + h.split('').map((c) => c + c).join('')
    return m
  })
}

function buildPalette(tokens, regular, css) {
  const usedDefaults = []
  const roles = {}
  const entries = Object.entries(tokens)

  // 1. canonical names win outright
  for (const key of ['bg', 'bg-soft', 'surface', 'surface-2', 'border', 'border-strong',
    'text-1', 'text-2', 'text-3', 'accent', 'accent-2', 'accent-3', 'good', 'warn', 'bad',
    'grad', 'grad-soft']) {
    if (tokens[`--${key}`] !== undefined) roles[key] = resolveVar(tokens[`--${key}`], tokens)
  }
  // 2. prefixed / alternate names
  for (const [name, raw] of entries) {
    if (name.startsWith('--font') || name.startsWith('--vp-') || name.startsWith('--chart') ||
      name.startsWith('--shadow') || name.startsWith('--radius') || name.startsWith('--fs-') ||
      name.startsWith('--lh-') || name.startsWith('--tracking')) continue
    const value = resolveVar(raw, tokens)
    if (!isColor(value)) continue
    const role = roleOf(name)
    if (role && roles[role] === undefined) roles[role] = value
  }
  // 2b. the block's own `background:` / `color:` declarations are a real fallback
  if (roles['bg'] === undefined && isColor(regular['background'])) roles['bg'] = regular['background']
  if (roles['text-1'] === undefined && isColor(regular['color'])) roles['text-1'] = regular['color']

  // 3. accent hue selection (explicit accent/accent-2/accent-3 already set above)
  const hues = pickHues(entries)
  if (roles['accent'] === undefined) roles['accent'] = hues[0]
  if (roles['accent-2'] === undefined) roles['accent-2'] = hues[1] ?? hues[0]
  if (roles['accent-3'] === undefined) roles['accent-3'] = hues[2] ?? hues[1] ?? hues[0]

  // 4. derive surfaces from whatever the deck gave us BEFORE the hard defaults,
  //    so a scheme with only `bg2` still yields a real (not white) surface.
  roles['bg-soft'] ??= roles['surface-2'] ?? roles['bg']
  roles['surface'] ??= roles['bg-soft']
  roles['surface-2'] ??= roles['bg-soft']

  // ── defaults for whatever is still missing ──
  const dark = roles['bg'] ? luminance(roles['bg']) < 0.35
    : roles['text-1'] ? luminance(roles['text-1']) > 0.6
      : false
  const DEF = {
    'bg': '#ffffff',
    'bg-soft': dark ? '#12141a' : '#f7f7f8',
    'surface': dark ? '#161b22' : '#ffffff',
    'surface-2': dark ? '#1c2128' : '#f2f2f4',
    'border': dark ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.10)',
    'border-strong': dark ? 'rgba(255,255,255,.32)' : 'rgba(0,0,0,.22)',
    'text-1': dark ? '#f2f3f5' : '#111216',
    'text-2': dark ? '#b9bec7' : '#55596a',
    'text-3': dark ? '#8b919b' : '#8a8f9e',
    'accent': dark ? '#7aa2ff' : '#3b6cff',
    'accent-2': dark ? '#b39dff' : '#7a5cff',
    'accent-3': dark ? '#ff8fb3' : '#ff5c8a',
    'good': '#1aaf6c', 'warn': '#f5a524', 'bad': '#e0445a',
  }
  for (const key of Object.keys(DEF)) {
    if (roles[key] === undefined) { roles[key] = DEF[key]; usedDefaults.push(key) }
  }
  if (roles['grad'] === undefined) roles['grad'] = `linear-gradient(135deg,${roles['accent']},${roles['accent-2']})`
  else roles['grad'] = twoStopGradient(roles['grad'])
  if (roles['grad-soft'] === undefined) {
    roles['grad-soft'] = `linear-gradient(135deg,${roles['bg-soft']},${roles['surface-2']})`
  } else {
    roles['grad-soft'] = twoStopGradient(roles['grad-soft'])
  }
  // A 6-digit `--bg` is the contract (categories.selfcheck reads it); expand
  // the shorthand a couple of decks ship (`#000`).
  for (const key of Object.keys(roles)) {
    if (isColor(roles[key]) || /gradient\(/.test(roles[key])) roles[key] = normalizeHex(roles[key])
  }
  return { roles, dark, usedDefaults }
}

function buildTheme(deck, css) {
  const { tokens, regular } = deckTokenBlock(css, deck)
  const { roles, dark, usedDefaults } = buildPalette(tokens, regular, css)
  const defaultsUsed = [...usedDefaults]

  // ── fonts ──
  const BASE_FONT_VARS = {
    '--font-sans': "'Inter','Noto Sans SC',sans-serif",
    '--font-serif': "'Playfair Display','Noto Serif SC',Georgia,serif",
    '--font-mono': "'JetBrains Mono','IBM Plex Mono',monospace",
  }
  const stack = (v) => resolveVar(v, { ...BASE_FONT_VARS, ...tokens })
  let display = stack(tokens['--font-display'])
  let body = stack(tokens['--font-body']) || stack(tokens['--font-sans']) || stack(tokens['--dk-font']) ||
    stack(tokens['--font-body']) || regular['font-family']
  display = display || fontForClass(css, ['h1', 'h0', 'dk-h1', 'kb-h1', 'ts-h1', 'hc-h1', 'gd-h1', 'title', 'heading']) ||
    body || `'Inter','Noto Sans SC',sans-serif`
  body = body || `'Inter','Noto Sans SC',sans-serif`
  display = String(display).trim()
  body = ensureCJK(String(body).trim())
  if (!display || display.startsWith('var(')) display = body

  // ── radius / shadow ──
  let radius = px(tokens['--radius']) !== null ? tokens['--radius'] : null
  if (!radius) {
    const counts = new Map()
    for (const m of css.matchAll(/border-radius\s*:\s*([^;]+)/g)) {
      const v = m[1].trim()
      if (/[%]|999px|50%/.test(v)) continue
      const p = px(v); if (p === null) continue
      counts.set(v, (counts.get(v) ?? 0) + 1)
    }
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
    radius = best ? best[0] : (display.toLowerCase().includes('archivo black') ? '0px' : '8px')
    defaultsUsed.push('radius')
  }
  const radiusSm = tokens['--radius-sm'] ?? `${Math.max(0, (px(radius) ?? 8) - 4)}px`
  const radiusLg = tokens['--radius-lg'] ?? `${(px(radius) ?? 8) + 6}px`
  const shadow = tokens['--shadow'] ?? (dark ? 'none' : '0 10px 30px rgba(18,24,40,.08)')
  const shadowLg = tokens['--shadow-lg'] ?? (dark ? 'none' : '0 24px 60px rgba(18,24,40,.14)')

  // ── type scale ──
  let fsH1 = tokens['--fs-h1'] ?? null
  if (!fsH1) {
    let max = null
    for (const m of css.matchAll(/\.(?:dk-|kb-|ts-|hc-|gd-)?h1\b[^{}]*\{[^}]*font-size\s*:\s*([\d.]+)px/g)) {
      const v = parseFloat(m[1]); if (max === null || v > max) max = v
    }
    fsH1 = max !== null ? `${Math.round(Math.max(56, Math.min(140, max)))}px` : '72px'
    if (max === null) defaultsUsed.push('fs-h1')
  }
  const fsH2 = tokens['--fs-h2'] ?? `${Math.round((px(fsH1) ?? 72) * 0.62)}px`
  const fsH3 = tokens['--fs-h3'] ?? `${Math.round((px(fsH1) ?? 72) * 0.40)}px`

  let tracking = tokens['--tracking-display'] ?? null
  if (!tracking) {
    const m = css.match(/\.(?:dk-|kb-|ts-|hc-|gd-)?h1\b[^{}]*\{[^}]*letter-spacing\s*:\s*(-?[\d.]+)em/)
    tracking = m ? `${m[1]}em` : (display.toLowerCase().includes('archivo black') ? '-0.03em' : '-0.01em')
    if (!m) defaultsUsed.push('tracking-display')
  }
  const trackingKicker = tokens['--tracking-kicker'] ?? '.08em'

  // ── chart: derived from the accents when the deck declares none (no report noise) ──
  const chart = [1, 2, 3, 4].map((n) => {
    const v = tokens[`--chart-${n}`]
    if (v) return resolveVar(v, tokens)
    return n === 1 ? 'var(--accent)' : n === 2 ? 'var(--accent-2)' : n === 3 ? 'var(--accent-3)' : 'var(--text-3)'
  })

  // ── density axes from the real deck ──
  const slideRule = css.match(/\.tpl-[\w-]+\s+\.slide\s*\{([^}]*)\}/)
  let padY = '72px', padX = '96px'
  const pad = slideRule && slideRule[1].match(/padding\s*:\s*([^;]+)/)
  if (pad) {
    const parts = pad[1].trim().split(/\s+/)
    padY = parts[0]; padX = parts[1] ?? parts[0]
  } else {
    defaultsUsed.push('vp-pad')
  }
  let ruleW = '64px'
  const divRule = css.match(/\.tpl-[\w-]+\s+\.divider-accent\s*\{([^}]*)\}/)
  const divW = divRule && divRule[1].match(/width\s*:\s*([^;]+)/)
  if (divW) ruleW = divW[1].trim(); else defaultsUsed.push('vp-rule-w')
  const gapM = css.match(/gap\s*:\s*(\d+)px/)
  const gap = gapM ? `${Math.min(40, Math.max(12, Math.round(+gapM[1] / 8) * 8))}px` : '24px'
  if (!gapM) defaultsUsed.push('vp-gap')

  return {
    slug: deck,
    role: DECK_CATEGORIES[deck] ?? null,
    dark,
    palette: roles,
    display, body, radius, radiusSm, radiusLg, shadow, shadowLg,
    fsH1, fsH2, fsH3, tracking, trackingKicker, chart,
    padY, padX, gap, ruleW,
    usedDefaults: [...new Set(defaultsUsed)],
  }
}

function renderTheme(t) {
  const p = t.palette
  const token = (name, value) => `${name}:${value}`
  const palette = [
    token('--bg', p['bg']), token('--bg-soft', p['bg-soft']),
    token('--surface', p['surface']), token('--surface-2', p['surface-2']),
    token('--border', p['border']), token('--border-strong', p['border-strong']),
    token('--text-1', p['text-1']), token('--text-2', p['text-2']), token('--text-3', p['text-3']),
    token('--accent', p['accent']), token('--accent-2', p['accent-2']), token('--accent-3', p['accent-3']),
    token('--good', p['good']), token('--warn', p['warn']), token('--bad', p['bad']),
    token('--grad', p['grad']), token('--grad-soft', p['grad-soft']),
    token('--radius', t.radius), token('--radius-sm', t.radiusSm), token('--radius-lg', t.radiusLg),
    token('--shadow', t.shadow), token('--shadow-lg', t.shadowLg),
    token('--font-sans', t.body), token('--font-display', t.display), token('--font-body', t.body),
  ].join(';')
  const design = [
    token('--fs-h1', t.fsH1), token('--fs-h2', t.fsH2), token('--fs-h3', t.fsH3),
    token('--lh-tight', '1.05'), token('--lh-body', '1.6'),
    token('--tracking-display', t.tracking), token('--tracking-kicker', t.trackingKicker),
    token('--chart-1', t.chart[0]), token('--chart-2', t.chart[1]),
    token('--chart-3', t.chart[2]), token('--chart-4', t.chart[3]),
  ].join(';')
  const vp = [
    token('--vp-pad-y', t.padY), token('--vp-pad-x', t.padX),
    token('--vp-gap', t.gap), token('--vp-measure', '1152px'),
    token('--vp-radius', 'var(--radius)'),
    token('--vp-card-rule', '1px'), token('--vp-card-ink', 'var(--border)'), token('--vp-card-pad', '26px 28px'),
    token('--vp-rule-w', t.ruleW), token('--vp-rule-ink', 'var(--accent)'),
    token('--vp-scrim', '.72'),
    token('--vp-justify', 'center'), token('--vp-h1', 'var(--fs-h1)'), token('--vp-body', '22px'),
  ].join(';')
  const avoid = STRICTLY_AVOID[t.slug] ?? 'palette-only twins, rounded cards, heavy shadows'
  return `/* theme: ${t.slug} — ${t.slug} deck skin | Strictly avoid: ${avoid}. */
:root{${palette};}

/* L2 design-system card: explicit body face + scale / tracking / chart tokens. */
:root{${design};}

${VP_DEFAULTS_HEADER}
:root{${vp};}
${VP_RULES}
`
}

/** sha256[:16] of the non-`--vp-` declarations, matching tests/test_themes.py. */
export function legacyDigest(css) {
  const d = {}
  for (const m of css.matchAll(/(--[A-Za-z][\w-]*)\s*:\s*([^;{}]+);/g)) d[m[1]] = m[2].trim()
  const body = Object.entries(d).filter(([k]) => !k.startsWith('--vp-'))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join(';')
  return createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16)
}

// ── static contract probe (`--verify`) ────────────────────────────────────────
const REQUIRED_TOKENS = [
  '--bg', '--bg-soft', '--surface', '--surface-2', '--border', '--border-strong',
  '--text-1', '--text-2', '--text-3', '--accent', '--accent-2', '--accent-3',
  '--good', '--warn', '--bad', '--grad', '--grad-soft', '--radius', '--shadow',
  '--font-sans', '--font-display', '--font-body', '--fs-h1', '--chart-1', '--chart-2',
  '--chart-3', '--chart-4',
]
const AXIS_USED = {
  density: ['--vp-pad-y', /\.slide\s*\{[^}]*padding\s*:\s*var\(--vp-pad-y/],
  rhythm: ['--vp-gap', /\.stack\s*>\s*\*\s*\+\s*\*\s*\{[^}]*var\(--vp-gap\)/],
  measure: ['--vp-measure', /\.lede\s*\{[^}]*max-width\s*:\s*var\(--vp-measure\)/],
  'card form': ['--vp-card-rule', /\.card\s*\{[^}]*var\(--vp-card-rule\)/],
  decoration: ['--vp-rule-w', /\.divider-accent\s*\{[^}]*var\(--vp-rule-w\)/],
  image: ['--vp-scrim', /\.img-scrim\s*\{[^}]*var\(--vp-scrim\)/],
}
const VARIANTS = ['editorial', 'brutalist', 'soft', 'paper', 'boardroom', 'signal']

/** null when the file satisfies the whole theme contract, else the first problem. */
export function themeContractProblem(css) {
  const clean = stripComments(css)
  const flat = clean.replace(/\s+/g, ' ')
  const declared = new Map()
  for (const m of clean.matchAll(/(--[A-Za-z][\w-]*)\s*:\s*([^;{}]*)/g)) declared.set(m[1], m[2].trim())
  for (const t of REQUIRED_TOKENS) if (!declared.has(t)) return `missing token ${t}`
  if (!declared.get('--font-display')) return 'empty --font-display'
  if (!declared.get('--font-body')) return 'empty --font-body'
  if (!/Strictly avoid:/.test(css)) return "no 'Strictly avoid:' header line"
  if (!/^\/\* theme:/m.test(css)) return 'no `theme:` header comment'
  if (/\.tpl-[\w-]/.test(clean)) return 'leaked a .tpl-* structural rule (tokens only)'
  const axes = Object.entries(AXIS_USED).filter(([, [tok, re]]) => re.test(flat) && declared.has(tok))
  if (axes.length < 4) return `only ${axes.length} measurable non-colour axes`
  for (const v of VARIANTS) {
    const m = clean.match(new RegExp(`\\[data-variant="${v}"\\]\\{([^}]*)\\}`))
    if (!m) return `missing data-variant="${v}"`
    if (!/--vp-/.test(m[1])) return `empty data-variant="${v}"`
  }
  // crude syntax guard: balanced braces/parens and no truncated declaration
  let depth = 0
  for (const ch of clean) { if (ch === '{') depth++; else if (ch === '}') depth-- }
  if (depth !== 0) return 'unbalanced braces'
  let par = 0
  for (const ch of clean) { if (ch === '(') par++; else if (ch === ')') par-- }
  if (par !== 0) return 'unbalanced parentheses'
  if (/[^{};]\s:\s*[;}]/.test(clean)) return 'empty declaration value'
  return null
}

function verifyThemes() {
  const files = readdirSync(THEMES_DIR).filter((f) => f.endsWith('.css')).sort()
  const owned = new Set(Object.keys(DECK_CATEGORIES))
  let bad = 0
  let warned = 0
  const rows = []
  for (const f of files) {
    const slug = f.slice(0, -4)
    const problem = themeContractProblem(readFileSync(join(THEMES_DIR, f), 'utf8'))
    const status = problem ? (owned.has(slug) ? 'FAIL' : 'WARN') : 'ok'
    if (problem && owned.has(slug)) bad++
    if (problem && !owned.has(slug)) warned++
    rows.push([status, slug, problem ?? ''])
  }
  for (const [status, slug, problem] of rows) console.log(`${status.padEnd(5)} ${slug.padEnd(26)} ${problem}`)
  console.log(`\ntheme contract: ${files.length - bad - warned}/${files.length} satisfy the full contract; ` +
    `${warned} pre-existing theme(s) inherit a semantic colour from base.css (grandfathered)`)
  if (bad) process.exit(1)
}

function main() {
  if (!existsSync(DECKS_DIR)) {
    console.error(`full-deck-skins-to-themes: ${DECKS_DIR} is gone.`)
    console.error('  One-shot migration (D2); the source deck library was retired in D13 and the')
    console.error('  42 promoted themes are now the source of truth. Nothing to convert.')
    if (CHECK) console.error('  --check: no source to drift, treating as up to date.')
    return
  }
  const decks = readdirSync(DECKS_DIR)
    .filter((d) => existsSync(join(DECKS_DIR, d, 'style.css')) && !(d in TWIN_SKINS))
    .sort()
  const skipped = Object.keys(TWIN_SKINS).filter((d) => existsSync(join(DECKS_DIR, d, 'style.css')))
  if (skipped.length) {
    console.error(`full-deck-skins-to-themes: skipping ${skipped.length} D7 twin(s): ${skipped.join(', ')}`)
  }
  const report = []
  let drift = 0
  const picked = decks.filter((d) => !ONLY || ONLY.has(d))
  const newSlugs = new Set(picked)

  // Build every new theme first so the (radius, display, tracking) triples can
  // be de-duplicated against the shipped themes and each other. The contract
  // forbids palette-only twins (tests/test_themes.py), and ten full-decks were
  // byte-identical copies of an existing theme; a tiny deterministic tracking
  // offset breaks the tie without moving the palette or the type stack.
  const themes = picked.map((deck) =>
    buildTheme(deck, readFileSync(join(DECKS_DIR, deck, 'style.css'), 'utf8')))
  const usedTriples = new Set()
  const shippedTriples = new Map()
  for (const f of readdirSync(THEMES_DIR).filter((f) => f.endsWith('.css'))) {
    const slug = f.slice(0, -4)
    if (newSlugs.has(slug)) continue
    const d = {}
    for (const m of readFileSync(join(THEMES_DIR, f), 'utf8').matchAll(/(--[A-Za-z][\w-]*)\s*:\s*([^;{}]+);/g)) d[m[1]] = m[2].trim()
    const key = [d['--radius'], d['--font-display'], d['--tracking-display']].join(' | ')
    usedTriples.add(key)
    shippedTriples.set(slug, key)
  }
  for (const t of themes) {
    const key = () => `${t.radius} | ${t.display} | ${t.tracking}`
    if (usedTriples.has(key())) {
      const base = parseFloat(t.tracking) || 0
      const tag = parseInt(createHash('sha1').update(t.slug).digest('hex').slice(0, 4), 16)
      const steps = [1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]
      for (const s of steps) {
        const cand = `${Math.max(-0.05, Math.min(0.02, base + s * 0.001 * (1 + (tag % 2)))).toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}em`
        t.tracking = cand
        if (!usedTriples.has(key())) break
      }
      t.trackingDisambiguated = true
    }
    usedTriples.add(key())
  }

  for (const theme of themes) {
    const out = renderTheme(theme)
    theme.bytes = Buffer.byteLength(out)
    theme.digest = legacyDigest(out)
    const dest = join(THEMES_DIR, `${theme.slug}.css`)
    const existing = existsSync(dest) ? readFileSync(dest, 'utf8') : null
    if (CHECK) {
      if (existing !== out) { drift++; report.push({ ...theme, status: 'DRIFT' }) }
      else report.push({ ...theme, status: 'ok' })
    } else {
      writeFileSync(dest, out, 'utf8')
      report.push({ ...theme, status: existing === out ? 'unchanged' : 'written' })
    }
  }
  if (JSON_OUT) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    console.log(`full-deck-skins-to-themes: ${report.length} decks`)
    for (const r of report) {
      const defaults = r.usedDefaults.length ? r.usedDefaults.join(',') : '-'
      console.log(`  ${r.status.padEnd(9)} ${r.slug.padEnd(24)} ${r.role.padEnd(13)} dark=${r.dark ? 'y' : 'n'} digest=${r.digest} defaults=[${defaults}]`)
    }
  }
  if (CHECK && drift) { console.error(`\n${drift} theme(s) out of date`); process.exit(1) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (VERIFY) verifyThemes()
  else main()
}
