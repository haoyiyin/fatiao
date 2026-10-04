# studio-brief

Ten-slide product brief / studio-credentials deck: split cover, a one-line thesis
section break, a design-principle page (claim + three specs), a material-detail page with a
product-image frame, three headline numbers, a pull quote, a four-principle "why it matters"
grid, a weighted before/after compare, a lifespan bar chart and a closing "ready to build"
CTA.

Decomposed from the `mat` template (beautiful-html-templates): a dark forest-sage field warmed
by a low wood-brown glow, cream type floating directly on the canvas, a single burnt-orange
accent, and Space Grotesk display over Inter body.

**Use when:** design-studio credentials, an architecture/interior brand, ceramics/craft/
furniture, or an advisory deliverable that should feel tactile and considered rather than
digital-cool.
**Feel:** warm, design-led, intentional, mid-century.
**Theme:** pairs with the `sage-grain` theme (`assets/themes/sage-grain.css`) — the same
sage/bone/orange palette and Space Grotesk + Inter pairing. The deck's `style.css` re-declares
those tokens under `.tpl-studio-brief`; override `--accent` there to re-skin.

Families used (from `references/layouts.md`): `cover-split` (1), `section-break` (2),
`asym-2-1` (3), `bleed-image` (4, placeholder frame), `kpi-row` (5), `quote-large` (6),
`process-steps` (7), `compare-weighted` (8), `chart-bars` (9), `cta-closing` (10). The
`[Product Image]` placeholder is a bordered frame, not a remote image.

Each folder carries `index.html`, scoped `style.css` (`.tpl-studio-brief`), and this README.
