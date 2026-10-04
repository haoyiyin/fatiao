# product-catalogue

An 8-slide vintage product catalogue: a ribboned cover, a studio manifesto, a four-product catalogue grid with spec sheets, a striped note spread, an output-by-year bar chart with two headline stats, a reader-letter quote, a release-schedule ledger, and a colophon closing.

Decomposed from the `sakura-chroma` template (beautiful-html-templates): a warm cream paper ground, dark warm-brown ink, a six-colour primary palette (red, pink, orange, yellow, green, blue) used as flat blocks and diagonal ribbons, and condensed heavy display type with JIS-style spec rows. Archivo Black display over Inter body with JetBrains Mono captions.

**Use when:** a product launch or catalogue, an indie hardware or analog-studio brand deck, a music-label release schedule, a magazine/zine pitch, a creative-studio annual report or any deck that should feel like a printed product package.
**Feel:** retro, tactile, playful, product-page.
**Theme:** pairs with the `cassette-cream` theme (`assets/themes/cassette-cream.css`) — the same paper + brown-ink + primary-colour language. The deck's `style.css` re-declares those tokens under `.tpl-product-catalogue` so it also renders correctly standalone; override `--accent` there to re-skin.

## Page → family map

| # | page | family |
|---|---|---|
| 1 | Cover | `cover-split` |
| 2 | Manifesto | `big-quote` |
| 3 | The 2026 Catalogue | `image-grid` |
| 4 | Note (stripe spread) | `quote-large` |
| 5 | Output, by Year | `chart-bars` |
| 6 | Reader Letter | `quote-portrait` |
| 7 | Release Schedule | `table` |
| 8 | Colophon | `cta-closing` |

**Family gaps:** page 3 (four product cards with spec rows) has no product-card family — `image-grid` carries the 2×2 card grid, with the spec sheet as its own inline block. The diagonal-ribbon cover is expressed by the theme + scoped CSS rather than a dedicated family.

Each folder carries `index.html`, scoped `style.css` (`.tpl-product-catalogue`), and this README.
