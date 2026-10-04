# intelligence-brief

An 18-page quarterly strategic brief: cover, chapter break, thesis statement, positioning split, three metrics, a pull quote, five principles, a current-vs-proposed compare, a dated sequence, a two-column argument, a second statement, a closing CTA, a bar chart, a four-step process, a category breakdown, a five-level hierarchy, a four-stop timeline and an operating cycle.

Decomposed from the `signal` template (beautiful-html-templates): a deep editorial navy and a warm cream paper surface used interchangeably, with antique gold as the only accent (rules, italic emphasis, numerals), Playfair/Serif display over Inter body and IBM Plex Mono chrome, hairline separators and an invisible 80px grid texture on the dark slides. The source is a placeholder system deck — its copy is `[Category] · [Topic]`-style brackets — so this deck carries authored briefing copy on the same page structure.

**Use when:** an investor or board update, consulting deliverable, legal/policy brief, academic readout or advisory pitch that should read quietly authoritative.
**Feel:** sober, considered, institutional, literary.
**Theme:** pairs with the `gilt-briefing` theme (`assets/themes/gilt-briefing.css`) — the same navy/cream/gold palette and serif/sans/mono ladder. The deck's `style.css` re-declares those tokens under `.tpl-intelligence-brief` so it also renders correctly standalone; override `--accent` / `--bg` there to re-skin.

Family map (source page → fatiao family): 1 `cover-split` · 2 `section-break` · 3 `quote-large` · 4 `asym-2-1` · 5 `kpi-row` · 6 `quote-large` · 7 `todo-checklist` · 8 `pros-cons` · 9 `timeline-vertical` · 10 `pros-cons` · 11 `quote-large` · 12 `cta` · 13 `chart-bars` · 14 `process-steps` · 15 `chart-bars` · 16 `pyramid` · 17 `timeline-h` · 18 `flow-pipeline`.

Each folder carries `index.html`, scoped `style.css` (`.tpl-intelligence-brief`), and this README.
