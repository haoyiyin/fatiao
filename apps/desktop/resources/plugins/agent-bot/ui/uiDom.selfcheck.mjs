// ui/uiDom.selfcheck.mjs — the agent-bot page driven by REAL React + antd in a
// REAL headless Chrome (offline: every asset is served from this machine).
//
// The stub suite (ui.selfcheck.mjs) walks an element tree; this one mounts the
// real ui/client.js through the same `new Function('React','antd', src)` host
// wrapper, renders the page inside React.StrictMode (mount → cleanup → mount),
// clicks real buttons and asserts the real DOM + the PORT A calls the handlers
// make. It is the regression lock for:
//   * the three seat registrations, the robot nav glyph and the 养龙虾 label;
//   * list rows with pencil/trash icon buttons (trash asks first) — and the trash
//     deletes DIRECTLY: the confirm must never flash the edit view first (the
//     Popconfirm overlay is a React child of the clickable row, so its 确定 click
//     would otherwise bubble into the row's onClick and open the editor);
//   * v7 create = channel list first (every channel is a plain chooser — no
//     channel is owned, so none is greyed) → the channel's panel INSIDE the modal
//     with NO agent → the channel writes its own bot record →
//     agentCreateWithChannel({channel,brand,locale,botId}) only once the channel
//     is ready → success line + post-pair line, and the page never leaves the list;
//   * agentOnboardStart runs exactly once AFTER the create, never from the edit
//     view, and no panel promises to message the user first;
//   * 移除渠道 appears only for a bound AND configured channel;
//   * a not-allowed drop renders as the denied hint line with 允许 TA, never
//     under 最近错误 (a real failure still does);
//   * channelSet on the radio, botsUpdate(botId) from the inline form;
//   * 微信 / Signal are 多账号 = 多 bot (NOT an account pool): the edit panel renders
//     ONLY the agent's own record (one 启用 switch, 重连, a clear action, folded
//     高级) with no 添加账号 / 选用 / 未绑定 and no other record's identity; the
//     create flow pairs a NEW account only; cancelling it clears the draft;
//   * no status tab / master switch / 新增机器人 / per-bot switch / 新建技能;
//   * the feishu pairing QR surviving the StrictMode remount.
//
// No Chrome / no node_modules UMD builds → loud SKIP, exit 0 (the suite must
// stay green on machines without a browser; the invariant is locked wherever a
// browser exists).
//
// Run: node apps/desktop/resources/plugins/agent-bot/ui/uiDom.selfcheck.mjs

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { qrMatrixText } from '../qr.js'

const here = dirname(fileURLToPath(import.meta.url))
const packRoot = resolve(here, '..')

// Walk up to the repo root that owns the installed React/antd UMD builds (the
// pack can be copied elsewhere, e.g. into a mutation-test tree).
function findRepoRoot(start) {
  let dir = start
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'node_modules/react/umd/react.development.js'))) return dir
    const up = resolve(dir, '..')
    if (up === dir) break
    dir = up
  }
  return null
}
const repoRoot = findRepoRoot(here)
if (!repoRoot) skip('no node_modules with the React/antd UMD builds found above the pack')

function chromePath() {
  if (process.env.FATIAO_CHROME && existsSync(process.env.FATIAO_CHROME)) return process.env.FATIAO_CHROME
  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  for (const c of candidates) if (c.includes('/') ? existsSync(c) : true) return c
  return null
}

function skip(reason) {
  console.log(`SKIP uiDom.selfcheck: ${reason}`)
  process.exit(0)
}

const chrome = chromePath()
if (!chrome) skip('no Chrome/Chromium found (set FATIAO_CHROME)')

const ASSETS = {
  '/react.js': join(repoRoot, 'node_modules/react/umd/react.development.js'),
  '/react-dom.js': join(repoRoot, 'node_modules/react-dom/umd/react-dom.development.js'),
  '/antd.js': join(repoRoot, 'node_modules/antd/dist/antd.min.js'),
  '/dayjs.js': join(repoRoot, 'node_modules/dayjs/dayjs.min.js'),
}
for (const [route, file] of Object.entries(ASSETS)) {
  if (!existsSync(file)) skip(`missing UMD asset ${route} (${file})`)
}

const MOCK = {
  agent: { id: 'a1', name: '工作助理', persona: '你是小发。', reuseFatiaoSkills: false, replyProgress: 'chat' },
  owner: { id: 'a9', name: '别的助手', persona: '', reuseFatiaoSkills: true, replyProgress: 'verbose' },
  feishuBot: { id: 'fb1', brand: 'feishu', appId: '', enabled: false, state: 'off', connected: false },
  qr: qrMatrixText('https://example.com/agent-bot-pair'),
}

const driver = `
(async function () {
  var out = { checks: [], calls: [], error: '', done: false, errors: [] };
  window.__out = out;
  window.addEventListener('error', function (e) { out.errors.push('window.error: ' + String(e.message || e)); });
  var origErr = console.error;
  console.error = function () { out.errors.push(Array.prototype.map.call(arguments, function (a) { return String(a && a.stack ? a.stack : a); }).join(' ').slice(0, 1500)); origErr.apply(console, arguments); };
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var bodyText = function () { return document.body.innerText || ''; };
  var norm = function (s) { return String(s || '').replace(/\\s+/g, ''); };
  var waitFor = async function (fn, ms, label) {
    var end = Date.now() + (ms || 6000);
    for (;;) {
      var v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timeout waiting for ' + (label || 'condition') + ' :: ' + bodyText().replace(/\\n/g, ' | ').slice(0, 700));
      await sleep(30);
    }
  };
  var ok = function (name, cond, extra) {
    out.checks.push({ name: name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
  };
  var qsa = function (sel, scope) { return Array.prototype.slice.call((scope || document).querySelectorAll(sel)); };
  // A closed antd Modal keeps its subtree in the DOM (display:none), so DOM
  // counts must ignore hidden nodes.
  var visible = function (el) { return !!el && el.offsetParent !== null; };
  var textareas = function () { return qsa('textarea').filter(visible); };
  var clickables = function (scope) { return qsa('button, .ant-radio-button-wrapper', scope); };
  var withText = function (scope, t) {
    var want = norm(t);
    return clickables(scope).filter(function (e) { return norm(e.textContent) === want; });
  };
  var clickText = function (t) {
    var hit = withText(document.body, t)[0];
    if (!hit) throw new Error('no clickable with text: ' + t + ' — body: ' + bodyText().slice(0, 300) + ' — errors: ' + out.errors.join(' || ').slice(0, 1200));
    hit.click();
    return hit;
  };
  var clickLastButton = function (t) {
    var els = qsa('button').filter(function (e) { return norm(e.textContent) === norm(t); });
    if (!els.length) throw new Error('no button with text: ' + t);
    els[els.length - 1].click();
    return els[els.length - 1];
  };
  var clickFirstButton = function (t) {
    var els = qsa('button').filter(function (e) { return norm(e.textContent) === norm(t); });
    if (!els.length) throw new Error('no button with text: ' + t);
    els[0].click();
    return els[0];
  };
  // A modal's primary action is disabled while the shared busy flag is up. The
  // create flow renders its success line BEFORE the post-create refresh clears
  // that flag, so clicking 完成 the instant the success line appears can land on
  // a DISABLED button: the click is swallowed and the modal never closes. Wait
  // for the button to be enabled, then click it.
  var clickEnabled = async function (t) {
    var el = await waitFor(function () {
      var e = withText(document.body, t).filter(visible)[0];
      return e && e.disabled !== true ? e : null;
    }, 8000, 'the ' + t + ' button to become enabled');
    el.click();
    return el;
  };
  var setValue = function (el, v) {
    if (!el) throw new Error('setValue: element missing (value=' + String(v).slice(0, 40) + ') — body: ' + bodyText().slice(0, 260));
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  var byPlaceholder = function (ph) { return qsa('input[placeholder]').filter(function (e) { return e.placeholder === ph; })[0] || null; };
  var clickRow = function (name) {
    var el = qsa('span.ant-typography').filter(function (e) { return norm(e.textContent) === norm(name); })[0];
    if (!el) throw new Error('no agent row named ' + name);
    el.click();
    return el;
  };
  var rowButton = function (name, label) {
    var el = qsa('span.ant-typography').filter(function (e) { return norm(e.textContent) === norm(name); })[0];
    if (!el) throw new Error('no agent row named ' + name);
    var row = el;
    while (row && !(row.querySelector && row.querySelector('button[aria-label="' + label + '"]'))) row = row.parentElement;
    var btn = row && row.querySelector('button[aria-label="' + label + '"]');
    if (!btn) throw new Error('no ' + label + ' button in the row for ' + name);
    return btn;
  };
  var callArgs = function (method) { return out.calls.filter(function (c) { return c.method === method; }); };
  // The channelCall calls the UI made for ONE channel + method.
  var chCalls = function (ch, m) {
    return callArgs('channelCall').filter(function (c) { return c.args.channel === ch && c.args.method === m; });
  };
  try {
    if (!window.React || !window.ReactDOM || !window.antd || !window.dayjs) throw new Error('UMD globals missing');
    var MOCK = ${JSON.stringify(MOCK)};
    var QR = ${JSON.stringify(MOCK.qr)};
    var src = await (await fetch('/client-src')).text();

    // ── mutable PORT A stub (same shape as the real pack services) ──
    var DB = {
      agents: [MOCK.agent, MOCK.owner],
      bindings: [{ agentId: 'a9', channel: 'wechat', botId: 'account' }, { agentId: 'a1', channel: 'feishu', botId: 'fb1' }],
      connectedBot: '',
      accountConnected: {},
      events: [],
      denied: null,
      bots: {},
      wxDraft: '',
      sgDraft: '',
      wxAuto: false,
      sgAuto: false,
      wxPairHold: false,
      sgPairHold: false,
      latency: 0,
      // One agent's own long-term store (PORT A agentMemory): a1 remembers two
      // things, a9 none. Written by chatting with the agent, read here only.
      memory: {
        a1: [
          { id: 'm1', target: 'user', content: '他喜欢在早上开会', category: 'preference', room: 'feishu:ou_x', createdAt: 1750000000000 },
          { id: 'm2', target: 'failure', content: '动手前先确认文件路径', room: 'feishu:ou_x', createdAt: 1750000000000 },
        ],
        a9: [],
      },
    };
    var CHANNELS = ['wechat', 'telegram', 'qq', 'feishu', 'signal'].map(function (id) {
      return {
        channel: id,
        label: {
          wechat: { zh: '微信', en: 'WeChat' },
          telegram: { zh: 'Telegram', en: 'Telegram' },
          qq: { zh: 'QQ', en: 'QQ' },
          feishu: { zh: '飞书 / Lark', en: 'Feishu / Lark' },
          signal: { zh: 'Signal', en: 'Signal' },
        }[id],
        caps: { multiAccount: true },
        enabled: true,
        connected: 0,
        error: '',
      };
    });
    var hostCall = async function (method, args) {
      args = args || {};
      out.calls.push({ method: method, args: JSON.parse(JSON.stringify(args)) });
      // Real IPC has a round-trip. Without it the delete's refresh lands before
      // React commits the click, so a bubbling 确定 (which opens the editor) is
      // masked by the already-deleted agent and the flash guard cannot see it.
      if (DB.latency && /^(agentsRemove|agentsList|bindingsList|status)$/.test(method)) await sleep(DB.latency);
      if (method === 'agentsList') return { max: 20, agents: DB.agents };
      if (method === 'agentsUpdate') {
        var hit = DB.agents.filter(function (a) { return a.id === args.agentId; })[0];
        if (hit) Object.assign(hit, args.patch || {});
        return { agent: hit, agents: DB.agents };
      }
      if (method === 'agentsRemove') {
        DB.agents = DB.agents.filter(function (a) { return a.id !== args.agentId; });
        DB.bindings = DB.bindings.filter(function (b) { return b.agentId !== args.agentId; });
        return { agents: DB.agents, bindings: DB.bindings };
      }
      if (method === 'agentCreateWithChannel') {
        var LABELS = { wechat: '微信', telegram: 'Telegram', qq: 'QQ', feishu: '飞书', signal: 'Signal' };
        var label = args.channel === 'feishu' && args.brand === 'lark' ? 'Lark' : LABELS[args.channel];
        var name = label + ' agent';
        DB.agents = DB.agents.concat([{ id: 'a2', name: name, persona: '', reuseFatiaoSkills: true, replyProgress: 'verbose' }]);
        DB.bindings = DB.bindings.concat([{ agentId: 'a2', channel: args.channel, botId: args.botId || 'a2' }]);
        return { agentId: 'a2', channel: args.channel, botId: args.botId || 'a2', name: name };
      }
      if (method === 'agentOnboardStart') return { ok: true, sent: false, askedAt: 0, done: false };
      if (method === 'agentMemory') {
        var mine = DB.memory[args.agentId] || [];
        if (args.op === 'clear') {
          DB.memory[args.agentId] = [];
          return { agentId: args.agentId, count: 0, used: 0, max: 50, removed: mine.length, entries: [] };
        }
        return { agentId: args.agentId, count: mine.length, used: 0, max: 50, entries: mine.map(function (e) { return Object.assign({}, e); }) };
      }
      if (method === 'bindingsList') return { bindings: DB.bindings, channels: [] };
      if (method === 'skillsList') return { agentId: args.agentId, skills: [{ slug: 'report-writer', hasSkill: true, hidden: false }] };
      if (method === 'skillsRemove') return { agentId: args.agentId, skills: [] };
      if (method === 'skillsReveal') return { ok: true, dir: '/tmp/x' };
      if (method === 'status') {
        return {
          enabled: true,
          agents: DB.agents.length,
          bindings: DB.bindings.length,
          channels: CHANNELS.map(function (c) {
            var b = DB.bindings.filter(function (x) { return x.channel === c.channel; })[0];
            return Object.assign({}, c, { connected: b && String(b.botId) === String(DB.connectedBot) ? 1 : 0, bots: [] });
          }),
          events: DB.events,
        };
      }
      if (method === 'globalGet' || method === 'globalSet') return { enabled: true };
      if (method === 'channelSet') {
        var botId = args.botId || args.agentId;
        DB.bindings = DB.bindings.filter(function (b) { return b.agentId !== args.agentId; }).concat([{ agentId: args.agentId, channel: args.channel, botId: botId }]);
        return { agentId: args.agentId, channel: args.channel, botId: botId };
      }
      if (method === 'channelClear') {
        DB.bindings = DB.bindings.filter(function (b) { return b.agentId !== args.agentId; });
        return { agentId: args.agentId, channel: '', botId: '' };
      }
      if (method === 'channelCall') {
        var ch = args.channel;
        var m = args.method;
        var bind = DB.bindings.filter(function (b) { return b.channel === ch; })[0] || {};
        var connected = (bind.botId && String(bind.botId) === String(DB.connectedBot)) || !!DB.accountConnected[ch];
        if (m === 'status') {
          if (ch === 'wechat' && DB.wxAuto && DB.wxDraft && !DB.wxPairHold) DB.connectedBot = DB.wxDraft;
          if (ch === 'signal' && DB.sgAuto && DB.sgDraft && !DB.sgPairHold) DB.connectedBot = DB.sgDraft;
          var bots = DB.bots[ch]
            ? DB.bots[ch].map(function (b) { return Object.assign({}, b, { connected: String(b.id) === String(DB.connectedBot), denied: DB.denied }); })
            : null;
          if (ch === 'feishu') {
            if (!bots) bots = [Object.assign({}, MOCK.feishuBot, { connected: !!connected, denied: DB.denied })];
            return { enabled: true, state: connected ? 'online' : 'off', bots: bots, botCount: bots.length, totalPeers: 0, outbox: 0, config: {} };
          }
          if (ch === 'wechat' || ch === 'signal') {
            // Per-account rows: this account's own connection, never the channel's.
            if (!bots) bots = [{ id: bind.botId || ch }];
            var rows2 = bots.map(function (b) {
              var on = String(b.id) === String(DB.connectedBot) || !!DB.accountConnected[ch];
              return Object.assign({}, b, {
                connected: on,
                state: on ? 'connected' : 'logged-out',
                accountId: b.accountId,
                phone: b.phone,
              });
            });
            var anyOn = rows2.some(function (r) { return r.connected; });
            return {
              enabled: true,
              state: anyOn ? 'connected' : 'logged-out',
              connected: anyOn,
              bots: rows2,
              botCount: rows2.length,
              totalPeers: 0,
              outbox: 0,
              config: {},
              runtime: { ready: true, supported: true },
            };
          }
          if (!bots) bots = [{ id: bind.botId || ch, connected: !!connected, state: connected ? 'connected' : 'idle', denied: DB.denied }];
          return { enabled: true, state: connected ? 'connected' : 'logged-out', connected: !!connected, bots: bots, botCount: bots.length, totalPeers: 0, outbox: 0, config: {} };
        }
        if (m === 'botsAllowPeer') { DB.denied = null; return { ok: true }; }
        if (m === 'botsAdd') {
          var draftId = ch === 'telegram' ? 'telegram-draft' : (ch === 'wechat' ? 'wx-draft' : (ch === 'signal' ? 'sg-draft' : ch + '-draft'));
          var newRow = { id: draftId, label: (args.args.bot && args.args.bot.label) || 'B', hasToken: !!(args.args.bot && args.args.bot.secret), enabled: ch === 'telegram' };
          if (ch === 'wechat') newRow.accountId = 'wxid_' + draftId;
          if (ch === 'signal') newRow.phone = '+8613800000000';
          DB.bots[ch] = (DB.bots[ch] || []).filter(function (b) { return String(b.id) !== draftId; }).concat([newRow]);
          if (ch === 'wechat') { DB.wxDraft = draftId; DB.wxAuto = true; return { ok: true, id: draftId, bot: { id: draftId }, qr: QR, expiresInMs: 300000, bots: DB.bots[ch] }; }
          if (ch === 'signal') { DB.sgDraft = draftId; DB.sgAuto = true; return { ok: true, botId: draftId, qr: QR, expiresInMs: 300000, bots: DB.bots[ch] }; }
          return { bots: DB.bots[ch] };
        }
        if (m === 'botsSetEnabled') {
          if (DB.bots[ch]) {
            DB.bots[ch] = DB.bots[ch].map(function (b) {
              return String(b.id) === String(args.args.botId) ? Object.assign({}, b, { enabled: args.args.enabled === true }) : b;
            });
          }
          return { ok: true, bots: DB.bots[ch] || [] };
        }
        if (m === 'botsReconnect') return { ok: true, bots: DB.bots[ch] || [] };
        if (m === 'botsRemove') {
          // ONE account at a time — never a channel-level logout.
          if (DB.bots[ch]) DB.bots[ch] = DB.bots[ch].filter(function (b) { return String(b.id) !== String(args.args.botId); });
          if (String(DB.connectedBot) === String(args.args.botId)) DB.connectedBot = '';
          if (ch === 'wechat' && String(args.args.botId) === String(DB.wxDraft)) DB.wxAuto = false;
          if (ch === 'signal' && String(args.args.botId) === String(DB.sgDraft)) DB.sgAuto = false;
          DB.accountConnected[ch] = false;
          return { ok: true, bots: DB.bots[ch] || [] };
        }
        if (m === 'botsList') {
          if (DB.bots[ch]) return { max: 0, bots: DB.bots[ch] };
          if (ch === 'feishu') return { max: 0, bots: [Object.assign({}, MOCK.feishuBot, { id: bind.botId || 'fb1' })] };
          return { max: 0, bots: [{ id: bind.botId || ch, label: 'B', username: 'x_bot', hasToken: false, enabled: false }] };
        }
        if (m === 'loginStart' && ch === 'wechat') {
          var wId = String((args.args && args.args.botId) || '') || 'wx-draft';
          DB.wxDraft = wId;
          DB.wxAuto = false; // the edit view's 重连 must not auto-complete in the stub
          DB.bots.wechat = (DB.bots.wechat || []).filter(function (b) { return String(b.id) !== wId; }).concat([{ id: wId, accountId: 'wxid_' + wId, enabled: false, hasToken: false }]);
          return { botId: wId, qr: QR, expiresInMs: 300000 };
        }
        if (m === 'allowlistText') return { text: '', dmPolicy: 'allowlist' };
        if (m === 'pairStart' && ch === 'feishu') return { status: 'polling', userCode: 'UC-1', qr: QR, intervalMs: 100000 };
        if (m === 'pairPoll' && ch === 'feishu') return { status: 'polling' };
        if (m === 'pairStart' && ch === 'qq') return { status: 'pending', qr: QR, expiresInMs: 300000 };
        if (m === 'pairStart' && ch === 'signal') {
          var sId = String((args.args && args.args.botId) || '') || 'sg-draft';
          DB.sgDraft = sId;
          DB.bots.signal = (DB.bots.signal || []).filter(function (b) { return String(b.id) !== sId; }).concat([{ id: sId, phone: '+8613800000000', enabled: false, hasToken: false }]);
          return { status: 'pending', botId: sId, qr: QR, expiresInMs: 300000 };
        }
        if (m === 'pairStart' && ch === 'wechat') {
          var pwId = String((args.args && args.args.botId) || '') || 'wx-draft';
          DB.wxDraft = pwId;
          DB.bots.wechat = (DB.bots.wechat || []).filter(function (b) { return String(b.id) !== pwId; }).concat([{ id: pwId, accountId: 'wxid_' + pwId, enabled: false, hasToken: false }]);
          return { status: 'pending', botId: pwId, qr: QR, expiresInMs: 300000 };
        }
        if (m === 'pairPoll' && ch === 'qq') return { status: 'pending' };
        if (m === 'pairPoll' && ch === 'wechat') return DB.wxPairHold ? { status: 'pending' } : { status: 'completed', botId: DB.wxDraft };
        if (m === 'loginPoll' && ch === 'wechat') return DB.wxPairHold ? { status: 'pending' } : { status: 'completed', botId: DB.wxDraft };
        if (m === 'pairPoll' && ch === 'signal') return DB.sgPairHold ? { status: 'pending' } : { status: 'completed', botId: DB.sgDraft };
        if (m === 'pairCancel') {
          // 多账号 = 多 bot: cancelling a pairing must clear the draft the flow
          // created, so no unowned record survives a dismissed create.
          if (ch === 'wechat' && DB.wxDraft) {
            DB.bots.wechat = (DB.bots.wechat || []).filter(function (b) { return String(b.id) !== String(DB.wxDraft); });
            DB.wxDraft = '';
            DB.connectedBot = '';
          }
          if (ch === 'signal' && DB.sgDraft) {
            DB.bots.signal = (DB.bots.signal || []).filter(function (b) { return String(b.id) !== String(DB.sgDraft); });
            DB.sgDraft = '';
            DB.connectedBot = '';
          }
          return { status: 'cancelled' };
        }
        return { ok: true };
      }
      return {};
    };

    var factory = new Function('React', 'antd', 'return (async () => {\\n' + src + '\\n})()');
    var registered = [];
    var ctxZh = {
      slots: { register: function (meta, comp) { registered.push({ meta: meta, comp: comp }); return function () {}; } },
      t: function (k) { return k; },
      chrome: { get: function () { return true; } },
      config: {},
      assets: {},
      fatiao: { on: function () { return function () {}; }, off: function () {} },
      settings: { locale: 'zh' },
      net: {},
      host: { call: hostCall },
    };
    var apply = await factory(window.React, window.antd);
    var disposer = apply(ctxZh);
    ok('registers the config card, the page and the nav item with id agent-bot',
      registered.length === 3 &&
      registered.map(function (r) { return r.meta.name; }).sort().join(',') === 'plugin.config,shell.main.plugin,shell.nav.item' &&
      registered.every(function (r) { return r.meta.id === 'agent-bot'; }) &&
      typeof disposer === 'function');
    var comp = function (name) {
      for (var i = 0; i < registered.length; i++) if (registered[i].meta.name === name) return registered[i].comp;
      throw new Error('missing seat ' + name);
    };

    // ── nav item: robot glyph + 养龙虾 (zh) / Agents (en) ──
    var navRoot = document.createElement('div');
    document.body.appendChild(navRoot);
    window.ReactDOM.createRoot(navRoot).render(window.React.createElement(comp('shell.nav.item'), { mainView: 'chat', onMainViewChange: function () {}, collapsed: false }));
    await waitFor(function () { return navRoot.innerText.indexOf('养龙虾') >= 0; }, 6000, 'zh nav label');
    ok('nav item label is 养龙虾 (zh)', navRoot.innerText.indexOf('养龙虾') >= 0);
    var navSvg = navRoot.querySelector('svg');
    ok('nav item uses a stroke robot glyph (antenna + head + eyes + mouth + ears)',
      !!navSvg &&
      navSvg.getAttribute('viewBox') === '0 0 24 24' &&
      navSvg.getAttribute('stroke') === 'currentColor' &&
      navSvg.getAttribute('fill') === 'none' &&
      navSvg.querySelectorAll('rect').length === 1 &&
      navSvg.querySelectorAll('circle[fill="currentColor"]').length === 3 &&
      navSvg.querySelectorAll('line').length === 4,
      'svg=' + !!navSvg);
    var registeredEn = [];
    var ctxEn = Object.assign({}, ctxZh, { settings: { locale: 'en' }, slots: { register: function (meta, c) { registeredEn.push({ meta: meta, comp: c }); return function () {}; } } });
    await (await factory(window.React, window.antd))(ctxEn);
    var navEnComp = null;
    for (var i = 0; i < registeredEn.length; i++) if (registeredEn[i].meta.name === 'shell.nav.item') navEnComp = registeredEn[i].comp;
    var navEnRoot = document.createElement('div');
    document.body.appendChild(navEnRoot);
    window.ReactDOM.createRoot(navEnRoot).render(window.React.createElement(navEnComp, { mainView: 'chat', onMainViewChange: function () {}, collapsed: false }));
    await waitFor(function () { return navEnRoot.innerText.indexOf('Agents') >= 0; }, 6000, 'en nav label');
    ok('nav item label is Agents (en)', navEnRoot.innerText.indexOf('Agents') >= 0);

    // ── the plugin.config card: copy → spacer → button ──
    var cfgRoot = document.createElement('div');
    document.body.appendChild(cfgRoot);
    window.ReactDOM.createRoot(cfgRoot).render(window.React.createElement(comp('plugin.config')));
    await waitFor(function () { return cfgRoot.querySelector('button'); }, 5000, 'the config card');
    var spacer = cfgRoot.querySelector('div[style*="height: 12px"]');
    ok('the config card keeps breathing room between the copy and the button below',
      !!spacer &&
      !!cfgRoot.querySelector('.ant-card') &&
      cfgRoot.querySelector('.ant-card').contains(spacer) &&
      (spacer.compareDocumentPosition(cfgRoot.querySelector('button')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
      norm(spacer.previousElementSibling ? spacer.previousElementSibling.textContent : '').indexOf('都在「养龙虾」页面里管理') >= 0,
      'spacer=' + !!spacer);

    // ── the config card is a POINTER only ──
    // It used to also list every channel with a disconnect button. That surface is
    // gone (removing the channel inside the agent already clears that account's
    // record + credential store), so the card must not grow a second channel view.
    ok('the config card carries no channel list of its own',
      cfgRoot.innerText.indexOf('渠道连接') < 0 && cfgRoot.innerText.indexOf('已连接') < 0 && cfgRoot.innerText.indexOf('未连接') < 0,
      cfgRoot.innerText.slice(0, 160));
    ok('the UI never calls a channel-level logout',
      callArgs('channelCall').every(function (c) { return c.args.method !== 'logout'; }));

    // ── the page, under StrictMode (effects run mount → cleanup → mount) ──
    var root = window.ReactDOM.createRoot(document.getElementById('root'));
    root.render(window.React.createElement(window.React.StrictMode, null, window.React.createElement(comp('shell.main.plugin'))));
    await waitFor(function () { return bodyText().indexOf('工作助理') >= 0; }, 8000, 'agent list');
    ok('LIST is the default view: no editor, no split layout',
      bodyText().indexOf('工作助理') >= 0 &&
      bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') < 0 &&
      textareas().length === 0 &&
      qsa('[style*="280px"]').length === 0 &&
      qsa('div').some(function (e) { return e.style && e.style.width === '100%' && e.textContent.indexOf('工作助理') >= 0; }),
      bodyText().slice(0, 200));
    ok('the list calls PORT A and shows the pencil/trash icon buttons',
      callArgs('agentsList').length >= 1 && callArgs('bindingsList').length >= 1 && callArgs('status').length >= 1 &&
      qsa('button[aria-label="编辑"]').length >= 1 && qsa('button[aria-label="删除"]').length >= 1);
    ok('no avatar emoji anywhere on the page', !/[\\u{1F300}-\\u{1FAFF}]/u.test(bodyText()), bodyText().slice(0, 200));

    // ── 删除 = 直接删: the row trash must delete WITHOUT flashing the editor ──
    // The Popconfirm overlay is a React child of the clickable row, so unless the
    // wrapper between them stops the bubble, the 确定 click reaches the row's
    // onClick and opens the editor for the agent being deleted — the
    // 「跳转到 agent 配置页再删除」 flash the user reported. Delete '别的助手'
    // (a9) and sample the DOM on every frame while the delete lands: the list must
    // stay the list (no textarea, no ← 返回) from the confirm to the refresh.
    var a9 = DB.agents.filter(function (a) { return a.id === 'a9'; })[0];
    var rowTrash = rowButton('别的助手', '删除');
    var remBefore = callArgs('agentsRemove').length;
    DB.latency = 80; // simulate the IPC round-trip the flash hides behind
    rowTrash.click();
    var delOk = await waitFor(function () {
      return qsa('.ant-popover button').filter(function (b) { return norm(b.textContent) === '确定' && visible(b); })[0];
    }, 5000, 'the delete confirm');
    delOk.click();
    var sawEditor = false;
    for (var fr = 0; fr < 24; fr++) {
      if (textareas().length > 0 || withText(document.body, '← 返回').length > 0) sawEditor = true;
      await sleep(25);
    }
    DB.latency = 0;
    var lastRem = callArgs('agentsRemove').slice(-1)[0];
    ok('删除 asks first, deletes the row DIRECTLY (agentsRemove with its id, record gone)',
      callArgs('agentsRemove').length === remBefore + 1 && lastRem && lastRem.args.agentId === 'a9' &&
      !!a9 && DB.agents.filter(function (a) { return a.id === 'a9'; }).length === 0,
      'removes=' + JSON.stringify(callArgs('agentsRemove').slice(-1).map(function (c) { return c.args; })) +
        ' stillInDb=' + DB.agents.some(function (a) { return a.id === 'a9'; }));
    ok('删除 never flashes the edit view: the page stays on the list the whole time',
      !sawEditor && textareas().length === 0 && withText(document.body, '← 返回').length === 0,
      'editorFlashed=' + sawEditor + ' body=' + bodyText().slice(0, 160));
    await sleep(200);

    // ── row click → EDIT view ──
    clickRow('工作助理');
    await waitFor(function () { return bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') >= 0; }, 5000, 'the edit view');
    ok('clicking a row opens EDIT with the ← 返回 control',
      bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') >= 0 && withText(document.body, '← 返回').length > 0);
    ok('no status tab, no master switch, no 新增机器人 / per-bot switch / 新建技能',
      !/运行状态|新增机器人|新建技能|渠道总开关/.test(bodyText()) &&
      qsa('.ant-tabs').length === 0 &&
      qsa('.ant-switch').length === 1,
      'tabs=' + qsa('.ant-tabs').length + ' switches=' + qsa('.ant-switch').length);
    ok('no agentChatStart / skillsAdd / bindingsAdd path was taken',
      out.calls.every(function (c) { return ['agentChatStart', 'skillsAdd', 'bindingsAdd', 'bindingsRemove'].indexOf(c.method) < 0; }));

    // ── the memory block: ONE line for THIS agent's own store ──
    // Entries are written by chatting with the agent; the block reads the count
    // (per selected agent) and offers one 清空记忆 behind a Popconfirm.
    await waitFor(function () { return bodyText().indexOf('2 条') >= 0; }, 6000, 'the memory count');
    ok('the edit view reads the SELECTED agent memory through PORT A and shows the count',
      callArgs('agentMemory').some(function (c) { return c.args.agentId === 'a1' && c.args.op === 'list'; }) &&
      bodyText().indexOf('记忆') >= 0 && bodyText().indexOf('2 条') >= 0,
      JSON.stringify(callArgs('agentMemory').map(function (c) { return c.args; })));
    var rootText = document.getElementById('root').innerText;
    ok('the memory block sits in the SAME view, below the basic fields and above the channel block',
      rootText.indexOf('记忆') > rootText.indexOf('过程消息') && rootText.indexOf('记忆') < rootText.indexOf('飞书 / Lark'),
      '过程消息@' + rootText.indexOf('过程消息') + ' 记忆@' + rootText.indexOf('记忆') + ' 飞书@' + rootText.indexOf('飞书 / Lark'));
    ok('the block shows the count only — no entry content, no target label, no per-entry control',
      bodyText().indexOf('他喜欢在早上开会') < 0 &&
      bodyText().indexOf('2025-06-15') < 0 &&
      qsa('.ant-collapse-header').filter(function (e) { return visible(e) && norm(e.textContent) === '明细'; }).length === 0,
      'an entry leaked into the view or the detail fold is still rendered');

    clickText('清空记忆');
    // Scope the confirm to ITS OWN popover: an older (closed) popover from an
    // earlier check may still be mounted.
    var memPop = await waitFor(function () {
      return qsa('.ant-popover').filter(function (p) { return visible(p) && p.textContent.indexOf('清空这个智能体的记忆') >= 0; })[0];
    }, 5000, 'the memory clear confirm');
    var memOk = Array.prototype.slice.call(memPop.querySelectorAll('button')).filter(function (b) { return norm(b.textContent) === '确定'; })[0];
    if (!memOk) throw new Error('the memory confirm has no 确定 button');
    memOk.click();
    await waitFor(function () { return bodyText().indexOf('0 条') >= 0; }, 6000, 'the cleared count');
    ok('清空记忆 asks first, clears through PORT A, and the count follows',
      callArgs('agentMemory').some(function (c) { return c.args.agentId === 'a1' && c.args.op === 'clear'; }) &&
      bodyText().indexOf('他喜欢在早上开会') < 0 &&
      qsa('button').filter(function (b) { return visible(b) && norm(b.textContent) === '清空记忆'; }).length === 0);
    await sleep(300);

    // ── 过程消息 is an antd Select ──
    var persona = document.querySelector('textarea');
    setValue(persona, '你是小发，说话简短。');
    await sleep(120);
    clickFirstButton('保存');
    await waitFor(function () {
      return callArgs('agentsUpdate').some(function (c) { return c.args.patch && c.args.patch.persona === '你是小发，说话简短。'; });
    }, 5000, 'agentsUpdate persona');
    var upd0 = callArgs('agentsUpdate').pop();
    ok('the edit form saves through agentsUpdate with the agent id',
      upd0.args.agentId === 'a1', JSON.stringify(upd0.args));
    var selSelector = document.querySelector('.ant-select-selector');
    ok('过程消息 is an antd Select (not a Radio group)', !!selSelector && qsa('.ant-select').length === 1);
    if (selSelector) {
      selSelector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      selSelector.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      selSelector.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
    await waitFor(function () { return qsa('.ant-select-item-option[title="详细（每步）"]').length > 0; }, 5000, 'the progress dropdown');
    qsa('.ant-select-item-option[title="详细（每步）"]')[0].click();
    await waitFor(function () { return qsa('.ant-select-selection-item[title="详细（每步）"]').length > 0; }, 5000, 'the progress value');
    await sleep(150);
    clickFirstButton('保存');
    await sleep(400); // let the save settle (busy=false) before the next click
    await waitFor(function () {
      return callArgs('agentsUpdate').some(function (c) { return c.args.patch && c.args.patch.replyProgress === 'verbose'; });
    }, 5000, 'agentsUpdate replyProgress');
    ok('picking a progress level saves through agentsUpdate',
      callArgs('agentsUpdate').some(function (c) { return c.args.patch && c.args.patch.replyProgress === 'verbose'; }));

    // ── feishu pairing QR under StrictMode ──
    clickText('扫码创建应用');
    await waitFor(function () { return callArgs('channelCall').some(function (c) { return c.args.channel === 'feishu' && c.args.method === 'pairStart'; }); }, 5000, 'pairStart');
    var svg = null;
    try {
      svg = await waitFor(function () { return document.querySelector('svg[role="img"]'); }, 6000, 'QR svg');
    } catch (e) { /* recorded below */ }
    var rects = svg ? svg.querySelectorAll('rect').length : 0;
    ok('QR: the feishu panel draws the {size,rows} matrix as SVG rects (StrictMode remount survives)',
      rects > 50 && svg && svg.getAttribute('viewBox') === '0 0 ' + QR.size + ' ' + QR.size,
      'rects=' + rects + ' viewBox=' + (svg && svg.getAttribute('viewBox')));
    ok('the feishu 高级 layer stays collapsed by default (allowlist not in the DOM)',
      bodyText().indexOf('白名单') < 0 && qsa('.ant-collapse').length >= 1);

    // ── ← 返回 goes back to the list ──
    clickText('← 返回');
    await waitFor(function () { return textareas().length === 0 && bodyText().indexOf('工作助理') >= 0; }, 5000, 'back on the list');
    ok('← 返回 goes back to the list (editor gone)', textareas().length === 0 && bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') < 0);

    // ── create (v7): the channel list first, the agent only after the channel is ready ──
    clickText('创建智能体');
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 4000, 'channel picker');
    ok('create opens a modal with the five channels and both feishu brands — NONE greyed (every channel is multi-account)',
      qsa('.ant-modal').length === 1 &&
      ['微信', 'Telegram', 'QQ', '飞书', 'Lark', 'Signal'].every(function (t) { return withText(document.body, t).length > 0; }) &&
      bodyText().indexOf('已被') < 0 &&
      textareas().length === 0);
    var wechatEntry = withText(document.body, '微信')[0];
    ok('a channel another agent already uses stays clickable (no single-account owner)',
      !!wechatEntry && wechatEntry.disabled !== true,
      wechatEntry ? wechatEntry.className : 'wechat entry missing');

    clickText('Telegram');
    await sleep(300);
    ok('picking a channel shows its panel INSIDE the modal with NO agent yet (nothing created)',
      callArgs('agentCreateWithChannel').length === 0 &&
      callArgs('channelSet').length === 0 &&
      !!byPlaceholder('123456789:AA…（从 @BotFather 复制）') &&
      bodyText().indexOf('把下面这个渠道配好') >= 0,
      bodyText().slice(-200));
    ok('telegram keeps the DM policy + allowlist visible (manual channel: an empty allowlist would mute it)',
      /私聊策略/.test(bodyText()) && bodyText().indexOf('白名单') >= 0 && !/分片长度/.test(bodyText()));
    ok('nothing beyond the primary action is visible by default (advanced collapsed)',
      !/分片长度/.test(bodyText()) && qsa('.ant-collapse').length >= 1);
    var advHeader = qsa('.ant-collapse-header').filter(function (e) { return norm(e.textContent) === '高级'; })[0];
    ok('the 高级 layer header exists', !!advHeader);
    if (advHeader) advHeader.click();
    await waitFor(function () { return bodyText().indexOf('分片长度') >= 0; }, 4000, 'the advanced layer');
    ok('opening 高级 reveals the chunking / base URL knobs', bodyText().indexOf('分片长度') >= 0);
    setValue(byPlaceholder('123456789:AA…（从 @BotFather 复制）'), '123:abc');
    await sleep(120);
    clickFirstButton('保存');
    await waitFor(function () {
      return callArgs('channelCall').some(function (c) { return c.args.channel === 'telegram' && c.args.method === 'botsAdd'; });
    }, 5000, 'botsAdd');
    var add = callArgs('channelCall').filter(function (c) { return c.args.channel === 'telegram' && c.args.method === 'botsAdd'; }).pop();
    ok('the channel writes its OWN bot record (no agent exists yet)',
      add.args.args.bot.secret.token === '123:abc' && add.args.args.bot.enabled === true,
      JSON.stringify(add.args.args));
    ok('a saved credential is not a ready channel: no agent yet', callArgs('agentCreateWithChannel').length === 0);

    DB.connectedBot = 'telegram-draft';
    await waitFor(function () { return callArgs('agentCreateWithChannel').length === 1; }, 8000, 'agentCreateWithChannel');
    var created = callArgs('agentCreateWithChannel')[0].args;
    ok('the agent is created exactly once, when the channel is ready, naming it <channel> agent and passing the channel botId',
      created.channel === 'telegram' && created.locale === 'zh' && created.botId === 'telegram-draft' && created.name === undefined,
      JSON.stringify(created));
    await waitFor(function () { return bodyText().indexOf('智能体「Telegram agent」已创建') >= 0; }, 6000, 'the success line');
    ok('the success state replaces the panel: QR/form gone, post-pair line shown',
      bodyText().indexOf('智能体「Telegram agent」已创建') >= 0 &&
      bodyText().indexOf('快去 Telegram 联系 Fatiao 吧') >= 0 &&
      !byPlaceholder('123456789:AA…（从 @BotFather 复制）'));
    ok('the new agent is in the list and the page never navigated to the edit view',
      bodyText().indexOf('Telegram agent') >= 0 && withText(document.body, '← 返回').length === 0);
    var onboard = callArgs('agentOnboardStart');
    ok('agentOnboardStart ran exactly once, after the create (record pending)',
      onboard.length === 1 && onboard[0].args.agentId === 'a2' && onboard[0].args.locale === 'zh', 'calls=' + onboard.length);
    ok('no proactive guidance promise anywhere in the UI',
      bodyText().indexOf('你先给它发一条消息') < 0 &&
      bodyText().indexOf('这个渠道没法主动发消息') < 0 &&
      bodyText().indexOf('默认名字随机') < 0);
    await sleep(400);
    ok('the create is not repeated by re-renders or the status poll',
      callArgs('agentCreateWithChannel').length === 1, 'calls=' + callArgs('agentCreateWithChannel').length);

    // ── 完成 closes the modal; the new agent stays on the list ──
    await clickEnabled('完成');
    await waitFor(function () { return byPlaceholder('123456789:AA…（从 @BotFather 复制）') === null && bodyText().indexOf('Telegram agent') >= 0; }, 5000, 'the modal to close');
    ok('完成 closes the modal and leaves the list with the new agent',
      textareas().length === 0 && bodyText().indexOf('Telegram agent') >= 0 && withText(document.body, '← 返回').length === 0,
      'textareas=' + textareas().length + ' text=' + bodyText().slice(0, 160));

    // ── v13b: the draft must not report the CHANNEL's state either. The reported
    //    screenshot: picking QQ showed “已连接 / 在线 / 快去 QQ 联系” because the
    //    panel (and the section line) read the channel status, which describes the
    //    bot ANOTHER agent already bound.
    DB.bots.qq = [{ id: 'qq-bound', label: 'B', hasToken: true, hasSecret: true, enabled: true, state: 'online' }]
    DB.connectedBot = 'qq-bound';
    DB.bindings = DB.bindings.filter(function (b) { return b.channel !== 'qq'; }).concat([{ agentId: 'a9', channel: 'qq', botId: 'qq-bound' }]);
    await sleep(3600);
    clickText('创建智能体');
    await waitFor(function () { return withText(document.body, 'QQ').length > 0; }, 6000, 'the create modal (qq draft)');
    clickText('QQ');
    await waitFor(function () { return bodyText().indexOf('扫码绑定') >= 0; }, 6000, 'the qq pairing action');
    var modalEl = qsa('.ant-modal').filter(function (m) { return visible(m); })[0];
    var modalText = modalEl ? (modalEl.innerText || '') : '';
    ok('the draft panel never reports another agent bot as connected',
      modalText.indexOf('快去 QQ 联系 Fatiao 吧') < 0 && modalText.indexOf('在线') < 0 && modalText.indexOf('已连接') < 0,
      modalText.slice(0, 220));
    var cancel3 = qsa('button').filter(function (b) { return visible(b) && norm(b.textContent) === '取消'; })[0];
    if (cancel3) cancel3.click();
    await waitFor(function () { return bodyText().indexOf('把下面这个渠道配好') < 0; }, 6000, 'the qq draft modal to close');
    DB.connectedBot = '';
    DB.bindings = DB.bindings.filter(function (b) { return b.channel !== 'qq'; });
    delete DB.bots.qq;

    // ── v13: the draft panel must not adopt a record another agent bound ──
    // The record drives the panel: a record's hasToken enables 验证. A bound
    // record that leaked in would light that button up.
    DB.bots.telegram = [{ id: 'tg-bound', label: 'B', hasToken: true, enabled: true }]
    DB.bindings = DB.bindings.filter(function (b) { return b.channel !== 'telegram'; }).concat([{ agentId: 'a9', channel: 'telegram', botId: 'tg-bound' }]);
    // The page polls bindings every 3s: wait for the fresh list, otherwise the
    // modal opens with a stale (empty) binding set and the exclusion is a no-op.
    await sleep(3600);
    clickText('创建智能体');
    await waitFor(function () { return withText(document.body, 'Telegram').length > 0; }, 6000, 'the create modal (telegram draft)');
    clickText('Telegram');
    await waitFor(function () { return bodyText().indexOf('机器人令牌') >= 0; }, 6000, 'the telegram draft panel');
    var verifyBtn = qsa('button').filter(function (b) { return visible(b) && norm(b.textContent) === '验证'; })[0];
    ok('a bound record never becomes this draft credential (the 验证 button stays off)',
      !!verifyBtn && verifyBtn.disabled === true,
      verifyBtn ? 'disabled=' + verifyBtn.disabled : 'no 验证 button');
    var cancel2 = qsa('button').filter(function (b) { return visible(b) && norm(b.textContent) === '取消'; })[0];
    if (cancel2) cancel2.click();
    await waitFor(function () { return bodyText().indexOf('把下面这个渠道配好') < 0; }, 6000, 'the draft modal to close');
    DB.bindings = DB.bindings.filter(function (b) { return b.channel !== 'telegram'; });
    delete DB.bots.telegram;

    // ── the 3s list poll picks up an agent created outside this page ──
    DB.agents = DB.agents.concat([{ id: 'a3', name: '外部新建', persona: '', reuseFatiaoSkills: true, replyProgress: 'verbose' }]);
    await waitFor(function () { return bodyText().indexOf('外部新建') >= 0; }, 9000, 'the 3s list poll to fetch the externally created agent');
    ok('the 3s list poll picks up an agent created outside the page (no view switch)',
      bodyText().indexOf('外部新建') >= 0 && textareas().length === 0,
      'textareas=' + textareas().length + ' text=' + bodyText().slice(0, 160));

    // ── diagnostics on a1's feishu panel: not-allowed is a hint, not an error ──
    DB.connectedBot = '';
    clickRow('工作助理');
    await waitFor(function () { return bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') >= 0; }, 5000, 'the edit view for a1');
    DB.events = [{ channel: 'feishu', kind: 'dropped', reason: 'not-allowed', detail: '驱动原文', at: Date.now() }];
    await waitFor(function () { return bodyText().indexOf('有陌生人来消息，已拦下') >= 0; }, 8000, 'the denied hint line');
    ok('a not-allowed drop renders as the denied hint line, never under 最近错误',
      bodyText().indexOf('有陌生人来消息，已拦下') >= 0 &&
      bodyText().indexOf('最近错误') < 0 &&
      bodyText().indexOf('not-allowed') < 0);
    DB.denied = { id: 'ou_abcdef123456' };
    await waitFor(function () { return bodyText().indexOf('ou_***456') >= 0; }, 8000, 'the masked denied id');
    ok('the denied sender is listed (masked) with 允许 TA', bodyText().indexOf('ou_***456') >= 0);
    clickText('允许 TA');
    await waitFor(function () {
      return callArgs('channelCall').some(function (c) { return c.args.channel === 'feishu' && c.args.method === 'botsAllowPeer'; });
    }, 5000, 'botsAllowPeer');
    var allow = callArgs('channelCall').filter(function (c) { return c.args.channel === 'feishu' && c.args.method === 'botsAllowPeer'; }).pop();
    ok('允许 TA appends the sender through the channel', allow.args.args.botId === 'fb1' && allow.args.args.peer === 'ou_abcdef123456', JSON.stringify(allow.args.args));
    await sleep(400);
    DB.events = [{ channel: 'feishu', kind: 'dropped', reason: 'run-failed', detail: '驱动原文', at: Date.now() }];
    await waitFor(function () { return bodyText().indexOf('最近错误') >= 0; }, 8000, 'a real error line');
    ok('a real failure still renders under 最近错误 with the raw detail',
      bodyText().indexOf('最近错误') >= 0 && bodyText().indexOf('驱动原文') >= 0);
    DB.events = [{ channel: 'feishu', kind: 'dropped', reason: 'brand-new-code', detail: '原始报错', at: Date.now() }];
    await waitFor(function () { return bodyText().indexOf('原始报错') >= 0; }, 8000, 'the unknown code detail');
    ok('an unknown reason code shows its raw detail, not a bare machine token',
      bodyText().indexOf('原始报错') >= 0 && bodyText().indexOf('brand-new-code') < 0);
    DB.events = [];
    await sleep(300);

    // ── 移除渠道 appears only once the record is configured ──
    ok('an unconfigured bound channel shows the pairing UI, not the clear action',
      qsa('button[aria-label="移除渠道"]').length === 0 && bodyText().indexOf('扫码创建应用') >= 0);
    MOCK.feishuBot.appId = 'cli_x';
    MOCK.feishuBot.appSecret = '••••';
    MOCK.feishuBot.enabled = true;
    await waitFor(function () { return qsa('button[aria-label="移除渠道"]').length > 0; }, 9000, 'the clear action after the channel reports configured');
    var clearBtn = qsa('button[aria-label="移除渠道"]')[0];
    ok('the clear action is an icon-only button (aria-label, no copy)',
      !!clearBtn && norm(clearBtn.textContent) === '', clearBtn ? JSON.stringify(clearBtn.textContent) : 'missing');
    clearBtn.click();
    await waitFor(function () { return qsa('.ant-popover button').filter(function (b) { return norm(b.textContent) === '确定' && visible(b); })[0]; }, 5000, 'unbind confirm');
    qsa('.ant-popover button').filter(function (b) { return norm(b.textContent) === '确定' && visible(b); })[0].click();
    await waitFor(function () { return bodyText().indexOf('选择渠道') >= 0; }, 5000, 'the channel picker after unbinding');
    var wechatLabel = withText(document.body, '微信')[0];
    ok('a channel another agent uses is still selectable in the edit picker (no owner, no cap)',
      !!wechatLabel && !wechatLabel.classList.contains('ant-radio-button-wrapper-disabled'),
      wechatLabel ? wechatLabel.className : 'wechat radio missing');
    clickText('QQ');
    await waitFor(function () { return callArgs('channelSet').some(function (c) { return c.args.channel === 'qq' && c.args.agentId === 'a1'; }); }, 5000, 'channelSet');
    await waitFor(function () { return withText(document.body, '扫码绑定').length > 0; }, 5000, 'the qq primary action');
    ok('picking another channel calls channelSet and renders the QQ primary action',
      callArgs('channelSet').some(function (c) { return c.args.channel === 'qq'; }) && withText(document.body, '扫码绑定').length > 0);

    // ── the agents vanish under an open edit view → back to the (empty) list ──
    DB.agents = [];
    DB.bindings = [];
    await waitFor(function () { return withText(document.body, '← 返回').length === 0 && bodyText().indexOf('工作助理') < 0; }, 9000, 'the list after the agents vanished');
    ok('deleting the last agent returns to the list (empty state renders nothing)',
      bodyText().indexOf('还没有智能体') < 0 && withText(document.body, '创建智能体').length > 0 && textareas().length === 0, bodyText().slice(0, 160));

    // ══ 微信 / Signal — 多账号 = 多 bot: the SINGLE-ACCOUNT shape ═════════════
    //    An agent owns at most ONE bot on the channel. The panel renders only its
    //    own record (one 启用 switch / 重连 / clear / folded 高级) — never a row
    //    list, never another record's identity, never 添加账号 / 选用 / 未绑定.
    //    The create flow pairs a NEW account only; cancelling it clears the draft.

    // ── the edit view: only the agent's own wechat bot is rendered ──
    var wxSw = function () {
      return qsa('.ant-switch').filter(visible).filter(function (s) { return s.getAttribute('aria-label') === '启用'; });
    };
    DB.agents = DB.agents.concat([{ id: 'a5', name: '微信助手', persona: '', reuseFatiaoSkills: true, replyProgress: 'verbose' }]);
    DB.bindings = DB.bindings.filter(function (b) { return b.channel !== 'wechat'; }).concat([{ agentId: 'a5', channel: 'wechat', botId: 'w-me' }]);
    // TWO records sit on the channel; only w-me belongs to a5 — w-other must not show.
    DB.bots.wechat = [
      { id: 'w-me', accountId: 'wxid_me', enabled: true, hasToken: true, connected: false },
      { id: 'w-other', accountId: 'wxid_other', enabled: true, hasToken: true, connected: false },
    ];
    DB.connectedBot = '';
    DB.accountConnected.wechat = false;
    await waitFor(function () { return norm(bodyText()).indexOf('微信助手') >= 0; }, 9000, 'the wechat-bound agent row');
    clickRow('微信助手');
    await waitFor(function () { return bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') >= 0; }, 6000, 'the wechat edit view');
    await waitFor(function () { return wxSw().length === 1; }, 12000, 'the agent’s single wechat bot');
    ok('the wechat panel renders exactly ONE enable switch (its own bot — never a row list)',
      wxSw().length === 1, 'switches=' + wxSw().length + ' :: ' + norm(bodyText()).slice(-240));
    ok('the wechat panel offers no account pool (no 添加账号 / 选用 / 可选用)',
      bodyText().indexOf('添加账号') < 0 && bodyText().indexOf('选用') < 0 && bodyText().indexOf('可选用') < 0,
      norm(bodyText()).slice(-240));
    ok('another record on the same channel never leaks into this agent’s panel',
      norm(bodyText()).indexOf('wxid_other') < 0 && norm(bodyText()).indexOf('w-other') < 0,
      norm(bodyText()).slice(-240));
    ok('the panel keeps its own control set (重连 + a clear action) and a folded 高级 layer',
      qsa('button').filter(function (b) { return visible(b) && norm(b.textContent) === '重连'; }).length >= 1 &&
      (qsa('button[aria-label="移除渠道"]').filter(visible).length + qsa('button[aria-label="删除"]').filter(visible).length) >= 1 &&
      qsa('.ant-collapse-header').filter(function (e) { return norm(e.textContent) === '高级'; }).length >= 1,
      norm(bodyText()).slice(-240));
    ok('the wechat 高级 layer stays folded (allowlist not in the DOM until opened)', bodyText().indexOf('白名单') < 0);
    await sleep(200);
    var beforeEnW = chCalls('wechat', 'botsSetEnabled').length;
    if (wxSw()[0]) wxSw()[0].click();
    await waitFor(function () { return chCalls('wechat', 'botsSetEnabled').length === beforeEnW + 1; }, 6000, 'the wechat enable switch');
    var enW = chCalls('wechat', 'botsSetEnabled')[beforeEnW];
    ok('the enable switch is addressed to the agent’s OWN bot (botId), never the channel',
      enW && String(enW.args.args.botId) === 'w-me', enW ? JSON.stringify(enW.args.args) : 'no call');
    ok('no channel-level logout is ever called',
      callArgs('channelCall').every(function (c) { return c.args.method !== 'logout'; }));
    await sleep(400);
    // 重连 for a signed-out / expired session re-scans (loginStart) and for a live
    // session reconnects (botsReconnect) — either way it must be botId-scoped.
    var beforeRcW = chCalls('wechat', 'botsReconnect').length + chCalls('wechat', 'loginStart').length;
    var rcW = qsa('button').filter(function (b) { return visible(b) && norm(b.textContent) === '重连'; })[0];
    if (rcW) rcW.click();
    await waitFor(function () {
      return chCalls('wechat', 'botsReconnect').length + chCalls('wechat', 'loginStart').length === beforeRcW + 1;
    }, 6000, 'the wechat reconnect');
    var rcCall = chCalls('wechat', 'botsReconnect').concat(chCalls('wechat', 'loginStart')).slice(-1)[0];
    ok('reconnect re-signs or reconnects the agent’s own bot (botId), never the channel',
      rcCall && String(rcCall.args.args.botId) === 'w-me', rcCall ? rcCall.args.method + ' ' + JSON.stringify(rcCall.args.args) : 'no call');
    // The clear action (= 断开渠道) targets THIS agent — channelClear with its id,
    // or botsRemove of its own botId — and drops the binding.
    await sleep(300);
    var clearW = qsa('button[aria-label="移除渠道"]').filter(visible)[0] || qsa('button[aria-label="删除"]').filter(visible)[0];
    ok('exactly one clear/remove control is offered for the agent’s own bot', !!clearW);
    var beforeClearW = callArgs('channelClear').length + chCalls('wechat', 'botsRemove').length;
    if (clearW) clearW.click();
    await waitFor(function () { return qsa('.ant-popover button').filter(function (b) { return norm(b.textContent) === '确定' && visible(b); })[0]; }, 6000, 'the wechat remove confirm');
    qsa('.ant-popover button').filter(function (b) { return norm(b.textContent) === '确定' && visible(b); })[0].click();
    await waitFor(function () { return (callArgs('channelClear').length + chCalls('wechat', 'botsRemove').length) > beforeClearW; }, 8000, 'the wechat removal');
    var clearCall = callArgs('channelClear')[callArgs('channelClear').length - 1];
    ok('clearing the wechat channel targets THIS agent (channelClear / botsRemove with its botId)',
      (clearCall && clearCall.args.agentId === 'a5') ||
        chCalls('wechat', 'botsRemove').some(function (c) { return String(c.args.args.botId) === 'w-me'; }),
      'clear=' + JSON.stringify(clearCall && clearCall.args) + ' remove=' + JSON.stringify(chCalls('wechat', 'botsRemove').map(function (c) { return c.args.args; })));
    delete DB.bots.wechat;
    delete DB.accountConnected.wechat;
    await waitFor(function () { return bodyText().indexOf('选择渠道') >= 0; }, 8000, 'the picker after clearing wechat');
    clickText('← 返回');
    await waitFor(function () { return withText(document.body, '创建智能体').length > 0; }, 6000, 'the list after the wechat edit');

    // ── Signal: the SAME single-bot shape (only the agent's own record) ──
    DB.agents = DB.agents.concat([{ id: 'a6', name: '信号助手', persona: '', reuseFatiaoSkills: true, replyProgress: 'verbose' }]);
    DB.bindings = DB.bindings.filter(function (b) { return b.channel !== 'signal'; }).concat([{ agentId: 'a6', channel: 'signal', botId: 's-me' }]);
    DB.bots.signal = [
      { id: 's-me', phone: '+8613800000001', enabled: true, hasToken: true, connected: false },
      { id: 's-other', phone: '+8613800000002', enabled: true, hasToken: true, connected: false },
    ];
    DB.connectedBot = '';
    DB.accountConnected.signal = false;
    await waitFor(function () { return norm(bodyText()).indexOf('信号助手') >= 0; }, 9000, 'the signal-bound agent row');
    clickRow('信号助手');
    await waitFor(function () { return bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') >= 0; }, 6000, 'the signal edit view');
    await waitFor(function () { return wxSw().length === 1; }, 12000, 'the agent’s single signal bot');
    ok('the signal panel renders exactly ONE enable switch (its own bot — never a row list)',
      wxSw().length === 1, 'switches=' + wxSw().length + ' :: ' + norm(bodyText()).slice(-240));
    ok('the signal panel offers no account pool and no other record’s identity',
      bodyText().indexOf('添加账号') < 0 && bodyText().indexOf('选用') < 0 && bodyText().indexOf('可选用') < 0 &&
      norm(bodyText()).indexOf('s-other') < 0,
      norm(bodyText()).slice(-240));
    var beforeEnS = chCalls('signal', 'botsSetEnabled').length;
    if (wxSw()[0]) wxSw()[0].click();
    await waitFor(function () { return chCalls('signal', 'botsSetEnabled').length === beforeEnS + 1; }, 6000, 'the signal enable switch');
    ok('the signal enable switch is addressed to the agent’s own bot (botId)',
      String(chCalls('signal', 'botsSetEnabled')[beforeEnS].args.args.botId) === 's-me');
    clickText('← 返回');
    await waitFor(function () { return withText(document.body, '创建智能体').length > 0; }, 6000, 'the list after the signal edit');
    DB.agents = DB.agents.filter(function (a) { return a.id !== 'a6'; });
    DB.bindings = DB.bindings.filter(function (b) { return b.agentId !== 'a6'; });
    delete DB.bots.signal;

    // ── the create flow pairs a NEW wechat account only (no list / no reuse) ──
    DB.agents = DB.agents.filter(function (a) { return a.id !== 'a5'; });
    DB.bindings = DB.bindings.filter(function (b) { return b.agentId !== 'a5'; });
    delete DB.bots.wechat;
    DB.wxPairHold = false;
    var createsBeforeWxC = callArgs('agentCreateWithChannel').length;
    var makeBtnW = await waitFor(function () {
      var b = withText(document.body, '创建智能体').filter(visible)[0];
      return b && b.disabled !== true ? b : null;
    }, 8000, 'the 创建智能体 button to become enabled (agents=' + (DB.agents || []).length + ', body=' + bodyText().slice(-160) + ')');
    makeBtnW.click();
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 5000, 'the create picker');
    clickText('微信');
    await waitFor(function () { return qsa('.ant-modal .ant-btn-primary').filter(visible).length > 0; }, 8000, 'the wechat pairing entry');
    var modalTextW = norm((qsa('.ant-modal').filter(visible)[0] || { innerText: '' }).innerText);
    ok('picking 微信 offers ONLY “pair a new account” — no account list, no 选用 / 添加账号',
      modalTextW.indexOf('添加账号') < 0 && modalTextW.indexOf('选用') < 0 && modalTextW.indexOf('可选用') < 0 &&
      modalTextW.indexOf('连接微信') >= 0 &&
      callArgs('agentCreateWithChannel').length === createsBeforeWxC,
      modalTextW.slice(-220));
    var botsAddBeforeWxC = chCalls('wechat', 'botsAdd').length;
    qsa('.ant-modal .ant-btn-primary').filter(visible)[0].click();
    await waitFor(function () { return chCalls('wechat', 'botsAdd').length === botsAddBeforeWxC + 1; }, 8000, 'the wechat NEW-account pairing to start');
    ok('the create flow starts a NEW-account pairing (a bot the flow allocates), never adopts an existing record',
      String(chCalls('wechat', 'botsAdd')[botsAddBeforeWxC].args.args.botId || '') === '',
      JSON.stringify(chCalls('wechat', 'botsAdd')[botsAddBeforeWxC].args.args));
    await waitFor(function () { return callArgs('agentCreateWithChannel').length === createsBeforeWxC + 1; }, 12000, 'the created wechat agent');
    var createdW = callArgs('agentCreateWithChannel')[createsBeforeWxC];
    ok('on ready the agent is created once, bound to the account the scan produced',
      createdW.args.channel === 'wechat' && String(createdW.args.botId || '') === 'wx-draft' && createdW.args.locale === 'zh',
      JSON.stringify(createdW.args));
    await waitFor(function () { return bodyText().indexOf('已创建') >= 0; }, 8000, 'the wechat success line');
    await clickEnabled('完成');
    await waitFor(function () {
      return withText(document.body, '完成').filter(visible).length === 0 && withText(document.body, '创建智能体').filter(visible).length > 0;
    }, 6000, 'the wechat create modal to close');
    DB.agents = DB.agents.filter(function (a) { return a.id !== 'a2'; });
    DB.bindings = DB.bindings.filter(function (b) { return b.agentId !== 'a2'; });
    delete DB.bots.wechat;
    DB.connectedBot = '';
    await waitFor(function () { return norm(bodyText()).indexOf('微信 agent') < 0; }, 9000, 'the created wechat agent to leave the fixture');

    // ── cancelling mid-create clears the account the flow created ──
    DB.wxPairHold = true;
    var botsBeforeCancelC = (DB.bots.wechat || []).length;
    var createsBeforeCancelC = callArgs('agentCreateWithChannel').length;
    var cancelsBeforeC = chCalls('wechat', 'pairCancel').length + chCalls('wechat', 'botsRemove').length;
    var makeBtnC = await waitFor(function () {
      var b = withText(document.body, '创建智能体').filter(visible)[0];
      return b && b.disabled !== true ? b : null;
    }, 8000, 'the 创建智能体 button to become enabled (cancel run)');
    makeBtnC.click();
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 5000, 'the create picker (cancel run)');
    clickText('微信');
    await waitFor(function () { return qsa('.ant-modal .ant-btn-primary').filter(visible).length > 0; }, 8000, 'the wechat pairing entry (cancel run)');
    qsa('.ant-modal .ant-btn-primary').filter(visible)[0].click();
    await waitFor(function () { return document.querySelector('.ant-modal svg[role="img"]'); }, 8000, 'the held wechat QR');
    // Dismiss the modal (its X = onClose): the create flow has no agent yet, so
    // the whole rollback is the channel-side draft the flow allocated.
    var closeC = qsa('.ant-modal-close').filter(visible)[0];
    if (closeC) closeC.click();
    await waitFor(function () { return bodyText().indexOf('把下面这个渠道配好') < 0; }, 6000, 'the cancelled create modal to close');
    await sleep(600);
    ok('cancelling mid-create creates no agent', callArgs('agentCreateWithChannel').length === createsBeforeCancelC);
    ok('cancelling mid-create clears the account the flow created (pairCancel / botsRemove, and the record is gone)',
      (chCalls('wechat', 'pairCancel').length + chCalls('wechat', 'botsRemove').length) > cancelsBeforeC &&
      (DB.bots.wechat || []).length === botsBeforeCancelC,
      'before=' + botsBeforeCancelC + ' after=' + JSON.stringify((DB.bots.wechat || []).map(function (b) { return b.id; })) +
        ' clears=' + (chCalls('wechat', 'pairCancel').length + chCalls('wechat', 'botsRemove').length));
    DB.wxPairHold = false;
    DB.connectedBot = '';

    // ══ LIVE LOCALE FLIP — ONE mount, ONE ctx, no remount ═════════════════════
    // The host used to hand the plugin a snapshot object { locale: <at-mount> }; the
    // half is mounted once, so every render re-read the same frozen string and a
    // language switch left the copy in the old language until a plugin reload.
    // Here the ctx exposes a live getter over window.__locale and the SAME root /
    // SAME component / SAME ctx are re-rendered after flipping the locale: the
    // copy must follow with no re-registration (the thing that was broken).
    window.__locale = 'zh';
    var flipRegistered = [];
    var ctxFlip = {
      slots: { register: function (meta, comp) { flipRegistered.push({ meta: meta, comp: comp }); return function () {}; } },
      t: function (k) { return k; },
      chrome: { get: function () { return true; } },
      config: {},
      assets: {},
      fatiao: { on: function () { return function () {}; }, off: function () {} },
      settings: { get locale() { return window.__locale; } },
      net: {},
      host: { call: hostCall },
    };
    var flipApply = await factory(window.React, window.antd);
    flipApply(ctxFlip);
    var flipComp = function (name) {
      for (var i = 0; i < flipRegistered.length; i++) if (flipRegistered[i].meta.name === name) return flipRegistered[i].comp;
      throw new Error('flip ctx missing seat ' + name);
    };
    var flipRootEl = document.createElement('div');
    document.body.appendChild(flipRootEl);
    var flipRoot = window.ReactDOM.createRoot(flipRootEl);
    var renderFlip = function () {
      return flipRoot.render(window.React.createElement('div', { 'data-flip-root': '1' },
        window.React.createElement(flipComp('shell.nav.item'), { mainView: 'chat', onMainViewChange: function () {}, collapsed: false }),
        window.React.createElement(flipComp('shell.main.plugin'))));
    };
    var flipRegs0 = flipRegistered.length;
    renderFlip();
    await waitFor(function () { return flipRootEl.innerText.indexOf('养龙虾') >= 0 && flipRootEl.innerText.indexOf('智能体') >= 0; }, 8000, 'zh flip mount');
    ok('live-locale: one mount renders 养龙虾 + 智能体 (zh) under a getter ctx',
      flipRootEl.innerText.indexOf('养龙虾') >= 0 && flipRootEl.innerText.indexOf('智能体') >= 0,
      flipRootEl.innerText.slice(0, 220));
    // Flip to en: SAME root, SAME ctx, SAME component, no new Function / no remount.
    window.__locale = 'en';
    renderFlip();
    await waitFor(function () { return flipRootEl.innerText.indexOf('Agents') >= 0 && flipRootEl.innerText.indexOf('Create agent') >= 0; }, 8000, 'en flip re-render');
    ok('live-locale: the SAME root re-renders as Agents + Create agent (en) after the flip',
      flipRootEl.innerText.indexOf('Agents') >= 0 && flipRootEl.innerText.indexOf('Create agent') >= 0 && flipRootEl.innerText.indexOf('养龙虾') < 0,
      flipRootEl.innerText.slice(0, 220));
    ok('live-locale: the flip does not re-register any seat (no remount)',
      flipRegistered.length === flipRegs0 && flipRegs0 === 3, 'regs ' + flipRegs0 + ' -> ' + flipRegistered.length);
    // Flip back: proves it is not a one-way cache.
    window.__locale = 'zh';
    renderFlip();
    await waitFor(function () { return flipRootEl.innerText.indexOf('养龙虾') >= 0 && flipRootEl.innerText.indexOf('Agents') < 0; }, 8000, 'zh flip back');
    ok('live-locale: flipping back to zh restores 养龙虾 (not a one-way cache)',
      flipRootEl.innerText.indexOf('养龙虾') >= 0 && flipRootEl.innerText.indexOf('Agents') < 0,
      flipRootEl.innerText.slice(0, 220));
    // ── Negative control: the PRE-FIX host shape — a frozen settings.locale
    //    string. The global __locale flips, the same root re-renders, and the
    //    copy must NOT follow: 养龙虾 stays. This is the host bug, not a pack bug.
    var frozenRegistered = [];
    var ctxFrozen = {
      slots: { register: function (meta, comp) { frozenRegistered.push({ meta: meta, comp: comp }); return function () {}; } },
      t: function (k) { return k; },
      chrome: { get: function () { return true; } },
      config: {},
      assets: {},
      fatiao: { on: function () { return function () {}; }, off: function () {} },
      settings: { locale: 'zh' },
      net: {},
      host: { call: hostCall },
    };
    var frozenApply = await factory(window.React, window.antd);
    frozenApply(ctxFrozen);
    var frozenComp = function (name) {
      for (var i = 0; i < frozenRegistered.length; i++) if (frozenRegistered[i].meta.name === name) return frozenRegistered[i].comp;
      throw new Error('frozen ctx missing seat ' + name);
    };
    var frozenRootEl = document.createElement('div');
    document.body.appendChild(frozenRootEl);
    var frozenRoot = window.ReactDOM.createRoot(frozenRootEl);
    var renderFrozen = function () {
      return frozenRoot.render(window.React.createElement('div', { 'data-frozen-root': '1' },
        window.React.createElement(frozenComp('shell.nav.item'), { mainView: 'chat', onMainViewChange: function () {}, collapsed: false }),
        window.React.createElement(frozenComp('shell.main.plugin'))));
    };
    window.__locale = 'zh';
    renderFrozen();
    await waitFor(function () { return frozenRootEl.innerText.indexOf('养龙虾') >= 0; }, 6000, 'frozen zh mount');
    window.__locale = 'en';
    renderFrozen();
    await sleep(500);
    ok('negative control: a frozen settings.locale keeps 养龙虾 after the flip (the pre-fix host shape)',
      frozenRootEl.innerText.indexOf('养龙虾') >= 0 && frozenRootEl.innerText.indexOf('Agents') < 0,
      frozenRootEl.innerText.slice(0, 220));

    out.done = true;
  } catch (e) {
    out.error = String((e && (e.stack || e.message)) || e);
  }
})()
`

if (process.env.FATIAO_DRIVER_DUMP) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync('/tmp/driver.rendered.js', driver)
  console.log('driver dumped to /tmp/driver.rendered.js')
  process.exit(0)
}

async function waitForHttp(url, ms) {
  const deadline = Date.now() + ms
  for (;;) {
    try {
      const r = await fetch(url)
      if (r.ok) return await r.json()
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${url}`)
    await new Promise((r) => setTimeout(r, 150))
  }
}

const html = `<!doctype html><html><head><meta charset="utf-8"><title>agent-bot uiDom</title>
<script src="/react.js"></script><script src="/react-dom.js"></script><script src="/dayjs.js"></script><script src="/antd.js"></script>
</head><body><div id="root"></div><script src="/driver.js"></script></body></html>`

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname
  let file = ASSETS[path]
  let type = 'text/javascript'
  if (path === '/') {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(html)
    return
  }
  if (path === '/driver.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' })
    res.end(driver)
    return
  }
  if (path === '/client-src') {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(readFileSync(join(here, 'client.js'), 'utf8'))
    return
  }
  if (!file || !existsSync(file)) {
    res.writeHead(404)
    res.end('nope')
    return
  }
  res.writeHead(200, { 'content-type': type, 'content-length': statSync(file).size })
  res.end(readFileSync(file))
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const home = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-uiDom-'))
// A PID-derived port can collide with a leftover headless Chrome from a sibling
// suite — /json/list then answers from THAT browser and we drive the wrong page.
// Ask the OS for a free port instead.
const debugPort = await new Promise((resolve, reject) => {
  const s = createServer()
  s.on('error', reject)
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
const child = spawn(
  chrome,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    `--user-data-dir=${join(home, 'profile')}`,
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
)
let stderr = ''
child.stderr.on('data', (d) => {
  stderr += String(d)
})

let pass = 0
let fail = 0
try {
  const targets = await waitForHttp(`http://127.0.0.1:${debugPort}/json/list`, 20_000)
  const page = targets.find((t) => t.type === 'page')
  if (!page?.webSocketDebuggerUrl) throw new Error('no CDP page target')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = (e) => reject(new Error(`ws error: ${e?.message || 'unknown'}`))
  })
  let seq = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/` })

  const deadline = Date.now() + 150_000
  let out = null
  for (;;) {
    const res = await send('Runtime.evaluate', {
      expression: 'JSON.stringify(window.__out || null)',
      returnByValue: true,
    })
    const raw = res?.result?.value
    if (raw) {
      out = JSON.parse(raw)
      if (out && (out.done || out.error)) break
    }
    if (Date.now() > deadline) {
      const names = out && out.checks ? out.checks.map((c) => c.name).slice(-4).join(' | ') : '(no out)'
      throw new Error(`timeout waiting for the page driver :: last checks: ${names} :: driverError=${(out && out.error) || '(none)'}`)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  ws.close()
  if (out.error) throw new Error(`page driver: ${out.error}`)
  for (const c of out.checks) {
    if (c.ok) {
      pass++
      console.log(`ok - ${c.name}`)
    } else {
      fail++
      console.error(`FAIL - ${c.name}${c.extra ? `: ${c.extra}` : ''}`)
    }
  }
} catch (e) {
  fail++
  console.error(`FAIL - uiDom.selfcheck harness: ${String(e?.stack || e)}`)
  if (stderr.trim()) console.error(`chrome stderr: ${stderr.split('\n').slice(-3).join(' | ')}`)
} finally {
  // detached => the child is a process-group leader: kill the WHOLE group, so no
  // headless Chrome (or its renderer children) survives this suite.
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
  server.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    /* the browser may still hold the profile dir */
  }
}
console.log(`\nuiDom.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
