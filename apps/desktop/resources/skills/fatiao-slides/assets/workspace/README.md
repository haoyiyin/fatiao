# 幻灯片工作台

这是一个 fatiao Slides 工程：用 React 组件写幻灯片，每页渲染进固定的 1920 × 1080 画布。
页面文件放在 `slides/<id>/index.tsx`，入口默认导出一个「页面组件数组」。

## 快速开始

```bash
npm install
npm run dev
```

`npm run dev` 启动后，终端会打印本机地址（形如 `http://localhost:<port>/`）。
**以它打印的地址为准，不要假设端口。**

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 启动开发服务器 + 热重载。 |
| `npm run build` | 打包成可部署的静态站点（`dist/`）。 |
| `npm run preview` | 本地预览已打包的产物。 |
| `npm run sync:skills` | 把工作台自带的编写技能同步到 `.agents/skills/`。 |

## 写一页

```tsx
// slides/my-slide/index.tsx
import type { Page, SlideMeta } from '@open-slide/core';

const Cover: Page = () => (
  <div style={{ width: '100%', height: '100%' }}>你好</div>
);

export const meta: SlideMeta = { title: '我的幻灯片' };
export default [Cover] satisfies Page[];
```

该页专用的图片 / 视频 / 字体放在同目录 `assets/` 下直接 import；
跨页复用的资产放工程根 `assets/`，用 `@assets/...` 引用。

## 导航

- 方向键 / PageUp / PageDown 翻页。
- `F` 进入全屏放映，Esc 退出。
- 放映模式下：空格 / → 下一页，← 上一页。

## 配置

根目录可选 `open-slide.config.ts`，支持字段 `slidesDir`、`port`。
