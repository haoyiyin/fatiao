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
| `chrome.get(slug, seat)` | the pin state for a seat — gate optional UI with it. |
| `config` | your `config.json` values (already masked for password options). |
| `host.call(method, args)` | **PORT A**: calls a service your `backend.js` registered with `registerService`. Resolves to the raw value; **throws** when the backend answers `{ok:false}`. |
| `assets.read(relPath)` / `readCache(name)` / `writeCache(name, bytes)` / `deleteCache(name)` | read files inside your own pack dir; a per-slug 1 GB cache under `plugins-cache/<slug>/` |
| `net.fetch(url, init)` | HTTP **to loopback only** (`127.0.0.1` / `localhost` / `[::1]`) — the intended bridge to a local daemon your backend spawns |
| `settings.locale` | current locale code |
| `fatiao.on(event, opts|cb, cb?)` / `.off` / `.system` | the host event bus (allowlist: `agent:done`, `agent:error`, `todo:updated`, `session:switched`, `artifact:created`, `tool:call`, `tool:result`, `plugin:enabled`, `plugin:disabled`, `pane:replaced`). Pass `{sessionId}` — the ambient session id is not set for you. |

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
