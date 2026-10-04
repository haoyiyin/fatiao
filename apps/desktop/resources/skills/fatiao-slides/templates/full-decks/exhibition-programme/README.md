# exhibition-programme

An 8-page art-biennale programme deck: cover with a date rail and a four-column colophon foot, a manifesto pull-quote, a five-strand programme spread, a chapter divider on a giant serif numeral, a public-attendance data page (two hero stats + a five-year bar ranking), a curator's note, a dense public-calendar ledger, and a mirrored colophon close.

Decomposed from the `biennale-yellow` template (beautiful-html-templates): warm parchment paper, one solar-yellow signature bloom, deep indigo ink, Instrument Serif display over Archivo body, hairline ink rules and no rounded corners or shadows.

**Use when:** an exhibition, biennale, festival, arts-institution season, design conference, literary programme or studio annual that should read like a quiet museum brochure rather than a business deck. Swap the copy, keep the structure.
**Feel:** literary, atmospheric, considered, Dutch-editorial.
**Theme:** pairs with the `biennale-sun` theme (`assets/themes/biennale-sun.css`) — the same parchment + solar-yellow + indigo palette and Instrument Serif / Archivo pairing. The deck's `style.css` re-declares those tokens under `.tpl-exhibition-programme` so it also renders correctly standalone; override `--accent` there to re-skin.

## Families

| page | source | fatiao family |
|---|---|---|
| 1 | Cover | `cover-split` |
| 2 | Manifesto | `quote-large` |
| 3 | Programme strands | `asym-2-1` |
| 4 | Chapter divider | `section-break` |
| 5 | Attendance data | `chart-bars` |
| 6 | Curator quote | `big-quote` |
| 7 | Public calendar | `table` |
| 8 | Colophon | `cta-closing` |

Each folder carries `index.html`, scoped `style.css` (`.tpl-exhibition-programme`), and this README.
