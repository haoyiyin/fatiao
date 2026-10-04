# studio-readout

An eight-page quarterly review: cover, a five-topic agenda, one big statement, a two-column spread with an image placeholder, a grouped bar chart (this year vs last year), a four-step plan, three KPI numbers and a three-point summary closer.

Decomposed from the `editorial-forest` template (beautiful-html-templates): warm cream paper, deep forest green, a dusty-pink accent and an ink serif — Cormorant Garamond display over Noto Serif body, JetBrains Mono kickers. Quiet, considered, unhurried.

**Use when:** a quarterly review, internal readout, studio update or research recap that should feel like a considered editorial rather than a sales deck.
**Feel:** literary, thoughtful, low-pressure.
**Theme:** pairs with the `pine-blush` theme (`assets/themes/pine-blush.css`) — the same cream + forest + blush palette and Cormorant / Noto Serif pairing. The deck's `style.css` re-declares those tokens under `.tpl-studio-readout` so it also renders correctly standalone; override `--accent` there to re-skin.

Page → fatiao family: `cover`, `agenda`, `quote-large`, `image-text-split`, `chart-bars`, `process-steps`, `kpi-row`, `cta`.

Each folder carries `index.html`, scoped `style.css` (`.tpl-studio-readout`), and this README.
