#!/usr/bin/env node
// agentsMdCommitRefs.selfcheck.mjs — phantom-commit-SHA guard for AGENTS.md (issue #16)
//
// WHY
//   AGENTS.md is the project's authoritative engineering guide. When it cites the
//   commit that landed a change (allowed, but not required — the guide prefers
//   present-tense facts), the citation has to be traceable. After a rebase/amend a
//   short SHA keeps pointing at an object that no longer exists, so the record
//   silently rots (`git cat-file -e <sha>` = "Not a valid object name"). This gate
//   fails the moment such a "phantom SHA" is present, and prints PASS with the
//   number of citations it checked when the document is clean (including zero).
//
// WHAT COUNTS AS A COMMIT CITATION (the context criterion)
//   We do NOT flag every backticked hex string — AGENTS.md backticks three
//   unrelated families of tokens:
//     (a) commit citations        e.g. `a711b12`, `9fb88cb`, `f708e99`   -> MUST resolve
//     (b) Steam numeric IDs       appIds `1416190`/`1416500`, depotIds `1416191`,
//                                 BuildIDs `25577412`, depot-manifest ids (15-19
//                                 digits), workshop itemIds (9-10 digits),
//                                 SteamID64 (17 digits)                   -> never a commit
//     (c) content digests / colors / issue refs  e.g. sha256 strings, `#fff` -> never a commit
//   Family (b) is always a *pure-decimal* identifier, and this repo's commit
//   short-SHAs are always exactly 7 characters (the one pure-decimal commit SHA,
//   `854923f`, must therefore be kept). Family (c) never lands in the 7..40
//   all-hex slot (a sha256 digest is 64 chars -> outside the range; colors are
//   `#rrggbb`; issue refs are `#16`, not hex). So the discriminator is shape:
//
//     candidate  ==  a backtick-wrapped token matching /^[0-9a-f]{7,40}$/
//
//   and a candidate is a commit citation unless an exemption below applies.
//
// EXEMPTIONS (误伤豁免 — extend these lists, never weaken the shape test)
//   E1. EXEMPT_IDS: explicit non-commit tokens. Steam appIds are 7 digits and so
//       collide with the 7-char commit shape; each one must be named here.
//   E2. Pure-decimal tokens whose length is NOT 7 are identifiers, never commits:
//       BuildIDs (8), itemIds (9-10), depot manifests (15-19), SteamID64 (17).
//   E3. A token on a line that mentions sha256/sha-256 is a content digest.
//   E4. If the clone is SHALLOW the full history is absent, so an otherwise-fine
//       pre-boundary SHA looks phantom. The failure output says so explicitly and
//       tells you to run `git fetch --unshallow`; fix the clone, not the doc.
//
// ACTION ON FAILURE
//   For each unresolvable citation, locate the real commit (`git log --all -S …`
//   / `--grep`) and swap the SHA in; if it truly cannot be located (the object was
//   dropped by a rewrite), delete the `sha` backtick token and keep the prose.
//   Never leave an unresolvable citation in place.
//
// RUNTIME: plain `node`, no deps. Run from the repo root:
//   node apps/desktop/scripts/agentsMdCommitRefs.selfcheck.mjs

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const agentsMd = join(repoRoot, 'AGENTS.md');

// ── E1: named non-commit tokens (7-digit Steam appIds collide with commit shape)
const EXEMPT_IDS = new Set([
  '1416190', // Steam appId — full game
  '1416500', // Steam appId — demo
]);
// ── E3: content-digest marker
const DIGEST_MARKER = /sha-?256/i;
// ── token shape
const TOKEN = /`([0-9a-f]{7,40})`/g;

function isCommitCitation(token, line) {
  if (EXEMPT_IDS.has(token)) return false;                       // E1
  if (/^[0-9]+$/.test(token) && token.length !== 7) return false; // E2
  if (DIGEST_MARKER.test(line)) return false;                     // E3
  return true;
}

function resolves(token) {
  return spawnSync('git', ['cat-file', '-e', `${token}^{commit}`], {
    cwd: repoRoot, stdio: 'ignore',
  }).status === 0;
}

function main() {
  if (!existsSync(agentsMd)) {
    console.error(`agentsMdCommitRefs: AGENTS.md not found at ${agentsMd}`);
    process.exit(1);
  }
  const shallow = existsSync(join(repoRoot, '.git', 'shallow'));
  const lines = readFileSync(agentsMd, 'utf8').split('\n');

  let checked = 0;
  const failures = [];
  lines.forEach((line, i) => {
    for (const m of line.matchAll(TOKEN)) {
      const token = m[1];
      if (!isCommitCitation(token, line)) continue;
      checked += 1;
      if (resolves(token)) continue;
      const at = m.index - 40 < 0 ? 0 : m.index - 40;
      failures.push({ line: i + 1, token, excerpt: line.slice(at, m[0].length + m.index + 40) });
    }
  });

  if (failures.length === 0) {
    console.log(
      `agentsMdCommitRefs: PASS — ${checked} commit citation(s) in AGENTS.md resolve via git cat-file.`,
    );
    return;
  }

  console.error(`agentsMdCommitRefs: ${failures.length} phantom commit SHA(s) in AGENTS.md`);
  console.error(`  (checked ${checked} commit citations; ${failures.length} do not resolve)`);
  for (const f of failures) {
    console.error(`  AGENTS.md:${f.line}  \`${f.token}\``);
    console.error(`      …${f.excerpt}…`);
  }
  console.error('');
  console.error('  These look like pre-rebase/amend SHAs that are no longer objects.');
  console.error('  Fix: locate the real commit (`git log --all -S <string>` / `--grep=<text>`');
  console.error('  / `git log --all --oneline -- <path>`) and swap the SHA in; if it cannot be');
  console.error('  located at all, delete the `sha` backtick token and keep the prose.');
  if (shallow) {
    console.error('');
    console.error('  NOTE: this clone is SHALLOW (.git/shallow present) — pre-boundary history is');
    console.error('  absent, so a legitimate older SHA also reads as missing here. Run');
    console.error('  `git fetch --unshallow` and re-run before deleting anything.');
  }
  process.exit(1);
}

main();
