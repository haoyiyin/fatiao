import type { DesignSystem, Page, SlideMeta } from '@open-slide/core';

// 发条幻灯片工作台 · 自带入门页。
// 讲三件事：这是什么、怎么用、页怎么组织。

export const design: DesignSystem = {
  palette: { bg: '#0f1115', text: '#f5f5f4', accent: '#f59e0b' },
  fonts: {
    display:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
    body: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  },
  typeScale: { hero: 132, body: 36 },
  radius: 18,
};

const ink = {
  soft: '#c7cbd4',
  muted: '#8b93a1',
  rule: '#262b35',
  panel: '#171a21',
  accentSoft: 'rgba(245, 158, 11, 0.12)',
};

const fill = {
  width: '100%',
  height: '100%',
  fontFamily: 'var(--osd-font-body)',
} as const;

const PAD = 140;

const Kicker = ({ children }: { children: string }) => (
  <div style={{ fontSize: 26, fontWeight: 600, letterSpacing: '0.24em', color: 'var(--osd-accent)' }}>
    {children}
  </div>
);

const Cover: Page = () => (
  <div
    style={{
      ...fill,
      background: 'var(--osd-bg)',
      color: 'var(--osd-text)',
      padding: `0 ${PAD}px`,
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'center',
    }}
  >
    <Kicker>FATIAO SLIDES</Kicker>
    <h1
      style={{
        fontFamily: 'var(--osd-font-display)',
        fontSize: 'var(--osd-size-hero)',
        fontWeight: 800,
        lineHeight: 1.08,
        margin: '40px 0 0',
      }}
    >
      幻灯片工作台
    </h1>
    <p style={{ fontSize: 40, lineHeight: 1.5, color: ink.soft, marginTop: 40, maxWidth: 1360 }}>
      这套幻灯片来自发条内置的幻灯片工作台。用 React 写页面，对 agent 说一句话就能生成或改页。
    </p>
    <div style={{ marginTop: 72, fontSize: 26, color: ink.muted }}>→ 翻页看用法</div>
  </div>
);

const Intro: Page = () => (
  <div style={{ ...fill, background: 'var(--osd-bg)', color: 'var(--osd-text)', padding: PAD }}>
    <Kicker>01 · 这是什么</Kicker>
    <h2
      style={{
        fontFamily: 'var(--osd-font-display)',
        fontSize: 84,
        fontWeight: 800,
        lineHeight: 1.15,
        margin: '36px 0 0',
      }}
    >
      发条里的幻灯片工作台
    </h2>
    <ul style={{ fontSize: 'var(--osd-size-body)', lineHeight: 1.6, color: ink.soft, marginTop: 56, paddingLeft: 44 }}>
      <li>它就在发条里，不用另外装任何东西。</li>
      <li>每一页都是一个 React 组件，方便精修。</li>
      <li>画布固定 1920×1080，用绝对像素设计。</li>
      <li>页面就是工程里的普通文件，跟着项目走。</li>
    </ul>
  </div>
);

const Usage: Page = () => (
  <div style={{ ...fill, background: 'var(--osd-bg)', color: 'var(--osd-text)', padding: PAD }}>
    <Kicker>02 · 怎么用</Kicker>
    <h2
      style={{
        fontFamily: 'var(--osd-font-display)',
        fontSize: 84,
        fontWeight: 800,
        lineHeight: 1.15,
        margin: '36px 0 0',
      }}
    >
      对它说一句话就行
    </h2>
    <ul style={{ fontSize: 'var(--osd-size-body)', lineHeight: 1.6, color: ink.soft, marginTop: 56, paddingLeft: 44 }}>
      <li>「做一套关于 X 的幻灯片」——从零生成。</li>
      <li>「把第 3 页改成……」「这一页太挤了」——改指定页。</li>
      <li>改完自动热更新，浏览器里立刻能看到。</li>
      <li>你也可以直接改文件，想怎么调就怎么调。</li>
    </ul>
  </div>
);

const Structure: Page = () => (
  <div style={{ ...fill, background: 'var(--osd-bg)', color: 'var(--osd-text)', padding: PAD }}>
    <Kicker>03 · 页怎么组织</Kicker>
    <h2
      style={{
        fontFamily: 'var(--osd-font-display)',
        fontSize: 84,
        fontWeight: 800,
        lineHeight: 1.15,
        margin: '36px 0 0',
      }}
    >
      一套幻灯片 = 一个文件夹
    </h2>
    <div
      style={{
        marginTop: 48,
        padding: '28px 40px',
        borderRadius: 'var(--osd-radius)',
        background: ink.panel,
        border: `1px solid ${ink.rule}`,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 34,
        color: 'var(--osd-text)',
      }}
    >
      {'slides/<id>/index.tsx'}
    </div>
    <ul style={{ fontSize: 'var(--osd-size-body)', lineHeight: 1.6, color: ink.soft, marginTop: 48, paddingLeft: 44 }}>
      <li>入口固定是 index.tsx，默认导出一个页面数组。</li>
      <li>数组里每个组件就是一页，顺序即播放顺序。</li>
      <li>图片等素材放同目录的 assets/ 里。</li>
    </ul>
  </div>
);

const ExportPage: Page = () => (
  <div style={{ ...fill, background: 'var(--osd-bg)', color: 'var(--osd-text)', padding: PAD }}>
    <Kicker>04 · 导出与预览</Kicker>
    <h2
      style={{
        fontFamily: 'var(--osd-font-display)',
        fontSize: 84,
        fontWeight: 800,
        lineHeight: 1.15,
        margin: '36px 0 0',
      }}
    >
      做好了就交出去
    </h2>
    <ul style={{ fontSize: 'var(--osd-size-body)', lineHeight: 1.6, color: ink.soft, marginTop: 56, paddingLeft: 44 }}>
      <li>在发条里点导出，直接得到 PDF 或 PPTX。</li>
      <li>也可以用 npm run build 打包成静态网站。</li>
      <li>开发地址以命令行打印出来的实际地址为准。</li>
    </ul>
  </div>
);

export const notes: (string | undefined)[] = [
  '这是发条自带的幻灯片工作台。',
  '工作台在发条内部，页面是 React 组件，画布固定 1920×1080。',
  '常见用法是对 agent 说一句话，让它生成或修改页面。',
  '一套幻灯片就是一个文件夹，入口是 slides/<id>/index.tsx。',
  '导出 PDF / PPTX 在发条里点，或用 npm run build 出静态站。',
];

export const meta: SlideMeta = {
  title: '发条幻灯片工作台',
  createdAt: '2026-01-01T00:00:00.000Z',
};

export default [Cover, Intro, Usage, Structure, ExportPage] satisfies Page[];
