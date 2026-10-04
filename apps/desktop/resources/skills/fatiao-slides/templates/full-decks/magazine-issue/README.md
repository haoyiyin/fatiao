# magazine-issue

An 8-page literary magazine issue: cover with a keyword tag cloud, a manifesto split, eight loosely-held principles, a headline figure with a four-segment breakdown, a five-stop trajectory, a composition chart, a pull quote with three short reads, and a colophon.

Decomposed from the `editorial-tri-tone` template (beautiful-html-templates): three hex values only — blush pink, golden butter and deep burgundy — with Playfair/Instrument-serif display over Inter body and JetBrains Mono chrome, pills as the universal tag, and a season/issue structure. The source pages that carried placeholder copy were given real editorial copy on the same structure; the real copy (the principle titles, the trajectory milestones) is kept.

**Use when:** an editorial or magazine pitch, fashion/lifestyle brand deck, cultural programme or art-direction review that should read like a considered issue rather than a slide deck.
**Feel:** literary, warm, considered, stylish.
**Theme:** pairs with the `tritone-blush` theme (`assets/themes/tritone-blush.css`) — the same burgundy/pink/butter palette and serif/sans pairing. The deck's `style.css` re-declares those tokens under `.tpl-magazine-issue` so it also renders correctly standalone; override `--accent` / `--accent-2` there to re-skin.

Family map (source page → fatiao family): 1 `cover` · 2 `asym-2-1` · 3 `todo-checklist` · 4 `hero-number` · 5 `timeline-h` · 6 `chart-trend` · 7 `big-quote` · 8 `table-sparse`.

Each folder carries `index.html`, scoped `style.css` (`.tpl-magazine-issue`), and this README.
