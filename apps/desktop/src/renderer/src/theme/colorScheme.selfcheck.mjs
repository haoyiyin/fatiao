#!/usr/bin/env node
// colorScheme selfcheck (plain-node): App.css must declare color-scheme per theme.
// run: node apps/desktop/src/renderer/src/theme/colorScheme.selfcheck.mjs
import { readFileSync } from 'node:fs';

const cssPath = new URL('../App.css', import.meta.url);
const css = readFileSync(cssPath, 'utf8');
let failed = 0;
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`);
  else { failed++; console.log(`FAIL  ${name}`); }
}

// dark block: ':root, [data-theme="dark"]' declares color-scheme: dark
const darkBlock = css.match(/:root\s*,\s*\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
check('dark block present', !!darkBlock);
check('dark block declares color-scheme: dark', !!darkBlock && /color-scheme\s*:\s*dark\s*;/.test(darkBlock[1]));

// light block: '[data-theme="light"]' declares color-scheme: light
const lightBlocks = [...css.matchAll(/\[data-theme="light"\]\s*\{([\s\S]*?)\}/g)];
check('light block present', lightBlocks.length > 0);
// first light block is theme vars block; require at least one of the early
// standalone light blocks to carry the declaration (not the descendant rule
// '[data-theme="light"] *' which has no braces-after-selector match here)
check(
  'light theme block declares color-scheme: light',
  lightBlocks.some((m) => /color-scheme\s*:\s*light\s*;/.test(m[1])),
);

// index.html: hard-coded color-scheme meta, if present, must be consistent
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const meta = html.match(/<meta\s+[^>]*name=["']color-scheme["'][^>]*>/i);
if (!meta) {
  check('index.html has no hard-coded color-scheme meta (consistent: css owns it)', true);
} else {
  const content = (meta[0].match(/content=["']([^"']*)["']/i) || [])[1] || '';
  const parts = content.split(/\s+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  check(
    'index.html color-scheme meta consistent with css (mentions dark and light)',
    parts.includes('dark') && parts.includes('light'),
  );
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`);
if (failed) process.exit(1);
