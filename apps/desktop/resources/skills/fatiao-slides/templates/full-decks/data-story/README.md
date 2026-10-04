# data-story · 数据叙事

8-slide data narrative: cover with the headline number, verdict-first summary, reading path, an 11-week
trend with the inflection point marked, a channel comparison bar chart, a conversion funnel, a
scatter + table for the correlation evidence, and three ranked actions.

White canvas with a single strong accent (`--accent` `#2f5bff`), oversized figures (up to 132px),
and five inline SVG figures — trend line + area, bars, funnel, scatter, plus a rendered table for the
same numbers. Every chart carries its real value in a `<text>` node or a `<table>`, so the numbers
survive the PDF/PPTX export.

**Use when:** 数据分析汇报, 增长复盘, metrics readouts where the job is to turn a table of numbers into
one argument (数据 → 洞察 → 结论).
**Feel:** the analyst who already did the work — claim first, evidence second, action last.
**Brand color:** override `--accent` / `--accent-2` / `--accent-3` in `style.css` to re-skin.
