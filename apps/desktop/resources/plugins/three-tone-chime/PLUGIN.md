---
name: 三连音提示音 Three-Tone Chime
description: Three-tone chime when assistant finishes an answer — Web Audio, cross-platform, no notification, no UI. / 小助理回答结束时用 Web Audio 播放三连音提示音，跨平台不依赖系统，不弹系统通知，无界面。
version: 2.0.0
---

## 三连音提示音 Three-Tone Chime

小助理每次在会话中回答结束后，用 Web Audio 播放三连音（C5 → E5 → G5，每音间隔 150ms）。
Plays a three-tone chime (C5 → E5 → G5, 150ms apart) whenever the assistant finishes an answer in the session.

### 触发 Trigger
- 主 run `agent:log` 事件 `kind === 'done'` 时播放，**不是**应用启动时。Fires on main-run `agent:log` `kind === 'done'` — not on app startup.
- 子代理 run 不触发（走独立 session 事件流）。Subagent runs never trigger it (separate event stream).
- 同一 runId 只响一次。Same runId chimes once.

### 特点 Features
- 纯 Web Audio 合成，不调用系统/Windows API，跨平台。Pure Web Audio, no OS/Windows API, cross-platform.
- 不弹系统通知、不产生对话气泡。No system notification, no chat bubble.
- 无可见界面（组件渲染 null）。No visible UI (component renders null).

### 说明 Notes
- 若加载时无用户手势被浏览器自动播放策略拦截（AudioContext suspended），会在首次点击/按键时补播。If autoplay is blocked, the chime retries on first click/keypress.