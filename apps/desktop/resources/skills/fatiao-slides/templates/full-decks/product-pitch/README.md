# product-pitch

A 12-slide fintech product pitch: cover, contents, a hero number with three supporting stats, three feature blocks, a market-penetration bar chart, a full-bleed section divider, a portrait client quote, three time-boxed next steps, a dense three-column findings page, a retention-curve line chart, a five-stage process, and a comparison matrix.

Decomposed from the `neo-grid-bold` template (beautiful-html-templates): off-white paper (#ECECE8), ink black, a single neon-yellow accent used sparingly, hairline ink rules and square corners. Space Grotesk display and body with JetBrains Mono technical captions, display in uppercase.

**Use when:** a product launch, design review, founder pitch, brand deck, consulting findings readout or conference talk that should read confident and editorial-graphic.
**Feel:** bold, minimal, design-led, punchy.
**Theme:** pairs with the `lemon-grid` theme (`assets/themes/lemon-grid.css`) — the same paper + ink + neon-yellow language. The deck's `style.css` re-declares those tokens under `.tpl-product-pitch` so it also renders correctly standalone; override `--accent-2` there to re-skin.

## Page → family map

| # | page | family |
|---|---|---|
| 1 | Cover | `cover-split` |
| 2 | Contents | `toc` |
| 3 | Digits in Numbers | `hero-number` |
| 4 | Key Features | `image-grid` |
| 5 | Market Penetration | `chart-bars` |
| 6 | Section · Vision | `section-break` |
| 7 | Client Voice | `quote-portrait` |
| 8 | Next Steps | `roadmap` |
| 9 | Findings · Detail | `three-column` |
| 10 | Retention Curve | `chart-trend` |
| 11 | Process | `flow-pipeline` |
| 12 | Comparison | `table` |

**Family gap:** none material — every source page mapped to an existing family. Page 8's "Today / Next month / This quarter" band uses `roadmap`'s NOW/NEXT/LATER structure.

Each folder carries `index.html`, scoped `style.css` (`.tpl-product-pitch`), and this README.
