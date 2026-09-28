# 酒馆（Tavern）

本机角色扮演页面。插件在本机启动一个只监听 `127.0.0.1` 的小型网页服务，用系统浏览器打开即可管理角色卡、世界书、预设，并直接和角色对话。数据全部保存在本机，不再占用发条的聊天会话。

## 使用

1. 打开 **设置 → 插件 → 酒馆**（或左侧栏的「酒馆」入口），打开「开启酒馆」（默认关闭，不会在你没同意时监听端口）。
2. 页面端口默认 `17893`，可改；只监听 `127.0.0.1`，不对局域网开放。
3. 点 **打开酒馆**，系统默认浏览器会打开 `http://127.0.0.1:<端口>`。

配置页还提供运行状态、角色卡/会话/世界书/预设数量、错误提示与「重启服务」。

## 页面功能

- **角色卡**：导入 SillyTavern 角色卡（PNG / JSON / charx），新建、编辑（人设 / 开场白 / 备选开场白 / 示例对话 / 系统提示等），上传头像，导出 PNG / JSON / charx，删除（连带其会话）。
- **聊天**：选择开场白开始对话，流式显示回复；支持「继续」「重新生成」、生成中「停止接收」、删除会话；会话设置里可换标题、勾选世界书、选择预设。生成失败时你发的那条消息仍然留在会话里（点「重新生成」即可重试）。
- **世界书**：条目编辑器（关键词 / 次级关键词 / 常驻 / 选择性 / 位置 / 深度 / 顺序 / 概率 / 停用），支持 JSON 导入导出。只在会话设置里勾选后生效。正则关键词（`/pattern/flags`）会做安全过滤：可疑的嵌套量词与可重叠分支（如 `/(a|aa)+$/`）会被忽略并永不匹配，以免卡死服务。
- **导入限制**：单个文件上限 32MB（超限会明确提示）。
- **预设**：系统提示块（启用 / 角色 / 深度 / 内容）与生成参数（温度、最大长度、top-p、top-k、惩罚、停止串）。

## 模型来源

页面「设置」里二选一：

- **跟随发条**：用发条当前选中的模型，不需要额外配置；非流式（回复一次性出现），输出长度由发条控制。需先在 **设置 → 模型** 里登录或配置一个模型。
- **自配 OpenAI 兼容接口**：填接口地址（到 `/v1` 为止）、API 密钥、模型名；支持流式输出，参数可控。密钥只写在本机 `settings.json`，读取接口不回显。

该页面的「最大回复长度 / 温度 / top-p」可覆盖预设里的同名参数；留空表示跟随预设。

## 语言

配置页与页面都支持中文 / English：应用语言是中文（`zh*`）时显示中文，其余语言（含未翻译的语言）一律回退英文；web 页面按浏览器首选语言同规则判断，也可用 `?lang=zh` / `?lang=en` 强制。

## 数据与隐私

- 数据目录：`<数据根>/agent/plugins/tavern/data`
  - `characters/<id>/card.json` + `avatar.png`（角色卡与头像）
  - `worlds/<id>.json`、`presets/<id>.json`
  - `chats/<id>.json`（会话与消息）
  - `settings.json`（模型来源、参数、用户人设；含密钥时为本机明文）
- 服务只监听 `127.0.0.1`，并拒绝跨站来源请求；页面不使用发条的会话、也不做任何会话注入。
- 关闭「开启酒馆」即停止监听；禁用/删除插件同样停止。

## 排障

| 现象 | 处理 |
| --- | --- |
| 状态显示「端口被占用」 | 换一个端口（1024–65535），保存后再看状态；如果只是换端口失败，服务会自动回到原来的端口继续跑 |
| 导入报「这不是有效的角色卡 PNG」/「文件不是合法的 JSON」 | 选错了文件（世界书请走「世界书 → 导入 JSON」，角色卡支持 PNG / JSON / charx） |
| 发送失败后输入框是空的 | 你那条消息已经记在会话里，点「重新生成」重试即可；输入框保持清空，避免重复发送 |
| 点「打开酒馆」没反应 | 先确认状态是「运行中」；系统浏览器无法打开时会显示原因 |
| 回复报「发条里还没有可用的模型」 | 到 设置 → 模型 登录或配置一个模型，或在页面里改用自配接口 |
| 需要重新监听 | 配置页点「重启服务」 |

## 开发

纯插件实现，无宿主改动。结构：

| 文件 | 作用 |
| --- | --- |
| `backend.js` | 包入口：读 `config.json`（enabled / port）、起停服务、注册 PORT A 服务（status / sync / restart / openExternal）、生命周期（app-ready 起、before-quit / plugin-disabled 停） |
| `server.js` | `node:http` 服务：静态页 + JSON API + 聊天 NDJSON 流；绑定 `127.0.0.1`、拒绝跨站来源 |
| `llm.js` | 两条补全路径：宿主 `completeOnce`（fatiao）与自配 OpenAI 兼容接口（流式） |
| `library.js` / `store.js` | 角色卡 / 世界书 / 预设的存取（原子写、宽容读） |
| `chats.js` / `settings.js` | 会话与页面设置 |
| `core/*` | 角色卡解析（PNG tEXt / zip / JSON）、世界书激活、预设块表、宏、装配管道 |
| `importer.js` | 导入解析与导出编码 |
| `web/*` | 浏览器页面（原生 JS，无构建步骤） |
| `ui/client.js` | 发条内的控制页（`plugin.config` + `shell.main.plugin` + 侧栏入口） |

自检（都可在任意平台跑）：

```bash
node apps/desktop/resources/plugins/tavern/backend.selfcheck.mjs   # 真起服务 + 真 HTTP + 假上游
node apps/desktop/resources/plugins/tavern/pack.selfcheck.mjs      # 结构/文案/本地化/绑定守卫
node apps/desktop/resources/plugins/tavern/card.selfcheck.mjs      # core: 角色卡
node apps/desktop/resources/plugins/tavern/worldbook.selfcheck.mjs # core: 世界书
node apps/desktop/resources/plugins/tavern/preset.selfcheck.mjs    # core: 预设
node apps/desktop/resources/plugins/tavern/pipeline.selfcheck.mjs  # core: 装配
node apps/desktop/resources/plugins/tavern/macros.selfcheck.mjs    # core: 宏
```

浏览器冒烟（需要本机装了 Chrome/Chromium；没有则 SKIP）：

```bash
node apps/desktop/resources/plugins/tavern/web.probe.mjs
```
