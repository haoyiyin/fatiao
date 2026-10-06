# open-slide export fixture

`fatiao-desktop-ai.html` + `assets/` are a **real** open-slide standalone HTML export, captured on
2026-10-07 from the 3-page deck the packaged-app E2E at
`/tmp/e2e-linux-root2/sessions/20261007044046/fatiao-deck/slides/fatiao-desktop-ai/index.tsx`
produced (topic「发条：桌面 AI 助手」).

How it was captured (no hand-editing):

1. `open-slide dev --port 5322` on that project (open-slide 2.0.1 / @open-slide/core 2.0.0).
2. In the live `/s/fatiao-desktop-ai` page, patched `URL.createObjectURL`, clicked the app's own
   「导出为 HTML」 menu item, and read the produced Blob back.
3. Unzipped the result: `<slideId>.html` + `assets/` (the 5 Geist woff2 files the export bundles).

Shape (what the capture + measure code must consume):

- `.os-stage` → `.os-frame[data-osd-canvas]` (1920×1080) → one `.os-page[data-idx="N"]` per page,
  pages `1..N-1` carry the `hidden` attribute until the runtime toggles them.
- 3 pages. Each page has real text blocks.

`assets/` is kept so font faces resolve when the fixture is loaded from disk (the capture script
serialises CSSOM `url(...)` as absolute `file://` URLs, which the measure window can then load).
