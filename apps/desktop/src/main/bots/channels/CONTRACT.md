# Channel adapter contract (frozen)

Every channel lives in `channels/<id>/index.js` and is auto-discovered from the
directory listing (`channels/registry.js`) — **never** add a channel to a shared
list. `id` MUST equal the directory name (`/^[a-z0-9]+(-[a-z0-9]+)*$/`).

**Do not change these signatures. Extend additively only** (a new optional
export / optional hook / new `deps` member is fine; renaming or reordering an
existing one breaks every other channel and the pack core).

## Module exports

```js
export const id = 'telegram'                 // = directory name, binding id, channelCall id
export const label = { zh: 'Telegram', en: 'Telegram' }
export const caps = { bots: true, pair: false, brands: false }   // UI hint only
export const promptAppendix = '…'            // optional: appended to the system prompt for this channel's sessions
export function createRuntime(deps) { … }
```

`createRuntime(deps)` MUST be side-effect free: it only closes over state. All
network work (pollers, sockets, timers, child processes) starts in `start()` and
stops in `stop()`; the pack's `extension.js` calls `createRuntime` in the
agent seat to reach `hooks` and must never spawn a second poller.

**Every shipped channel is multi-account** (v15) — which means **多账号 = 多 bot**:
the channel keeps a real bot LIST (`data/channels/<ch>/bots.json`) whose rows ARE
the bots (账号) — telegram bots, feishu/Lark apps, QQ bots, 微信 accounts (iLink)
and Signal phone numbers — and **each agent owns at most one row per channel**.
Several agents can therefore each hold their own bot on the same channel; there is
**no account pool** to pick from or reuse. The UI is deliberately identical in
shape to the single-bot channels: it renders only the caller's own bot row, offers
a "pair a NEW bot" entry, and never lists another agent's bot (nor unowned leftovers
— see Bots/accounts below). A channel that declares `caps.multiAccount === false`
(third-party packs only **today** — no shipped channel does) instead uses ONE fixed
bot id (`info.fixedBotId`) for `agentIdForBot` / bindings and reports exactly one
virtual bot from `botsList` / `status().bots`. Bots that predate the switch keep
their historical ids (微信 `account`, Signal `default`) so
`roomKey = <agentId>|<channel>|<botId>|<peerKey>` and every session id derived from
it keep resolving.

## The runtime object

```js
{
  start(),                     // idempotent: bring up every enabled bot/listener
  stop(),                      // idempotent: tear everything down; safe to call twice
  status(),                    // UI snapshot (see below) — never throws
  service(method, args),       // channel-specific PORT A methods (bots CRUD, globalGet/Set, sync, …)
                               // `drainOutbox` flushes this channel's own retry queue now;
                               // it exists for the channel's real replies only. NO channel is
                               // ever asked to send the first message (v7): the onboarding
                               // questions are asked one per turn by the run appendix inside
                               // the agent's own reply.
  agentIdForBot(botId),        // via deps.bindings — string | null
  hooks: {                     // PORT B bodies, called from the pack's extension
    beforeAgentStart(hookCtx), // optional → { systemPrompt } | undefined
    messageEnd(hookCtx),       // optional
    toolStart(hookCtx),        // optional (progress line at tool start)
    toolEnd(hookCtx),          // optional (progress line at tool end)
    toolResult(hookCtx),       // optional (denials / artifact sends / todo line)
    agentSettled(hookCtx),     // flush the final reply + files (exactly once per run)
  },
  tools: { 'send-file': (args, ctx) => … },   // optional: pack-level `send-file` routes here
}
```

`status()` SHOULD return at least:
```js
{ enabled, bots: [{ id, label, state, running, connected, queue, lastError, lastErrorAt, lastInboundAt }],
  botCount, maxBots, totalPeers, outbox }
```
`bots[]` has ONE row per account and `botCount` is that row count; `maxBots: 0`
means **不设上限** (no channel ships an account limit any more — v15).
Channel status ROWS also carry the last peer an allowlist drop turned away, so the
UI can offer "allow TA": `denied: { id, at } | null` + `deniedPreview` (a
first-3/last-3 mask of that id; same shape the QQ panel already reads). Only the
`not-allowed` gate records it — a `group-policy` drop is a routing choice, not a
person, and must never overwrite it. A not-allowed drop is NOT an error: it must
never land in `lastError` (the UI shows it as the denied hint line only). Clear it
once the id joins the allowlist or the bot switches to `dmPolicy: 'open'` (qq's
`botsAllowPeer` is the reference; feishu keeps it on the bot record and heals the
owner into the allowlist on every read — the paired owner can never be locked
out).

Every inbound drop (and every pairing expiry) lands in the diagnostics ring the
pack core exposes as `status().events`:
```js
{ channel, kind, reason, detail, at }
```
`reason` is a SHORT CODE (string) or `''`; `detail` keeps the raw platform/host
text (never a secret). The UI renders codes through its own copy table and shows
an unknown code verbatim. Codes in use: `not-allowed | group-policy |
unbound-bot | bot-disabled | channel-off | stale-event | run-failed |
pair-expired` (plus channel-specific extras such as `unparsable-event` /
`delivery-failed`, which also surface verbatim).
`'send-file'` receives the raw tool args (`{ path, caption? }`) and the host tool
ctx (`{ sessionId, runId, seat, signal? }`); it MUST resolve the destination from
`ctx.sessionId` (via the session context / its own bot store), never from "the
most recent chat", and MUST refuse paths under `<dataRoot>/agent`.

## deps (owned by the pack core, one object per pack, not per channel)

```js
{
  dataRoot,                      // Fatiao data root (absolute)
  packDir,                       // this pack's install dir
  dataDir(channel),              // <packDir>/data/channels/<channel> — ALL channel state lives here
  log(line), warn(line),
  hostRequire(id),               // allowlisted host module loader (electron for openExternal)

  readConfig(),                  // pack-level config (options.json keys), SYNC
  writeConfig(patch),            // async; persists declared keys via the host (full replacement)

  listAgents(), getAgent(id), addAgent(input),
  listBindings(), bind({agentId,channel,botId}), unbind({agentId,channel,botId}), unbindAgent(agentId),
  resolveAgentForBot(channel, botId),   // agent record | null (fail-closed)

  roomKeyFor(agentId, channel, botId, peerKey),
  sessionIdFor(roomKey, channel),            // sticky-or-derived; channel = which sticky file
  rememberSessionId(roomKey, sessionId, channel),
  rotateRoom(roomKey, channel),              // `/new`: bump rotation, forget sticky, return new id

  rememberSession(record),       // { sessionId, roomKey, agentId, channel, botId, peerKey, chatId, … } BEFORE the run
  sessionContext(sessionId),     // record | null
  sessionCount(channel, botId),  // context records for one channel (+bot) — status page
  clearSessionContexts({channel, botId}),

  ensureSession(sessionId, firstMessage),    // host ensureSessionDir; returns { sessionId, absolutePath, … }
  runAgent({ sessionId, goal, attachments, agent, room }),
                                 // records the room context, computes skillPaths,
                                 // host agentRun. Sends NOTHING: the onboarding
                                 // questions are asked one per turn by the run
                                 // appendix, never by the channel (v7).
  cancelAgent(sessionId),        // host agentCancel (`/stop`)
  progressLevelFor(agent),       // 'off' | 'chat' | 'verbose'

  onInbound(event),              // diagnostics ring for the status page (never load-bearing)
}
```

### Where per-channel settings live

`readConfig()/writeConfig()` are the PACK-level knobs (`options.json`). Anything
channel-specific (its own enable switch, base URL, pairing state) lives in
`dataDir(channel)/config.json` and is read/written by the channel's own store —
never in `options.json` (full replacement + scalar-only).

### Rules that must not regress

* ONE connection owner: the long poll / socket / child process belongs to
  `backend.js`'s runtime (main seat). `hooks` only send; they never listen.
* NO proactive messages (v7): no channel may send the first message. There is no
  onboarding flush, no guidance spool and no `onboardingPeer` hook — the run
  appendix asks exactly one question per turn inside the agent's own reply.
* Persona and 过程消息 come from the AGENT record (bindings → agent), never from
  the bot record.
* `runAgent` is the only way to start a turn: it records the session context the
  extension reads and passes `skillPaths`. Do not call `host.call('agentRun')`
  directly.
* Secrets stay in `dataDir(channel)` and masked to the UI (`'••••'` echo keeps
  the stored value).
* `filekey.js` and `qr.js` are the SINGLE shared copies at the pack root —
  channels import `../../filekey.js` / `../../qr.js`; never ship a copy.
* New session ids come from `deps.sessionIdFor` (`plugin_sess_bot_<sha1>`); old
  migrated ids stay mapped so history keeps resolving.

## Bots / accounts (multi-account channels, v15) — 多账号 = 多 bot

Every shipped channel holds a real bot LIST: `data/channels/<ch>/bots.json`
(`{bots:[{id,label,enabled,createdAt,…}], nextNum}`), **one row per bot, and each
agent owns at most one row per channel** — plus that bot's private state under
`data/channels/<ch>/accounts/<botId>/` (wechat:
`config/state/account/sync/delivered/sessions`; signal: `config/state/delivered`).
The channel-level `config.json` keeps only channel-wide keys. **No channel imposes
an account limit** (`maxBots: 0` = 不设上限): "multi-account" means several agents
may each hold their own bot on the same channel, NOT that a channel offers a shared
account pool to choose from or reuse.

`roomKey = <agentId>|<channel>|<botId>|<peerKey>`, so the bot id decides which
bot's credentials answer a peer: a bot that predates the switch keeps its historical
id (微信 `account`, Signal `default` — the v3 migration creates that row first and
moves the legacy per-account files under it) while new bots get
`w2/w3…` (wechat) / `s2/s3…` (signal). Ids are never reused.

`botsAdd` is the "pair a NEW bot" entry: it writes an `enabled:false` draft row and
starts pairing for it (wechat: 扫码 login; signal: a device link). The UI only ever
offers a NEW pairing — it never lists or reuses an existing record (not another
agent's bot, not an unowned leftover). Lifecycle rules adapters must honour:

* **cancel a create** (dialog closed / cancelled / ended early) → the draft row it
  created **and its credential/data dir are cleared**; no unowned row is left behind.
* **delete an agent, or disconnect its channel** → that bot's row + credential dir
  are cleared automatically (`botsRemove` / `logout{botId}` is the underlying
  teardown).
* **re-pair an identity already owned by another agent** (same accountId for wechat
  / same phone number for signal) → the bot row **transfers** to the new agent:
  pairing de-dupes by account identity (at most one row per identity in `bots.json`
  — return the existing `botId` instead of creating a second), and `bind()`'s
  takeover semantics hand it to the new agent. The OLD agent loses the channel
  connection, shows offline and stops working; the old agent itself is NOT deleted.
* **unowned leftover rows** (written by an older version / older logic) are **never
  shown** in the UI, and we do **not** delete them silently — no destructive
  migration. `backend` still honours each row's own `enabled` flag when polling.

## Rejections a channel throws at the UI must carry a CODE (#199)

A PORT A rejection reaches the renderer as its MESSAGE ONLY
(`pluginCallIpc`: `{ ok:false, message }`), so a bare Chinese sentence is all an
English UI would ever see. Every `service()` method that can refuse therefore
throws a **code-bearing** rejection:

```js
function fail(message, code, arg) {
  const err = new Error(`[${code}${arg === undefined ? '' : `:${arg}`}] ${message}`)
  if (code) err.code = code
  throw err
}
```

* the message still carries the human (Chinese) sentence — a log line or a
  non-UI caller keeps reading something meaningful; the locale table is for the
  page, not a replacement for the reason;
* the leading `[CODE]` / `[CODE:arg]` marker is what `ui/client.js#errText`
  parses; `err.code` is set too for a caller that sees the Error object;
* the user-facing text comes from `channel.err.<CODE>` in `locales.json`, shipped
  in EVERY locale (`agents/locales.parity.selfcheck.mjs` sweeps them, and reads
  the code list out of `channels/telegram/bots.js` so a new `fail(…, 'E_X')`
  cannot ship uncopied); `{arg}` is substituted with the code's argument;
* an UNKNOWN code falls back to the message with the marker stripped, so a
  future backend code stays visible instead of rendering blank or as a raw key.

Codes in use today: `E_BOT_LABEL`, `E_BOT_TOKEN`, `E_BOT_TOKEN_DUPLICATE`,
`E_BOT_NOT_FOUND` (telegram bots). A new adapter should add its own codes to
`locales.json` under the same namespace.

## Channel-specific PORT A methods (discovered by reading `channels/<id>/index.js`)

The frozen surface is `status()` / `service(method, args)`; the method NAMES are
per channel (the UI lane reads each adapter). Ported names, so existing pack UI
keeps working:

* `telegram`: `status`, `globalGet`, `globalSet`, `botsList`, `botsAdd`,
  `botsUpdate`, `botsRemove`, `botsSetEnabled`, `botsReconnect`, `botsVerify`,
  `openBotFather`, `sync`.
* `feishu` (brands are per BOT — `feishu` | `lark`): `status`, `configGet`,
  `configSet`, `botsList`, `botsAdd`, `botsUpdate`, `botsRemove`,
  `botsSetEnabled`, `botsReconnect`, `botsAllowPeer`, `testConnection`, `diagnose`, `openConsole`,
  `pairStart`, `pairPoll`, `pairCancel`, `sync`, `drainOutbox`.
  `diagnose(id)` is the post-create self-check (credentials + long-connection
  handshake + the raw platform error, persisted on `bot.setupCheck`); `status()`
  rows also carry `hint` (e.g. "connected but no `im.message.receive_v1` event
  received"), `agentId`, `queue`, `peerCount`, `setupCheck`.

Channel-local state that is NOT the pack's (kept in `dataDir(channel)`): the
per-chat record (`sessions/<sessionId>.json`: `chatType` + `lastSenderOpenId`,
so a group reply can @ the asker), the long-connection runtime state, and
`bots.json` (masked to the UI).

* `wechat` (rows are 微信 iLink bots): `status`, `globalGet`, `globalSet`,
  `botsList`, `botsAdd`, `botsRemove`, `botsSetEnabled`, `botsReconnect`,
  `botsAllowPeer`, `allowlistText`, `loginStart`, `openLoginUrl`, `sync`,
  `drainOutbox`, `logout`.
* `signal` (rows are phone numbers, ONE shared daemon): `status`, `globalGet`,
  `globalSet`, `config`, `botsList`, `botsAdd`, `botsRemove`, `botsSetEnabled`,
  `botsReconnect`, `botsAllowPeer`, `allowlistText`, `pairStart`, `pairCancel`,
  `logout`, `runtimeInstall`, `runtimeDelete`, `sync`, `drainOutbox`.

Per bot: `botsAdd` = write an `enabled:false` draft row and start ITS pairing
(wechat 扫码 / signal device link) — the only pairing entry the UI uses; cancelling
it clears the draft row + creds, and re-pairing an identity another agent already
owns transfers that row (the old owner goes offline). `logout` / `botsRemove` /
`botsAllowPeer` take `{ botId }`; `runtimeDelete` (signal) is refused while any row
exists. `maxBots: 0` on every shipped channel = 不设上限 (多账号 = 多 bot).
