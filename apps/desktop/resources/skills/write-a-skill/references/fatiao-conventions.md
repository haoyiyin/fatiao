# Skills in Fatiao — where they live, what breaks them, how they ship

## Where a skill lives

| Path | Role |
|---|---|
| `dataRoot/agent/skills/<slug>/SKILL.md` | the SoR for every enabled skill — this is the only tree the agent loads from |
| `dataRoot/agent/skills/disabled.json` | disabled slugs (the file the 技能 panel toggles) |
| `dataRoot/agent/skills/uninstalled.json` | tombstones: a deleted bundled/workshop skill is never re-seeded |
| `dataRoot/agent/evolution/skills/<slug>/` | mirror written by the self-improvement harness; also loaded, but its SoR is `harness_state.json` |
| `apps/desktop/resources/skills/<slug>/` | the **bundled** copy, seeded into `agent/skills/` on a fresh install only (`FACTORY_SKILLS` in `src/main/skillsStore.ts`) |

`resolveEnabledSkillPaths` scans exactly those two directories (each `<slug>/SKILL.md`), so:

- a skill in `~/.agents/skills/` (the runtime's own global dir) is **invisible** to this app;
- a skill dropped anywhere else (a random folder, a project dir) is never loaded;
- `skill_author` writes into `agent/skills/<slug>/SKILL.md`; creating it by hand is the same act.

## Frontmatter is a hard gate (the silent killer)

pi parses the frontmatter with `yaml@2` and, **on a parse error or a missing/empty description, returns
no skill at all** — only a diagnostic. The skill simply is not in the list; the model never sees it and
"the agent ignored my skill" looks like a model problem.

Rules:

1. `name` **must equal the directory name**.
2. `description` must be a non-empty single scalar. Keep it on one line or use a quoted block.
3. **Never put an inner double quote inside an unquoted/plain scalar** — the scalar closes early and the
   tail parses as a nested mapping. (This shipped once: a description containing `keynote / "pitch
   deck"` broke `html-slides` for hours.) Use 「」, or single quotes, or a `"…"` scalar with no inner
   quotes.
4. `: ` inside a plain scalar starts a nested key. Quote it or drop the colon.

Example that passes (this is the shape the gate expects):

```yaml
---
name: my-skill
description: One-line summary of the capability. Use when <triggers>. Not for <nearest other skill>.
---
```

Verify with:

```bash
node apps/desktop/src/main/skillFrontmatter.selfcheck.mjs   # strict YAML + name==dir + description
```

## Writing a description that actually fires

The description is the whole selection mechanism — the body is only read after the model picks the
skill. Therefore:

- name the **task and its artifacts** ("Extract text and tables from PDF files…"), not the topic;
- include the words a user would actually say (including the Chinese ones if the user is Chinese —
  trigger words work in any language);
- state the **boundary**: `Not for <X> (see <other skill>)` — that is what stops two similar skills from
  shadowing each other;
- keep it under 1024 chars; long descriptions crowd out the others in the system prompt.

## Body conventions in this app

- The body is prose for the model. It must not contain host-internal trivia (paths to `src/**`, build
  commands, ticket numbers) — those belong in repo docs.
- **Deliverables are Markdown / CSV / HTML** (`.md`, `.csv`, `.html`), not `.docx`/`.xlsx`/`.pptx`; the
  editors export those when the user asks. See `fatiao-docs` / `fatiao-sheets` / `fatiao-slides`.
- Anything the user should see is surfaced with `artifact.import { path }` — writing a file alone
  produces no card.
- Scripts run through the shell tool: `python3` and `node` are on PATH; scripts must take explicit
  paths and work from the session cwd (`$HOME`-relative paths are not portable across OSes).
- Prefer one level of `references/`; per-skill `tests/*.py` / `*.selfcheck.mjs` are picked up by
  `node apps/desktop/scripts/run-selfchecks.mjs`.

## Skill vs plugin vs memory

| You want | Use |
|---|---|
| the agent to follow a procedure it does not know yet | **skill** (`skill_author`) |
| a durable fact about the user/project | memory tool |
| an artifact the user opens | `artifact.import` |
| code that runs on its own, a tool the model calls, a provider, a UI seat, a timer | **plugin** (`plugin.author` + the `plugin-authoring` skill) |

A "plugin" whose only content is prose is a skill in disguise; a skill that needs side effects is a
plugin in disguise. Say which one it is out loud before writing files.

## Distribution

1. **Bundled**: put the directory under `apps/desktop/resources/skills/<slug>/` and add the slug to
   `FACTORY_SKILLS` — fresh installs seed it, existing installs do not (seed is first-install-only).
2. **Workshop**: upload the same directory as an item and add it to `resources/workshop/catalog.json`
   (`skill:<slug> → itemId`) so new installs auto-subscribe and updates flow. The item must carry the
   **`skill`** tag — the in-app list queries by tag, and a skill tagged `plugin` shows up in the plugins
   tab (where installing it fails, since there is no `plugin.json`). steamcmd cannot write tags; fix it
   in the Steam client or via the in-app upload path.
3. **Deleting** a skill: write the tombstone (the panel does it) — a deleted bundled skill must not
   come back on the next seed or sync.
