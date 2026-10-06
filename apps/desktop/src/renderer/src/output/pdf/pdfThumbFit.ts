/**
 * Contain-fit math for the PDF chat-card thumbnail (`PdfThumb`).
 *
 * The card box is a fixed 16:9 (`.ft-artifact-card`), but a PDF page is whatever the
 * document declares: A4 / Letter portrait, 4:3, 16:9, landscape… The previous thumb
 * pinned the canvas to `width:100%` and let `height:auto` grow the page to its own
 * aspect ratio, so the card's `overflow:hidden` cropped the top and bottom off (page
 * title / footer lost). Letterboxing (contain) keeps the whole first page visible and
 * is the same decision the deck face already took.
 *
 * Both inputs are measured at runtime and never hard-coded: the box comes from a
 * ResizeObserver on the thumb element, the page from `page.getViewport()`.
 */
export interface PdfThumbSize {
  w: number
  h: number
}

/**
 * Largest page-aspect box that fits entirely inside `box`.
 *
 * contain = scale by `min(boxW/pageW, boxH/pageH)`, so one axis always touches the
 * box edge (no wasted letterbox on that axis) and the other is centred. Returns null
 * for degenerate geometry so the caller can keep the canvas untouched instead of
 * writing `NaN`/`0px` into its style.
 */
export function containSize(box: PdfThumbSize, page: PdfThumbSize): PdfThumbSize | null {
  if (!(box.w > 0) || !(box.h > 0) || !(page.w > 0) || !(page.h > 0)) return null
  const scale = Math.min(box.w / page.w, box.h / page.h)
  return { w: page.w * scale, h: page.h * scale }
}
