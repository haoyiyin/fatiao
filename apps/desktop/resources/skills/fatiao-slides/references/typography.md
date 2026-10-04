# Chinese / Latin typography (L4)

The audience is Chinese-first, but the market research (workstream B, the China-product note behind
this plan) found the same gap in almost every domestic AI slide tool: they change one font and call
it localisation. That note lists per-script font pairing as an iSlide-only feature and records
Chinese/Latin spacing and punctuation squeezing as solved by **no** product in the local market —
so it is the differentiation point this lane builds. Line-height and tracking are left to the
browser default there; this skill owns them in `assets/base.css` and enforces the measurable parts
in `scripts/lint-deck.py` (rules Q5–Q8). The design system supplies the fix; the lint catches a deck
that overrides it.

## What base.css already does (no action needed)

| Mechanism | Where | Why |
|---|---|---|
| `text-autospace: normal` | `html,body` in `assets/base.css` | Inserts the traditional ~1/8 em gap where a hanzi touches a Latin letter or digit. Chromium ≥ 128; somewhere it is unsupported it is a harmless no-op. Measured in this repo's Chromium: a 72px `发条Fatiao` gains 18px with `normal` vs `no-autospace`. |
| `text-spacing-trim: space-first` | `html,body` | Squeezes full-width CJK punctuation that would otherwise open a hole at the line start. `trim-both` is **not** implemented by Chromium (verified with `CSS.supports`), so it is never used. |
| `--font-latin` / `--font-cjk` | `:root` tokens, annotated in `assets/fonts.css` | Names the two halves of a stack. `--font-body` composes them, so the browser drops to the CJK face exactly where the Latin face has no glyph. |
| `--tracking-display-cjk: 0` + `:lang(zh) …` reset | `assets/base.css` | A theme's negative `--tracking-display` flatters a Latin display face but collides hanzi. Under `lang="zh*"` (or a `.cjk` wrapper) headings reset to `0`. |
| `:lang(zh) .lede { font-weight: 400 }` | `assets/base.css` | The 300 hairline `.lede` default is a Latin choice; thin CJK reads as broken and many Chinese system fonts only ship Regular/Bold. |

`:lang()` is a no-op when the document declares no language, so an English deck is untouched.

## Fonts that actually exist

The only reliable cross-platform Chinese faces are the ones this skill imports — `Noto Sans SC`
(body/UI) and `Noto Serif SC` (quotes, editorial). They are network `@import`s, so offline the
stack falls through to the system face named after them. What those fall back to:

| Platform | Sans | Serif |
|---|---|---|
| Windows 10/11 | Microsoft YaHei (微软雅黑), DengXian (等线), SimHei (黑体) | SimSun (宋体), FangSong (仿宋) |
| macOS | PingFang SC, Heiti SC, Hiragino Sans GB | Songti SC, STSong |
| Linux | whatever Noto Sans CJK is installed, else DejaVu | Noto Serif CJK |

Because the fallback differs by platform, a body stack that names **no** Chinese family ships a
different face on every OS — that is rule Q7. Always keep `'Noto Sans SC'` in `--font-body`
(the shipped themes already do).

## The rules

All four run inside the `deck.check` call (the dev/CI oracle runs the same rules under `deck.py check`) — no separate subcommand.
A page with no hanzi is never touched. Text colour is not re-checked here (Q1 owns contrast).

| Rule | Fires when | Reads | Suggested fix |
|---|---|---|---|
| **Q5** | Chinese **body** text (not caption, not a ≥32px display run) resolves to `line-height < 1.5` | the inherited `line-height` (body's `--lh-body` is 1.6, so a deck must actively tighten it) | raise to 1.5–1.75; use `var(--lh-body)` |
| **Q6** | a Chinese **title** below 48px carries negative `letter-spacing` (≥2 hanzi) | the deck's own rules and inline styles only — the design system's `--tracking-display` is what base.css resets | `letter-spacing: var(--tracking-display-cjk)` (0); tighten Latin only |
| **Q7** | **body** copy on a page containing Chinese resolves to a stack with no Chinese family | the inherited `font-family`, `var()` resolved | add `'Noto Sans SC'`; `var(--font-body)` already carries it |
| **Q8** | a >28px run joins Chinese and Latin/digits with no gap and `text-autospace` is not `normal`/`auto` | inherited `text-autospace` **on an assembled deck** (a file with the inlined design system banner) | keep the system's `text-autospace: normal`; do not override with `no-autospace` |

### Deliberate ceilings (documented, not bugs)

- **Q6 exempts display titles at ≥48px.** Those already fall under **H3b**, which rejects tracking
  tighter than `-0.04em`; a mild `-0.03em` on a large display face is legal. The shipped catalog
  uses exactly that on `image-full-bleed` and `dual-compare`, so the rule starts below 48px.
- **Q5/Q7 are fail-open when the cascade is not resolvable.** A bare `templates/single-page/*.html`
  links `base.css` instead of inlining it, so `line-height`/`font-family` read as undeclared and the
  gate stays quiet. A generated/assembled deck always resolves them.
- **Q8 only judges assembled decks.** Same reason: a linked file does not carry the declaration, so
  it cannot be proven wrong. The gate exists to catch a regression in the design system or an
  explicit `no-autospace` override, not to judge a template in isolation.
- **`line-height: normal` is allowed.** It resolves to `None` (an unknown ratio) and a value we
  cannot measure is never used to fail a page — same rule Q1 uses for unprovable colours.
- **Declarations are read through the anti-evasion reader** (`var()` chains, `!important`,
  specificity, inline styles), so moving a violation into a class or a theme token does not hide it.
- **`text-spacing-trim` and font weights are advice, not gates.** Trimming and the 400 floor can be
  aesthetic choices; the four measurable rules above are the fail-closed ones.

### Theme display faces now carry a Chinese fallback

`--font-display` in thirteen theme files used to name a Latin-only display face with no Chinese
fallback (`bauhaus`, `blueprint`, `cyberpunk-neon`, `data-report`, `engineering-whiteprint`,
`memphis-pop`, `neo-brutalism`, `poster-acid`, `sharp-mono`, `swiss-grid`, `terminal-green`,
`vaporwave`, `y2k-chrome`), so a Chinese `h2` fell back to whatever face the OS picked and the
theme's own title face was not the one on screen. All thirteen now name `'Noto Sans SC'` right
before the generic family — the CJK face inherits the theme's weight and tracking while the Latin
display face keeps its own. Any new theme must do the same: `tests/test_themes.py` reds a theme
whose declared tokens are incomplete.

### Guidance that is not gated (judgement, not a number)

- **Weight ladder.** Chinese reads well in three steps: 400 for body, 500 for labels/emphasis,
  700 for titles. Avoid 200/300 for hanzi — thin CJK strokes break up at projector distance, and
  many Chinese system faces only ship Regular/Bold so the weight is silently rounded anyway.
- **Baseline alignment on one line.** Keep Latin and Chinese inline runs on the same baseline
  (the default for inline boxes); avoid `vertical-align: middle` on a mixed `<span>`, which lifts
  the Latin x-height against the CJK em box. When two text columns sit side by side in a flex row,
  `align-items: baseline` reads better than `center` if both columns are typographic.
- **Do not hand-space CJK/Latin.** Let `text-autospace` do it; inserting a literal space or a
  half-width space breaks justified text and leaks into the copy.

## Reverse examples

Each rule was proven red on a constructed input and green again after the fix (see
`tests/test_lint_r10.py`, section 10e):

```
[Q5] slide 1: Chinese body copy at 18px has line-height 1.2 - below the 1.5 floor
[Q6] slide 1: Chinese title at 38px is tracked at -0.05em - negative tracking collides hanzi
[Q7] slide 1: the body stack (inter, sans-serif) names no Chinese family, so hanzi falls back
[Q8] slide 1: a 54px run joins Chinese and Latin with no gap and text-autospace is not declared
```

## Export note

`text-autospace` and `text-spacing-trim` are Chromium rendering features; the OOXML/PDF pipeline
measures through the hidden Chromium window, so the measured box already includes the autospace
width. The PowerPoint renderer will not insert that gap itself, but the box is sized from the
browser measurement, so text does not overflow. No extra export step is required.
