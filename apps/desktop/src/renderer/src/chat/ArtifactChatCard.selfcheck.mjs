/**
 * Lane B — stacked thumbnail, never code.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/chat/ArtifactChatCard.selfcheck.mjs
 *
 * A slides entry with no dist / no registry must not take the renderer path that
 * calls `textCardThumbHtml`. `artifact:get` must skip `previewText` for
 * `…/slides/<id>/index.tsx`. Import must ship the card without awaiting the 20s
 * thumb. Mutations that re-enable previewText / drop the renderer gate / drop
 * the later fill must red by name.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const cardFile = join(here, 'ArtifactChatCard.tsx')
const ipcFile = join(here, '../../../main/artifact/ipc.ts')
const toolsFile = join(here, '../../../main/artifact/tools.ts')
const renderFile = join(here, '../../../main/artifact/deckThumbRender.ts')

const cardSrc = readFileSync(cardFile, 'utf8')
const ipcSrc = readFileSync(ipcFile, 'utf8')
const toolsSrc = readFileSync(toolsFile, 'utf8')
const renderSrc = readFileSync(renderFile, 'utf8')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

/** Same shape as the renderer helper (string-only; no fs). */
function isSlidesEntryPath(p) {
  if (!p) return false
  const nrm = String(p).replace(/\\/g, '/')
  return /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(nrm)
}

assert(isSlidesEntryPath('coffee-shop/slides/coffee/index.tsx') === true, 'posix slides entry is a slides path')
assert(isSlidesEntryPath('coffee-shop\\slides\\coffee\\index.tsx') === true, 'win32 slides entry is a slides path')
assert(isSlidesEntryPath('slides/coffee/index.tsx') === true, 'cwd-rooted slides entry is a slides path')
assert(isSlidesEntryPath('notes.txt') === false, 'plain text is not a slides path')
assert(isSlidesEntryPath('Component.tsx') === false, 'bare tsx is not a slides path')
assert(isSlidesEntryPath('proj/slides/x/main.tsx') === false, 'non-index tsx is not a slides path')
assert(isSlidesEntryPath('proj/index.tsx') === false, 'shallow index.tsx is not a slides path')
assert(isSlidesEntryPath(undefined) === false, 'missing path is not a slides path')

function checkCard(s) {
  const fails = []
  if (!/export function isSlidesEntryPath/.test(s)) fails.push('missing export function isSlidesEntryPath')
  if (!s.includes('slides\\/[^/]+\\/index\\.tsx')) {
    fails.push('isSlidesEntryPath lost slides/<id>/index.tsx shape')
  }
  if (!/pathFields\.some\(\(p\) => isSlidesEntryPath\(p\)\)/.test(s)) {
    fails.push('card never gates slides entries before docCardThumbHtml')
  }
  const gate = s.indexOf('pathFields.some((p) => isSlidesEntryPath(p))')
  const docCall = s.indexOf('docCardThumbHtml(v.content)')
  if (gate < 0 || docCall < 0 || gate > docCall) {
    fails.push('slides path gate is not before docCardThumbHtml(v.content) (code face still reachable)')
  }
  if (!s.includes("setHtmlSource({ html: '', kind: 'doc', sourcePath })") && !/setHtmlSource\(\{ html: isDeckArtifact \? htmlThumbText\(v\.content\) : '', kind: 'deck', sourcePath \}\)/.test(s)) {
    fails.push('slides miss-thumb path does not force empty html (skeleton)')
  }
  // Code-on-card stays unreachable: the branch may only reuse the payload's own html.
  if (/textCardThumbHtml|previewText/.test(s.slice(gate >= 0 ? gate : 0, docCall >= 0 ? docCall : s.length))) {
    fails.push('slides path gate can still reach a code/text face')
  }
  if (!s.includes('onArtifactChanged')) {
    fails.push('card does not re-read thumb on artifact:changed (B3 fill-in later)')
  }
  if (!s.includes("raw['thumbDataUrl']")) {
    fails.push('artifact:changed handler does not look for thumbDataUrl')
  }
  if (!/data-ft-artifact-save=\{artifact\.id\}/.test(s)) {
    fails.push('missing quick Save As button (data-ft-artifact-save)')
  }
  if (!/data-ft-artifact-ext=\{fileExt\}/.test(s)) {
    fails.push('missing file-extension badge (data-ft-artifact-ext)')
  }
  if (!s.includes('artifactSaveFile') || !s.includes('artifactExport')) {
    fails.push('quick Save As is not wired to artifactSaveFile/artifactExport')
  }
  if (!s.includes("t(locale, 'artifact.action.saveAs')")) {
    fails.push('quick Save As does not reuse artifact.action.saveAs')
  }
  if (!s.includes('htmlSource?.sourcePath ?? artifact.title')) {
    fails.push('file extension badge does not derive from sourcePath/title')
  }
  if (!s.includes('useSettings') || !/return settings\?\.locale \|\| 'zh'/.test(s)) {
    fails.push('card locale does not read settings with zh fallback')
  }
  return fails
}

const cardFails = checkCard(cardSrc)
assert(cardFails.length === 0, `ArtifactChatCard.tsx guards: ${cardFails.join('; ')}`)

/**
 * Lane D (qa14 D3) — a `deck` artifact takes the slide surface, never the doc/file face.
 *
 * The pptx import stores a `file` payload (the workspace entry) under `format: 'deck'`, so the
 * payload shape alone would pick `docCardThumbHtml` / the document skeleton. The format must win,
 * and the slides-entry branch must feed the card's own first-slide preview html to it.
 */
function checkDeckFace(s) {
  const fails = []
  if (!/const isDeckArtifact = artifact\.format === 'deck'/.test(s)) {
    fails.push('deck face is not driven by artifact.format')
  }
  if (!/const deckClass = isDeckArtifact \|\|/.test(s)) {
    fails.push('deck surface ignores the artifact format (payload-shape only)')
  }
  const gate = s.indexOf('pathFields.some((p) => isSlidesEntryPath(p))')
  if (gate < 0) {
    fails.push('missing slides-entry gate')
    return fails
  }
  const end = s.indexOf('return', gate)
  const body = s.slice(gate, end < 0 ? s.length : end)
  if (!/kind: 'deck'/.test(body)) {
    fails.push('slides-entry face does not use the deck surface')
  }
  if (!/isDeckArtifact \? htmlThumbText\(v\.content\) : ''/.test(body)) {
    fails.push('deck slides-entry card does not use its first-slide preview html')
  }
  return fails
}

const deckFails = checkDeckFace(cardSrc)
assert(deckFails.length === 0, `ArtifactChatCard.tsx deck face: ${deckFails.join('; ')}`)

function checkIpc(s) {
  const fails = []
  if (!s.includes('slides\\/[^/]+\\/index\\.tsx')) {
    fails.push('artifact:get does not skip previewText for slides-project entries')
  }
  if (!/if \(!slidesEntry\)/.test(s)) {
    fails.push('artifact:get lost the slidesEntry skip around readTextPreview')
  }
  if (!/content: \{ \.\.\.doc\.content, previewText \}/.test(s)) {
    fails.push('artifact:get does not attach previewText to the returned content')
  }
  if (!/imageMimeForExt/.test(s)) {
    fails.push('artifact:getImage missing image MIME helper')
  }
  if (!/case 'svg':\s*\n\s*return 'image\/svg\+xml'/.test(s)) {
    fails.push('image MIME helper does not map svg -> image/svg+xml')
  }
  if (!/thumbDataUrl/.test(s)) {
    fails.push('artifact:get missing read-path thumbDataUrl for image file cards')
  }
  return fails
}

const ipcFails = checkIpc(ipcSrc)
assert(ipcFails.length === 0, `ipc.ts previewText skip: ${ipcFails.join('; ')}`)

function checkTools(s) {
  const fails = []
  if (!s.includes('function scheduleSlidesThumbFill')) {
    fails.push('missing scheduleSlidesThumbFill (B3 fill-in later)')
  }
  if (!s.includes('scheduleSlidesThumbFill({')) {
    fails.push('import never schedules the later thumb fill')
  }
  const fnStart = s.indexOf('async function buildSlidesEntryCard')
  const fnEnd = s.indexOf('function scheduleSlidesThumbFill')
  if (fnStart < 0 || fnEnd < 0 || fnEnd <= fnStart) {
    fails.push('buildSlidesEntryCard / scheduleSlidesThumbFill layout missing')
  } else {
    const body = s.slice(fnStart, fnEnd)
    if (body.includes('renderSlidesProjectThumbnail')) {
      fails.push('buildSlidesEntryCard still awaits renderSlidesProjectThumbnail (import not snappy)')
    }
  }
  if (!s.includes('_slidesThumb')) {
    fails.push('slides entry no longer tags the card for later fill')
  }
  return fails
}

const toolsFails = checkTools(toolsSrc)
assert(toolsFails.length === 0, `tools.ts B3 guards: ${toolsFails.join('; ')}`)

function checkRender(s) {
  const fails = []
  if (!s.includes('openWorkspace')) fails.push('deckThumbRender never calls openWorkspace on miss')
  if (!s.includes('focus: false')) fails.push('openWorkspace thumb path must not steal focus')
  if (!s.includes('withExportTimeout')) fails.push('render is not time-bounded')
  if (!/if \(!source\)/.test(s)) fails.push('missing no-render-source degrade')
  if (!s.includes('process.versions.electron')) {
    fails.push('openWorkspace fallback is not Electron-gated (node selfchecks would spawn vite)')
  }
  return fails
}

const renderFails = checkRender(renderSrc)
assert(renderFails.length === 0, `deckThumbRender.ts B2 guards: ${renderFails.join('; ')}`)

const artifactDir = join(here, '../../../main/artifact')
const jiti = createJiti(artifactDir)
const { setArtifactDataRoot } = await jiti.import('./store.ts')
const { setSessionsDataRoot } = await jiti.import('../session/store.ts')
const { importSessionCwdFile } = await jiti.import('./tools.ts')
const { loadArtifact } = await jiti.import('./store.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-lane-b-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sessionId = 'sess_lane_b_1'
const cwd = join(root, 'sessions', '20261007', '230000')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(root, 'sessions'), { recursive: true })
writeFileSync(
  join(root, 'sessions', 'index.json'),
  JSON.stringify({
    version: 1,
    items: [
      {
        sessionId,
        relativeDir: '20261007/230000',
        createdDate: '20261007',
        folderName: '230000',
        createdAt: Date.now(),
      },
    ],
  }),
)

try {
  mkdirSync(join(cwd, 'coffee-shop', 'slides', 'coffee'), { recursive: true })
  writeFileSync(join(cwd, 'coffee-shop', 'open-slide.config.ts'), 'export default {}\n')
  writeFileSync(
    join(cwd, 'coffee-shop', 'slides', 'coffee', 'index.tsx'),
    "export const meta = { title: '咖啡店' }\nexport default function Slide() { return null }\n",
  )
  assert(!existsSync(join(cwd, 'coffee-shop', 'dist')), 'fixture has no dist/')

  const t0 = Date.now()
  const meta = await importSessionCwdFile({
    absPath: join(cwd, 'coffee-shop', 'slides', 'coffee', 'index.tsx'),
    sessionCwd: cwd,
    sessionId,
  })
  const elapsed = Date.now() - t0
  assert(meta && meta.format === 'file', `slides entry → file card (got ${meta && meta.format})`)
  assert(elapsed < 5000, `import stayed snappy without awaiting 20s thumb (took ${elapsed}ms)`)

  const doc = await loadArtifact(meta.id)
  assert(doc && doc.content.format === 'file', 'saved content is file')
  assert(doc.content.thumbDataUrl === undefined, 'no dist / no registry → no thumbDataUrl on the shipped card')
  assert(doc.content.previewText === undefined, 'import must not persist previewText')
  const sourcePath = String(doc.sourcePath ?? doc.content.path ?? '').replace(/\\/g, '/')
  assert(
    sourcePath.includes('/slides/') && sourcePath.endsWith('/index.tsx'),
    `sourcePath is a slides entry (got ${sourcePath})`,
  )

  const { docCardThumbHtml, textCardThumbHtml } = await import('./docCardThumb.ts')
  const withCode = {
    format: 'file',
    path: sourcePath,
    previewText: 'export const meta = { title: "咖啡店" }\nexport default function Slide() { return null }',
  }
  assert(
    textCardThumbHtml(withCode).length > 0,
    'sanity: textCardThumbHtml WOULD paint code if previewText were attached',
  )
  const productFace = docCardThumbHtml(doc.content)
  assert(productFace === '', 'product payload (no previewText) must not call through to a code face')
  assert(isSlidesEntryPath(sourcePath) === true, 'renderer isSlidesEntryPath accepts the imported sourcePath')
} finally {
  rmSync(root, { recursive: true, force: true })
}

// ── Issue #108 behavioral: IPC image MIME + file-card thumbDataUrl, no previewText fallback ──
{
  const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-lane-108-electron-'))
  const root2 = mkdtempSync(join(tmpdir(), 'fatiao-lane-108-ipc-'))
  try {
    const STUB = join(stubDir, 'electronStub.mjs')
    writeFileSync(
      STUB,
      `
globalThis.__fatiaoIpcHandlers = new Map();
export const app={getPath:()=>'/tmp',getAppPath:()=>'/tmp',getVersion:()=>'0',isPackaged:false,on:()=>{},once:()=>{},whenReady:()=>Promise.resolve(),quit:()=>{}};
export const ipcMain={handle:(ch,fn)=>{globalThis.__fatiaoIpcHandlers.set(ch,fn)},on:()=>{},removeHandler:()=>{}};
export const ipcRenderer={on:()=>{},invoke:async()=>{}};
export const dialog={showOpenDialog:async()=>({canceled:true}),showSaveDialog:async()=>({canceled:true})};
export const shell={openExternal:async()=>{},openPath:async()=>''};
export const BrowserWindow={getAllWindows:()=>[],fromWebContents:()=>null};
export const session={defaultSession:{}};
export default {app,ipcMain,dialog,shell,BrowserWindow,session};
`,
      'utf8',
    )
    const worktreeShared = join(here, '../../../../../../packages/shared/src/index.ts')
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'electron') return nextResolve(pathToFileURL(STUB).href, context)
        if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(worktreeShared).href, context)
        return nextResolve(specifier, context)
      },
    })
    process.env.FATIAO_DATA_ROOT = root2
    setArtifactDataRoot(root2)
    setSessionsDataRoot(root2)
    const sid = 'sess_lane_108_ipc'
    const cwd2 = join(root2, 'sessions', '20261008', '090000')
    mkdirSync(cwd2, { recursive: true })
    mkdirSync(join(root2, 'sessions'), { recursive: true })
    writeFileSync(
      join(root2, 'sessions', 'index.json'),
      JSON.stringify({
        version: 1,
        items: [
          {
            sessionId: sid,
            relativeDir: '20261008/090000',
            createdDate: '20261008',
            folderName: '090000',
            createdAt: Date.now(),
          },
        ],
      }),
    )
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'
    const svgPath = join(cwd2, 'vector.svg')
    writeFileSync(svgPath, svgText)

    const imgMeta = await importSessionCwdFile({ absPath: svgPath, sessionCwd: cwd2, sessionId: sid })
    assert(imgMeta && imgMeta.format === 'image', '108: svg default import is image')
    const fileMeta = await importSessionCwdFile({ absPath: svgPath, sessionCwd: cwd2, sessionId: sid, preferFile: true })
    assert(fileMeta && fileMeta.format === 'file', '108: svg preferFile import is file')

    // Native tsx import of the real ipc.ts (stubbed electron) exercises the actual handlers.
    const nativeStore = await import(pathToFileURL(join(artifactDir, 'store.ts')).href)
    const nativeSession = await import(pathToFileURL(join(artifactDir, '../session/store.ts')).href)
    nativeStore.setArtifactDataRoot(root2)
    nativeSession.setSessionsDataRoot(root2)
    const ipcMod = await import(pathToFileURL(join(artifactDir, 'ipc.ts')).href + '?fresh=108')
    const fakeWin = { webContents: { id: 1, mainFrame: { frameTreeNodeId: 1 } }, isDestroyed: () => false }
    ipcMod.registerArtifactIpc(() => fakeWin)
    const handlers = globalThis.__fatiaoIpcHandlers
    const getImage = handlers.get('artifact:getImage')
    const getArtifact = handlers.get('artifact:get')
    assert(typeof getImage === 'function' && typeof getArtifact === 'function', '108: artifact ipc handlers registered')

    const imgRes = await getImage({ sender: fakeWin.webContents }, { id: imgMeta.id })
    assert(imgRes && imgRes.ok === true, '108: artifact:getImage ok for svg')
    const expectedDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgText).toString('base64')}`
    assert(imgRes.value?.dataUrl === expectedDataUrl, '108: artifact:getImage maps svg -> image/svg+xml data URL')

    const getRes = await getArtifact({ sender: fakeWin.webContents }, { id: fileMeta.id })
    assert(getRes && getRes.ok === true, '108: artifact:get ok for svg file card')
    assert(
      getRes.value?.content?.thumbDataUrl === expectedDataUrl,
      '108: artifact:get attaches data:image/svg+xml thumbDataUrl to file card',
    )
    assert(
      getRes.value?.content?.previewText === undefined,
      '108: svg file card must not fall back to XML previewText',
    )
  } finally {
    delete globalThis.__fatiaoIpcHandlers
    rmSync(root2, { recursive: true, force: true })
    rmSync(stubDir, { recursive: true, force: true })
  }
}

function sha256Of(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function mutateAndRestore(file, from, to, run) {
  const before = sha256Of(file)
  const orig = readFileSync(file, 'utf8')
  const next = orig.replace(from, to)
  assert(next !== orig, `mutation of ${file} was a no-op`)
  writeFileSync(file, next)
  try {
    run(next)
  } finally {
    writeFileSync(file, orig)
    assert(sha256Of(file) === before, `restore sha256 mismatch for ${file}`)
  }
}

mutateAndRestore(ipcFile, 'if (!slidesEntry) {', 'if (true) {', (mutated) => {
  const fails = checkIpc(mutated)
  assert(
    fails.some((f) => f.includes('skip previewText') || f.includes('slidesEntry skip')),
    `re-enabling previewText for index.tsx must red (got: ${fails.join('; ')})`,
  )
  console.log(
    `MUTATION A (ipc previewText re-enabled) RED: ${fails.filter((f) => /skip|slidesEntry/.test(f)).join('; ')}`,
  )
})

mutateAndRestore(cardFile, 'pathFields.some((p) => isSlidesEntryPath(p))', 'false /* no slides gate */', (mutated) => {
  const fails = checkCard(mutated)
  assert(
    fails.some((f) => f.includes('gates slides') || f.includes('code face')),
    `dropping slides path gate must red (got: ${fails.join('; ')})`,
  )
  console.log(
    `MUTATION B (renderer gate dropped) RED: ${fails.filter((f) => /gates slides|code face/.test(f)).join('; ')}`,
  )
})

mutateAndRestore(toolsFile, 'scheduleSlidesThumbFill({', 'void ({', (mutated) => {
  const fails = checkTools(mutated)
  assert(
    fails.some((f) => f.includes('schedules the later thumb fill')),
    `dropping scheduleSlidesThumbFill must red (got: ${fails.join('; ')})`,
  )
  console.log(
    `MUTATION C (no later fill) RED: ${fails.filter((f) => f.includes('later thumb fill')).join('; ')}`,
  )
})

mutateAndRestore(cardFile, "html: isDeckArtifact ? htmlThumbText(v.content) : ''", "html: ''", (mutated) => {
  const fails = checkDeckFace(mutated)
  assert(
    fails.some((f) => f.includes('first-slide preview html')),
    `dropping the deck first-slide preview must red (got: ${fails.join('; ')})`,
  )
  console.log(
    `MUTATION D (deck preview dropped) RED: ${fails.filter((f) => f.includes('preview html')).join('; ')}`,
  )
})

mutateAndRestore(cardFile, 'const deckClass = isDeckArtifact || c.type', 'const deckClass = c.type', (mutated) => {
  const fails = checkDeckFace(mutated)
  assert(
    fails.some((f) => f.includes('deck surface ignores the artifact format')),
    `format-driven deck surface must red when dropped (got: ${fails.join('; ')})`,
  )
  console.log(
    `MUTATION E (deck face format-blind) RED: ${fails.filter((f) => f.includes('format-blind') || f.includes('artifact format')).join('; ')}`,
  )
})

console.log(`PASSED ${n} assertions`)
