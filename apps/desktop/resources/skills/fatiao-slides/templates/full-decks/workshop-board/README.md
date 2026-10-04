# workshop-board

A 10-page post-it whiteboard deck: cover, a big statement, a two-column discovery/solution spread, a quarterly-growth bar chart with a legend, three feature notes, a three-phase vertical timeline, an image-plus-text spotlight, a distribution donut with key statistics, a before/after comparison and a closing note cluster.

Decomposed from the `scatterbrain` template (beautiful-html-templates): off-white paper with a full pastel sticky-note palette (yellow, blue, pink, green, orange), ink-brown text, Playfair Display over Inter, flat notes pinned at small angles.

**Use when:** a brainstorm, workshop, design-thinking session, creative-agency credential or ideation pitch that should read as in-progress thinking rather than polished conclusions.
**Feel:** playful, warm, messy-on-purpose.
**Theme:** pairs with the `corkboard-pastel` theme (`assets/themes/corkboard-pastel.css`) — the same paper + pastel palette and Playfair / Inter pairing. The deck's `style.css` re-declares those tokens under `.tpl-workshop-board` (including the `--sticky-*` fills) so it also renders correctly standalone; override those tokens there to re-skin.

Page → fatiao family: `cover`, `quote-large`, `two-column`, `chart-bars`, `process-steps`, `timeline-vertical`, `image-text-split`, `chart-pie`, `pros-cons`, `cta-closing`.

Each folder carries `index.html`, scoped `style.css` (`.tpl-workshop-board`), and this README.
