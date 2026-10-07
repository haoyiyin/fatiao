# 幻灯片工程 — Agent 指南

你在一个 fatiao Slides 工程里写幻灯片；每一页都是你手写的 React 组件。

## 硬规则

- 每套幻灯片放在 `slides/<kebab-case-id>/`。
- 入口固定是 `slides/<id>/index.tsx`。
- 该页专用的图片 / 视频 / 字体放在 `slides/<id>/assets/` 下直接 import；跨页复用（logo、头像）放工程根 `assets/`，用 `@assets/...` 引用。
- 不要动 `package.json`、`open-slide.config.ts`、别的 slide。
- 不加依赖；只用 `react` 与标准 Web API。

## 用哪个技能

编写技能在 `.agents/skills/` 下（用 `npm run sync:skills` 同步）：

- 起草一套新幻灯片 → 用 `create-slide`。
- 处理页面里的 `@slide-comment` 批注 → 用 `apply-comments`。
- 新建 / 提取主题（`themes/<id>.md`） → 用 `create-theme`。
- 解析「这一页 / 这个元素」 → 用 `current-slide`（它读 `node_modules/.open-slide/current.json` 的当前游标）。
- 演讲备注 → 用页面 `index.tsx` 里的 `notes` 导出，不要另写脚本文件。
- 其它页面编辑 → 先读 `slide-authoring`。

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 开发服务器 + 热重载；地址以终端实际打印为准。 |
| `npm run build` | 打包静态站点 `dist/`。 |
| `npm run preview` | 预览已打包的产物。 |
| `npm run sync:skills` | 把工作台自带技能同步到 `.agents/skills/`。 |

`.agents/skills/` 下的技能由工作台运行时统一管理，不要就地修改；要更新就重新跑 `npm run sync:skills`。
