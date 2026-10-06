# Publishing a plugin (or skill) inside this repo

Two distribution channels, both fed from the repo:

1. **Bundled** — `apps/desktop/resources/plugins/<slug>/` is copied into the installer
   (`extraResources`) and seeded into `dataRoot/agent/plugins/<slug>/` on a fresh install
   (`seedBundledPlugins`, first-install-only: an existing `plugin.json` is never overwritten).
2. **Workshop** — the same directory is uploaded as a Steam workshop item; `catalog.json` maps
   `slug → itemId` and a fresh install auto-subscribes to everything in it (which also becomes the
   update channel). `AUTO_SUBSCRIBE_SKIP_PLUGINS` = workshop-only packs that must **not** be pulled
   back in — `windows`, `desktop-pet`, `tavern`, `crawl4ai`, `cf-publish`, `ddgs`, `web` (read the set
   from `src/main/workshop/autoSubscribe.ts`, it grows and shrinks) — and `extraResources` filters the
   same set out of the installer.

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
- **Renaming a pack's slug is a migration, not a rename** — the workshop item keeps its id, everything
  else moves. Do all of it in one commit:
  1. Rename the directory and the manifest (`id`, `name`/`nameEn`, locales, slug literals in
     `ui/client.js`, log prefixes) and bump `version`.
  2. Add the pair to `LEGACY_SLUG_RENAMES` (`src/main/plugins/seedPlugins.ts`).
     `migrateRenamedPluginSlugs` runs first inside `seedBundledPlugins` and remaps `disabled.json`, the
     uninstall tombstone and `workshop-subscriptions.json`, renames the installed dir (the user's
     `config.json` is kept byte-for-byte, the shipped body refreshed over it) and, when the new dir was
     already delivered, merges the legacy `data/**` + `config.json` into it and parks the residue as
     `<slug>.pre-migration`. Idempotent, fail-soft, never deletes user data. **Without the entry the old
     dir keeps loading next to the seeded new one**, keeps its own tool namespace and keeps writing its
     own `data/` — the user sees one pack twice.
  3. Move the staging TARGETS row and the cover NAMES row to the new slug: the stage root nests the pack
     dir, so a stale row uploads the OLD slug as content (same item id, new content root — the id in
     `catalog.json` does not change).
  4. Tool ids become `plugin_<new-slug>_*`, so saved approval rules naming the old namespace stop
     matching; there is no alias (a hard cut is a decision, not an oversight) — say it in the release note.
  5. Single-occupant capability keys (`prompt`, `defaultModel`) resolve by **slug order**, so a leftover
     old dir can beat the new one; migrating the dir is what keeps the winner correct.
  6. Guard it: `scripts/agentSlugRename.selfcheck.mjs` fails when shipped content still names the old slug
     functionally (prose is allow-listed) — copy its shape for the next rename.
