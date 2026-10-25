/**
 * chat/HeroHeatmap.tsx — 首屏（空会话 hero）用的热力图挂载点。
 *
 * 一次定义、两处挂载（`NewTaskPage` 的「+ 新建」页 + `MessageList` 的空会话 hero）：
 * 尺寸/透明度这些**只跟大小有关**的样式只许写在这一处，否则两处必然漂移。
 *
 * 刻意不接收除 `locale` 以外的任何 prop：首屏这份是背景信息，不可点；可点的交互
 * 版本只留在动态页（`activity/ActivityPage.tsx` 自己挂 `TaskHeatmap`）。
 *
 * QA-174 §2 — 缩放必须同时缩小**布局盒**。旧的 `transform: scale(.8)` 只改绘制，
 * 外层仍按 249px 的原始高度占位，hero 于是溢出一整块、标题被挤到视口上沿之外。
 * 现在统一用 `zoom: var(--ft-hero-hm-scale)`（会缩小布局盒，标题/副标题/整块热力图
 * 在 800x560 也能同屏），knob 只在 App.css 的 `.ft-hero-heatmap` 里声明一次
 * （默认 .8，`@media (max-height: 700px)` 里 .62），页面不得覆盖。
 */
import { TaskHeatmap } from './TaskHeatmap'

export function HeroHeatmap({ locale }: { locale: string }): JSX.Element {
  return (
    <div className="ft-hero-heatmap">
      <TaskHeatmap locale={locale} />
    </div>
  )
}
