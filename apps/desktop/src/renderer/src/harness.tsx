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
import { useCallback, useRef, useState } from 'react'
import DocEditor from './output/editors/DocEditor'
import SheetEditor from './output/editors/SheetEditor'
import DeckEditor from './output/editors/DeckEditor'
import { PdfViewer } from './output/pdf/PdfViewer'
import { SettingsProvider } from './state/SettingsContext'
import type { EditorContent } from './output/artifactContent'
import type { DocModel, SheetModel, DeckModel } from '@fatiao/shared'
import './App.css'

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
    }
    __renderDeck?: () => void
    __renderPdf?: (dataUrl: string) => void
  }
}

const apiStub = {
  settingsGet: async () => ({ ok: true, value: { agentSandbox: false, sandboxAvailable: false } }),
  themeSet: () => {},
  artifactGetPdf: async ({ id }: { id: string }) => {
    const dataUrl = (window as unknown as { __pdfDataUrl?: string }).__pdfDataUrl
    return dataUrl ? { ok: true, value: { dataUrl } } : { ok: false }
  },
  artifactGet: async () => ({ ok: false }),
  artifactUpdate: async () => ({ ok: true }),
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

function DocPane(): JSX.Element {
  const [draft, setDraft] = useState<EditorContent>({ type: 'doc', doc: initialDoc })
  const onDraft = useCallback((next: EditorContent) => {
    setDraft(next)
    if (next.type === 'doc') {
      ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
        ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
        docModel: next.doc,
      }
    }
  }, [])
  return <DocEditor draft={draft} setDraft={onDraft} locale="en" />
}

function SheetPane(): JSX.Element {
  const [draft, setDraft] = useState<EditorContent>({ type: 'sheet', sheet: initialSheet })
  const onDraft = useCallback((next: EditorContent) => {
    setDraft(next)
    if (next.type === 'sheet') {
      ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
        ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
        sheetModel: next.sheet,
      }
    }
  }, [])
  return <SheetEditor draft={draft} setDraft={onDraft} locale="en" />
}

function DeckPane(): JSX.Element {
  const [draft, setDraft] = useState<EditorContent>({ type: 'deck', deck: initialDeck })
  const draftRef = useRef<EditorContent>({ type: 'deck', deck: initialDeck })
  const stageElRef = useRef<Element | null>(null)
  const onDraft = useCallback((next: EditorContent) => {
    draftRef.current = next
    setDraft(next)
    if (next.type === 'deck') {
      ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
        ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
        deckModel: next.deck,
      }
    }
  }, [])
  if (!(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState?.deckModel) {
    ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
      ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
      deckModel: initialDeck,
    }
  }
  ;(window as unknown as { __renderDeck?: Window['__renderDeck'] }).__renderDeck = () => {
    const cur = draftRef.current as { deck: DeckModel }
    const deck = cur.deck
    const next: DeckModel = {
      ...deck,
      slides: deck.slides.map((s, i) =>
        i === 0
          ? { ...s, blocks: s.blocks.map((b, j) => (j === 0 ? { ...b, lines: ['edited once'] } : b)) }
          : s,
      ),
    }
    onDraft({ type: 'deck', deck: next })
  }
  return (
    <div
      id="deck-pane"
      ref={(el) => {
        if (el) {
          const iframe = el.querySelector('.bp-deck-stage-iframe') as Element | null
          if (iframe) {
            stageElRef.current = iframe
            ;(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState = {
              ...(window as unknown as { __harnessState?: Window['__harnessState'] }).__harnessState,
              deckStageEl: iframe,
              deckStageEpoch: Date.now(),
            }
          }
        }
      }}
    >
      <DeckEditor draft={draft} setDraft={onDraft} locale="en" />
    </div>
  )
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

function Root(): JSX.Element {
  return (
    <SettingsProvider>
      <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}>
        <div id="doc-pane" style={{ height: 300, border: '1px solid var(--ft-border-strong)' }}>
          <DocPane />
        </div>
        <div id="sheet-pane" style={{ height: 320, border: '1px solid var(--ft-border-strong)' }}>
          <SheetPane />
        </div>
        <div id="deck-pane" style={{ height: 320, border: '1px solid var(--ft-border-strong)' }}>
          <DeckPane />
        </div>
        <div id="pdf-pane" style={{ flex: 1, minHeight: 200, border: '1px solid var(--ft-border-strong)' }}>
          <PdfPane />
        </div>
      </div>
    </SettingsProvider>
  )
}

const root = createRoot(document.getElementById('root')!)
root.render(<Root />)
;(window as unknown as { __harnessReady?: boolean }).__harnessReady = true
