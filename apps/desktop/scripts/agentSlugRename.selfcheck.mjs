#!/usr/bin/env node
// agentSlugRename.selfcheck.mjs — residual-slug guard for the agent-bot → agents rename.
//
// WHY
//   The pack slug moved `agent-bot` → `agents`: the dir is resources/plugins/agents
//   and the manifest id is `agents`. A surviving reference to the OLD slug in
//   SHIPPED content is a functional bug, not cosmetic:
//     - the host resolves <dataRoot>/agent/plugins/<slug>, so a live `agent-bot`
//       dir/id points at a directory that no longer exists;
//     - tool names are `plugin.<slug>.<tool>`, so a leftover `plugin_agent-bot_*`
//       names a pack that is never registered.
//   This gate fails the moment such a reference survives, instead of discovering it
//   at app boot.
//
// SCOPE
//   apps/desktop/resources/plugins/**  and  apps/desktop/resources/skills/**
//   (file CONTENTS only). Host source (src/**) is out of scope here.
//
// WHAT IS FUNCTIONAL (fail)
//   A hit is FUNCTIONAL unless it is PROSE (a code comment line, or a line in a .md
//   file) or explicitly allow-listed below. These hard tokens fail even inside prose:
//     - the path fragment `plugins/agent-bot` (also `agent/plugins/agent-bot`)
//     - a quoted slug literal `'agent-bot'` / `"agent-bot"` (ids, SLUG consts)
//     - the tool-name prefix `plugin_agent-bot_`
//     - the wire constant `fatiao-agent-bot`
//
// ALLOW-LIST (legitimate historical prose — extend, never weaken the hard tokens)
//   Shipping docs/comments that NAME the pack in prose while describing it. Each
//   entry is file-regex + line-regex + reason. Delete an entry to make that spot
//   fail again (e.g. once a doc is rewritten to `agents`).
//
// RUNTIME: plain node, no deps. Run from the repo root:
//   node apps/desktop/scripts/agentSlugRename.selfcheck.mjs

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = ['resources/plugins', 'resources/skills'];
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'out', 'dist']);
const OLD = 'agent-bot';

// Hard functional tokens: fail even inside prose.
const HARD = [
  { re: /plugins\/agent-bot/, why: 'plugins/agent-bot path fragment' },
  { re: /agent\/plugins\/agent-bot/, why: 'agent/plugins/agent-bot path fragment' },
  { re: /plugin_agent-bot_/, why: 'plugin_agent-bot_ tool-name prefix' },
  { re: /fatiao-agent-bot/, why: 'fatiao-agent-bot wire constant' },
  { re: /['"]agent-bot['"]/, why: "quoted 'agent-bot' slug literal" },
];

// Legitimate historical prose.
const ALLOW = [
  {
    file: /skills\/plugin-authoring\/references\/backend-ports\.md$/,
    line: /agent-bot/,
    reason: 'plugin-authoring reference names the reference pack in prose',
  },
  {
    file: /plugins\/agent-phone\/ui\/client\.js$/,
    line: /^\s*\/\//,
    reason: 'agent-phone comment lists sibling packs in prose',
  },
];

function walk(dir, out) {
  let ents;
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
}

const isProse = (rel, line) => /\.md$/i.test(rel) || /^\s*(\/\/|#|\*|\/\*)/.test(line);

function allowReason(rel, line) {
  for (const a of ALLOW) if (a.file.test(rel) && a.line.test(line)) return a.reason;
  return null;
}

function classify(rel, line) {
  for (const h of HARD) if (h.re.test(line)) return { functional: true, why: h.why };
  if (isProse(rel, line)) return { functional: false, why: 'prose' };
  return { functional: true, why: 'code reference' };
}

const files = [];
for (const t of TARGETS) walk(join(ROOT, t), files);

let hits = 0;
let allowed = 0;
const failures = [];
for (const f of files.sort()) {
  let text;
  try {
    text = readFileSync(f, 'utf-8');
  } catch {
    continue;
  }
  if (!text.includes(OLD)) continue;
  const rel = relative(ROOT, f).replaceAll('\\', '/');
  text.split('\n').forEach((line, i) => {
    if (!line.includes(OLD)) return;
    hits += 1;
    const c = classify(rel, line);
    const allow = allowReason(rel, line);
    if (c.functional && allow === null) {
      failures.push({ rel, line: i + 1, text: line.trim(), why: c.why });
    } else {
      allowed += 1;
      console.log(`  allow  ${rel}:${i + 1}  (${allow ?? c.why})`);
    }
  });
}

// The old pack directory name is itself a functional reference.
const oldDirExists = existsSync(join(ROOT, 'resources/plugins', OLD));

console.log(
  `agentSlugRename: ${hits} '${OLD}' hit(s) in resources/{plugins,skills} — ${allowed} allowed prose, ${failures.length} functional`,
);
for (const f of failures) console.log(`  FAIL ${f.rel}:${f.line}  [${f.why}]  ${f.text}`);
if (oldDirExists) console.log(`  FAIL resources/plugins/${OLD}/  [stale pack directory]`);

if (failures.length === 0 && !oldDirExists) {
  console.log(`agentSlugRename: PASS — no functional '${OLD}' reference in shipped content.`);
  process.exit(0);
}
console.log(`agentSlugRename: FAIL — ${failures.length} functional hit(s)${oldDirExists ? ' + stale dir' : ''}.`);
process.exit(1);
