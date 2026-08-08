/**
 * SlidesEditor — editable slide deck for slides-format artifacts.
 *
 * Each slide: { title: string, bullets: string[] }.
 * Left pane: numbered slide list with reorder/delete controls + add button.
 * Right pane: live preview of the currently selected slide.
 * Immutable updates via setDraft. Slides array max 50 enforced main-side (zod).
 */
import { useCallback, useMemo, useState } from 'react'
import { t } from '../../i18n/i18n'
import type { ArtifactContent, SlidesContent, SlideItem } from './useArtifactDraft'

interface SlidesEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
}

const MAX_SLIDES = 50

function isSlidesContent(c: ArtifactContent | null): c is SlidesContent {
  return c != null && c.type === 'slides' && Array.isArray((c as SlidesContent).slides)
}

function blankSlide(): SlideItem {
  return { title: '', bullets: [] }
}

function guardSlides(draft: SlidesContent): SlideItem[] {
  return Array.isArray(draft.slides) ? draft.slides.slice(0, MAX_SLIDES) : [blankSlide()]
}

export default function SlidesEditor({
  draft,
  setDraft,
  locale,
}: SlidesEditorProps): JSX.Element {
  const [selectedIdx, setSelectedIdx] = useState(0)

  const slides = useMemo<SlideItem[]>(() => {
    if (!isSlidesContent(draft)) return [blankSlide()]
    const s = guardSlides(draft)
    return s.length === 0 ? [blankSlide()] : s
  }, [draft])

  // Keep selectedIdx in bounds
  const safeIdx = selectedIdx < slides.length ? selectedIdx : slides.length - 1

  const currentSlide = slides[safeIdx] ?? blankSlide()

  // ── Immutable updaters ──

  const updateSlideTitle = useCallback(
    (idx: number, title: string) => {
      if (!isSlidesContent(draft)) return
      const next = guardSlides(draft).map((s, i) => (i === idx ? { ...s, title } : s))
      setDraft({ ...draft, slides: next })
    },
    [draft, setDraft],
  )

  const updateSlideBullets = useCallback(
    (idx: number, text: string) => {
      if (!isSlidesContent(draft)) return
      const bullets = text
        .split('\n')
        .map((l) => l.trimEnd())
        .filter((l) => l !== '' || text.endsWith('\n')) // keep trailing empty line to allow adding new bullet
      // Clean trailing empty string from final newline
      const cleaned = bullets.length > 0 && bullets[bullets.length - 1] === '' ? bullets.slice(0, -1) : bullets
      const next = guardSlides(draft).map((s, i) => (i === idx ? { ...s, bullets: cleaned } : s))
      setDraft({ ...draft, slides: next })
    },
    [draft, setDraft],
  )

  const addSlide = useCallback(() => {
    const current = isSlidesContent(draft) ? guardSlides(draft) : [blankSlide()]
    if (current.length >= MAX_SLIDES) return
    const next = [...current, blankSlide()]
    setDraft({ type: 'slides', slides: next })
    setSelectedIdx(next.length - 1)
  }, [draft, setDraft])

  const removeSlide = useCallback(
    (idx: number) => {
      if (!isSlidesContent(draft)) return
      const current = guardSlides(draft)
      if (current.length <= 1) {
        // Reset to one blank slide
        setDraft({ type: 'slides', slides: [blankSlide()] })
        setSelectedIdx(0)
        return
      }
      const next = current.filter((_, i) => i !== idx)
      setDraft({ ...draft, slides: next })
      setSelectedIdx(Math.min(idx, next.length - 1))
    },
    [draft, setDraft],
  )

  const moveSlideUp = useCallback(
    (idx: number) => {
      if (!isSlidesContent(draft) || idx <= 0) return
      const current = guardSlides(draft)
      const next = [...current]
      ;[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]]
      setDraft({ ...draft, slides: next })
      setSelectedIdx(idx - 1)
    },
    [draft, setDraft],
  )

  const moveSlideDown = useCallback(
    (idx: number) => {
      if (!isSlidesContent(draft)) return
      const current = guardSlides(draft)
      if (idx >= current.length - 1) return
      const next = [...current]
      ;[next[idx], next[idx + 1]] = [next[idx + 1], next[idx]]
      setDraft({ ...draft, slides: next })
      setSelectedIdx(idx + 1)
    },
    [draft, setDraft],
  )

  const selectSlide = useCallback((idx: number) => setSelectedIdx(idx), [])

  const bulletsText = useMemo(() => currentSlide.bullets.join('\n'), [currentSlide.bullets])

  // ── Guard: missing slides field ──
  if (!isSlidesContent(draft)) {
    return (
      <div className="ft-editor-slides">
        <div className="ft-editor-slides-empty">
          <span className="ft-editor-slides-empty-text">
            {locale === 'zh' ? '无法加载演示内容' : 'Cannot load slides content'}
          </span>
        </div>
      </div>
    )
  }

  const titlePlaceholder = locale === 'zh' ? '幻灯片标题' : 'Slide title'
  const bulletsPlaceholder = locale === 'zh' ? '要点（每行一个）' : 'Bullets (one per line)'
  const maxLabel = locale === 'zh' ? `最多 ${MAX_SLIDES} 张` : `Max ${MAX_SLIDES} slides`

  return (
    <div className="ft-editor-slides">
      {/* ── Left: Slide list ── */}
      <div className="ft-editor-slides-list">
        {slides.map((slide, idx) => (
          <div
            key={idx}
            className={
              'ft-editor-slides-card' +
              (idx === safeIdx ? ' ft-editor-slides-card-sel' : '')
            }
            onClick={() => selectSlide(idx)}
          >
            <div className="ft-editor-slides-card-header">
              <span className="ft-editor-slides-card-num">{idx + 1}</span>
              <input
                className="ft-editor-slides-card-title"
                value={slide.title}
                placeholder={titlePlaceholder}
                onChange={(e) => updateSlideTitle(idx, e.target.value)}
                onClick={(e) => e.stopPropagation()}
                spellCheck={false}
              />
              <div className="ft-editor-slides-card-actions">
                <button
                  className="ft-editor-slides-btn-icon"
                  title={t(locale, 'output.slides.moveUp')}
                  disabled={idx === 0}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveSlideUp(idx)
                  }}
                >
                  ▲
                </button>
                <button
                  className="ft-editor-slides-btn-icon"
                  title={t(locale, 'output.slides.moveDown')}
                  disabled={idx === slides.length - 1}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveSlideDown(idx)
                  }}
                >
                  ▼
                </button>
                <button
                  className="ft-editor-slides-btn-icon ft-editor-slides-btn-delete"
                  title={t(locale, 'output.slides.delete')}
                  onClick={(e) => {
                    e.stopPropagation()
                    removeSlide(idx)
                  }}
                >
                  ✕
                </button>
              </div>
            </div>
            <textarea
              className="ft-editor-slides-card-bullets"
              value={idx === safeIdx ? bulletsText : slide.bullets.join('\n')}
              placeholder={bulletsPlaceholder}
              onChange={(e) => updateSlideBullets(idx, e.target.value)}
              onClick={(e) => e.stopPropagation()}
              rows={3}
              spellCheck={false}
            />
          </div>
        ))}
        <button
          className="ft-editor-slides-add-btn"
          onClick={addSlide}
          disabled={slides.length >= MAX_SLIDES}
        >
          + {t(locale, 'output.slides.add')}
        </button>
        {slides.length >= MAX_SLIDES && (
          <span className="ft-editor-slides-max-label">{maxLabel}</span>
        )}
      </div>

      {/* ── Right: Live preview ── */}
      <div className="ft-editor-slides-preview">
        <div className="ft-editor-slides-preview-card">
          <h3 className="ft-editor-slides-preview-title">
            {currentSlide.title || (locale === 'zh' ? '无标题' : 'Untitled')}
          </h3>
          {currentSlide.bullets.length > 0 ? (
            <ul className="ft-editor-slides-preview-bullets">
              {currentSlide.bullets.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>
          ) : (
            <p className="ft-editor-slides-preview-empty">
              {locale === 'zh' ? '暂无要点' : 'No bullets'}
            </p>
          )}
        </div>
        <div className="ft-editor-slides-preview-footer">
          {locale === 'zh' ? `第 ${safeIdx + 1} / ${slides.length} 张` : `Slide ${safeIdx + 1} of ${slides.length}`}
        </div>
      </div>
    </div>
  )
}
