import { dirname, join, resolve } from "node:path"
import { readFileSync, readdirSync } from "node:fs"
import assert from "node:assert"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const appShell = readFileSync(join(here, "layout", "AppShell.tsx"), "utf8")
const artifactView = readFileSync(join(here, "output", "ArtifactView.tsx"), "utf8")
const artifactCard = readFileSync(join(here, "chat", "ArtifactChatCard.tsx"), "utf8")
const main = readFileSync(join(here, "main.tsx"), "utf8")
const settingsContext = readFileSync(join(here, "state", "SettingsContext.tsx"), "utf8")
const outAssetsDir = resolve(here, "../../../out/renderer/assets")

// 1. AppShell lazy imports + Suspense
for (const name of [
  "ActivityPage",
  "MarketplacePage",
  "MarketPage",
  "LibraryPage",
  "SettingsPanel",
  "BotConfigView",
  "CreateBotModal",
  "OutputPanel",
]) {
  assert(
    new RegExp(`const\\s+${name}\\s*=\\s*lazy\\(`).test(appShell),
    `AppShell missing lazy import for ${name}`,
  )
}
assert(appShell.includes("<Suspense fallback={null}>"), "AppShell missing <Suspense fallback={null}>")

// 2. ArtifactView & ArtifactChatCard lazy-load PdfViewer / PdfThumb
assert(/const\s+PdfViewer\s*=\s*lazy\(/.test(artifactView), "ArtifactView missing lazy PdfViewer")
assert(artifactView.includes("<Suspense fallback={<Spin />}>"), "ArtifactView missing Suspense around PdfViewer")
assert(!/import\s*\{[^}]*PdfViewer[^}]*\}\s*from/.test(artifactView), "ArtifactView still statically imports PdfViewer")

assert(/const\s+PdfThumb\s*=\s*lazy\(/.test(artifactCard), "ArtifactChatCard missing lazy PdfThumb")
assert(artifactCard.includes("<Suspense fallback={null}><PdfThumb"), "ArtifactChatCard missing Suspense around PdfThumb")
assert(!/import\s*\{[^}]*PdfThumb[^}]*\}\s*from/.test(artifactCard), "ArtifactChatCard still statically imports PdfThumb")

// 3. main.tsx uses precomputed theme configs instead of inline theme={{ ... }}
assert(!main.includes("theme={{ algorithm, token, components }}"), "main.tsx still inlines theme object")
assert(main.includes("darkThemeConfig") && main.includes("lightThemeConfig"), "main.tsx missing precomputed theme configs")

// 4. SettingsContext memoizes Provider value
assert(settingsContext.includes("useMemo("), "SettingsContext missing useMemo for Provider value")

// 5. Built renderer output has split chunks and keeps pdfjs/pdf.worker off initial load
const jsFiles = readdirSync(outAssetsDir).filter((f) => f.endsWith(".js"))
assert(jsFiles.length > 10, `expected >10 JS chunks, got ${jsFiles.length}`)
assert(jsFiles.some((f) => f.startsWith("PdfViewer-")), "PdfViewer was not split into its own chunk")

const indexHtml = readFileSync(resolve(here, "../../../out/renderer/index.html"), "utf8")
const initialJsFiles = []
for (const m of indexHtml.matchAll(/\.\/assets\/([^"]+\.js)/g)) {
  if (m[1]) initialJsFiles.push(m[1])
}
assert(initialJsFiles.length > 0, "index.html must reference at least one initial JS chunk")

let totalBytes = 0
for (const jsFile of initialJsFiles) {
  const text = readFileSync(resolve(outAssetsDir, jsFile), "utf8")
  totalBytes += Buffer.byteLength(text)
  assert(!text.includes("pdf.worker"), `Initial chunk ${jsFile} contains pdf.worker`)
}
console.log(`PASS rendererSplit.selfcheck.mjs (${jsFiles.length} chunks, initial=${(totalBytes / 1024).toFixed(1)} kB, PdfViewer split out)`)
