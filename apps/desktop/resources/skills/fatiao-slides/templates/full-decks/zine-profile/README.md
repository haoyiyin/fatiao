# zine-profile

A 10-page riso-zine company profile: a hero title with a hand-drawn plate, a split mission page with a hero stat, a centred founding statement, an at-a-glance info grid, a full visual Q3 target stamp, a two-column editorial roadmap with a drop cap, a three-item core-values row, a capability collage, an RSVP card and a hand-lettered closing.

Decomposed from the `retro-zine` template (beautiful-html-templates): warm khaki paper, one saturated forest-green ink, ink-black structure, Bebas Neue condensed display over Space Grotesk with Caveat hand notes, layered like a two-colour riso print.

**Use when:** an indie zine or small-batch launch, a music or arts brand, a creator portfolio, a community or cultural deck — or any deck that wants printed, handmade warmth instead of digital polish. Swap the copy, keep the structure.
**Feel:** crafted, lo-fi, warm-retro, intentional.
**Theme:** pairs with the `riso-khaki` theme (`assets/themes/riso-khaki.css`) — the same khaki + forest-green palette and Bebas Neue / Space Grotesk / Caveat pairing. The deck's `style.css` re-declares those tokens under `.tpl-zine-profile` so it also renders correctly standalone; override `--accent` there to re-skin.

## Deviations from the source

- The source's SVG grain / paper-noise overlay (a `mix-blend-mode` layer) is dropped: H2 forbids `mix-blend-mode` and external images in slide markup. The khaki ground + layered cards carry the printed feel instead.
- The source's `line-height:0.85–0.9` on 140–200px display type is raised to `1.16` for export safety (H3: giant type needs `line-height ≥ 1.15` or the Office renderer overlaps the lines).

## Families

| page | source | fatiao family |
|---|---|---|
| 1 | Hero title | `cover-split` |
| 2 | Mission split | `asym-2-1` |
| 3 | Statement | `quote-large` |
| 4 | At a glance | `kpi-row` |
| 5 | Q3 target | `bleed-image` |
| 6 | Product roadmap | `comparison` |
| 7 | Core values | `process-steps` |
| 8 | Capabilities | `mosaic` |
| 9 | RSVP | `todo-checklist` |
| 10 | Closing | `cta-closing` |

Each folder carries `index.html`, scoped `style.css` (`.tpl-zine-profile`), and this README.
