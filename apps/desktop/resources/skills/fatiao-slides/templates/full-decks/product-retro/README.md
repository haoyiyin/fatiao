# product-retro

Ten-slide retro-arcade product deck: split cover, mission brief (thesis + evidence), four
"engines" feature grid, a five-bar growth chart, a resource-allocation meter grid, a
four-phase development roadmap, a four-cell platform-vitals row, a pull quote, a three-tier
pricing table and a closing call to action.

Decomposed from the `8-bit-orbit` template (beautiful-html-templates): a deep cosmic-navy
void lit by cyan, hot pink and high-key yellow, arch display type over Inter body, and
hard-edged 2px borders standing in for the source's pixel-stack shadows (the export-safe
lint forbids `box-shadow`).

**Use when:** a gaming pitch, hackathon demo, web3/indie product launch, developer-tools or
synthwave brand deck that wants to feel like a CRT screen at 2am.
**Feel:** geeky, neon, unmistakably digital, intentionally lo-fi.
**Theme:** pairs with the `orbit-neon` theme (`assets/themes/orbit-neon.css`) — the same
void/cyan/pink palette and Archivo Black + Inter pairing. The deck's `style.css` re-declares
those tokens under `.tpl-product-retro`, so it renders correctly standalone; override
`--accent` there to re-skin.

Families used (from `references/layouts.md`): `cover-split` (1), `asym-2-1` (2), `kpi-row`
(3, 5, 7), `chart-bars` (4), `timeline-h` (6), `quote-large` (8), `three-column` (9),
`cta-closing` (10). Page 3's four-feature grid is the closest shipped family (`kpi-row`
implemented as cards) — no new family was invented.

Each folder carries `index.html`, scoped `style.css` (`.tpl-product-retro`), and this README.
