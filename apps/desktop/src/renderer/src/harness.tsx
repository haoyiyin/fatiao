/**
 * Renderer harness for the rendererClicksE2e main entry.
 *
 * This is NOT the full app shell — it mounts the SAME production editor components
 * (DocEditor / SheetEditor / PdfViewer) in the real Electron renderer process, so the
 * click path is exercised end-to-end: real React, real Lexical, real pdfjs, real DOM.
 *
 * It intentionally avoids the full App shell + preload/IPC graph (sessions, artifacts,
 * model auth, …) which are a separate integration surface and would need the entire main
 * process bootstrapped — see rendererClicksE2e.ts for the reasoning.
 */
import { createRoot } from 'react-dom/client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, ConfigProvider } from 'antd'
import MarkdownEditor from './output/editors/MarkdownEditor'
import CsvEditor from './output/editors/CsvEditor'
import HtmlPageEditor from './output/editors/HtmlPageEditor'
import { PdfViewer } from './output/pdf/PdfViewer'
import { SettingsProvider } from './state/SettingsContext'
import { SessionProvider } from './state/SessionContext'
import ChatComposer from './chat/ChatComposer'
import MessageList from './chat/MessageList'
import ArtifactChatCard from './chat/ArtifactChatCard'
import { OPEN_SETTINGS_MODEL_EVENT } from './layout/settingsNav'
import type { EditorContent } from './output/artifactContent'
import type { Session, Message, Artifact } from './types/session'
import type { DocModel, SheetModel, DeckModel } from '@fatiao/shared'
import './App.css'

// A small SELF-CONTAINED two-page deck for the artifact-card scenario: page 1 is the
// cover and must be the only page the card's thumbnail shows. Kept tiny and hermetic on
// purpose (no external CSS/runtime) so the harness needs no assets; real scaffolded
// artifacts are exercised separately by the deck E2E.
const HARNESS_HTML_ARTIFACT = `<!DOCTYPE html><html><head><style>
:root{--bg:#0b1220;--fg:#e8eef8;--accent:#38bdf8}
html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font-family:system-ui,sans-serif}
.deck{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg)}
.slide{position:absolute;inset:0;box-sizing:border-box;padding:120px;display:flex;flex-direction:column;justify-content:center;opacity:0}
.slide.is-active{opacity:1}
.slide h1{font-size:150px;margin:0;letter-spacing:-4px}
.slide p{font-size:52px;color:#9fb3d1;margin:36px 0 0}
.bar{width:420px;height:16px;background:var(--accent);margin-top:60px}
</style></head><body><div class="deck">
<section class="slide is-active"><h1>COVER PAGE</h1><p>only this page may appear in the card</p><div class="bar"></div></section>
<section class="slide"><h1>SECOND PAGE — MUST NOT SHOW</h1></section>
</div></body></html>`

// ── Minimal window.api stub ────────────────────────────────────────────────
// Only the channels the mounted components touch are stubbed. DocEditor/SheetEditor
// never touch window.api; PdfViewer + SettingsProvider do.
declare global {
  interface Window {
    __harnessReady?: boolean
    __harnessState?: {
      docModel?: DocModel
      sheetModel?: SheetModel
      deckModel?: DeckModel
      deckStageEl?: Element | null
      deckStageEpoch?: number
      markdownText?: string
      csvCell?: string
      webdeckHtml?: string
      /** #composer-pane observed a fatiao:open-settings-model dispatch. */
      settingsModelJump?: boolean
    }
    __renderDeck?: () => void
    __renderPdf?: (dataUrl: string) => void
    /** #doc-card-pane / #sheet-card-pane / #file-text-pane / #doc-model-pane / #deck-model-pane published their readiness flag. */
    __docCardReady?: boolean
    __sheetCardReady?: boolean
    __fileTextReady?: boolean
    __docModelReady?: boolean
    __deckModelReady?: boolean
    /** Lane L4 (batch 4): pdf/image media card panes published their readiness flag. */
    __pdfCardLetterReady?: boolean
    __pdfCardWideReady?: boolean
    __imageCardTallReady?: boolean
    __imageCardWideReady?: boolean
    __imageCardLandReady?: boolean
    __imageCardTinyReady?: boolean
    /** Main-process-supplied pdf fixtures for the media card panes (id -> dataUrl). */
    __pdfCardDataUrls?: Record<string, string>
  }
}

// `?models=empty` drives the "no models configured" composer case (the hook caches
// its option list at module scope, so the two cases need separate page loads).
const EMPTY_MODELS = new URLSearchParams(window.location.search).get('models') === 'empty'

/**
 * Media-card fixtures (lane L3, batch 4).
 *
 * Images are generated here (canvas → PNG data URL) at non-16:9 aspect ratios so a crop
 * would be unmistakable: three colour bands top/mid/bottom. No binary fixture file, no
 * dependency, and the real `<img>`/object-fit path is exercised.
 * PDFs are written by the main process (writePdfFixture) and handed over through
 * `window.__pdfCardDataUrls` after boot — hence the wait below, so a card that mounts
 * before main has set them still gets its page instead of sticking to the skeleton.
 */
const IMAGE_FIXTURES: Record<string, { w: number; h: number }> = {
  'harness-image-tall': { w: 400, h: 900 },
  'harness-image-wide': { w: 1600, h: 900 },
  'harness-image-land': { w: 900, h: 400 },
  'harness-image-tiny': { w: 24, h: 24 },
}
function makeImageDataUrl(w: number, h: number): string {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#c0392b'
  ctx.fillRect(0, 0, w, h / 3)
  ctx.fillStyle = '#27ae60'
  ctx.fillRect(0, h / 3, w, h / 3)
  ctx.fillStyle = '#2980b9'
  ctx.fillRect(0, (2 * h) / 3, w, h / 3)
  ctx.fillStyle = '#ffffff'
  ctx.font = `${Math.round(Math.min(w, h) / 8)}px sans-serif`
  ctx.fillText('TOP BAND', 12, Math.round(h / 8))
  return c.toDataURL('image/png')
}
const IMAGE_DATA_URLS: Record<string, string> = {}
for (const [id, dim] of Object.entries(IMAGE_FIXTURES)) IMAGE_DATA_URLS[id] = makeImageDataUrl(dim.w, dim.h)

async function waitForDataUrl(get: () => string | undefined, timeoutMs = 10000): Promise<string | undefined> {
  const t0 = Date.now()
  for (;;) {
    const url = get()
    if (url) return url
    if (Date.now() - t0 > timeoutMs) return undefined
    await new Promise((r) => setTimeout(r, 100))
  }
}

const apiStub = {
  settingsGet: async () => ({ ok: true, value: { agentSandbox: false, sandboxAvailable: false } }),
  themeSet: () => {},
  artifactGetPdf: async ({ id }: { id: string }) => {
    // Two producers share this channel: the full PdfViewer pane (`harness-pdf`, handed
    // its bytes through `window.__pdfDataUrl` by `__renderPdf`) and the media cards
    // (`harness-pdf-*`, handed their fixtures through `window.__pdfCardDataUrls`).
    // Read the map FRESH on every poll — the media cards mount at boot, before main has
    // set it — and never cross the two sources: falling back to the viewer's URL for a
    // media card would silently give both pdf panes the same page.
    const url = await waitForDataUrl(() => {
      const byId = (window as unknown as { __pdfCardDataUrls?: Record<string, string> }).__pdfCardDataUrls?.[id]
      if (byId) return byId
      return id === 'harness-pdf' ? (window as unknown as { __pdfDataUrl?: string }).__pdfDataUrl : undefined
    })
    return url ? { ok: true, value: { dataUrl: url, fileSize: Math.floor((url.length * 3) / 4) } } : { ok: false }
  },
  // Lane L3 media cards. Unlike the pdf viewer pane, a real ArtifactChatCard fetches its
  // bytes once on mount; the fixture map is built at module load so it is always ready.
  artifactGetImage: async ({ id }: { id: string }) => {
    const url = IMAGE_DATA_URLS[id]
    return url ? { ok: true, value: { dataUrl: url, fileSize: Math.floor((url.length * 3) / 4) } } : { ok: false }
  },
  artifactGet: async ({ id }: { id: string }) => {
    if (id === 'harness-html-card') {
      return { ok: true, value: { content: { format: 'html', html: HARNESS_HTML_ARTIFACT }, sourcePath: 'harness-deck.html', fileSize: 4096 } }
    }
    // Lane L3 doc/table card panes. NOTE: `format:'document'` with a markdown body — NOT
    // `initialDoc` (a DocModel), which is the retired "doc" family the thumbnail batch
    // explicitly excludes. A DocModel payload would fall through to the skeleton.
    if (id === 'harness-doc-card') {
      return {
        ok: true,
        value: { content: { format: 'document', markdown: '# Harness Doc\n\nHello *world*' }, sourcePath: 'harness-doc.md', fileSize: 2048 },
      }
    }
    if (id === 'harness-sheet-card') {
      return { ok: true, value: { content: { format: 'sheet', sheet: initialSheet }, sourcePath: 'harness-sheet.xlsx', fileSize: 8192 } }
    }
    // Lane L3 text/code + native-model panes. `previewText` is exactly what the host
    // attaches in artifact:get for a whitelisted text file (lane L1).
    if (id === 'harness-file-text') {
      return {
        ok: true,
        value: {
          content: {
            format: 'file',
            path: 'harness-notes.txt',
            previewText: '# harness notes\nconst ok = 1 < 2 && "quoted";\nfor (const x of [1, 2, 3]) {\n  // loop body\n}\n',
          },
          sourcePath: 'harness-notes.txt',
          fileSize: 1024,
        },
      }
    }
    if (id === 'harness-doc-model') {
      return { ok: true, value: { content: { format: 'doc', doc: initialDoc }, sourcePath: 'harness-doc.docx', fileSize: 3072 } }
    }
    if (id === 'harness-deck-model') {
      return { ok: true, value: { content: { format: 'deck', deck: initialDeck }, sourcePath: 'harness-deck.pptx', fileSize: 5120 } }
    }
    return { ok: false }
  },
  artifactUpdate: async () => ({ ok: true }),
  // ── model list (useChatModelOptions) ──
  modelAuthListModels: async () =>
    EMPTY_MODELS
      ? { ok: true, value: { models: [] } }
      : {
          ok: true,
          value: {
            models: [
              {
                providerId: 'plugin_demo',
                id: 'mimo-v2.6-flash',
                name: 'mimo-v2.6-flash',
                contextWindow: 131072,
              },
            ],
          },
        },
  modelAuthListCustomModels: async () => ({ ok: true, value: { models: [] } }),
  modelAuthStatus: async () =>
    EMPTY_MODELS
      ? { ok: true, value: { credentials: [], modelCatalogOverlay: false } }
      : {
          ok: true,
          value: {
            credentials: [{ providerId: 'plugin_demo', configured: true }],
            modelCatalogOverlay: false,
          },
        },
  modelAuthListProviders: async () => ({
    ok: true,
    value: { providers: [{ providerId: 'plugin_demo', name: 'Demo provider' }] },
  }),
  onModelAuthEvent: () => () => {},
  onMessageReaction: () => () => {},
  messageReactionAck: async () => ({ ok: true }),
  agentReactToMessage: async () => ({ ok: true }),
  // ── session provider effects ──
  onArtifactChanged: () => () => {},
  onSessionsChanged: () => () => {},
  onPluginComposerSetDraft: () => () => {},
  onPluginComposerPushAttachment: () => () => {},
  sessionReconcile: async () => ({ ok: true, value: { missingIds: [] } }),
  sessionListIndex: async () => ({ ok: true, value: { entries: [], deleted: [] } }),
  sessionAppendUiEvent: async () => ({ ok: true }),
  // ── activity（lane B1）：harness 里没有主进程，给空集让活动页走空态不白屏 ──
  activityApprovals: async () => ({ ok: true, value: { items: [] } }),
  activityAutomation: async () => ({ ok: true, value: { items: [] } }),
  activityUsage: async () => ({ ok: true, value: { items: [] } }),
}
;(window as unknown as { api: unknown }).api = apiStub

const initialDoc: DocModel = {
  version: 1,
  blocks: [{ kind: 'paragraph', runs: [{ text: 'Hello world' }] }],
}

const initialSheet: SheetModel = {
  version: 1,
  sheets: [
    {
      name: 'Sheet1',
      maxRow: 3,
      maxCol: 3,
      cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'Hello' } }],
    },
  ],
}

const initialDeck: DeckModel = {
  version: 1,
  width: 1280,
  height: 720,
  slides: [
    { bg: '#fff', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['Hello deck'], kind: 'text' }] },
  ],
}

function MarkdownPane(): JSX.Element {
  const [draft, setDraft] = useState<EditorContent>({ type: 'document', markdown: 'Hello *world*' })
  const onDraft = useCallback((next: EditorContent) => {
    setDraft(next)
    if (next.type === 'document') {
      ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
        ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
        markdownText: next.markdown,
      }
    }
  }, [])
  if (!(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState?.markdownText) {
    ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
      ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
      markdownText: 'Hello *world*',
    }
  }
  return <MarkdownEditor draft={draft} setDraft={onDraft} locale="en" showCode={true} />
}

function CsvPane(): JSX.Element {
  const [draft, setDraft] = useState<EditorContent>({ type: 'spreadsheet', columns: ['A', 'B'], rows: [['1', '2'], ['3', '4']] })
  const onDraft = useCallback((next: EditorContent) => {
    setDraft(next)
    if (next.type === 'spreadsheet') {
      const cell = (next as { rows?: string[][] }).rows?.[0]?.[0] ?? (next as { columns?: string[] }).columns?.[0] ?? ''
      ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
        ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
        csvCell: cell,
      }
    }
  }, [])
  return <CsvEditor draft={draft} setDraft={onDraft} locale="en" />
}

function WebDeckPane(): JSX.Element {
  const initialHtml = '<!DOCTYPE html><html><head></head><body><h2>Page One</h2><p>one</p></body></html>'
  const [draft, setDraft] = useState<EditorContent>({ type: 'html', html: initialHtml })
  const onDraft = useCallback((next: EditorContent) => {
    setDraft(next)
    if (next.type === 'html') {
      ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
        ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
        webdeckHtml: next.html,
      }
    }
  }, [])
  return <HtmlPageEditor draft={draft} setDraft={onDraft} locale="en" />
}

function PdfPane(): JSX.Element {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const pdfDataUrlRef = useRef<string | null>(null)
  pdfDataUrlRef.current = dataUrl
  ;(window as unknown as { __renderPdf?: Window['__renderPdf'] }).__renderPdf = (url: string) => {
    ;(window as unknown as { __pdfDataUrl?: string }).__pdfDataUrl = url
    setDataUrl(url)
  }
  return dataUrl ? <PdfViewer artifactId="harness-pdf" /> : <div id="pdf-placeholder" />
}

/**
 * #composer-pane — mounts the REAL ChatComposer (Settings + Session providers +
 * the model-list IPC stub). The pane only records `OPEN_SETTINGS_MODEL_EVENT`;
 * the AppShell side of the jump is Lane A's source guard. The e2e drives the
 * dropdown and reads the last option row from the DOM (the popup is portaled to
 * <body>, so it is NOT inside #composer-pane).
 */
function ComposerPane(): JSX.Element {
  useEffect(() => {
    const onJump = (): void => {
      const w = window as unknown as { __harnessState?: Window['__harnessState'] }
      w.__harnessState = { ...w.__harnessState, settingsModelJump: true }
    }
    window.addEventListener(OPEN_SETTINGS_MODEL_EVENT, onJump)
    return () => window.removeEventListener(OPEN_SETTINGS_MODEL_EVENT, onJump)
  }, [])
  return (
    <ConfigProvider>
      <AntdApp style={{ height: '100%' }}>
        <SessionProvider>
          <ChatComposer onSend={() => {}} />
        </SessionProvider>
      </AntdApp>
    </ConfigProvider>
  )
}

/** Fabricated transcript: long enough to overflow the fixed-height pane. */
function makeHarnessMessages(): Message[] {
  const out: Message[] = []
  for (let i = 0; i < 24; i++) {
    out.push({
      id: `u${i}`,
      role: 'user',
      content: `Question number ${i} `.repeat(6),
      createdAt: i * 1000,
    })
    out.push({
      id: `a${i}`,
      role: 'assistant',
      content: `Answer number ${i} `.repeat(12),
      createdAt: i * 1000 + 1,
    })
  }
  out.push({ id: 'stream', role: 'assistant', content: 'streaming\u2026', createdAt: Date.now() })
  return out
}

/**
 * #messages-pane — mounts the REAL MessageList with a fabricated session prop
 * (the cheap mount path, no session store). The #messages-append control appends
 * a token to the last (streaming assistant) message, which is what used to yank
 * the view to the bottom on every token.
 */
function MessagesPane(): JSX.Element {
  const [messages, setMessages] = useState<Message[]>(makeHarnessMessages)
  const session = useMemo<Session>(
    () => ({
      id: 'harness-session',
      title: 'harness',
      createdAt: 0,
      updatedAt: 0,
      running: true,
      messages,
      artifacts: [],
    }),
    [messages],
  )
  const append = useCallback(() => {
    setMessages((prev) => {
      const next = [...prev]
      const last = next[next.length - 1]
      next[next.length - 1] = { ...last, content: `${last.content} tok` }
      return next
    })
  }, [])
  return (
    <ConfigProvider>
      <AntdApp style={{ height: '100%' }}>
        <SessionProvider>
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            <button id="messages-append" type="button" onClick={append} style={{ flex: '0 0 auto' }}>
              append
            </button>
            <MessageList session={session} />
          </div>
        </SessionProvider>
      </AntdApp>
    </ConfigProvider>
  )
}

/**
 * #html-card-pane — mounts the REAL ArtifactChatCard for an HTML artifact, so the
 * whole-card thumbnail (Lane T2's component + App.css + T1's builder) is exercised in
 * a real Electron renderer. `artifactGet` above feeds it the hermetic two-page deck.
 *
 * It publishes `__htmlCardReady` only after the card's thumbnail iframe has fired
 * `load` plus two painted frames — a screenshot must not race the srcdoc paint.
 */
function HtmlCardPane(): JSX.Element {
  const artifact = useMemo<Artifact>(
    () => ({
      id: 'harness-html-card',
      sessionId: 'harness-session',
      createdAt: 0,
      kind: 'status',
      title: 'harness-deck.html',
      summary: '',
      format: 'html',
    }),
    [],
  )
  useEffect(() => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      const nameEl = document.querySelector('#html-card-pane .ft-artifact-card-name')
      ;(window as unknown as { __htmlCardNameText?: string | null }).__htmlCardNameText = nameEl
        ? nameEl.textContent || ''
        : null
      ;(window as unknown as { __htmlCardReady?: boolean }).__htmlCardReady = true
    }
    const timer = setInterval(() => {
      const card = document.querySelector('#html-card-pane .ft-artifact-card--bubble')
      if (!card) return
      clearInterval(timer)
      requestAnimationFrame(() => requestAnimationFrame(finish))
    }, 40)
    setTimeout(finish, 15000)
    return () => clearInterval(timer)
  }, [])
  return (
    <ArtifactChatCard
      artifact={artifact}
      onOpen={() => {
        ;(window as unknown as { __htmlCardOpened?: boolean }).__htmlCardOpened = true
      }}
    />
  )
}

/**
 * #doc-card-pane / #sheet-card-pane — mount the REAL ArtifactChatCard for a
 * markdown document and a spreadsheet workbook. The card falls through
 * `htmlThumbText` → `docCardThumbHtml` for these families, so this exercises the
 * 640x360 doc/table thumbnail path (L1 builder + L2 card + App.css var) in a real
 * renderer. Readiness mirrors HtmlCardPane: wait for the iframe `load` plus two
 * painted frames, with the 2500ms fallback and 15000ms safety timer.
 *
 * PREMISE NOTE: the plan said "reuse the existing initialDoc/initialSheet fixture".
 * `initialSheet` (SheetModel) works; `initialDoc` is a DocModel — the retired "doc"
 * family, which lane L2 now renders on the 640 surface. The plain-document pane stays
 * on `{format:'document', markdown}`; the DocModel fixture drives #doc-model-pane.
 */
function DocSheetCardPane(props: {
  paneId: string
  artifactId: string
  title: string
  format: Artifact['format']
  readyKey: '__docCardReady' | '__sheetCardReady' | '__fileTextReady' | '__docModelReady' | '__deckModelReady'
}): JSX.Element {
  const { paneId, artifactId, title, format, readyKey } = props
  const artifact = useMemo<Artifact>(
    () => ({
      id: artifactId,
      sessionId: 'harness-session',
      createdAt: 0,
      kind: 'status',
      title,
      summary: '',
      format,
    }),
    [artifactId, title, format],
  )
  useEffect(() => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      ;(window as unknown as Record<string, unknown>)[readyKey] = true
    }
    const timer = setInterval(() => {
      const card = document.querySelector(`#${paneId} .ft-artifact-card--bubble`)
      if (!card) return
      clearInterval(timer)
      requestAnimationFrame(() => requestAnimationFrame(finish))
    }, 40)
    setTimeout(finish, 15000)
    return () => clearInterval(timer)
  }, [paneId, readyKey])
  return <ArtifactChatCard artifact={artifact} onOpen={() => {}} />
}

/**
 * Compact media / file card panes. Non-media formats (html/doc/sheet/file/code/deck)
 * render the compact file bubble; image/pdf render the scaled media stage.
 */
const pdfCardReady = (root: HTMLElement): boolean => {
  const c = root.querySelector<HTMLCanvasElement>('.ft-artifact-card-media .ft-pdf-thumb-canvas')
  const stage = root.querySelector('.ft-artifact-card-media')
  return !!c && !!stage && !stage.classList.contains('ft-artifact-card-media--loading') && c.width > 0 && c.height > 0
}
const imageCardReady = (root: HTMLElement): boolean => {
  const img = root.querySelector<HTMLImageElement>('.ft-artifact-card-media img')
  const stage = root.querySelector('.ft-artifact-card-media')
  return !!img && !!stage && !stage.classList.contains('ft-artifact-card-media--loading') && img.complete && img.naturalWidth > 0
}

function MediaCardPane(props: {
  paneId: string
  artifactId: string
  title: string
  format: Artifact['format']
  readyKey: string
  probe: (root: HTMLElement) => boolean
}): JSX.Element {
  const { paneId, artifactId, title, format, readyKey, probe } = props
  const artifact = useMemo<Artifact>(
    () => ({ id: artifactId, sessionId: 'harness-session', createdAt: 0, kind: 'status', title, summary: '', format }),
    [artifactId, title, format],
  )
  useEffect(() => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      ;(window as unknown as Record<string, unknown>)[readyKey] = true
    }
    const timer = setInterval(() => {
      const root = document.getElementById(paneId)
      if (!root) return
      if (!probe(root)) return
      clearInterval(timer)
      requestAnimationFrame(() => requestAnimationFrame(finish))
    }, 40)
    setTimeout(finish, 15000)
    return () => clearInterval(timer)
  }, [paneId, readyKey, probe])
  return <ArtifactChatCard artifact={artifact} onOpen={() => {}} />
}

function Root(): JSX.Element {
  return (
    <SettingsProvider>
      <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', overflowY: 'auto' }}>
        <div id="markdown-pane" style={{ height: 260, border: 'var(--ft-border-strong)' }}>
          <MarkdownPane />
        </div>
        <div id="csv-pane" style={{ height: 260, border: 'var(--ft-border-strong)' }}>
          <CsvPane />
        </div>
        <div id="webdeck-pane" style={{ height: 340, border: 'var(--ft-border-strong)' }}>
          <WebDeckPane />
        </div>
        <div id="pdf-pane" style={{ flex: 1, minHeight: 200, border: 'var(--ft-border-strong)' }}>
          <PdfPane />
        </div>
        <div
          id="composer-pane"
          style={{ height: 220, flex: '0 0 220px', display: 'flex', flexDirection: 'column', border: 'var(--ft-border-strong)' }}
        >
          <ComposerPane />
        </div>
        <div
          id="messages-pane"
          style={{ height: 320, flex: '0 0 320px', display: 'flex', flexDirection: 'column', border: 'var(--ft-border-strong)' }}
        >
          <MessagesPane />
        </div>
        <div id="html-card-pane" style={{ padding: 12, background: '#e9e9ee' }}>
          <HtmlCardPane />
        </div>
        <div id="doc-card-pane" style={{ padding: 12, background: '#e9e9ee' }}>
          <DocSheetCardPane
            paneId="doc-card-pane"
            artifactId="harness-doc-card"
            title="harness-doc.md"
            format="document"
            readyKey="__docCardReady"
          />
        </div>
        <div id="sheet-card-pane" style={{ padding: 12, background: '#e9e9ee' }}>
          <DocSheetCardPane
            paneId="sheet-card-pane"
            artifactId="harness-sheet-card"
            title="harness-sheet.xlsx"
            format="sheet"
            readyKey="__sheetCardReady"
          />
        </div>
        <div id="file-text-pane" style={{ padding: 12, background: '#e9e9ee' }}>
          <DocSheetCardPane
            paneId="file-text-pane"
            artifactId="harness-file-text"
            title="harness-notes.txt"
            format="file"
            readyKey="__fileTextReady"
          />
        </div>
        <div id="doc-model-pane" style={{ padding: 12, background: '#e9e9ee' }}>
          <DocSheetCardPane
            paneId="doc-model-pane"
            artifactId="harness-doc-model"
            title="harness-doc.docx"
            format="doc"
            readyKey="__docModelReady"
          />
        </div>
        <div id="deck-model-pane" style={{ padding: 12, background: '#e9e9ee' }}>
          <DocSheetCardPane
            paneId="deck-model-pane"
            artifactId="harness-deck-model"
            title="harness-deck.pptx"
            format="deck"
            readyKey="__deckModelReady"
          />
        </div>
        <div id="pdf-card-letter" style={{ padding: 12, background: '#e9e9ee' }}>
          <MediaCardPane
            paneId="pdf-card-letter"
            artifactId="harness-pdf-letter"
            title="harness-letter.pdf"
            format="pdf"
            readyKey="__pdfCardLetterReady"
            probe={pdfCardReady}
          />
        </div>
        <div id="pdf-card-wide" style={{ padding: 12, background: '#e9e9ee' }}>
          <MediaCardPane
            paneId="pdf-card-wide"
            artifactId="harness-pdf-wide"
            title="harness-landscape.pdf"
            format="pdf"
            readyKey="__pdfCardWideReady"
            probe={pdfCardReady}
          />
        </div>
        <div id="image-card-tall" style={{ padding: 12, background: '#e9e9ee' }}>
          <MediaCardPane
            paneId="image-card-tall"
            artifactId="harness-image-tall"
            title="harness-tall.png"
            format="image"
            readyKey="__imageCardTallReady"
            probe={imageCardReady}
          />
        </div>
        <div id="image-card-wide" style={{ padding: 12, background: '#e9e9ee' }}>
          <MediaCardPane
            paneId="image-card-wide"
            artifactId="harness-image-wide"
            title="harness-wide.png"
            format="image"
            readyKey="__imageCardWideReady"
            probe={imageCardReady}
          />
        </div>
        <div id="image-card-land" style={{ padding: 12, background: '#e9e9ee' }}>
          <MediaCardPane
            paneId="image-card-land"
            artifactId="harness-image-land"
            title="harness-landscape.png"
            format="image"
            readyKey="__imageCardLandReady"
            probe={imageCardReady}
          />
        </div>
        <div id="image-card-tiny" style={{ padding: 12, background: '#e9e9ee' }}>
          <MediaCardPane
            paneId="image-card-tiny"
            artifactId="harness-image-tiny"
            title="tiny-icon.png"
            format="image"
            readyKey="__imageCardTinyReady"
            probe={imageCardReady}
          />
        </div>
      </div>
    </SettingsProvider>
  )
}

const root = createRoot(document.getElementById('root')!)
root.render(<Root />)
;(window as unknown as { __harnessReady?: boolean }).__harnessReady = true
