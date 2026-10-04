# classroom-planner

A 10-slide cheerful planner: title, a framed welcome list, a five-day weekly grid, a vertical daily schedule, a subject bar chart, four focus-area cards, a pull quote, a four-person team row, a three-step process, and a topic-distribution donut.

Decomposed from the `daisy-days` template (beautiful-html-templates): a warm cream ground, a pastel rainbow (mint, lavender, peach, sky, soft pink, butter, coral), 3px ink outlines with chunky 6px offset shadows and generous 20–28px radii. Space Grotesk display over Inter body.

**Use when:** education and classroom content, a kids/family or wellness program, a community workshop, a creator portfolio for craft/illustration, a team kickoff or any warm, friendly, joyful moment.
**Feel:** cheerful, soft, encouraging, handmade.
**Theme:** pairs with the `chalk-pastel` theme (`assets/themes/chalk-pastel.css`) — the same cream ground + pastel fills + ink-outline language. The deck's `style.css` re-declares those tokens under `.tpl-classroom-planner` so it also renders correctly standalone; override `--accent` there to re-skin.

## Page → family map

| # | page | family |
|---|---|---|
| 1 | Title | `cover` |
| 2 | Welcome to Today | `bullets` |
| 3 | A Look at the Week | `timeline-h` |
| 4 | Today's Schedule | `timeline-vertical` |
| 5 | Activity Breakdown | `chart-bars` |
| 6 | Key Focus Areas | `kpi-grid` |
| 7 | A Note | `quote-large` |
| 8 | Our Team | `image-grid` |
| 9 | How It Works | `process-steps` |
| 10 | Topic Distribution | `chart-pie` |

**Family gaps:** page 3 (a 5-column weekly planner, each column a titled list) has no scheduling-grid family — `timeline-h` carries the parallel columns. Page 8 (a row of people) has no team family; `image-grid` is the closest. Page 10's donut has no dedicated ring family; `chart-pie` is the closest.

Each folder carries `index.html`, scoped `style.css` (`.tpl-classroom-planner`), and this README.
