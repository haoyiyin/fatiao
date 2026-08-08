import { useCallback, useRef, useState } from 'react'

/** Horizontal resizable split ratio (0.15–0.85). Attach onMouseDown to a handle inside the flex container. */
export function useSplitPane(): [number, (e: React.MouseEvent) => void] {
  const [ratio, setRatio] = useState(0.5)
  const ratioRef = useRef(0.5)
  ratioRef.current = ratio

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const container = (e.currentTarget as HTMLElement).parentElement
    if (!container) return
    const startX = e.clientX
    const startRatio = ratioRef.current
    const onMove = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect()
      if (rect.width === 0) return
      setRatio(Math.min(0.85, Math.max(0.15, startRatio + (ev.clientX - startX) / rect.width)))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('ft-split-dragging')
    }
    document.body.classList.add('ft-split-dragging')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  return [ratio, onMouseDown]
}
