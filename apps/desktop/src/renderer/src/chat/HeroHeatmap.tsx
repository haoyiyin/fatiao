/**
 * chat/HeroHeatmap.tsx — 首屏（空会话 hero）用的热力图挂载点。
 *
 * 一次定义、两处挂载（`NewTaskPage` 的「+ 新建」页 + `MessageList` 的空会话 hero）：
 * 尺寸/透明度这些**只跟大小有关**的样式只许写在这一处，否则两处必然漂移。
 *
 * 刻意不接收除 `locale` 以外的任何 prop：首屏这份是背景信息，不可点；可点的交互
 * 版本只留在动态页（`activity/ActivityPage.tsx` 自己挂 `TaskHeatmap`）。
 */
import type { CSSProperties } from 'react'
import { TaskHeatmap } from './TaskHeatmap'

/** 首屏热力图：压到 0.8 倍、0.85 透明度，作为上下文而非主标题。 */
const WRAP_STYLE: CSSProperties = {
  width: '100%',
  maxWidth: 720,
  margin: '24px auto 0',
  opacity: 0.85,
  transform: 'scale(.8)',
  transformOrigin: 'top center',
}

export function HeroHeatmap({ locale }: { locale: string }): JSX.Element {
  return (
    <div style={WRAP_STYLE}>
      <TaskHeatmap locale={locale} />
    </div>
  )
}
