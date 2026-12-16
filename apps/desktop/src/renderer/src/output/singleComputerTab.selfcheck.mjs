import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const rendererSrc = join(here, "..")
const pluginsDir = join(here, "..", "..", "..", "..", "resources", "plugins")

// Read i18n source as text and parse the locale data
const i18nSrc = readFileSync(join(rendererSrc, "i18n", "i18n.ts"), "utf8")

// Helper to extract locale strings from i18n.ts source
function extractLocaleString(locale, key) {
  // For zh and en, they are defined as named objects (zh: {...}, en: {...})
  // Find the start of the locale object
  const localeStartPattern = new RegExp(`const ${locale}: Record<MessageKey, string> = \\{`, 's')
  const localeStartMatch = i18nSrc.match(localeStartPattern)
  if (!localeStartMatch) return null
  
  // Find the end of this locale object by counting braces
  const startPos = localeStartMatch.index + localeStartMatch[0].length
  let braceCount = 1
  let pos = startPos
  while (pos < i18nSrc.length && braceCount > 0) {
    if (i18nSrc[pos] === '{') braceCount++
    if (i18nSrc[pos] === '}') braceCount--
    pos++
  }
  const localeObjStr = i18nSrc.slice(startPos, pos - 1)
  
  // Now search for the specific key within this locale object
  const keyPattern = new RegExp(`'${key.replace(/[-[\]/{}()*+?.^$|\\]/g, '\\$&')}'\\s*:\\s*'([^']+)'`)
  const keyMatch = localeObjStr.match(keyPattern)
  return keyMatch ? keyMatch[1] : null
}

// Mock t function for testing
function t(locale, key) {
  // Try direct extraction first
  const val = extractLocaleString(locale, key)
  if (val !== null) return val
  
  // Fallback: check if key exists in any locale
  const allLocales = ["en", "zh", "zh-hant", "ja", "ko", "es", "ru", "vi", "ar"]
  for (const loc of allLocales) {
    const v = extractLocaleString(loc, key)
    if (v !== null) return v
  }
  return null
}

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
  // Test desktopView.virtual.backToBrowser using both methods
  const zhVal = t("zh", "desktopView.virtual.backToBrowser")
  const enVal = t("en", "desktopView.virtual.backToBrowser")
  assert.equal(zhVal, "浏览器", `Expected zh backToBrowser to be 浏览器, got ${zhVal}`)
  assert.equal(enVal, "Browser", `Expected en backToBrowser to be Browser, got ${enVal}`)
})

// Additional test for output.* keys mentioned in the issue
check("1b. i18n output.browserTab/output.computerTab/output.computerUnavailable/output.browserHome exist", () => {
  const browserTabZh = t("zh", "output.browserTab")
  const computerTabZh = t("zh", "output.computerTab")
  const computerUnavailableZh = t("zh", "output.computerUnavailable")
  const browserHomeZh = t("zh", "output.browserHome")
  
  assert.ok(browserTabZh !== null, `output.browserTab should exist in zh, got: ${browserTabZh}`)
  assert.ok(computerTabZh !== null, `output.computerTab should exist in zh, got: ${computerTabZh}`)
  assert.ok(computerUnavailableZh !== null, `output.computerUnavailable should exist in zh, got: ${computerUnavailableZh}`)
  assert.ok(browserHomeZh !== null, `output.browserHome should exist in zh, got: ${browserHomeZh}`)
  
  // Verify they have actual values
  assert.equal(browserTabZh, "浏览器", `Expected browserTabZh to be 浏览器, got ${browserTabZh}`)
  assert.equal(computerTabZh, "电脑", `Expected computerTabZh to be 电脑, got ${computerTabZh}`)
  assert.ok(computerUnavailableZh.includes("Docker"), `Expected computerUnavailableZh to include Docker, got ${computerUnavailableZh}`)
  assert.equal(browserHomeZh, "主页", `Expected browserHomeZh to be 主页, got ${browserHomeZh}`)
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

check("3. OutputPanel has separate Browser & Computer buttons with computer availability check", () => {
  const src = readFileSync(join(here, "OutputPanel.tsx"), "utf8")
  // Separate browser button (GlobalOutlined) and computer button (DesktopOutlined)
  assert.ok(src.includes("GlobalOutlined"), "Browser button should use GlobalOutlined")
  assert.ok(src.includes("DesktopOutlined"), "Computer button should use DesktopOutlined")
  // Computer button disabled when unavailable OR no active session (orphan guard)
  assert.ok(src.includes("disabled={!computerAvailable || store.activeSessionId === null}"), "Computer button should be disabled when not available or no active session")
  // Browser button checks cap 8
  assert.ok(src.includes("browserTabs.length >= 8"), "Browser button should check tab cap")
  // Computer button dispatches openComputerTab
  assert.ok(src.includes("ui/openComputerTab"), "Computer button should dispatch openComputerTab")
})

check("4. Browser multi-tab keeps multiple tabs in openedBrowserTabs & workspaceTabOrder", async () => {
  // Import the reducer dynamically from SessionContext.tsx
  const modulePath = join(here, "..", "state", "SessionContext.tsx")
  const sessionContextContent = readFileSync(modulePath, "utf8")
  
  // Verify that ui/openBrowserTab case exists and handles multi-tab appending
  assert.ok(sessionContextContent.includes('case \'ui/openBrowserTab\':'), "SessionContext should have ui/openBrowserTab case")
  assert.ok(sessionContextContent.includes('openedBrowserTabs: [...list, action.tab]'), "ui/openBrowserTab should append to openedBrowserTabs")
  assert.ok(sessionContextContent.includes('appendTab(ensureOrder(s, tabs), { kind: \'browser\', id: action.tab.id })'), "ui/openBrowserTab should update workspaceTabOrder")
  
  // Verify that ui/openComputerTab case exists and handles deduplication per bot
  assert.ok(sessionContextContent.includes('case \'ui/openComputerTab\':'), "SessionContext should have ui/openComputerTab case")
  assert.ok(sessionContextContent.includes('row.openedComputerBotId !== action.botId'), "ui/openComputerTab should check for existing botId in other sessions")
  assert.ok(sessionContextContent.includes('openedComputerBotId: null'), "ui/openComputerTab should clear other sessions\' openedComputerBotId")
  
  // Simulate browser tab appending behavior by checking the code logic
  // The reducer should handle:
  // 1. Updating existing tab if same id exists
  // 2. Appending new tab if id doesn\'t exist
  assert.ok(sessionContextContent.includes('existingIdx = list.findIndex((t) => t.id === action.tab.id)'), "ui/openBrowserTab should check for existing tab")
  assert.ok(sessionContextContent.includes('updatedList[existingIdx] = { ...updatedList[existingIdx], title: action.tab.title || updatedList[existingIdx].title, url: action.tab.url || updatedList[existingIdx].url }'), "ui/openBrowserTab should update existing tab")
})

check("5. DesktopViewPanel has no ft-desktop-view-mode toggle, renders nav bar & IME proxy", () => {
  const src = readFileSync(join(here, "DesktopViewPanel.tsx"), "utf8")
  // No mode toggle button
  assert.ok(!src.includes("ft-desktop-view-mode"), "Should not have ft-desktop-view-mode class")
  // Has nav bar
  assert.ok(src.includes("ft-desktop-view-nav"), "Should render ft-desktop-view-nav")
  assert.ok(src.includes("ArrowLeftOutlined"), "Nav should have Back button")
  assert.ok(src.includes("ArrowRightOutlined"), "Nav should have Forward button")
  assert.ok(src.includes("ReloadOutlined"), "Nav should have Reload button")
  assert.ok(src.includes("HomeOutlined"), "Nav should have Home button")
  // Has IME proxy textarea
  assert.ok(src.includes("ft-desktop-view-ime"), "Should render ft-desktop-view-ime textarea")
  // Forwards mouse-move even when buttons === 0
  assert.ok(src.includes("mouse-move"), "Should forward mouse-move")
})

check("6. AppShell 2-step collapse check stays green", () => {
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

if (failed > 0) {
  process.exit(1)
}

