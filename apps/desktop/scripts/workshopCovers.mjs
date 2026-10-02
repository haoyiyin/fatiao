#!/usr/bin/env node
// workshopCovers.mjs — fatiao workshop cover generator (1080x1080, Steam preview size).
//
// One data table (ITEMS) + three template directions (A/B/C). Every cover must carry a real
// subject: a colour emoji hero + colour emoji satellites. No stats, no wireframes, no file chips.
//
// Usage:
//   node apps/desktop/scripts/workshopCovers.mjs --tpl A --items ask,write-a-skill --out /tmp/covers
//   node apps/desktop/scripts/workshopCovers.mjs --tpl A --all --out /tmp/covers
//   node apps/desktop/scripts/workshopCovers.mjs --tpl A --all --check            (geometry self-check)
//
// Every cover is 1080x1080 (Steam preview size), carries a colour-emoji hero + satellites and the
// item's live zh/en workshop title at ONE shared font size. Run --check after any layout edit: it
// fails on clipped text, elements outside the canvas, real collisions and unequal title sizes.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => existsSync(p))
if (!CHROME) { console.error('no Chrome/Chromium found'); process.exit(1) }

// Live workshop title pairs ({en, zh}) — the cover must read the same as the listing title.
// Source: ISteamRemoteStorage/GetPublishedFileDetails for the ids in
// apps/desktop/resources/workshop/catalog.json (fetched 2026-10-01). Refresh by hand when a
// workshop title changes; the cover must never invent copy.
const NAMES = {
  "agent-bot": {
    "en": "Agents",
    "zh": "养龙虾",
    "kind": "plugins"
  },
  "agent-phone": {
    "en": "Phone Number",
    "zh": "手机号",
    "kind": "plugins"
  },
  "ask": {
    "en": "Ask",
    "zh": "提问",
    "kind": "plugins"
  },
  "automation": {
    "en": "Automation",
    "zh": "自动化",
    "kind": "plugins"
  },
  "browser": {
    "en": "Browser Control",
    "zh": "内置浏览器控制",
    "kind": "plugins"
  },
  "cf-publish": {
    "en": "Cloudflare Publish",
    "zh": "Cloudflare 发布",
    "kind": "plugins"
  },
  "computer-use": {
    "en": "Computer Use",
    "zh": "电脑操作",
    "kind": "plugins"
  },
  "crawl4ai": {
    "en": "Web Crawler",
    "zh": "网页爬虫",
    "kind": "plugins"
  },
  "ddgs": {
    "en": "Multi-Engine Search",
    "zh": "多引擎搜索",
    "kind": "plugins"
  },
  "deepseek-web": {
    "en": "DeepSeek Web",
    "zh": "DeepSeek 网页",
    "kind": "plugins"
  },
  "desktop-pet": {
    "en": "Desktop Pet",
    "zh": "桌宠",
    "kind": "plugins"
  },
  "doubao-web": {
    "en": "Doubao Web",
    "zh": "豆包网页",
    "kind": "plugins"
  },
  "evolution": {
    "en": "Evolution",
    "zh": "进化",
    "kind": "plugins"
  },
  "fatiao-ai": {
    "en": "Fatiao-AI",
    "zh": "Fatiao-AI",
    "kind": "plugins"
  },
  "file": {
    "en": "File Search",
    "zh": "文件搜索",
    "kind": "plugins"
  },
  "knowledge": {
    "en": "Knowledge Base",
    "zh": "知识库",
    "kind": "plugins"
  },
  "locale-ar": {
    "en": "Arabic Pack",
    "zh": "حزمة اللغة العربية",
    "kind": "plugins"
  },
  "locale-es": {
    "en": "Spanish Pack",
    "zh": "Paquete de español",
    "kind": "plugins"
  },
  "locale-ja": {
    "en": "Japanese Pack",
    "zh": "日本語パック",
    "kind": "plugins"
  },
  "locale-ko": {
    "en": "Korean Pack",
    "zh": "한국어 팩",
    "kind": "plugins"
  },
  "locale-ru": {
    "en": "Russian Pack",
    "zh": "Русский пакет",
    "kind": "plugins"
  },
  "locale-vi": {
    "en": "Vietnamese Pack",
    "zh": "Gói tiếng Việt",
    "kind": "plugins"
  },
  "locale-zh-hant": {
    "en": "Traditional Chinese Pack",
    "zh": "繁體中文包",
    "kind": "plugins"
  },
  "memory": {
    "en": "Memory",
    "zh": "记忆",
    "kind": "plugins"
  },
  "models": {
    "en": "Custom Models",
    "zh": "自定义模型",
    "kind": "plugins"
  },
  "prompt": {
    "en": "System Prompt",
    "zh": "系统提示词",
    "kind": "plugins"
  },
  "subagent": {
    "en": "Subagents",
    "zh": "小助理",
    "kind": "plugins"
  },
  "tavern": {
    "en": "Tavern",
    "zh": "酒馆",
    "kind": "plugins"
  },
  "three-tone-chime": {
    "en": "Three-Tone Chime",
    "zh": "三连音提示音",
    "kind": "plugins"
  },
  "todo": {
    "en": "Todo",
    "zh": "任务清单",
    "kind": "plugins"
  },
  "voice-input": {
    "en": "Voice Input",
    "zh": "语音输入",
    "kind": "plugins"
  },
  "web": {
    "en": "Web Access",
    "zh": "联网搜索",
    "kind": "plugins"
  },
  "windows": {
    "en": "Windows Ops",
    "zh": "Windows操作",
    "kind": "plugins"
  },
  "agent-browser": {
    "en": "Agent Browser",
    "zh": "浏览器自动化",
    "kind": "skills"
  },
  "architecture-diagram": {
    "en": "Architecture Diagram",
    "zh": "架构图",
    "kind": "skills"
  },
  "caveman": {
    "en": "Caveman",
    "zh": "洞穴模式",
    "kind": "skills"
  },
  "claude-design": {
    "en": "Claude Design",
    "zh": "克劳德设计",
    "kind": "skills"
  },
  "cloudflare-deploy": {
    "en": "Cloudflare Deploy",
    "zh": "Cloudflare 部署",
    "kind": "skills"
  },
  "design-md": {
    "en": "DESIGN.md",
    "zh": "设计规范",
    "kind": "skills"
  },
  "document-to-action-items": {
    "en": "Document to Action Items",
    "zh": "文档转待办",
    "kind": "skills"
  },
  "easy-subtitle": {
    "en": "Easy Subtitle",
    "zh": "智能字幕",
    "kind": "skills"
  },
  "email-inbox-triage": {
    "en": "Email Inbox Triage",
    "zh": "邮件分拣",
    "kind": "skills"
  },
  "excalidraw": {
    "en": "Excalidraw",
    "zh": "手绘白板",
    "kind": "skills"
  },
  "fatiao-docs": {
    "en": "Fatiao Docs",
    "zh": "发条文档",
    "kind": "skills"
  },
  "fatiao-sheets": {
    "en": "Fatiao Sheets",
    "zh": "发条表格",
    "kind": "skills"
  },
  "fatiao-slides": {
    "en": "Fatiao Slides",
    "zh": "发条幻灯片",
    "kind": "skills"
  },
  "frontend-design": {
    "en": "Frontend Design",
    "zh": "前端设计",
    "kind": "skills"
  },
  "grounded-citations": {
    "en": "Grounded Citations",
    "zh": "溯源引用",
    "kind": "skills"
  },
  "himalaya": {
    "en": "Himalaya",
    "zh": "邮件终端",
    "kind": "skills"
  },
  "humanizer": {
    "en": "Humanizer",
    "zh": "去 AI 味",
    "kind": "skills"
  },
  "llm-wiki": {
    "en": "LLM Wiki",
    "zh": "知识维基",
    "kind": "skills"
  },
  "manim-video": {
    "en": "Manim Video",
    "zh": "数学动画",
    "kind": "skills"
  },
  "maps": {
    "en": "Maps",
    "zh": "地图工具",
    "kind": "skills"
  },
  "meeting-action-items": {
    "en": "Meeting Action Items",
    "zh": "会议纪要",
    "kind": "skills"
  },
  "ocr-and-documents": {
    "en": "OCR & Documents",
    "zh": "文档 OCR",
    "kind": "skills"
  },
  "p5js": {
    "en": "p5.js",
    "zh": "创意编程",
    "kind": "skills"
  },
  "pdf": {
    "en": "PDF Toolkit",
    "zh": "PDF 工具箱",
    "kind": "skills"
  },
  "plugin-authoring": {
    "en": "Plugin Authoring",
    "zh": "插件开发",
    "kind": "skills"
  },
  "ponytail": {
    "en": "Ponytail",
    "zh": "马尾辫",
    "kind": "skills"
  },
  "popular-web-designs": {
    "en": "Popular Web Designs",
    "zh": "热门网页设计",
    "kind": "skills"
  },
  "pretext": {
    "en": "Pretext",
    "zh": "文本排版",
    "kind": "skills"
  },
  "sketch": {
    "en": "Sketch",
    "zh": "设计草图",
    "kind": "skills"
  },
  "smart-ocr": {
    "en": "Smart OCR",
    "zh": "智能 OCR",
    "kind": "skills"
  },
  "weekly-review-planning": {
    "en": "Weekly Review & Planning",
    "zh": "周度复盘",
    "kind": "skills"
  },
  "write-a-skill": {
    "en": "Write a Skill",
    "zh": "技能编写指南",
    "kind": "skills"
  },
  "youtube-content": {
    "en": "YouTube Content",
    "zh": "YouTube 内容",
    "kind": "skills"
  }
}

const FONT = `"Noto Sans CJK SC","Noto Sans SC","Source Han Sans SC","PingFang SC","Archivo",system-ui,sans-serif`

// ---------------------------------------------------------------- item table
// kicker = latin name (upper-cased by CSS), big = the name shown large, hero = the emoji subject,
// orbs = the satellites (what the thing does), accent = brand colour of the item.
export const ITEMS = {
  // --- plugins that already had a cover (redo) ---
  'ask':            { kicker: 'Ask', big: '提问', hero: '❓', orbs: ['💬', '🖐️', '✅', '📋'], accent: '#a970ff', accent2: '#d3b4ff', brand: 'Fatiao plugin' },
  'automation':     { kicker: 'Automation', big: '自动化', hero: '⏰', orbs: ['🔁', '📅', '⚡', '🤖'], accent: '#ffb02e', accent2: '#ffd489', brand: 'Fatiao plugin' },
  'browser':        { kicker: 'Browser', big: '浏览器', hero: '🌐', orbs: ['🖱️', '📸', '📝', '🔖'], accent: '#3fa9ff', accent2: '#a6d8ff', brand: 'Fatiao plugin' },
  'computer-use':   { kicker: 'Computer Use', big: '电脑操作', hero: '🖥️', orbs: ['🖱️', '⌨️', '👁️', '🪟'], accent: '#5fd0b6', accent2: '#a9ecdc', brand: 'Fatiao plugin' },
  'crawl4ai':       { kicker: 'Web Crawler', big: '网页爬虫', hero: '🕷️', orbs: ['🕸️', '📄', '🧹', '⛓️'], accent: '#56c8a8', accent2: '#a5e8d5', brand: 'Fatiao plugin' },
  'ddgs':           { kicker: 'Multi-Engine Search', big: '多引擎搜索', hero: '🔎', orbs: ['🦆', '📰', '🖼️', '🧭'], accent: '#4f8cff', accent2: '#a9c6ff', brand: 'Fatiao plugin' },
  'evolution':      { kicker: 'Evolution', big: '进化', hero: '🧬', orbs: ['🔁', '📈', '🧪', '🌱'], accent: '#43d17a', accent2: '#a5ecbd', brand: 'Fatiao plugin' },
  'fatiao-ai':      { kicker: 'Fatiao-AI', big: 'Fatiao-AI', hero: '🤖', orbs: ['⚡', '🔑', '💸', '🧩'], accent: '#ff7a45', accent2: '#ffb694', brand: 'Fatiao plugin' },
  'file':           { kicker: 'File Search', big: '文件搜索', hero: '📁', orbs: ['🔍', '📄', '🗂️', '⚡'], accent: '#f2b544', accent2: '#ffd894', brand: 'Fatiao plugin' },
  'knowledge':      { kicker: 'Knowledge Base', big: '知识库', hero: '📚', orbs: ['🔍', '🧠', '🗃️', '💡'], accent: '#2fb1d6', accent2: '#9fe0f2', brand: 'Fatiao plugin' },
  'memory':         { kicker: 'Memory', big: '记忆', hero: '🧠', orbs: ['💾', '🔁', '💡', '🕰️'], accent: '#ff6fa5', accent2: '#ffb3cd', brand: 'Fatiao plugin' },
  'models':         { kicker: 'Custom Models', big: '自定义模型', hero: '🎛️', orbs: ['🔑', '🧩', '📶', '⚙️'], accent: '#67c9ff', accent2: '#b6e6ff', brand: 'Fatiao plugin' },
  'prompt':         { kicker: 'System Prompt', big: '系统提示词', hero: '📜', orbs: ['✍️', '🎚️', '🧭', '🔧'], accent: '#c0a26b', accent2: '#e6d5b0', brand: 'Fatiao plugin' },
  'subagent':       { kicker: 'Subagents', big: '小助理', hero: '👥', orbs: ['🗂️', '⚡', '🧑💼', '🔀'], accent: '#7bd1ff', accent2: '#bfeaff', brand: 'Fatiao plugin' },
  'todo':           { kicker: 'Todo', big: '任务清单', hero: '✅', orbs: ['📝', '🔔', '📌', '🏁'], accent: '#4ad6a0', accent2: '#a8eccf', brand: 'Fatiao plugin' },
  'voice-input':    { kicker: 'Voice Input', big: '语音输入', hero: '🎙️', orbs: ['🗣️', '📝', '🌍', '⚡'], accent: '#ff5f8f', accent2: '#ffb0c8', brand: 'Fatiao plugin' },
  'web':            { kicker: 'Web Access', big: '联网搜索', hero: '🛰️', orbs: ['🔎', '📰', '🌍', '📡'], accent: '#3d8bff', accent2: '#a5c8ff', brand: 'Fatiao plugin' },
  'windows':        { kicker: 'Windows Ops', big: 'Windows 操作', hero: '🪟', orbs: ['🖱️', '⌨️', '📸', '🗔'], accent: '#38b6ff', accent2: '#a5e2ff', brand: 'Fatiao plugin' },
  'three-tone-chime': { kicker: 'Three-Tone Chime', big: '三连音', hero: '🔔', orbs: ['🎵', '🎶', '🔉', '⏱️'], accent: '#ffc857', accent2: '#ffe3a3', brand: 'Fatiao plugin' },
  // --- the five infographics (redo) ---
  'cf-publish':     { kicker: 'Cloudflare Publish', big: 'Cloudflare 发布', hero: '☁️', orbs: ['🔗', '🚀', '🔒', '🌍'], accent: '#f6821f', accent2: '#ffc38a', brand: 'Fatiao plugin' },
  'cloudflare-deploy': { kicker: 'Cloudflare Deploy', big: 'Cloudflare 部署', hero: '🚀', orbs: ['☁️', '⚙️', '🌍', '⚡'], accent: '#f6821f', accent2: '#ffc38a', brand: 'Fatiao skill' },
  'tavern':         { kicker: 'Tavern', big: '酒馆', hero: '🍺', orbs: ['🎭', '💬', '🎲', '📜'], accent: '#e0a13a', accent2: '#ffd894', brand: 'Fatiao skill' },
  'plugin-authoring': { kicker: 'Plugin Authoring', big: '插件开发', hero: '🧩', orbs: ['📦', '⚙️', '📄', '🧪'], accent: '#8f7dff', accent2: '#c6bcff', brand: 'Fatiao skill' },
  'write-a-skill':  { kicker: 'Write a Skill', big: '技能编写', hero: '📝', orbs: ['✍️', '🧩', '📚', '✅'], accent: '#7c8cff', accent2: '#bcc5ff', brand: 'Fatiao skill' },
  // --- language packs (region flag is the subject) ---
  'locale-zh-hant': { kicker: 'Traditional Chinese', big: '繁體中文', hero: '🇭🇰', orbs: ['🀄', '🏮', '📖', '✍️'], accent: '#e2453c', accent2: '#ff9d96', brand: 'Fatiao language pack' },
  'locale-ja':      { kicker: 'Japanese', big: '日本語', hero: '🇯🇵', orbs: ['🗾', '🌸', '📖', '✍️'], accent: '#e2455c', accent2: '#ffa0b0', brand: 'Fatiao language pack' },
  'locale-ko':      { kicker: 'Korean', big: '한국어', hero: '🇰🇷', orbs: ['🀄', '🌸', '📖', '✍️'], accent: '#5b8dff', accent2: '#b3c9ff', brand: 'Fatiao language pack' },
  'locale-es':      { kicker: 'Spanish', big: 'Español', hero: '🇪🇸', orbs: ['💃', '☀️', '📖', '✍️'], accent: '#f0a636', accent2: '#ffd493', brand: 'Fatiao language pack' },
  'locale-ru':      { kicker: 'Russian', big: 'Русский', hero: '🇷🇺', orbs: ['❄️', '🏛️', '📖', '✍️'], accent: '#5f8bff', accent2: '#b6caff', brand: 'Fatiao language pack' },
  'locale-vi':      { kicker: 'Vietnamese', big: 'Tiếng Việt', hero: '🇻🇳', orbs: ['🍜', '🌾', '📖', '✍️'], accent: '#f5c542', accent2: '#ffe49c', brand: 'Fatiao language pack' },
  'locale-ar':      { kicker: 'Arabic', big: 'العربية', hero: '🕌', orbs: ['🌙', '📜', '📖', '✍️'], accent: '#3fc08a', accent2: '#a8e8cd', brand: 'Fatiao language pack' },
  // --- skills that had no cover ---
  'write-a-skill-skill': {},
}

// skills without a cover yet — hero emoji chosen per subject, filled in below
const SKILLS = {
  'agent-browser': ['Agent Browser', '浏览器自动化', '🕹️', ['🌐', '🖱️', '📸', '🤖'], '#3fa9ff'],
  'architecture-diagram': ['Architecture Diagram', '架构图', '🏗️', ['📐', '🗺️', '🧱', '📊'], '#6ea8ff'],
  'caveman':       ['Caveman', '洞穴模式', '🦴', ['🗿', '🔥', '🪨', '💬'], '#d8934a'],
  'claude-design': ['Claude Design', '克劳德设计', '🎨', ['🖌️', '📐', '🖼️', '✨'], '#e07a5f'],
  'design-md':     ['DESIGN.md', '设计规范', '📘', ['🎯', '🧱', '🔤', '🧭'], '#5b8def'],
  'document-to-action-items': ['Document to Action Items', '文档转待办', '🗒️', ['✅', '📌', '👤', '📅'], '#4ad6a0'],
  'easy-subtitle': ['Easy Subtitle', '智能字幕', '💬', ['🎬', '🎧', '📝', '🌍'], '#ff8a5c'],
  'email-inbox-triage': ['Email Inbox Triage', '邮件分拣', '📧', ['📥', '🏷️', '⭐', '🚩'], '#f2b544'],
  'excalidraw':    ['Excalidraw', '手绘白板', '✏️', ['🖼️', '📐', '🧩', '🖐️'], '#8f7dff'],
  'fatiao-docs':   ['Fatiao Docs', '发条文档', '📄', ['✍️', '📊', '🖨️', '🗂️'], '#4f8cff'],
  'fatiao-sheets': ['Fatiao Sheets', '发条表格', '📊', ['🔢', '🧮', '📈', '🗂️'], '#3fb98a'],
  'fatiao-slides': ['Fatiao Slides', '发条幻灯片', '📽️', ['🖼️', '📊', '✨', '🗂️'], '#ff7043'],
  'frontend-design': ['Frontend Design', '前端设计', '🖥️', ['🎨', '🧱', '📱', '✨'], '#5ec8f2'],
  'grounded-citations': ['Grounded Citations', '溯源引用', '🔗', ['📚', '🔍', '✅', '📝'], '#6fa8dc'],
  'himalaya':      ['Himalaya', '邮件终端', '⌨️', ['📧', '📤', '📥', '🔐'], '#9aa7b8'],
  'humanizer':     ['Humanizer', '去 AI 味', '🫧', ['✍️', '🗣️', '💬', '✨'], '#f28fb1'],
  'llm-wiki':      ['LLM Wiki', '知识维基', '📖', ['🧠', '🔗', '🗂️', '🌐'], '#4fb3d9'],
  'manim-video':   ['Manim Video', '数学动画', '🎞️', ['📐', '🧮', '▶️', '✨'], '#7bd1ff'],
  'maps':          ['Maps', '地图工具', '🗺️', ['📍', '🚗', '🧭', '🛰️'], '#4ac08a'],
  'meeting-action-items': ['Meeting Action Items', '会议纪要', '🎤', ['✅', '👤', '📅', '📝'], '#7f8cff'],
  'ocr-and-documents': ['OCR & Documents', '文档 OCR', '🔍', ['📄', '🖼️', '🔤', '📦'], '#f2b544'],
  'p5js':          ['p5.js', '创意编程', '🎛️', ['🌈', '🎨', '🖼️', '✨'], '#ff7ab8'],
  'pdf':           ['PDF Toolkit', 'PDF 工具箱', '📕', ['🖨️', '✂️', '🔒', '🖊️'], '#e05c5c'],
  'ponytail':      ['Ponytail', '马尾辫', '🎀', ['💬', '🤏', '✂️', '✨'], '#f2a0c0'],
  'popular-web-designs': ['Popular Web Designs', '热门网页设计', '🖼️', ['🟣', '🔵', '⚫', '✨'], '#7c8cff'],
  'pretext':       ['Pretext', '文本排版', '🔤', ['📐', '📏', '🖋️', '🧭'], '#8aa0c0'],
  'sketch':        ['Sketch', '设计草图', '✏️', ['🧻', '🎨', '🖼️', '✨'], '#c0a26b'],
  'smart-ocr':     ['Smart OCR', '智能 OCR', '🖼️', ['🔤', '📄', '🧠', '✅'], '#5ec8f2'],
  'weekly-review-planning': ['Weekly Review & Planning', '周度复盘', '🗓️', ['✅', '🎯', '📈', '📌'], '#4ad6a0'],
  'youtube-content': ['YouTube Content', 'YouTube 内容', '📺', ['🎬', '📝', '🔗', '▶️'], '#ff5a5a'],
  // plugins still without a cover
  'deepseek-web':  ['DeepSeek Web', 'DeepSeek 网页', '🐋', ['💬', '🔑', '🌐', '⚡'], '#4f8cff'],
  'doubao-web':    ['Doubao Web', '豆包网页', '🫘', ['💬', '🔑', '🌐', '⚡'], '#3fa9ff'],
}
for (const [slug, [kicker, big, hero, orbs, accent]] of Object.entries(SKILLS)) {
  if (!ITEMS[slug]) ITEMS[slug] = { kicker, big, hero, orbs, accent, accent2: accent, brand: 'Fatiao skill' }
}
delete ITEMS['write-a-skill-skill']

// ---------------------------------------------------------------- templates
const tplA = (it) => `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1080px;overflow:hidden;position:relative;
 background:radial-gradient(120% 120% at 50% 36%, #1d3763 0%, #0b1428 46%, #04070d 100%);
 font-family:${FONT};color:#eef5ff}
.glow{position:absolute;left:50%;top:41%;transform:translate(-50%,-50%);width:840px;height:840px;border-radius:50%;
 background:radial-gradient(closest-side, ${it.accent}3d, transparent 70%)}
.ring{position:absolute;left:50%;top:41%;transform:translate(-50%,-50%);border-radius:50%;border:1px solid ${it.accent}4d}
.r1{width:660px;height:660px}.r2{width:900px;height:900px;border-color:${it.accent}1f}
.hero{position:absolute;left:50%;top:40%;transform:translate(-50%,-50%);font-size:400px;line-height:1;
 filter:drop-shadow(0 34px 62px rgba(0,0,0,.62))}
.orb{position:absolute;font-size:96px;filter:drop-shadow(0 16px 26px rgba(0,0,0,.55))}
.o1{left:146px;top:186px}.o2{right:138px;top:220px}.o3{left:188px;bottom:330px}.o4{right:164px;bottom:298px}
.brand{position:absolute;left:0;right:0;top:56px;text-align:center;font-size:15px;letter-spacing:.36em;
 text-transform:uppercase;color:${it.accent2}a6}
.tb{position:absolute;left:0;right:0;bottom:68px;text-align:center}
.tline{display:inline-block;font-size:88px;font-weight:800;line-height:1.1;white-space:nowrap;
 text-shadow:0 6px 30px rgba(0,0,0,.55)}
.row{display:block}
.row + .row .tline{margin-top:4px}
</style><body>
<div class="glow"></div><div class="ring r1"></div><div class="ring r2"></div>
<div class="brand">${it.brand}</div>
<div class="hero">${it.hero}</div>
<div class="orb o1">${it.orbs[0]}</div><div class="orb o2">${it.orbs[1]}</div>
<div class="orb o3">${it.orbs[2]}</div><div class="orb o4">${it.orbs[3]}</div>
<div class="tb">${[it.kicker, it.big].filter((v, i, a) => v && a.indexOf(v) === i).map((v) => `<div class="row"><span class="tline fit" data-max="920">${v}</span></div>`).join('')}</div>
<script>
// Both names share ONE font-size: the largest size at which the longer of the two lines still fits.
(() => {
  const BASE = 88, FLOOR = 34
  const lines = [...document.querySelectorAll('.tline.fit')]
  if (!lines.length) return
  let ratio = 1
  for (const el of lines) {
    el.style.fontSize = BASE + 'px'
    const max = Number(el.dataset.max)
    ratio = Math.min(ratio, max / el.scrollWidth)
  }
  const size = Math.max(FLOOR, Math.min(BASE, Math.floor(BASE * ratio)))
  for (const el of lines) el.style.fontSize = size + 'px'
})()
</script>
</body>`

const tplB = (it) => `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1080px;overflow:hidden;position:relative;
 background:linear-gradient(180deg,#121c2f 0%,#0a1220 58%,#060a11 100%);
 font-family:${FONT};color:#eef5ff}
.grid{position:absolute;inset:0;opacity:.55;
 background-image:linear-gradient(${it.accent}12 1px,transparent 1px),linear-gradient(90deg,${it.accent}12 1px,transparent 1px);
 background-size:64px 64px}
.glow{position:absolute;left:50%;top:45%;transform:translate(-50%,-50%);width:800px;height:800px;border-radius:50%;
 background:radial-gradient(closest-side, ${it.accent}30, transparent 70%)}
.tile{position:absolute;left:50%;top:45%;transform:translate(-50%,-50%);width:470px;height:470px;border-radius:116px;
 background:linear-gradient(160deg,rgba(255,255,255,.10),rgba(255,255,255,.02));
 border:2px solid ${it.accent}70;
 box-shadow:0 44px 96px rgba(0,0,0,.62), inset 0 1px 0 rgba(255,255,255,.16);
 display:flex;align-items:center;justify-content:center;font-size:268px;line-height:1}
.chip{position:absolute;font-size:86px;filter:drop-shadow(0 14px 24px rgba(0,0,0,.55))}
.c1{left:140px;top:236px}.c2{right:142px;top:288px}.c3{right:186px;bottom:340px}
.brand{position:absolute;left:0;right:0;top:60px;text-align:center;font-size:15px;letter-spacing:.36em;
 text-transform:uppercase;color:${it.accent2}a6}
.tb{position:absolute;left:0;right:0;bottom:92px;text-align:center}
.kicker{font-size:19px;letter-spacing:.42em;text-transform:uppercase;color:${it.accent2};margin-bottom:14px}
h1{font-size:88px;font-weight:800;line-height:1}
</style><body>
<div class="grid"></div><div class="glow"></div>
<div class="brand">${it.brand}</div>
<div class="tile">${it.hero}</div>
<div class="chip c1">${it.orbs[0]}</div><div class="chip c2">${it.orbs[1]}</div><div class="chip c3">${it.orbs[2]}</div>
<div class="tb"><div class="kicker">${it.kicker}</div><h1>${it.big}</h1></div>
</body>`

const tplC = (it) => `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1080px;overflow:hidden;position:relative;
 background:radial-gradient(125% 125% at 30% 18%, #fffdf9 0%, #f5efe4 52%, #eadfd0 100%);
 font-family:${FONT};color:#15171c}
.disc{position:absolute;left:50%;top:41%;transform:translate(-50%,-50%);width:760px;height:760px;border-radius:50%;
 background:radial-gradient(closest-side, ${it.accent}4a, ${it.accent}1a 62%, transparent 78%)}
.hero{position:absolute;left:50%;top:40%;transform:translate(-50%,-50%) rotate(-5deg);font-size:400px;line-height:1;
 filter:drop-shadow(0 28px 40px rgba(50,36,14,.32))}
.s1{position:absolute;left:112px;top:168px;font-size:176px;transform:rotate(-14deg);filter:drop-shadow(0 16px 24px rgba(50,36,14,.26))}
.s2{position:absolute;right:96px;top:228px;font-size:166px;transform:rotate(12deg);filter:drop-shadow(0 16px 24px rgba(50,36,14,.26))}
.s3{position:absolute;right:142px;bottom:232px;font-size:158px;transform:rotate(-8deg);filter:drop-shadow(0 16px 24px rgba(50,36,14,.26))}
.brand{position:absolute;left:62px;top:56px;font-size:16px;letter-spacing:.3em;text-transform:uppercase;color:#15171cb0}
.tb{position:absolute;left:0;right:0;bottom:82px;text-align:center}
.kicker{font-size:19px;letter-spacing:.4em;text-transform:uppercase;color:${it.accent};font-weight:700;margin-bottom:16px}
h1{font-size:100px;font-weight:800;line-height:1;letter-spacing:-.01em}
.rule{width:132px;height:10px;border-radius:6px;background:${it.accent};margin:26px auto 0}
</style><body>
<div class="disc"></div>
<div class="brand">${it.brand}</div>
<div class="hero">${it.hero}</div>
<div class="s1">${it.orbs[0]}</div><div class="s2">${it.orbs[1]}</div><div class="s3">${it.orbs[2]}</div>
<div class="tb"><div class="kicker">${it.kicker}</div><h1>${it.big}</h1><div class="rule"></div></div>
</body>`

// In-page geometry self-check: the verdict lands in #__check (display:none, no effect on the PNG)
// and is read back with --dump-dom in --check mode.
const CHECK = `
<div id="__check" style="display:none"></div>
<script>
(() => {
  const W = 1080, H = 1080, bad = []
  const all = [...document.querySelectorAll('body *')].filter((el) => el.id !== '__check')
  for (const el of all) {
    const r = el.getBoundingClientRect()
    if (!r.width && !r.height) continue
    const n = el.tagName + (el.className ? '.' + String(el.className).split(' ')[0] : '')
    // .ring is a deliberate decoration that bleeds off-canvas — the one line to ignore by name
    if (!el.classList.contains('ring') && (r.right > W + 1 || r.bottom > H + 1 || r.left < -1 || r.top < -1)) bad.push('OUTSIDE ' + n)
    if (el.scrollWidth > el.clientWidth + 2) bad.push('OVERFLOW ' + n + ' ' + el.scrollWidth + '>' + el.clientWidth)
  }
  const boxes = [...document.querySelectorAll('.hero,.orb,.tb')]
    .map((e) => ({ n: e.className, r: e.getBoundingClientRect() }))
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i].r, b = boxes[j].r
    // box overlap is not ink overlap (an emoji's em box is wider than its glyph): only a real
    // intrusion of >40px on BOTH axes counts.
    const ow = Math.min(a.right, b.right) - Math.max(a.left, b.left)
    const oh = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
    if (ow > 40 && oh > 40) bad.push('COLLIDE ' + boxes[i].n + ' / ' + boxes[j].n + ' ' + Math.round(ow) + 'x' + Math.round(oh))
  }
  const lines = [...document.querySelectorAll('.tline')]
  if (lines.length) {
    const sizes = new Set(lines.map((l) => Math.round(parseFloat(getComputedStyle(l).fontSize))))
    if (sizes.size > 1) bad.push('TITLE-SIZE-MISMATCH ' + [...sizes].join(','))
  }
  document.getElementById('__check').textContent = JSON.stringify(bad)
})()
</script>`

const TPL = { A: tplA, B: tplB, C: tplC }

// ---------------------------------------------------------------- render
const argv = process.argv.slice(2)
const getArg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null }
export const tpl = getArg('--tpl') || 'A'
// MUST be absolute: a relative --out makes `file://samples2/x.html` a malformed URL and Chrome
// silently screenshots a blank page (~23 KB PNG) instead of erroring.
export const outDir = resolve(getArg('--out') || join(HERE, 'workshop-previews'))
const only = getArg('--items') ? getArg('--items').split(',') : null
const all = argv.includes('--all')
const CHECK_ONLY = argv.includes('--check')
const slugs = all ? Object.keys(ITEMS) : (only || [])

const USER_DATA = join(tmpdir(), `fatiao-cov-${process.pid}`)
mkdirSync(USER_DATA, { recursive: true })
process.on('exit', () => rmSync(USER_DATA, { recursive: true, force: true }))
const results = []
for (const slug of slugs) {
  const live = NAMES[slug]
  const it = { ...ITEMS[slug], ...(live ? { kicker: live.en, big: live.zh } : {}) }
  if (!ITEMS[slug]) { console.error(`NO EMOJI DATA for ${slug} — add it to ITEMS`); process.exitCode = 1; continue }
  if (!live) { console.error(`NO LIVE NAME for ${slug} — add it to the NAMES table`); process.exitCode = 1; continue }
  const fn = TPL[tpl]
  const html = fn(it) + CHECK
  mkdirSync(join(outDir, slug), { recursive: true })
  // the intermediate HTML stays in the throwaway profile dir — only preview.png belongs in the repo
  const h = join(USER_DATA, `${slug}.html`)
  const png = join(outDir, slug, 'preview.png')
  writeFileSync(h, html)
  // One Chrome per render with its own profile dir: sharing the default profile can make Chrome
  // hand the URL to an already-running instance and screenshot a blank page (~23 KB PNG).
  const args = (prof) => CHECK_ONLY
    ? ['--headless', '--disable-gpu', '--no-first-run', '--hide-scrollbars', '--force-device-scale-factor=1',
       '--window-size=1080,1080', `--user-data-dir=${prof}`, '--virtual-time-budget=1500', '--dump-dom', `file://${h}`]
    : ['--headless', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
       '--force-device-scale-factor=1', '--window-size=1080,1080', `--user-data-dir=${prof}`,
       `--screenshot=${png}`, `file://${h}`]
  if (CHECK_ONLY) {
    const prof = join(USER_DATA, `${slug}-c`)
    const dom = execFileSync(CHROME, args(prof), { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).toString()
    const m = dom.match(/<div id="__check"[^>]*>([^<]*)<\/div>/)
    const verdict = m ? m[1] : '<missing verdict>'
    console.log(`${slug}: ${verdict === '[]' ? 'clean' : verdict}`)
    if (verdict !== '[]') process.exitCode = 1
    continue
  }
  const shots = []
  for (let attempt = 0; attempt < 3; attempt++) {
    const prof = join(USER_DATA, `${slug}-${attempt}`)
    execFileSync(CHROME, args(prof), { stdio: 'ignore' })
    shots.push(readFileSync(png).length)
    if (shots[attempt] > 60000) break // a real 1080×1080 render is hundreds of KB; a blank page ~20 KB
  }
  const b = readFileSync(png)
  const w = b.readUInt32BE(16), hh = b.readUInt32BE(20)
  const ok = w === 1080 && hh === 1080
  if (!ok) process.exitCode = 1
  results.push(`${slug}: ${w}x${hh} ${ok ? 'OK' : 'MISMATCH'} ${b.length}b`)
}
console.log(`template ${tpl} → ${outDir}\n` + results.join('\n'))
