# founder-demo-day

A 10-slide founder / platform pitch: cover with a city index, the platform thesis, quarterly
growth metrics, four core services, the featured programme, the application process,
market share with a donut, a statement with four proof points, a pricing comparison and a
closing contact card.

Decomposed from the `raw-grid` template (beautiful-html-templates): a white ground with
ink-black 3px structure, flat pink and sage colour blocks and a heavy Space Grotesk display.

**Use when:** a startup pitch, accelerator demo day, founder pitch, indie product launch, brand
deck or creator portfolio that should feel direct and graphic-confident.
**Feel:** raw, punchy, no-nonsense.
**Theme:** pairs with the `rawgrid-offset` theme (`assets/themes/rawgrid-offset.css`) — the same
white + ink + pink/sage palette. The deck's `style.css` re-declares those tokens under
`.tpl-founder-demo-day` so it also renders correctly standalone; override `--accent` there to
re-skin. (The source used 6px offset card shadows; this decomposition keeps the hard 3px rules
and colour blocks — offset shadows do not survive the PPTX export and are rejected by the H2
gate, so the border carries the brutalist weight instead.)

Each folder carries `index.html`, scoped `style.css` (`.tpl-founder-demo-day`), and this README.
