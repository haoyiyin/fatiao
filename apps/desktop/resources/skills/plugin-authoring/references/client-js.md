# ui/client.js — the renderer half

`ui/client.js` is **a JavaScript string**, not a module. The host evaluates it with

```js
new Function('React', 'antd', 'console', 'styles', 'host', 'harness', 'require',
             'process', 'Buffer', 'fatiao', src)   // wrapped in an async IIFE
```

so: **no JSX, no TypeScript, no `import`/`require`** (trapped at runtime, rejected at author time), and
`harness.*` throws by design ("Fatiao v1 has no host half"). The dry-run at author time is stricter than
the runtime: it is **sync** (no top-level `await`), passes an `antd` proxy that answers everything with
`null`, and traps `require`/`fetch`.

The half must **return** either a function or `{inject:['slots'], apply(ctx)}`, and it must register at
least one seat — otherwise `plugin.author` fails with a message telling you exactly which rule broke.

```js
return (ctx) => {
  const h = React.createElement
  ctx.slots.register({ name: 'conversation.input.dock', id: 'my-row', order: 30 }, (props) => {
    const [n, setN] = React.useState(0)
    return h(antd.Button, { size: 'small', onClick: () => setN(n + 1) }, ctx.t('plugin.my-pack.hits') + ' ' + n)
  })
  return () => { /* optional disposer */ }
}
```

Returning a disposer is good practice (the host drops and re-mounts the whole half on config/pin
changes, and a pack reload must not leak listeners).

## `ctx`

| Field | Use |
|---|---|
| `slots.register(options, Component)` | mounts a seat. `options = {name, id?, order?, registrant?}`; `id` is mandatory for `list` seats. Returns a disposer. |
| `t(key, vars?)` | i18n lookup for the current locale. Always `'plugin.<slug>.<suffix>'`. |
| `chrome.get(slug, seat)` / `chrome.pins()` / `chrome.defaults()` | the pin state for a seat — gate optional UI with it. `pins()` = explicit per-slug overrides, `defaults()` = what the manifests declare; `get()` already applies that precedence. |
| `config` | your `config.json` values (already masked for password options). |
| `host.call(method, args)` | **PORT A**: calls a service your `backend.js` registered with `registerService`. Resolves to the raw value; **throws** when the backend answers `{ok:false}`. |
| `assets.read(relPath)` / `readCache(name)` / `writeCache(name, bytes)` / `deleteCache(name)` | read files inside your own pack dir (jailed, ≤64 MB) and a per-slug 1 GB cache under `plugins-cache/<slug>/`. Resolve the host **envelope**: `{ok:true, value:Uint8Array}` / `{ok:false, message}` — check `res.ok` yourself. For an `<img>`, wrap the bytes: `URL.createObjectURL(new Blob([bytes]))` (copy first if the array came from a pooled IPC buffer, i.e. `byteOffset > 0`). |
| `net.fetch(url, init)` | HTTP **to loopback only** (`127.0.0.1` / `localhost` / `[::1]`); 15 s, 16 MiB, redirects re-checked per hop. Envelope: `{ok:true, value:{status, headers, body:Uint8Array}}` — or `{ok:false, message}`. The intended bridge to a local daemon your backend spawns. |
| `settings.locale` | a **live accessor** (getter) reading the current locale — read it while rendering; see the note under the table. |
| `fatiao.composer.getDraft()` / `.setDraft(text)` / `.pushAttachment(a)` | drive the composer of the live session (works on both the chat page and the new-task page). |
| `fatiao.ask.raise({header, question, options, multiSelect?})` / `.result(askId)` | raise the host ask-user UI yourself (same registry as the `ask` pack; owner-passed UIs still prefer `plugin_ask_question`). |
| `fatiao.system.beep()` / `.playSound({name:'done'|'error'|'notify', volume?})` / `.notify({title, body?, silent?})` | sound/notification helpers. |
| `fatiao.on(event, opts|cb, cb?)` / `.off` / `.system` | the host event bus (allowlist: `agent:done`, `agent:error`, `todo:updated`, `session:switched`, `artifact:created`, `tool:call`, `tool:result`, `plugin:enabled`, `plugin:disabled`, `pane:replaced`). Pass `{sessionId}` — the ambient session id is not set for you. |

**Two failure styles — do not mix them up.** `ctx.host.call` (PORT A) **throws** when your backend answers
`{ok:false}`. `ctx.assets.*` and `ctx.net.fetch` **resolve** the envelope instead, so callers must test
`res.ok` before touching `res.value` (see `resources/plugins/ddgs/ui/client.js` for a working example).

**`ctx.settings.locale` is a live getter, and the host never re-mounts your half on a language switch**
(2026-10-04). Compute copy **while rendering** — `t(...)` and a plain `ctx.settings.locale` read inside
the component body — and never freeze it: no `useState(settings.locale)` seed, no `useMemo` on an empty
dependency list, no const captured at register time. A frozen string keeps whatever language the pack
mounted with while the rest of the app switches, which reads to the user as a bug in your plugin (the
original report: the sidebar entry stayed "Agents" while everything else went Chinese).

Anything the ctx does not cover is still reachable through `window.api.*` (the preload allowlist), e.g.
`window.api.agentRun({…})` for the host's own "re-run this turn" path (`editLastUser: true`).

## i18n (`bricks: ["i18n"]` + `locales.json`)

```json
{ "zh": { "nav.title": "我的插件" }, "en": { "nav.title": "My plugin" } }
```

Keys are **bare** — the host prefixes `plugin.<slug>.` when it registers the overlay. A missing key falls
back to the inline default you pass to `ctx.t(key, 'English fallback')`; never render a raw key. The
host's own dictionary is closed (`MESSAGE_KEYS`), so a plugin cannot add host keys.

## UI rules and pitfalls learned in production

- **`antd` is injected, `antd` icons are not** — draw icons as inline SVG:
  `h('svg', {viewBox:'0 0 1024 1024', width:14, height:14, fill:'currentColor'}, h('path',{d}))`.
- **`antd.Empty`'s illustration cannot be removed with `image={null}`**: antd computes
  `image ?? contextImage ?? defaultEmptyImg`, so `null` falls straight through. If you want a text-only
  empty state, render a plain `div` (ask for an image explicitly or not at all).
- **Never `position: fixed`** and never fake a location the seat does not have — that is an explicit
  product rule; ask the user which open seat to use instead.
- Style with the host's CSS variables (`var(--ft-border)`, `var(--ft-accent)`, …) so dark/light and RTL
  keep working. Inject extra CSS through the `styles` closure symbol, not a `<style>` tag in the DOM.
- Text sizes inside the composer rails are constrained (the left rail is a 2-column 34px grid); a seat
  that renders a wide widget will look broken — keep those occupants icon-sized.
- **Don't read `ctx.config` inside a render closure expecting live updates**: a config save drops and
  re-mounts your half (fresh `ctx.config`), so derive from `ctx.config` at mount.
- Multi-step flows must not rely on `window.confirm`; use the injected `antd` (`Modal.confirm`,
  `Popconfirm`) so the styling and keyboard behaviour match the host.
- If you need the current session in a seat that does not receive `sessionId` (see `seats.md`), publish
  it from a seat that does and subscribe to your own `CustomEvent`.
- Keep the file small and split helpers into the same closure scope; a 2000-line half is hard to review
  and every edit forces a full re-mount of your seats.
