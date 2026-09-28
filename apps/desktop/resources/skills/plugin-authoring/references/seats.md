# Seats — where a plugin may draw UI

24 seats, all of them declared in `src/main/pluginSeats.ts` and mounted in `slotMap.ts` /
`SlotHost.tsx`. Registering an undeclared name throws (`validateClientJs` fails the dry-run), and
`plugin.list` returns the live list with `where` labels for humans.

```js
ctx.slots.register({ name: 'conversation.input.dock', id: 'my-row', order: 30, registrant: 'my-pack' }, Component)
```

`order` sorts `list` seats; `id` is **required for every `list` seat** (it is the React key and the
`opts.filterId` matcher); `priority` breaks ties for `single`.

## The table

| Seat | Kind | Where (user words) | Owner props you receive |
|---|---|---|---|
| `conversation.session.header` | list | chat header, left of the buttons | *(none)* |
| `conversation.chat.assistant-actions` | list | beside each assistant bubble | `{ isLast, sessionId }` |
| `sidebar.footer.action` | list | left rail, above 设置 | *(none)* |
| `conversation.input.dock` | list | above the composer | `{ sessionId, kbIds, kbOptions, onKbIdsChange, disabled, locale }` |
| `conversation.input.plan` | single | plan strip above the composer | *(none)* |
| `conversation.input.overlay` | list | top-right corner of the composer | *(none)* |
| `conversation.composer.bar` | list | thin toolbar under the composer | *(none)* |
| `conversation.input.left` | list | composer's left rail (next to `@` / attach) | `{ sessionId, kbIds, kbOptions, applyKbKeys, loadKbs, disabled, locale }` |
| `conversation.input.model` | single | replaces the model dropdown | *(none)* |
| `conversation.input.right` | list | between model and send | *(none)* |
| `conversation.composer` | chain | wraps the whole composer | `{ children }` — must `select(owner)` and render `props.children`, never replace it wholesale |
| `conversation.composer.dock` | list | below the composer | same as `conversation.input.dock` |
| `shell.nav.item` | list | left-nav item | `{ onMainViewChange, mainView, collapsed, preventSidebarFocus }` |
| `shell.main.knowledge` | single | knowledge page | *(none)* — taken by the knowledge pack |
| `shell.main.automation` | single | automation page | *(none)* — taken by the automation pack |
| `shell.main.evolution` | single | evolution page (inside Settings) | *(none)* |
| `shell.main.plugin` | single | **generic plugin page** (see below) | *(none)* |
| `shell.output` | single | right workspace page | *(none)* — declared, **not wired** by the host today |
| `shell.output.header` | list | workspace header | *(none)* — not wired |
| `shell.output.body` | single | workspace body | *(none)* — not wired |
| `settings.model` | single | Settings ▸ Model page | *(none)* |
| `settings.tab` | list | extra Settings tab | *(none)*; filtered by `id` |
| `plugin.config` | list | the plugin's own config page | *(none)*; **`id` must equal the slug** |
| `conversation.approval.dialog` | single | approval dialog | *(none)* |

Kind semantics: **single** = first registrant wins (one occupant for the whole app);
**list** = ordered, all occupants render; **chain** = the first registrant whose `select(owner)`
returns non-null replaces the host default (`conversation.composer` is the only one).

## `conversation.session.header` has no props

The host renders that seat without owner props, and `window.__fatiaoSessionId` is **not** set. If your
occupant needs the live session, publish it from a seat that does receive it (`conversation.input.dock`
is mounted on both the chat page and the new-task page) through a module-level store plus a
`CustomEvent`, and have the header subscribe. Do not read React context that is not handed to you.

## Standalone pages (the automation pattern)

`shell.main.plugin` is the generic full page: register an occupant there, then

```js
// nav item (you get onMainViewChange from the owner props)
onClick: () => props.onMainViewChange('plugin')

// anywhere else (no switcher available), e.g. from a plugin.config pointer card
window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: '<slug>' } }))
```

Keep `plugin.config` as a **pointer card** (one line + a button) once you have a page: 设置 ▸ 插件 is
the host's generic screen (pin switch + description), and the real UI belongs on your page. Only one
plugin can own `shell.main.plugin` (single seat, first registrant).

`shell.main.plugin` is generic, but `shell.main.knowledge` / `shell.main.automation` /
`shell.main.evolution` are owned by their packs — never register those.

## Pins and gating

- `plugin.json` may declare `pins: { "shell.nav.item": true }` — the default for a seat, overridable per
  user in `chrome.json`. Without a pin, a nav item is hidden by default.
- Gate registration when a seat should be optional: `if (ctx.chrome.get(slug, 'shell.nav.item')) { … }`.
  Note the pin record only lists what the manifest declares; gating a seat you did not pin evaluates
  false and silently hides it (the knowledge pack learned this the hard way — its dock is ungated).
- Config-page occupants are **ungated** by design: registering `plugin.config` with `id === slug` is
  enough for the host to render it.

## Choosing a seat

1. Run `plugin.list`, look at `seats` (name + where + aliases) and `unopened`.
2. Match the user's words against `where`/`aliases`; pick the closest **open** seat.
3. No match → ask once (`plugin_ask_question`) with 2–3 nearest `where` labels plus "no UI for now".
   Never invent a seat name, never claim a location the host does not have, never draw a fake floating
   panel (`position: fixed`).
