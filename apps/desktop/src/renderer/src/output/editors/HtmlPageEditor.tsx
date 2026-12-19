/**
 * HtmlPageEditor — plain web page editor (RULING R2).
 *
 * A `.html` artifact is a WEB PAGE: no pages, no slides, no thumbnail strip, no pagination
 * markers, no slide canvas. Source textarea (left) + live preview iframe (right).
 * The preview runs `sandbox=""` (empty = scripts disabled), so any `<script>` in the user HTML
 * never executes; there is also nothing to inject.
 */
import type { ArtifactContent, HtmlContent } from './useArtifactDraft'
import { t } from '../../i18n/i18n'

interface HtmlPageEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent, kind?: 'text' | 'structural') => void
  locale: string
  /** Header row slot owned by ArtifactEditorShell. Accepted for prop parity; unused. */
  toolbarHost?: HTMLElement | null
}

/** Defensive read: the shell may hand us a non-html draft (loading / other format). */
function htmlOf(draft: ArtifactContent | null): string {
  return draft != null && draft.type === 'html' && typeof (draft as HtmlContent).html === 'string'
    ? (draft as HtmlContent).html
    : ''
}

export default function HtmlPageEditor({ draft, setDraft, locale, toolbarHost }: HtmlPageEditorProps): JSX.Element {
  // Props parity with the shell contract: it always passes `toolbarHost`.
  void toolbarHost
  const html = htmlOf(draft)

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setDraft({ type: 'html', html: e.target.value } as HtmlContent, 'text')
  }

  if (draft == null || draft.type !== 'html') {
    return (
      <div className="ft-htmlpage-empty">
        <span>{t(locale, 'artifact.html.loadFailed')}</span>
      </div>
    )
  }

  return (
    <div className="ft-htmlpage-editor" style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <textarea
        className="ft-htmlpage-source"
        value={html}
        onChange={onChange}
        spellCheck={false}
        aria-label={t(locale, 'artifact.html.sourceLabel')}
        placeholder={t(locale, 'artifact.html.sourcePlaceholder')}
        style={{ flex: '1 1 50%', minWidth: 0, height: '100%', resize: 'none', border: 0, borderInlineEnd: '1px solid var(--ft-border, rgba(128,128,128,0.22))', padding: 12, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12, lineHeight: 1.5, outline: 'none' }}
      />
      <iframe
        className="ft-htmlpage-preview"
        title={t(locale, 'artifact.html.previewTitle')}
        sandbox=""
        srcDoc={html}
        style={{ flex: '1 1 50%', minWidth: 0, height: '100%', border: 0, background: '#fff' }}
      />
    </div>
  )
}
