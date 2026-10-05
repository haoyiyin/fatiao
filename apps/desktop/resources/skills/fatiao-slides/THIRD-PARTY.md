# Third-party notices — fatiao-slides

The theme skins, full-deck page orders and part of the layout vocabulary under
`assets/themes/` were decomposed from
**[beautiful-html-templates](https://github.com/zarazhangrui/beautiful-html-templates)**
by Zara Zhang, MIT licensed. The upstream deck copy was reproduced as-is inside the
then-shipped `templates/full-decks/` library (retired in D13); the themes are re-authored
with this skill's token contract (palette, type stack, the `--vp-*` axes and the six frozen
variants) and the pages survive as single-page blocks.

Upstream decks are never shipped as frozen packs: each source template contributed a
**skin** (a theme) and a **page order** (a full-deck), which recompose freely with the
rest of the catalogue. Full upstream licence text: `LICENSE.beautiful-html-templates`.

| upstream template | name | became in fatiao-slides | upstream one-liner |
|---|---|---|---|
| `8-bit-orbit` | 8-Bit Orbit | theme `orbit-neon` · deck `product-retro` | Pixel-art neon arcade aesthetic on a deep navy void. |
| `biennale-yellow` | Biennale Yellow | theme `biennale-sun` · deck `exhibition-programme` | Solar yellow on warm parchment with deep indigo serif and atmospheric sun-glow gradients. |
| `block-frame` | BlockFrame | theme `candy-block` · deck `agency-pitch` | Neobrutalist deck with pastel-neon color blocks and chunky black borders. |
| `blue-professional` | Blue Professional | theme `cobalt-paper` · deck `market-outlook` | Cream paper background with electric cobalt blue accents; clean modern professional. |
| `bold-poster` | Bold Poster | theme `vermilion-poster` · deck `manifesto-poster` | Editorial poster aesthetic with massive Shrikhand display and a single fire-engine red acc |
| `broadside` | Broadside | theme `press-fire` · deck `brand-manifesto` | Dark editorial canvas with a single fire orange accent and bilingual Latin/Chinese type st |
| `capsule` | Capsule | theme `pastel-capsule` · deck `brand-launch` | Modular pill-shaped cards on warm bone with a full pastel-pop palette. |
| `cartesian` | Cartesian | theme `stone-monograph` · deck `advisory-review` | Quiet warm-neutral palette with classical Playfair serifs; tasteful and unhurried. |
| `cobalt-grid` | Cobalt Grid | theme `cobalt-trace` · deck `trend-bulletin` | Electric cobalt serifs on a graph-paper canvas, anchored by stair-stepped pixel-glitch dec |
| `coral` | Coral | theme `coral-poster` · deck `venture-update` | Cream and coral on near-black, set in oversized Bebas Neue. |
| `creative-mode` | Creative Mode | theme `cream-riot` · deck `studio-credential` | Cream paper canvas with confident multi-color (green, pink, orange, yellow) accents and Ar |
| `daisy-days` | Daisy Days | theme `chalk-pastel` · deck `classroom-planner` | Cheerful pastel deck with hand-drawn daisies, stars, and rainbows. Friendly, soft, and war |
| `editorial-forest` | Editorial Forest | theme `pine-blush` · deck `studio-readout` | Forest green, dusty pink, and warm cream meet Source Serif 4 in a quiet, intentional quart |
| `editorial-tri-tone` | Editorial Tri-Tone | theme `tritone-blush` · deck `magazine-issue` | Three-color editorial system: dusty pink, mustard cream, and deep burgundy, set in Bricola |
| `emerald-editorial` | Emerald Editorial | theme `emerald-masthead` · deck `leadership-review` | A magazine-cover business deck: emerald + navy + paper, double-rule masthead ornaments, an |
| `grove` | Grove | theme `evergreen-press` · deck `brand-narrative` | Forest-green canvas with cream type, classical Playfair serifs, and a single rust accent. |
| `long-table` | Long Table | theme `longtable-rust` · deck `supper-table` | Warm cream and rust-red supper-club aesthetic with bold uppercase grotesk headlines, Fraun |
| `mat` | Mat | theme `sage-grain` · deck `studio-brief` | Dark sage canvas with bone paper and burnt-orange accent; mid-century modern with wood und |
| `monochrome` | Monochrome | theme `ivory-ledger` · deck `research-synthesis` | Ivory ledger paper with all-black type; Lora serif headlines, Jost body, no color at all. |
| `neo-grid-bold` | Neo-Grid Bold | theme `lemon-grid` · deck `product-pitch` | Editorial neo-brutalism with a single neon yellow accent on off-white paper. |
| `peoples-platform` | People's Platform (Block & Bold) | theme `civic-riso` · deck `civic-platform` | Activist poster energy: blue, orange, red on cream, with Alfa Slab + Caveat Brush. |
| `pin-and-paper` | Pin & Paper | theme `pinned-paper` · deck `field-report` | Yellow paper with safety-pin illustrations, ink-blue handwritten Caveat, paper-grain textu |
| `pink-script` | Pink Script — After Hours | theme `midnight-rose` · deck `after-hours-editorial` | Black canvas, hot pink accent, pearl-cream paper, Instrument Serif headlines: late-night e |
| `playful` | Playful | theme `peach-indie` · deck `indie-launch` | Sun-warm peach background with Syne display: a friendly indie launch deck. |
| `raw-grid` | Raw Grid | theme `rawgrid-offset` · deck `founder-demo-day` | Neo-brutalist deck with thick borders, offset shadows, and a pink/sage/ink palette. |
| `retro-windows` | Retro Windows | theme `pixel-desktop` · deck `pixel-review` | Windows 95 chrome: gray title bars, MS Sans Serif, pixel typography, full nostalgia. |
| `retro-zine` | Retro Zine | theme `riso-khaki` · deck `zine-profile` | Beige paper with green accent and Bebas Neue + Caveat: a riso-printed zine in HTML form. |
| `sakura-chroma` | Sakura Chroma | theme `cassette-cream` · deck `product-catalogue` | Vintage Japanese cassette-package aesthetic: cream paper, diagonal rainbow ribbons, conden |
| `scatterbrain` | Scatterbrain | theme `corkboard-pastel` · deck `workshop-board` | Post-it inspired: pastel sticky notes, Caveat handwriting, Shrikhand and Zilla Slab type s |
| `signal` | Signal | theme `gilt-briefing` · deck `intelligence-brief` | Deep navy canvas with bone paper and a single muted-gold accent; institutional with quiet  |
| `soft-editorial` | Soft Editorial | theme `sage-paper` · deck `research-debrief` | Cormorant Garamond serif on warm paper with sage, blush, and lemon accents. |
| `stencil-tablet` | Stencil & Tablet | theme `stencil-earth` · deck `heritage-brief` | Bone paper with stencil-cut headlines and a six-color earth palette: archaeology meets bra |
| `studio` | Studio | theme `studio-volt` · deck `agency-showreel` | Black canvas with electric-yellow type; high-voltage design studio aesthetic. |
| `vellum` | Vellum | theme `ink-vellum` · deck `editorial-essay` | Deep navy canvas with warm-yellow Cormorant serifs and a single dusty teal accent. A quiet |

## Full-deck skins promoted to themes (lane D2, 2026-10-05; twins dropped in D7)

Of the 53 full-deck `style.css` skins, **42** ship as themes in `assets/themes/`; the other 11
were exact palette + display-face twins of an older theme and were dropped in lane D7. Each
skin is upstream-derived too (its page copy was the upstream deck reproduced as-is) and each
was re-authored to this skill's token contract. The table maps each remaining theme to the
deck it came from (deck names only — the `templates/full-decks/` source library was retired in
D13); the 11 dropped twins keep the upstream deck but point at the kept theme (see the first
table: e.g. `coral` → theme `coral-poster` · deck `venture-update`). Full upstream licence
text: `LICENSE.beautiful-html-templates`.

| theme | source deck (retired) | upstream |
|---|---|---|
| `advisory-review` | `advisory-review` | beautiful-html-templates (MIT) |
| `after-hours-editorial` | `after-hours-editorial` | beautiful-html-templates (MIT) |
| `agency-showreel` | `agency-showreel` | beautiful-html-templates (MIT) |
| `brand-launch` | `brand-launch` | beautiful-html-templates (MIT) |
| `brand-manifesto` | `brand-manifesto` | beautiful-html-templates (MIT) |
| `brand-narrative` | `brand-narrative` | beautiful-html-templates (MIT) |
| `business-case` | `business-case` | beautiful-html-templates (MIT) |
| `case-study` | `case-study` | beautiful-html-templates (MIT) |
| `civic-platform` | `civic-platform` | beautiful-html-templates (MIT) |
| `competitive-teardown` | `competitive-teardown` | beautiful-html-templates (MIT) |
| `course-lesson` | `course-lesson` | beautiful-html-templates (MIT) |
| `data-story` | `data-story` | beautiful-html-templates (MIT) |
| `developer-guide` | `developer-guide` | beautiful-html-templates (MIT) |
| `editorial-essay` | `editorial-essay` | beautiful-html-templates (MIT) |
| `field-report` | `field-report` | beautiful-html-templates (MIT) |
| `founder-demo-day` | `founder-demo-day` | beautiful-html-templates (MIT) |
| `graph-explainer` | `graph-explainer` | beautiful-html-templates (MIT) |
| `heritage-brief` | `heritage-brief` | beautiful-html-templates (MIT) |
| `indie-launch` | `indie-launch` | beautiful-html-templates (MIT) |
| `intelligence-brief` | `intelligence-brief` | beautiful-html-templates (MIT) |
| `investor-pitch` | `investor-pitch` | beautiful-html-templates (MIT) |
| `keynote-minimal` | `keynote-minimal` | beautiful-html-templates (MIT) |
| `launch-keynote` | `launch-keynote` | beautiful-html-templates (MIT) |
| `leadership-review` | `leadership-review` | beautiful-html-templates (MIT) |
| `lifestyle-notes` | `lifestyle-notes` | beautiful-html-templates (MIT) |
| `magazine-issue` | `magazine-issue` | beautiful-html-templates (MIT) |
| `manifesto-poster` | `manifesto-poster` | beautiful-html-templates (MIT) |
| `market-outlook` | `market-outlook` | beautiful-html-templates (MIT) |
| `product-catalogue` | `product-catalogue` | beautiful-html-templates (MIT) |
| `research-brief` | `research-brief` | beautiful-html-templates (MIT) |
| `research-debrief` | `research-debrief` | beautiful-html-templates (MIT) |
| `roadmap-plan` | `roadmap-plan` | beautiful-html-templates (MIT) |
| `safety-review` | `safety-review` | beautiful-html-templates (MIT) |
| `social-note-white` | `social-note-white` | beautiful-html-templates (MIT) |
| `studio-readout` | `studio-readout` | beautiful-html-templates (MIT) |
| `supper-table` | `supper-table` | beautiful-html-templates (MIT) |
| `system-blueprint` | `system-blueprint` | beautiful-html-templates (MIT) |
| `tech-talk` | `tech-talk` | beautiful-html-templates (MIT) |
| `terminal-review` | `terminal-review` | beautiful-html-templates (MIT) |
| `trend-bulletin` | `trend-bulletin` | beautiful-html-templates (MIT) |
| `weekly-status` | `weekly-status` | beautiful-html-templates (MIT) |
| `workshop-board` | `workshop-board` | beautiful-html-templates (MIT) |

## Licence

```
MIT License

Copyright (c) 2026 Zara Zhang

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
