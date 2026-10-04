# research-synthesis

A 16-page user-research synthesis readout: cover and chapter divider, a key-finding statement, a behaviour split with an image plate, a three-metric band, a five-item recommendation list, a current-vs-proposed comparison, a participant pull-quote on a dark ground, a two-column dense analysis, a 90-day retention bar chart, the four-step research method, a participant-breakdown donut, a vertical study timeline, the design-thinking cycle, an analysis-hierarchy pyramid and an end-notes page.

Decomposed from the `monochrome` template (beautiful-html-templates): ivory ledger paper with all-ink type — Jost light display, Lora italic quotes, JetBrains Mono chrome and no chromatic accent at all. The system runs on typography, hairline rules and white space.

**Use when:** a user-research synthesis, white paper, longform report, academic or policy brief, advisory deliverable, or any bilingual EN/CN deck whose words should be the only thing on the page. Swap the copy, keep the structure.
**Feel:** restrained, literary, archival, honest.
**Theme:** pairs with the `ivory-ledger` theme (`assets/themes/ivory-ledger.css`) — the same ivory + all-ink palette and Jost / Lora pairing. The deck's `style.css` re-declares those tokens under `.tpl-research-synthesis` so it also renders correctly standalone; override `--accent` there to change the (monochrome) accent.

## Families

| page | source | fatiao family |
|---|---|---|
| 1 | Cover | `cover` |
| 2 | Context chapter | `section-break` |
| 3 | Key finding | `quote-large` |
| 4 | User behavior | `asym-2-1` |
| 5 | By the numbers | `kpi-row` |
| 6 | Recommendations | `steps-vertical` |
| 7 | Current vs proposed | `pros-cons` |
| 8 | Participant voice | `big-quote` |
| 9 | Analysis | `comparison` |
| 10 | Retention chart | `chart-bars` |
| 11 | Methodology | `flow-pipeline` |
| 12 | Participant breakdown | `chart-pie` |
| 13 | Study timeline | `timeline-vertical` |
| 14 | Design process | `process-steps` |
| 15 | Analysis hierarchy | `pyramid` |
| 16 | End notes | `cta-closing` |

Each folder carries `index.html`, scoped `style.css` (`.tpl-research-synthesis`), and this README.
