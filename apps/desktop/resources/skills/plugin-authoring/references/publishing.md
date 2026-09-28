# Publishing a plugin (or skill) inside this repo

Two distribution channels, both fed from the repo:

1. **Bundled** — `apps/desktop/resources/plugins/<slug>/` is copied into the installer
   (`extraResources`) and seeded into `dataRoot/agent/plugins/<slug>/` on a fresh install
   (`seedBundledPlugins`, first-install-only: an existing `plugin.json` is never overwritten).
2. **Workshop** — the same directory is uploaded as a Steam workshop item; `catalog.json` maps
   `slug → itemId` and a fresh install auto-subscribes to everything in it (which also becomes the
   update channel). `AUTO_SUBSCRIBE_SKIP_PLUGINS` = workshop-only packs that must **not** be pulled
   back in (`windows`, `desktop-pet`), and `extraResources` filters them out of the installer.

## Checklist before calling it done

```bash
cd apps/desktop
node scripts/pluginPacks.selfcheck.mjs          # manifest / tools / native registration / client.js dry-run
node scripts/run-selfchecks.mjs                 # full gate (also runs every pack selfcheck)
node ../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.node.json   # if you touched src/
```

- Ship a pack selfcheck (`<thing>.selfcheck.mjs`, plain `node`, assert-style, non-zero exit on failure);
  `run-selfchecks.mjs` picks it up automatically, and it is the only regression net the pack has.
- A pack with a UI should also exercise its registration path in that selfcheck (a `new Function` dry
  run over the real file) so a syntax slip is caught without launching the app.
- If you changed a file reachable from the worker bundle (`src/main/agent/sandbox/**`,
  `pluginHost/packPiExtensions.ts`, `agent/piSession.ts`), rebuild it:
  `node ../../node_modules/vite/bin/vite.js build -c electron.vite.worker.config.ts` (plain `vite`, not
  `electron-vite`) and restart the app — HMR does not cover the worker.

## Bundling

- `resources/plugins/**` is copied wholesale except the filters in both
  `electron-builder.yml` and `electron-builder.arm64.yml`; `check-crossplatform-config.selfcheck.mjs`
  asserts the filter is **exactly** the workshop-only set, so adding a pack needs no yml change (it ships
  by default) and excluding one needs both files.
- `catalog.json` must name only packs/skills that exist on disk (the same selfcheck fails otherwise).
  A pack that ships but has no catalog entry simply gets no auto-subscribe/update channel.
- `verify-bundled-payloads.mjs` (wired into the package scripts) fails the build when a payload
  directory (models / runtime / wheels / vendor) is missing — if your pack ships binaries, extend it.

## Workshop upload

```bash
# stage repo content into a clean upload root (~/fatiao-ws-stage/<slug>), then upload
node apps/desktop/scripts/stage-workshop-updates.mjs --apply --only <slug>
steamcmd +login <owner> +workshop_build_item ~/fatiao-ws-stage/<itemId>.vdf +quit
```

- Item ids live in the publish map (`dataRoot/agent/workshop-published.json`); `gen-workshop-catalog.mjs`
  regenerates `resources/workshop/catalog.json` from it — run it after creating a new item.
- **steamcmd cannot write tags**: a new item must get the `plugin` (or `skill`) tag from the Steam
  client or the in-app upload path, otherwise the in-app workshop list (which queries by tag) will not
  show it. Auto-subscribe/sync are unaffected.
- A VDF's `contentfolder` must contain **only** that one pack — anything extra is uploaded as content.
- The repo copy and the workshop copy must stay in sync: a stale workshop item silently overwrites the
  local copy on the next start (`syncWorkshopSubscriptions`), which looks like "my fix disappeared".
- Deleting a pack from the repo does not delete the workshop item (no API): flip it private in the Steam
  client, and add the slug to `uninstalled.json` tombstones if users must not get it back.

## Skills

A skill is `resources/skills/<slug>/SKILL.md` with strict-YAML frontmatter (`name` = directory,
non-empty `description`, `skillFrontmatter.selfcheck.mjs` enforces it — a broken description makes pi
drop the skill silently), plus optional `references/`, `scripts/`, `templates/`, `tests/`. Register it in
`FACTORY_SKILLS` (`src/main/skillsStore.ts`) so a fresh install seeds it; add a catalog entry for the
update channel.

## Naming and identity

- `slug`: `^[a-z0-9]+(-[a-z0-9]+)*$`, and the manifest `id` must equal it.
- Never ship `config.json`, `status.json`, `control.json` or a `data/` directory: they are user assets,
  excluded from the workshop hash, and restored across updates.
- Renaming a pack = new slug = new workshop item + tombstone for the old one; treat it as a migration.
