# agency-pitch

A 10-slide studio-credentials deck: cover, a two-column "what we deliver", three feature cards, a growth-metrics ranking, a pull quote, a split methodology page with a numbered list, a four-step project timeline, a four-cell impact grid, a six-person crew grid, and a closing CTA.

Decomposed from the `block-frame` template (beautiful-html-templates): a warm off-white ground, pure-black 4px borders and hard offset shadows, and a candy pastel palette (pink, sky blue, lime, golden yellow) cycled across surfaces. Archivo Black display over Inter body, all display in uppercase.

**Use when:** a creative-agency pitch, indie SaaS launch, designer portfolio, brand redesign or any deck that should land confident, graphic and design-led rather than buttoned-up.
**Feel:** bold, playful, poster-like, slightly chaotic.
**Theme:** pairs with the `candy-block` theme (`assets/themes/candy-block.css`) — the same off-white + black-border + candy-pastel language. The deck's `style.css` re-declares those tokens under `.tpl-agency-pitch` so it also renders correctly standalone; override `--accent-2` there to re-skin.

## Page → family map

| # | page | family |
|---|---|---|
| 1 | Cover | `cover-split` |
| 2 | What We Deliver | `asym-2-1` |
| 3 | Core Features | `three-column` |
| 4 | Quarterly Growth Metrics | `chart-bars` |
| 5 | Core Principle | `quote-large` |
| 6 | How We Structure Every Project | `image-text-split` |
| 7 | Project Timeline | `timeline-h` |
| 8 | Impact at a Glance | `kpi-grid` |
| 9 | Meet the Crew | `image-grid` |
| 10 | Closing | `cta-closing` |

**Family gap:** page 9 (a 6-person team grid of avatar + name + role cards) has no dedicated people/team family in the 61; `image-grid` is the closest (a 3-column card grid) with the avatar drawn as an initials tile.

Each folder carries `index.html`, scoped `style.css` (`.tpl-agency-pitch`), and this README.
