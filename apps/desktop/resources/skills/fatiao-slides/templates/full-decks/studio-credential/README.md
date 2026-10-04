# studio-credential

An 8-page creative-studio credential deck: a poster title with a switch graphic, a chapter opener, a 2×2 figure grid, an isometric diagram with a layer legend, a seven-quarter bar chart, a four-step process row, a three-option comparison table, and a stamped closing card.

Decomposed from the `creative-mode` template (beautiful-html-templates): a warm cream canvas, hard 4px ink borders, flat colour-blocking and a loud four-colour accent set (forest green / hot pink / burnt orange / mustard) under Archivo Black display. No gradients, no rounded cards, no shadows.

**Use when:** a creative agency pitch, design-studio credentials, an ad-shop review, a brand or art-direction readout — or any tech/research deck that wants to lead with taste rather than convention. Swap the copy, keep the structure.
**Feel:** graphic, confident, playful, design-led.
**Theme:** pairs with the `cream-riot` theme (`assets/themes/cream-riot.css`) — the same cream + four-colour palette and Archivo Black / Space Grotesk pairing. The deck's `style.css` re-declares those tokens under `.tpl-studio-credential` so it also renders correctly standalone; override `--accent` there to re-skin.

## Families

| page | source | fatiao family |
|---|---|---|
| 1 | Title | `cover-split` |
| 2 | Section intro | `asym-2-1` |
| 3 | Stat grid 2×2 | `kpi-row` |
| 4 | Isometric diagram | `stack-layers` |
| 5 | Bar chart | `chart-bars` |
| 6 | Process flow | `process-steps` |
| 7 | Comparison table | `table` |
| 8 | Closing | `cta-closing` |

Each folder carries `index.html`, scoped `style.css` (`.tpl-studio-credential`), and this README.
