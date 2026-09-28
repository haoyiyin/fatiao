---
name: write-a-skill
description: Author or update a Fatiao **skill** (SKILL.md plus optional references/scripts/tests under agent/skills/<slug>/) with a frontmatter that survives strict YAML, a description that actually triggers, progressive disclosure, and the seed/workshop path. Use when the user wants a reusable procedure, a how-to the agent should follow later, "save this as a skill", or when improving an existing skill that never fires. NOT for plugins (code, tools, UI) — those are packs; read the plugin-authoring skill instead.
---

# Writing Skills

A skill is **instructions for the model**, not code the app runs and not a place for state. It is
loaded by name when its description matches the task, and its body is then read as context.

## Process

1. **Gather requirements** - ask the user about:
   - What task/domain does the skill cover?
   - What specific use cases should it handle?
   - Does it need executable scripts or just instructions?
   - Any reference materials to include?
   - **Would this better be a plugin?** A skill only *tells* the agent what to do; if the ask needs a
     UI seat, a tool the model can call, a provider, files on disk or a periodic tick, stop and read
     the `plugin-authoring` skill instead.
2. **Draft the skill** - create `SKILL.md` with concise instructions, plus `references/` when the
   content exceeds ~150 lines, `scripts/` for deterministic steps, `tests/` for verification.
3. **Review with the user** - present the draft and ask: does this cover your cases, anything missing,
   any section too detailed?

## Skill Structure

```
<slug>/
├── SKILL.md           # Main instructions (required)
├── references/        # Detail loaded only when the model asks for it
├── scripts/           # Deterministic helpers the body tells the model to run
└── tests/             # Runnable checks (python/node), picked up by run-selfchecks
```

Fatiao specifics (paths, frontmatter traps, deliverable conventions, distribution) live in
[references/fatiao-conventions.md](references/fatiao-conventions.md) — read it before writing the file,
not after it fails to load.

## SKILL.md Template

```md
---
name: <slug>                     # MUST equal the directory name
description: What it does. Use when <specific triggers>. Not for <the nearest other skill>.
---

# Skill Name

## When to use / when not to

## Procedure            # numbered steps, concrete commands

## Pitfalls             # what went wrong last time

## Verification         # how the agent knows it worked
```

## Description Requirements

The description is **the only thing the agent sees** when deciding which skill to load — it is surfaced
in the system prompt next to every other skill, so it decides whether your skill ever fires.

**Goal**: give the agent just enough info to know (1) what capability this provides, (2) when to trigger
it (specific keywords, contexts, file types), and (3) what it is *not* for.

**Format**: ≤ 1024 chars, third person, first sentence = what it does, then `Use when …`, then
optionally `Not for …`. No inner double quotes (that is a YAML trap — see the reference).

Good:

```
Extract text and tables from PDF files, fill forms, merge documents. Use when working with PDF files
or when the user mentions PDFs, forms, or document extraction.
```

Bad: `Helps with documents.`

## When to Add Scripts

- The operation is deterministic (validation, formatting).
- The same code would otherwise be regenerated every run.
- Errors need explicit handling.

Scripts save tokens and are more reliable than generated code. Keep them dependency-light (`python3` or
`node` on PATH), take explicit paths, and print a single-line result the model can read.

## When to Split Files

- SKILL.md is approaching ~150 lines.
- The content has distinct domains (e.g. two unrelated workflows).
- Advanced material is rarely needed — put it in `references/` and point at it from the body.

## Review Checklist

- [ ] `name` equals the directory slug, description has triggers and a boundary
- [ ] Frontmatter parses as strict YAML (`node apps/desktop/src/main/skillFrontmatter.selfcheck.mjs`)
- [ ] SKILL.md stays short; detail lives one level down in `references/`
- [ ] No time-sensitive info, consistent terminology, concrete examples
- [ ] Deliverables follow the app's formats (md / csv / html), and anything the user should see is
      imported with `artifact.import`
- [ ] Anything runnable has a check under `tests/` or a `*.selfcheck.mjs`
