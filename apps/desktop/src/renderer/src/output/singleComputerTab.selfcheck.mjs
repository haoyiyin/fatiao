import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const rendererSrc = join(here, "..")
const pluginsDir = join(here, "..", "..", "..", "..", "resources", "plugins")

const { reducer } = await import("../state/SessionContext.tsx")
const { t } = await import("../i18n/i18n.ts")

let passed = 0
let failed = 0
function check(label, fn) {
  try {
    fn()
    console.log("ok  ", label)
    passed++
  } catch (e) {
    console.error("FAIL", label, "\n    ", e?.message ?? e)
    failed++
  }
}

check("1. i18n backToBrowser is 浏览器 / Browser", () => {
  assert.equal(t("zh", "desktopView.virtual.backToBrowser"), "浏览器")
  assert.equal(t("en", "desktopView.virtual.backToBrowser"), "Browser")
})

const expectedLocales = {
  "zh-hant": "瀏覽器",
  ja: "ブラウザ",
  ko: "브라우저",
  es: "Navegador",
  ru: "Браузер",
  vi: "Trình duyệt",
  ar: "المتصفح",
}
for (const [loc, expected] of Object.entries(expectedLocales)) {
  check(`2. locale-${loc} backToBrowser === ${expected}`, () => {
    const raw = JSON.parse(readFileSync(join(pluginsDir, `locale-${loc}`, "hostLocales.json"), "utf8"))
    assert.equal(raw[loc]["desktopView.virtual.backToBrowser"], expected)
  })
}

check("3. OutputPanel selects existing computer tab instead of creating a 2nd", () => {
  const src = readFileSync(join(here, "OutputPanel.tsx"), "utf8")
  assert.match(src, /if\s*\(browserTabs\.length\s*>\s*0\)/)
  assert.match(src, /ui\/selectBrowserTab/)
  assert.equal(src.includes("browserTabs.length >= 8"), false)
})

check("4. SessionContext ui/openBrowserTab enforces single computer tab per session", () => {
  const baseStore = {
    version: 3,
    activeSessionId: "s1",
    sessions: [
      {
        id: "s1",
        title: "Test",
        createdAt: 1,
        updatedAt: 1,
        messages: [],
        artifacts: [],
        openedBrowserTabs: [
          { id: "tab-legacy-1", title: "Old1", url: "https://a.example" },
          { id: "tab-legacy-2", title: "Old2", url: "https://b.example" },
        ],
        workspaceTabOrder: [
          { kind: "browser", id: "tab-legacy-1" },
          { kind: "workspace", id: "/ws/1" },
          { kind: "browser", id: "tab-legacy-2" },
        ],
      },
    ],
    openedArtifacts: [],
    activeArtifactId: null,
  }
  const s1 = reducer(baseStore, {
    type: "ui/openBrowserTab",
    sessionId: "s1",
    tab: { id: "tab-new", title: "New", url: "https://new.example" },
  })
  const row1 = s1.sessions[0]
  assert.equal(row1.openedBrowserTabs.length, 1)
  assert.equal(row1.openedBrowserTabs[0].id, "tab-new")
  assert.equal(row1.activeBrowserTabId, "tab-new")
  const browserOrderEntries = row1.workspaceTabOrder.filter((e) => e.kind === "browser")
  assert.equal(browserOrderEntries.length, 1)
  assert.equal(browserOrderEntries[0].id, "tab-new")
  // Opening a second different id replaces rather than appends
  const s2 = reducer(s1, {
    type: "ui/openBrowserTab",
    sessionId: "s1",
    tab: { id: "tab-third", title: "Third", url: "https://third.example" },
  })
  const row2 = s2.sessions[0]
  assert.equal(row2.openedBrowserTabs.length, 1)
  assert.equal(row2.openedBrowserTabs[0].id, "tab-third")
  assert.equal(row2.workspaceTabOrder.filter((e) => e.kind === "browser").length, 1)
})

check("5. AppShell handleCollapseOutput steps back from maximized before closing", () => {
  const src = readFileSync(join(rendererSrc, "layout", "AppShell.tsx"), "utf8")
  const idxFn = src.indexOf("const handleCollapseOutput = useCallback(")
  assert.ok(idxFn > 0)
  const body = src.slice(idxFn, idxFn + 900)
  const idxExpandCheck = body.indexOf("if (rightExpanded)")
  const idxOpenedMap = body.indexOf("setOpenedMap(")
  assert.ok(idxExpandCheck > 0 && idxOpenedMap > idxExpandCheck, "rightExpanded un-maximize must run before closing openedMap")
  assert.match(body.slice(idxExpandCheck, idxOpenedMap), /setRightExpanded\(false\)[\s\S]*return/)
})

console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`)
process.exitCode = failed === 0 ? 0 : 1
