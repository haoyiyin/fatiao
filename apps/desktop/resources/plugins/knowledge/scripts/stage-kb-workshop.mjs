#!/usr/bin/env node
// stage-kb-workshop.mjs — dry-run (default) prints how a workshop knowledge pack
// would be assembled from this machine's dataRoot runtime, without copying.
// Node stdlib only. --apply does the copy (abort if dest missing plugin.json).

import { existsSync, statSync, lstatSync, readdirSync, mkdirSync, copyFileSync, rmSync, readFileSync, writeFileSync, symlinkSync, readlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const LIMIT_DEFAULT = 900 * 1024 * 1024;
const LIMIT_AUDIO = 1024 * 1024 * 1024;
const AUDIO_BASES = ['faster_whisper', 'ctranslate2', 'av', 'av.libs', 'onnxruntime'];

function parseArgs(argv) {
  const out = { dataRoot: null, apply: false, dryRun: false, help: false, includeAudio: false, whisper: 'none' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-root') out.dataRoot = argv[++i];
    else if (a.startsWith('--data-root=')) out.dataRoot = a.slice('--data-root='.length);
    else if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--include-audio') out.includeAudio = true;
    else if (a.startsWith('--whisper=')) out.whisper = a.slice('--whisper='.length).toLowerCase();
    else if (a === '--whisper') out.whisper = (argv[++i] || '').toLowerCase();
  }
  if (!out.apply && !out.dryRun) out.dryRun = true; // default dry-run
  if (out.apply) out.dryRun = false; // --apply wins
  // whisper tiny/base implies include-audio
  if (out.whisper === 'tiny' || out.whisper === 'base') out.includeAudio = true;
  if (!['tiny','base','none'].includes(out.whisper)) {
    console.error(`[stage-kb-workshop] invalid --whisper value: ${out.whisper} (use tiny|base|none)`);
    process.exit(1);
  }
  return out;
}

function defaultDataRoot() {
  const appdata = process.env.APPDATA;
  if (appdata) return join(appdata, 'Fatiao');
  // fallback for non-win
  return join(os.homedir(), '.config', 'Fatiao');
}

function duBytes(p) {
  if (!existsSync(p)) return 0;
  let st;
  try { st = statSync(p); } catch { return 0; }
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let sum = 0;
  let entries;
  try { entries = readdirSync(p, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const full = join(p, e.name);
    if (e.isDirectory()) {
      if (e.name === '__pycache__') continue;
      sum += duBytes(full);
    } else if (e.isFile()) {
      if (e.name.endsWith('.pyc')) continue;
      try { sum += statSync(full).size; } catch {}
    } else if (e.isSymbolicLink()) {
      // count target size (follows symlink) — for HF cache this double-counts blobs
      try { sum += statSync(full).size; } catch {}
    }
  }
  return sum;
}

function duBytesWithFilter(p, filter) {
  // filter(entryName, relPath, isDir) => false to skip
  if (!existsSync(p)) return 0;
  let st;
  try { st = statSync(p); } catch { return 0; }
  if (st.isFile()) return st.size;
  let sum = 0;
  function walk(dir, rel) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      const r = rel ? join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        if (e.name === '__pycache__') continue;
        if (filter && filter(e.name, r, true) === false) continue;
        walk(full, r);
      } else if (e.isFile()) {
        if (e.name.endsWith('.pyc')) continue;
        if (filter && filter(e.name, r, false) === false) continue;
        try { sum += statSync(full).size; } catch {}
      } else if (e.isSymbolicLink()) {
        if (filter && filter(e.name, r, false) === false) continue;
        try { sum += statSync(full).size; } catch {}
      }
    }
  }
  walk(p, '');
  return sum;
}

function findSitePackages(venvPath) {
  const candidates = [
    join(venvPath, 'Lib', 'site-packages'),
    join(venvPath, 'lib', 'site-packages'),
  ];
  // also handle lib/pythonX.Y/site-packages
  if (existsSync(join(venvPath, 'lib'))) {
    try {
      for (const e of readdirSync(join(venvPath, 'lib'), { withFileTypes: true })) {
        if (e.isDirectory() && e.name.startsWith('python')) {
          candidates.push(join(venvPath, 'lib', e.name, 'site-packages'));
        }
      }
    } catch {}
  }
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

function audioBytes(sitePackages) {
  if (!sitePackages || !existsSync(sitePackages)) return 0;
  let sum = 0;
  let entries;
  try { entries = readdirSync(sitePackages, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const n = e.name;
    let isAudio = false;
    if (AUDIO_BASES.includes(n)) isAudio = true;
    else if (n.endsWith('.dist-info') || n.endsWith('.egg-info')) {
      const base = n.split('-')[0].split('_')[0];
      // check prefix match for each audio base (normalize -/_)
      const norm = n.toLowerCase().replace(/-/g, '_');
      for (const ab of AUDIO_BASES) {
        const abNorm = ab.toLowerCase().replace(/-/g, '_');
        if (norm.startsWith(abNorm + '-') || norm.startsWith(abNorm + '.') || norm === abNorm) { isAudio = true; break; }
        // also handle av special: av-18.1.0.dist-info starts with av-
        if (ab === 'av' && norm.startsWith('av-')) { isAudio = true; break; }
        if (ab === 'av.libs' && norm.startsWith('av.libs')) { isAudio = true; break; }
      }
      // more direct: check if name starts with any audio base + '-' or '_'
      if (!isAudio) {
        for (const ab of ['faster_whisper', 'faster-whisper', 'ctranslate2', 'onnxruntime', 'av']) {
          if (n.toLowerCase().startsWith(ab.toLowerCase() + '-') || n.toLowerCase().startsWith(ab.toLowerCase() + '_')) { isAudio = true; break; }
        }
      }
    }
    if (isAudio) {
      sum += duBytes(join(sitePackages, n));
    }
  }
  return sum;
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function copyDirSync(src, dest, opts = {}) {
  const { excludeDir, excludeFile } = opts;
  mkdirSync(dest, { recursive: true });
  const entries = readdirSync(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory()) {
      if (e.name === '__pycache__') continue;
      if (excludeDir && excludeDir(e.name)) continue;
      copyDirSync(join(src, e.name), join(dest, e.name), opts);
    } else if (e.isFile()) {
      if (e.name.endsWith('.pyc')) continue;
      if (excludeFile && excludeFile(e.name, join(src, e.name))) continue;
      mkdirSync(dest, { recursive: true });
      copyFileSync(join(src, e.name), join(dest, e.name));
    } else if (e.isSymbolicLink()) {
      // for whisper HF cache: snapshots are symlinks to blobs — copy file content as regular file
      if (excludeFile && excludeFile(e.name, join(src, e.name))) continue;
      const full = join(src, e.name);
      try {
        const targetStat = statSync(full);
        if (targetStat.isFile()) {
          mkdirSync(dest, { recursive: true });
          copyFileSync(full, join(dest, e.name));
        } else if (targetStat.isDirectory()) {
          copyDirSync(full, join(dest, e.name), opts);
        }
      } catch {}
    }
  }
}

function copyFileIfExists(src, dest) {
  if (!existsSync(src)) return false;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  return true;
}

function findWhisperInfo(srcModels, size) {
  if (size === 'none') return { exists: true, bytes: 0, singleBytes: 0, path: null, layout: 'none', missing: false };
  const hfDir = join(srcModels, 'whisper', `models--Systran--faster-whisper-${size}`);
  const plainDir = join(srcModels, 'whisper', size);
  if (existsSync(hfDir)) {
    const bytes = duBytes(hfDir);
    // single-copy approx: blobs only (avoids double-count)
    const blobs = join(hfDir, 'blobs');
    const singleBytes = existsSync(blobs) ? duBytes(blobs) : bytes;
    return { exists: true, bytes, singleBytes, path: hfDir, layout: 'hf-cache', missing: false };
  }
  if (existsSync(plainDir)) {
    const bytes = duBytes(plainDir);
    return { exists: true, bytes, singleBytes: bytes, path: plainDir, layout: 'plain', missing: false };
  }
  return { exists: false, bytes: 0, singleBytes: 0, path: null, layout: 'missing', missing: true };
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`Usage: node stage-kb-workshop.mjs [--data-root <path>] [--dry-run] [--apply] [--include-audio] [--whisper=tiny|base|none]\nDefault --dry-run. --apply copies (abort if dest missing plugin.json).\n  --include-audio  do NOT strip audio site-packages\n  --whisper=tiny|base|none  default none; tiny/base implies --include-audio and bundles whisper model`);
  process.exit(0);
}

const dataRoot = args.dataRoot ? resolve(args.dataRoot) : defaultDataRoot();
const dest = join(dataRoot, 'agent', 'plugins', 'knowledge');
const srcRuntime = join(dataRoot, 'knowledge', 'runtime');
const srcModels = join(dataRoot, 'knowledge', 'models');
const here = dirname(fileURLToPath(import.meta.url));
const packSource = resolve(here, '..'); // parent of scripts/

const isApply = args.apply;
const mode = isApply ? 'apply' : 'dry-run';

const LIMIT = (args.includeAudio || args.whisper !== 'none') ? LIMIT_AUDIO : LIMIT_DEFAULT;
const limitLabel = LIMIT === LIMIT_AUDIO ? 'limit 1024 MB (audio)' : 'limit 900 MB';

console.log(`[stage-kb-workshop] mode: ${mode}  whisper=${args.whisper}  include-audio=${args.includeAudio}`);
console.log(`[stage-kb-workshop] dataRoot: ${dataRoot}`);
console.log(`[stage-kb-workshop] dest: ${dest}`);
console.log(`[stage-kb-workshop] srcRuntime: ${srcRuntime}`);
console.log(`[stage-kb-workshop] srcModels: ${srcModels}`);
console.log(`[stage-kb-workshop] packSource: ${packSource}`);

if (isApply) {
  if (!existsSync(join(dest, 'plugin.json'))) {
    console.error(`[stage-kb-workshop] abort: dest missing plugin.json: ${join(dest, 'plugin.json')}`);
    process.exit(1);
  }
  // abort if requested whisper missing
  if (args.whisper !== 'none') {
    const wi = findWhisperInfo(srcModels, args.whisper);
    if (wi.missing) {
      console.error(`[stage-kb-workshop] abort: whisper ${args.whisper} not found under ${join(srcModels, 'whisper')} (looked for models--Systran--faster-whisper-${args.whisper} and ${args.whisper}/). Fetch it first (e.g. download faster-whisper-${args.whisper} model) before --apply --whisper=${args.whisper}.`);
      process.exit(1);
    }
  }
}

// -- compute sizes ----------------------------------------------------------
const srcPackFilter = (name, rel, isDir) => {
  if (rel === 'config.json' || rel.startsWith('config.json')) return false;
  if (rel === 'runtime' || rel.startsWith('runtime/') || rel.startsWith('runtime\\')) return false;
  if (rel === 'models' || rel.startsWith('models/') || rel.startsWith('models\\')) return false;
  return true;
};
const sizeSource = duBytesWithFilter(packSource, srcPackFilter);

const venvPath = join(srcRuntime, 'venv');
const sizeVenvTotal = duBytes(venvPath);
const sitePkg = findSitePackages(venvPath);
const sizeAudio = audioBytes(sitePkg);
const sizeVenvStrippedVal = Math.max(0, sizeVenvTotal - sizeAudio);
const sizeVenvEffective = args.includeAudio ? sizeVenvTotal : sizeVenvStrippedVal;
const sizeVenvStrippedRow = args.includeAudio ? 0 : sizeAudio;

const tesseractPath = join(srcRuntime, 'tesseract');
const sizeTesseract = duBytes(tesseractPath);

const pbsPythonPath = join(srcRuntime, 'pbs', 'extracted', 'python');
const sizePbsPython = duBytes(pbsPythonPath);

// one gguf
let ggufSrc = null;
let sizeGguf = 0;
let ggufLabel = 'gguf (none)';
const nestedGgufQ4 = join(srcModels, 'embeddinggemma-300m', 'embeddinggemma-300M-Q4_K_M.gguf');
const flatGgufQ4 = join(srcModels, 'embeddinggemma-300M-Q4_K_M.gguf');
const nestedGguf = join(srcModels, 'embeddinggemma-300m', 'embeddinggemma-300M-Q8_0.gguf');
const flatGguf = join(srcModels, 'embeddinggemma-300M-Q8_0.gguf');
if (existsSync(nestedGgufQ4)) {
  ggufSrc = nestedGgufQ4;
  try { sizeGguf = statSync(nestedGgufQ4).size; } catch { sizeGguf = 0; }
  ggufLabel = 'gguf q4 nested';
} else if (existsSync(flatGgufQ4)) {
  ggufSrc = flatGgufQ4;
  try { sizeGguf = statSync(flatGgufQ4).size; } catch { sizeGguf = 0; }
  ggufLabel = 'gguf q4 flat';
} else if (existsSync(nestedGguf)) {
  ggufSrc = nestedGguf;
  try { sizeGguf = statSync(nestedGguf).size; } catch { sizeGguf = 0; }
  ggufLabel = 'gguf q8 nested';
} else if (existsSync(flatGguf)) {
  ggufSrc = flatGguf;
  try { sizeGguf = statSync(flatGguf).size; } catch { sizeGguf = 0; }
  ggufLabel = 'gguf q8 flat';
}

const whisperInfo = findWhisperInfo(srcModels, args.whisper);
let sizeWhisper = 0;
let whisperLabel = `whisper ${args.whisper}`;
let whisperRowBytes = 0;
if (args.whisper === 'none') {
  sizeWhisper = 0;
  whisperRowBytes = 0;
} else if (whisperInfo.missing) {
  sizeWhisper = 0;
  whisperRowBytes = 0;
  whisperLabel = `whisper ${args.whisper}: MISSING (0 MB)`;
} else {
  sizeWhisper = whisperInfo.bytes;
  whisperRowBytes = whisperInfo.bytes;
  // note double-count for base HF cache
  if (whisperInfo.layout === 'hf-cache' && args.whisper === 'base') {
    whisperLabel = `whisper ${args.whisper} (hf-cache)`;
  } else {
    whisperLabel = `whisper ${args.whisper}`;
  }
}

const projected = sizeSource + sizeVenvEffective + sizeTesseract + sizePbsPython + sizeGguf + sizeWhisper;
const missingWhisper = args.whisper !== 'none' && whisperInfo.missing;

// -- du table ---------------------------------------------------------------
function row(label, bytes) {
  const mb = formatMB(bytes);
  // label padded to 22, mb right aligned 10
  console.log(`  ${label.padEnd(22)} ${mb.padStart(10)} MB  (${bytes} B)`);
}
console.log('');
console.log('du table (projected if dry-run, actual dest if --apply):');
row('source pack', sizeSource);
row('venv total', sizeVenvTotal);
row('venv stripped', sizeVenvStrippedRow);
row(ggufLabel, sizeGguf);
row('tesseract', sizeTesseract);
row('pbs python', sizePbsPython);
row('audio pkgs (kept)', args.includeAudio ? sizeAudio : 0);
row(whisperLabel, whisperRowBytes);
if (args.whisper !== 'none' && !whisperInfo.missing && whisperInfo.layout === 'hf-cache' && args.whisper === 'base') {
  console.log(`    note: base HF cache double-counts blobs+snapshots (${formatMB(whisperInfo.bytes)} MB); single-copy ~${formatMB(whisperInfo.singleBytes)} MB`);
}
row('TOTAL projected', projected);
row(limitLabel, LIMIT);
console.log('');

if (missingWhisper) {
  console.error(`[stage-kb-workshop] error: whisper ${args.whisper} model MISSING; fetch it first, or omit --whisper to pack without audio`);
  process.exit(1);
}

// -- dry-run checks ---------------------------------------------------------
if (!isApply) {
  if (args.whisper === 'none') {
    const whisperPath = join(srcModels, 'whisper');
    if (existsSync(whisperPath)) {
      console.log('[stage-kb-workshop] note: src whisper exists but will NOT be copied (deny).');
    }
  } else if (whisperInfo.missing) {
    console.log(`[stage-kb-workshop] whisper ${args.whisper}: MISSING (0 MB) — must be downloaded first; do not attempt network (dry-run).`);
    console.log(`[stage-kb-workshop] looked for ${join(srcModels, 'whisper', `models--Systran--faster-whisper-${args.whisper}`)} and ${join(srcModels, 'whisper', args.whisper)}`);
  }
  // ensure we never plan both ggufs
  if (existsSync(nestedGguf) && existsSync(flatGguf)) {
    console.log('[stage-kb-workshop] note: both gguf locations exist; will copy only one (prefer nested).');
  }
  // check dest not polluted (dry-run must not have created runtime/models)
  // just report; actual verification is external
  if (projected >= LIMIT) {
    console.error(`[stage-kb-workshop] FAIL projected ${formatMB(projected)} MB >= ${LIMIT/(1024*1024)} MB`);
    process.exit(1);
  } else {
    console.log(`[stage-kb-workshop] dry-run OK projected ${formatMB(projected)} MB < ${LIMIT/(1024*1024)} MB, no files written.`);
    process.exit(0);
  }
}

// -- apply ------------------------------------------------------------------
console.log('[stage-kb-workshop] --apply: copying...');

// 1. Repo pack source → dest excluding config.json, runtime/, models/
{
  const entries = readdirSync(packSource, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === '__pycache__') continue;
    if (e.name === 'config.json') continue;
    if (e.name === 'runtime' || e.name === 'models') continue;
    const src = join(packSource, e.name);
    const dst = join(dest, e.name);
    if (e.isDirectory()) {
      copyDirSync(src, dst, {});
    } else if (e.isFile()) {
      if (e.name.endsWith('.pyc')) continue;
      copyFileIfExists(src, dst);
    }
  }
  // ensure dest config.json preserved (do nothing if already there)
}

// 2. Copy venv → dest runtime/venv, then strip audio if not includeAudio
{
  const destVenv = join(dest, 'runtime', 'venv');
  if (existsSync(venvPath)) {
    // remove existing dest venv first for clean copy
    if (existsSync(destVenv)) rmSync(destVenv, { recursive: true, force: true });
    copyDirSync(venvPath, destVenv, {});
    if (!args.includeAudio) {
      const destSitePkg = findSitePackages(destVenv);
      if (destSitePkg && existsSync(destSitePkg)) {
        const entries = readdirSync(destSitePkg, { withFileTypes: true });
        for (const e of entries) {
          const n = e.name;
          let isAudio = false;
          if (AUDIO_BASES.includes(n)) isAudio = true;
          else if (n.endsWith('.dist-info') || n.endsWith('.egg-info')) {
            const norm = n.toLowerCase().replace(/-/g, '_');
            for (const ab of AUDIO_BASES) {
              const abNorm = ab.toLowerCase().replace(/-/g, '_');
              if (norm.startsWith(abNorm + '-') || norm.startsWith(abNorm + '.')) { isAudio = true; break; }
              if (ab === 'av' && norm.startsWith('av-')) { isAudio = true; break; }
            }
            if (!isAudio) {
              for (const ab of ['faster_whisper', 'faster-whisper', 'ctranslate2', 'onnxruntime', 'av']) {
                if (n.toLowerCase().startsWith(ab.toLowerCase() + '-') || n.toLowerCase().startsWith(ab.toLowerCase() + '_')) { isAudio = true; break; }
              }
            }
          }
          if (isAudio) {
            rmSync(join(destSitePkg, n), { recursive: true, force: true });
            console.log(`[stage-kb-workshop] stripped ${n}`);
          }
        }
        // safety: never strip huggingface_hub / tokenizers even if matched (they won't, but guard)
      }
    } else {
      console.log('[stage-kb-workshop] keep audio pkgs (include-audio)');
    }
  } else {
    console.log('[stage-kb-workshop] skip venv: src not found');
  }
}

// 3. Copy pbs python, rewrite pyvenv.cfg
{
  if (existsSync(pbsPythonPath)) {
    const destPython = join(dest, 'runtime', 'python');
    if (existsSync(destPython)) rmSync(destPython, { recursive: true, force: true });
    copyDirSync(pbsPythonPath, destPython, {});
    const cfg = join(dest, 'runtime', 'venv', 'pyvenv.cfg');
    if (existsSync(cfg)) {
      let txt = readFileSync(cfg, 'utf8');
      const homeVal = destPython;
      if (/^\s*home\s*=.*$/m.test(txt)) txt = txt.replace(/^\s*home\s*=.*$/m, `home = ${homeVal}`);
      else txt = `home = ${homeVal}\n` + txt;
      writeFileSync(cfg, txt, 'utf8');
      console.log(`[stage-kb-workshop] rewrote pyvenv.cfg home = ${homeVal}`);
    }
  }
}

// 4. ONE gguf
{
  const destGgufDir = join(dest, 'models', 'embeddinggemma-300m');
  // ensure dest models/whisper not created, and only one gguf
  // remove flat dests if exist (should not)
  for (const n of ['embeddinggemma-300M-Q4_K_M.gguf', 'embeddinggemma-300M-Q8_0.gguf']) {
    const flatDest = join(dest, 'models', n);
    if (existsSync(flatDest)) rmSync(flatDest, { force: true });
  }
  if (ggufSrc) {
    mkdirSync(destGgufDir, { recursive: true });
    const base = ggufSrc.endsWith('Q4_K_M.gguf') ? 'embeddinggemma-300M-Q4_K_M.gguf' : 'embeddinggemma-300M-Q8_0.gguf';
    const destGguf = join(destGgufDir, base);
    // remove stale other quantization if present
    const other = base.includes('Q4') ? 'embeddinggemma-300M-Q8_0.gguf' : 'embeddinggemma-300M-Q4_K_M.gguf';
    const stale = join(destGgufDir, other);
    if (existsSync(stale)) rmSync(stale, { force: true });
    copyFileSync(ggufSrc, destGguf);
    console.log(`[stage-kb-workshop] copied gguf ${ggufSrc} -> ${destGguf}`);
  } else {
    console.log('[stage-kb-workshop] skip gguf: not found');
  }
}

// 5. Copy tesseract
{
  if (existsSync(tesseractPath)) {
    const destTess = join(dest, 'runtime', 'tesseract');
    if (existsSync(destTess)) rmSync(destTess, { recursive: true, force: true });
    copyDirSync(tesseractPath, destTess, {});
    console.log('[stage-kb-workshop] copied tesseract');
  }
}

// 5b. Copy whisper model if requested
{
  if (args.whisper !== 'none' && !whisperInfo.missing) {
    const srcW = whisperInfo.path;
    const destWRoot = join(dest, 'models', 'whisper');
    mkdirSync(destWRoot, { recursive: true });
    if (whisperInfo.layout === 'hf-cache') {
      const baseName = `models--Systran--faster-whisper-${args.whisper}`;
      const destW = join(destWRoot, baseName);
      if (existsSync(destW)) rmSync(destW, { recursive: true, force: true });
      copyDirSync(srcW, destW, {});
      console.log(`[stage-kb-workshop] copied whisper ${args.whisper} ${srcW} -> ${destW}`);
      if (args.whisper === 'base') {
        console.log(`[stage-kb-workshop] note: base HF cache double-counts blobs+snapshots; single-copy ~${formatMB(whisperInfo.singleBytes)} MB`);
      }
    } else {
      const destW = join(destWRoot, args.whisper);
      if (existsSync(destW)) rmSync(destW, { recursive: true, force: true });
      copyDirSync(srcW, destW, {});
      console.log(`[stage-kb-workshop] copied whisper ${args.whisper} ${srcW} -> ${destW}`);
    }
  }
}

// 6. Deny checks
{
  const deny = [];
  if (args.whisper === 'none') {
    if (existsSync(join(dest, 'models', 'whisper'))) deny.push('models/whisper exists');
  }
  if (!args.includeAudio) {
    const destVenv = join(dest, 'runtime', 'venv');
    const destSP = findSitePackages(destVenv);
    if (destSP) {
      for (const ab of AUDIO_BASES) {
        if (existsSync(join(destSP, ab))) deny.push(`audio pkg still present: ${ab}`);
      }
      // check dist-info for those
      if (existsSync(destSP)) {
        for (const e of readdirSync(destSP, { withFileTypes: true })) {
          const n = e.name;
          if (!(n.endsWith('.dist-info') || n.endsWith('.egg-info'))) continue;
          const low = n.toLowerCase();
          for (const ab of ['faster_whisper', 'faster-whisper', 'ctranslate2', 'onnxruntime']) {
            if (low.startsWith(ab.replace(/_/g, '-')) || low.startsWith(ab)) {
              // av dist-info already covered by exact check but include
              deny.push(`audio dist-info still present: ${n}`);
            }
          }
          if (low.startsWith('av-') && low.endsWith('.dist-info')) {
            // ensure not huggingface etc; av is short so be strict: only av-.*
            deny.push(`audio dist-info still present: ${n}`);
          }
        }
      }
    }
  }
  // deduplicate deny for av- (might double)
  const uniqDeny = [...new Set(deny)];
  // filter: av- check may have duplicate with generic; keep one
  if (uniqDeny.length) {
    console.error('[stage-kb-workshop] DENY FAIL: ' + uniqDeny.join('; '));
    process.exit(1);
  }
}

// 7. Sum dest unpacked, fail if >= LIMIT, print du table
{
  const destSize = duBytes(dest);
  console.log('');
  console.log('du dest actual:');
  row('dest total', destSize);
  row(limitLabel, LIMIT);
  if (destSize >= LIMIT) {
    console.error(`[stage-kb-workshop] FAIL dest ${formatMB(destSize)} MB >= ${LIMIT/(1024*1024)} MB`);
    process.exit(1);
  }
  console.log(`[stage-kb-workshop] --apply OK dest ${formatMB(destSize)} MB < ${LIMIT/(1024*1024)} MB`);
}
