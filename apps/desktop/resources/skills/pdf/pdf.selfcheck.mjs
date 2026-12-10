#!/usr/bin/env node
/**
 * pdf.selfcheck.mjs — the bundled `pdf` skill must be lean, original, and runnable.
 *
 * run: node apps/desktop/resources/skills/pdf/pdf.selfcheck.mjs
 *
 * Why: this skill was replaced with a clean-room rewrite (AGPL-3.0-only). The gate
 * pins the frontmatter contract, refuses any leftover third-party licence text, and
 * proves both CLIs actually import/arg-parse. When `pypdf` is installed it also runs
 * a real round trip (build -> info -> merge -> extract -> rotate -> forms).
 *
 * `pypdf` is OPTIONAL here on purpose: the skill documents "pip install if the
 * import fails", and a host without network access must still be able to ship the
 * text. That is a legitimate SKIP, and it is printed as such — never a silent pass.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPTS = join(HERE, 'scripts')

let passed = 0
let skipped = 0
const failures = []

function ok(cond, label) {
  if (cond) {
    passed += 1
    console.log('PASS', label)
  } else {
    failures.push(label)
    console.log('FAIL', label)
  }
}

function skip(label) {
  skipped += 1
  console.log('SKIP', label)
}

function python() {
  for (const name of ['python3', 'python']) {
    const probe = spawnSync(name, ['-c', 'import sys'], { encoding: 'utf8' })
    if (!probe.error) return name
  }
  return null
}

const PY = python()
const cleanups = []

function run(args, opts = {}) {
  return spawnSync(PY, args, {
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
    ...opts,
  })
}

// ── 1. frontmatter ────────────────────────────────────────────────────────────
const skillMd = readFileSync(join(HERE, 'SKILL.md'), 'utf8')
const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd.replace(/^\uFEFF/, ''))
ok(!!fmMatch, 'SKILL.md has a frontmatter block')
const fm = fmMatch ? fmMatch[1] : ''
const field = (key) => {
  const m = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(fm)
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''
}
ok(field('name') === 'pdf', `frontmatter name is pdf (got ${JSON.stringify(field('name'))})`)
ok(field('author') === 'haoyiyin', `frontmatter author is haoyiyin (got ${JSON.stringify(field('author'))})`)
ok(
  field('license') === 'AGPL-3.0-only',
  `frontmatter license is AGPL-3.0-only (got ${JSON.stringify(field('license'))})`,
)
ok(field('description').length > 40, 'frontmatter description is non-trivial')

// ── 2. no third-party licence text survives ───────────────────────────────────
const textFiles = [
  join(HERE, 'SKILL.md'),
  ...readdirSync(SCRIPTS)
    .filter((name) => name.endsWith('.py'))
    .map((name) => join(SCRIPTS, name)),
]
// Built at runtime so this file itself never contains the literal tokens it bans.
const BANNED = [new RegExp('Anthro' + 'pic', 'i'), new RegExp('Pro' + 'prietary', 'i')]
for (const file of textFiles) {
  const body = readFileSync(file, 'utf8')
  for (const pattern of BANNED) {
    ok(!pattern.test(body), `${file.replace(HERE, 'pdf')} has no ${pattern.source}`)
  }
}
ok(!existsSync(join(HERE, 'LICENSE.txt')), 'the old LICENSE.txt is gone')
ok(!existsSync(join(HERE, 'forms.md')), 'the old forms.md is gone')
ok(!existsSync(join(HERE, 'reference.md')), 'the old reference.md is gone')

// ── 3. every script compiles ──────────────────────────────────────────────────
const pyFiles = readdirSync(SCRIPTS).filter((name) => name.endsWith('.py'))
ok(pyFiles.length >= 2, `found the two CLIs (${pyFiles.join(', ')})`)
if (!PY) {
  ok(false, 'python3/python is required to verify the scripts')
} else {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'fatiao-pdf-pycache-'))
  cleanups.push(cacheRoot)
  const compiled = run(
    ['-m', 'py_compile', ...pyFiles.map((name) => join(SCRIPTS, name))],
    { env: { ...process.env, PYTHONPYCACHEPREFIX: cacheRoot } },
  )
  ok(
    compiled.status === 0,
    `python3 -m py_compile passes (${(compiled.stderr || '').trim().split('\n')[0] || 'no output'})`,
  )

  // ── 4. both CLIs answer --help with exit 0 ─────────────────────────────────
  for (const name of pyFiles) {
    const help = run([join(SCRIPTS, name), '--help'])
    ok(help.status === 0, `${name} --help exits 0 (got ${help.status})`)
  }

  // ── 5. real round trip when pypdf is present ───────────────────────────────
  const probe = run(['-c', 'import pypdf'])
  if (probe.status !== 0) {
    skip('pypdf is not installed — round-trip checks not applicable')
  } else {
    const work = mkdtempSync(join(tmpdir(), 'fatiao-pdf-roundtrip-'))
    cleanups.push(work)
    const a = join(work, 'a.pdf')
    const merged = join(work, 'merged.pdf')
    const picked = join(work, 'picked.pdf')
    const rotated = join(work, 'rotated.pdf')

    const build = run([
      '-c',
      'import sys; from pypdf import PdfWriter\n' +
        'w = PdfWriter()\n' +
        'w.add_blank_page(width=200, height=300)\n' +
        'w.add_blank_page(width=200, height=300)\n' +
        'w.write(sys.argv[1])',
      a,
    ])
    ok(build.status === 0 && existsSync(a), 'a two-page fixture PDF can be built')

    const info = run([join(SCRIPTS, 'pdf_ops.py'), 'info', a, '--json'])
    let infoJson = null
    try {
      infoJson = JSON.parse(info.stdout)
    } catch {
      infoJson = null
    }
    ok(info.status === 0 && infoJson?.pages === 2, `info reports 2 pages (got ${infoJson?.pages})`)

    const merge = run([join(SCRIPTS, 'pdf_ops.py'), 'merge', a, a, '-o', merged])
    ok(merge.status === 0 && existsSync(merged), 'merge writes an output file')
    const mergedInfo = run([join(SCRIPTS, 'pdf_ops.py'), 'info', merged, '--json'])
    let mergedJson = null
    try {
      mergedJson = JSON.parse(mergedInfo.stdout)
    } catch {
      mergedJson = null
    }
    ok(mergedJson?.pages === 4, `merged file has 4 pages (got ${mergedJson?.pages})`)

    const pick = run([
      join(SCRIPTS, 'pdf_ops.py'),
      'extract-pages',
      a,
      '--pages',
      '2',
      '-o',
      picked,
    ])
    ok(pick.status === 0 && existsSync(picked), 'extract-pages writes an output file')
    const pickInfo = run([join(SCRIPTS, 'pdf_ops.py'), 'info', picked, '--json'])
    let pickJson = null
    try {
      pickJson = JSON.parse(pickInfo.stdout)
    } catch {
      pickJson = null
    }
    ok(pickJson?.pages === 1, `extracted file has 1 page (got ${pickJson?.pages})`)

    const rotate = run([
      join(SCRIPTS, 'pdf_ops.py'),
      'rotate',
      a,
      '--angle',
      '90',
      '-o',
      rotated,
    ])
    const rotatedInfo = run([join(SCRIPTS, 'pdf_ops.py'), 'info', rotated, '--json'])
    let rotatedJson = null
    try {
      rotatedJson = JSON.parse(rotatedInfo.stdout)
    } catch {
      rotatedJson = null
    }
    ok(
      rotate.status === 0 && rotatedJson?.page_sizes?.[0]?.rotation === 90,
      `rotate sets a 90-degree rotation (got ${rotatedJson?.page_sizes?.[0]?.rotation})`,
    )

    const forms = run([join(SCRIPTS, 'pdf_forms.py'), 'list-fields', a])
    ok(forms.status === 0, `list-fields runs on a field-less PDF (exit ${forms.status})`)
  }
}

for (const dir of cleanups) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

const total = passed + failures.length + skipped
console.log(
  `\npdf.selfcheck: ${passed}/${total} assertions passed` +
    (skipped ? `, ${skipped} skipped` : '') +
    (failures.length ? `, ${failures.length} failed` : ''),
)
process.exit(failures.length ? 1 : 0)
