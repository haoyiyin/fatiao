#!/usr/bin/env node
// stage-approval-model.mjs — materialise the self-contained approval payload into
// apps/desktop/resources/approval-model/ so the installer can ship it
// (electron-builder extraResources → <resources>/approval-model) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS
// The local approval engine (`src/main/agent/approvalPyWorker.ts`) is designed to work with
// NO network and NO other plugin: the knowledge pack is user-uninstallable, so nothing under
// `resources/plugins/**` may be load-bearing for it. The payload therefore carries everything:
//
//   models/embeddinggemma-300m-q8/    the q8 ONNX graph + its external-data sidecar + tokenizer
//   runtime/                          one CPython (python-build-standalone) tarball per shipped target
//   wheels/<platform>/                the COMPLETE offline dependency closure of
//                                     onnxruntime + numpy + tokenizers (+ the pip bootstrap
//                                     setuptools/wheel) for that target — see CLOSURE_ROOTS
//   embed_worker.py                   the self-contained JSONL worker (git)
//   head.json                         the fitted logistic head (git; another owner edits it)
//   payload.json                      THIS script's output: bytes + sha256 per payload file
//
// The heavy assets are gitignored (they are ~330 MB of model + ~110 MB of runtime + ~150 MB of
// wheels and exist only in the working tree). A clean clone therefore has an EMPTY payload, and a
// build that skipped this step would ship a hollow directory that only fails on a user's machine —
// `verify-bundled-payloads.mjs` refuses that build, and payload.json is the list it verifies.
//
// WHEEL SET = A CLOSED DEPENDENCY GRAPH (issue #39-B)
// The host builds its venv with `pip install --no-index --find-links <wheels/<platform>>` (see
// `ensureApprovalEnv` in src/main/agent/approvalPyWorker.ts): the wheel directory IS the only index,
// so every transitive dependency must be staged beside its dependant or the install fails offline.
// Staging only the three top-level packages was the bug — pip then needed flatbuffers + protobuf +
// packaging (onnxruntime) and huggingface-hub → httpx/anyio/… + hf-xet (tokenizers), and silently
// fell back to the network. `checkClosure()` below PROVES the staged set is complete before this
// script writes the manifest, and `verify-bundled-payloads.mjs` re-proves it off the packaged
// bytes; an incomplete set fails the build instead of a user's first verdict.
//
//   node apps/desktop/scripts/stage-approval-model.mjs                 # stage (idempotent) + write payload.json
//   node apps/desktop/scripts/stage-approval-model.mjs --check         # verify only, write nothing
//   node apps/desktop/scripts/stage-approval-model.mjs --download      # allow network for what is missing
//   node apps/desktop/scripts/stage-approval-model.mjs --model-src <dir> --runtime-src <dir> --wheels-src <dir>
//   node apps/desktop/scripts/stage-approval-model.mjs --check --resources <packaged resources dir>
//
// Local sources, in order (there is NO default source: nothing here reads another plugin's tree —
// the payload is the host's own copy, so re-staging must be told where to read bytes from):
//   model   : --model-src (the dev machine usually has an export at
//             <dataRoot>/knowledge/models/embeddinggemma-300m-onnx)
//   runtime : --runtime-src (a directory holding the CPython tarballs)
//   wheels  : --wheels-src  (a directory holding the wheels)
// With --download, whatever is missing is fetched from HuggingFace
// (onnx-community/embeddinggemma-300m-ONNX), github astral-sh/python-build-standalone and PyPI.
//
// Exit 0 = payload complete (--check: nothing missing/mismatched), 1 = something is wrong.

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { closeSync, createReadStream, createWriteStream, openSync, readSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const SCRIPT_VERSION = '1.0.0'
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const APP = resolve(HERE, '..')
const DEFAULT_OUT = join(APP, 'resources', 'approval-model')

const MODEL_SUBDIR = 'models/embeddinggemma-300m-q8'
const MODEL_FILES = ['model_quantized.onnx', 'model_quantized.onnx_data', 'tokenizer.json']

// The three targets fatiao ships (mac arm64 + win x64/arm64). Same PBS release the knowledge pack
// and the deleted decisions pack used, so the two packs cannot drift onto different interpreters.
const PBS_RELEASE = '20260825'
const PY_VER = '3.12.14'
const PLATFORMS = {
  'darwin-arm64': { pbs: 'aarch64-apple-darwin', wheels: 'darwin-arm64' },
  'win32-x64': { pbs: 'x86_64-pc-windows-msvc', wheels: 'win32-x64' },
  'win32-arm64': { pbs: 'aarch64-pc-windows-msvc', wheels: 'win32-arm64' },
}
const tarballName = (pbs) => `cpython-${PY_VER}+${PBS_RELEASE}-${pbs}-install_only.tar.gz`

// The packages the HOST asks pip to install (approvalPyWorker.ts `APPROVAL_EMBED_DEPS` + the pip
// bootstrap). Everything else in a wheel set is a transitive dependency that must ride along.
const CLOSURE_ROOTS = ['numpy', 'onnxruntime', 'tokenizers', 'setuptools', 'wheel']

// Python release the target wheels were resolved for (the PEP 508 environment the completeness
// proof evaluates markers against: `python_version`, `sys_platform`, `platform_system`, …).
const CLOSURE_PY = { version: '3.12', full: '3.12.14' }

// Exact wheel filenames = the COMPLETE offline dependency closure per target (issue #39-B). These
// were resolved with `uv pip compile --python-platform <target>` (target-marker aware; pip's
// `--platform` is not — it wrongly drops e.g. colorama) and then re-verified by an offline
// `pip install --no-index --find-links <dir>` of the roots. `checkClosure()` below is what keeps
// this honest: dropping any line makes the staged set fail its own proof.
//
// `onnxruntime` ships two macOS wheels on purpose: 1.23.2 is the last release with a macOS-13 wheel,
// 1.30.0 the first with win_arm64 — pip picks by platform tag, so both stay. 1.23.2 also pulls
// sympy + coloredlogs (→ mpmath, humanfriendly), which 1.30.0 dropped; those two extra branches are
// why darwin-arm64's set is larger than the Windows ones.
const WHEELS = {
  'darwin-arm64': [
    'anyio-4.15.1-py3-none-any.whl',
    'certifi-2026.7.22-py3-none-any.whl',
    'click-8.5.0-py3-none-any.whl',
    'coloredlogs-15.0.1-py2.py3-none-any.whl',
    'filelock-4.0.9-py3-none-any.whl',
    'flatbuffers-25.12.19-py2.py3-none-any.whl',
    'fsspec-2026.9.0-py3-none-any.whl',
    'h11-0.16.0-py3-none-any.whl',
    'hf_xet-1.6.0-cp38-abi3-macosx_11_0_arm64.whl',
    'httpcore-1.0.9-py3-none-any.whl',
    'httpx-0.28.1-py3-none-any.whl',
    'huggingface_hub-1.33.0-py3-none-any.whl',
    'humanfriendly-10.0-py2.py3-none-any.whl',
    'idna-3.20-py3-none-any.whl',
    'mpmath-1.3.0-py3-none-any.whl',
    'numpy-2.5.3-cp312-cp312-macosx_11_0_arm64.whl',
    'onnxruntime-1.23.2-cp312-cp312-macosx_13_0_arm64.whl',
    'onnxruntime-1.30.0-cp312-cp312-macosx_14_0_arm64.whl',
    'packaging-26.3-py3-none-any.whl',
    'protobuf-7.36.2-cp310-abi3-macosx_10_9_universal2.whl',
    'pyyaml-6.0.3-cp312-cp312-macosx_11_0_arm64.whl',
    'setuptools-84.0.0-py3-none-any.whl',
    'sympy-1.14.0-py3-none-any.whl',
    'tokenizers-0.23.2-cp310-abi3-macosx_11_0_arm64.whl',
    'tqdm-4.70.1-py3-none-any.whl',
    'typing_extensions-4.16.0-py3-none-any.whl',
    'wheel-0.48.0-py3-none-any.whl',
  ],
  'win32-x64': [
    'anyio-4.15.1-py3-none-any.whl',
    'certifi-2026.7.22-py3-none-any.whl',
    'click-8.5.0-py3-none-any.whl',
    'colorama-0.4.6-py2.py3-none-any.whl',
    'filelock-4.0.9-py3-none-any.whl',
    'flatbuffers-25.12.19-py2.py3-none-any.whl',
    'fsspec-2026.9.0-py3-none-any.whl',
    'h11-0.16.0-py3-none-any.whl',
    'hf_xet-1.6.0-cp38-abi3-win_amd64.whl',
    'httpcore-1.0.9-py3-none-any.whl',
    'httpx-0.28.1-py3-none-any.whl',
    'huggingface_hub-1.33.0-py3-none-any.whl',
    'idna-3.20-py3-none-any.whl',
    'numpy-2.5.3-cp312-cp312-win_amd64.whl',
    'onnxruntime-1.30.0-cp312-cp312-win_amd64.whl',
    'packaging-26.3-py3-none-any.whl',
    'protobuf-7.36.2-cp310-abi3-win_amd64.whl',
    'pyyaml-6.0.3-cp312-cp312-win_amd64.whl',
    'setuptools-84.0.0-py3-none-any.whl',
    'tokenizers-0.23.2-cp310-abi3-win_amd64.whl',
    'tqdm-4.70.1-py3-none-any.whl',
    'typing_extensions-4.16.0-py3-none-any.whl',
    'wheel-0.48.0-py3-none-any.whl',
  ],
  'win32-arm64': [
    'anyio-4.15.1-py3-none-any.whl',
    'certifi-2026.7.22-py3-none-any.whl',
    'click-8.5.0-py3-none-any.whl',
    'colorama-0.4.6-py2.py3-none-any.whl',
    'filelock-4.0.9-py3-none-any.whl',
    'flatbuffers-25.12.19-py2.py3-none-any.whl',
    'fsspec-2026.9.0-py3-none-any.whl',
    'h11-0.16.0-py3-none-any.whl',
    'hf_xet-1.6.0-cp38-abi3-win_arm64.whl',
    'httpcore-1.0.9-py3-none-any.whl',
    'httpx-0.28.1-py3-none-any.whl',
    'huggingface_hub-1.33.0-py3-none-any.whl',
    'idna-3.20-py3-none-any.whl',
    'numpy-2.5.3-cp312-cp312-win_arm64.whl',
    'onnxruntime-1.30.0-cp312-cp312-win_arm64.whl',
    'packaging-26.3-py3-none-any.whl',
    'protobuf-7.36.2-py3-none-any.whl',
    'pyyaml-6.0.3-cp312-cp312-win_arm64.whl',
    'setuptools-84.0.0-py3-none-any.whl',
    'tokenizers-0.23.2-cp310-abi3-win_arm64.whl',
    'tqdm-4.70.1-py3-none-any.whl',
    'typing_extensions-4.16.0-py3-none-any.whl',
    'wheel-0.48.0-py3-none-any.whl',
  ],
}
/** The wheel packages every shipped platform must carry (the host installs exactly these). */
const WHEEL_PKGS = ['numpy', 'onnxruntime', 'tokenizers']

const HF_BASE = 'https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX/resolve/main'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(n)
function arg(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const CHECK = flag('--check')
const DOWNLOAD = flag('--download')

async function sha256(file) {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

async function fetchTo(url, dest) {
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp))
  renameSync(tmp, dest)
  return dest
}

/**
 * First existing file for a payload-relative name under the given source directories, or null.
 * Both the payload-relative path and the bare filename are tried, so a source may be another
 * payload root (`<dir>/wheels/darwin-arm64/x.whl`) or a flat directory of the same files.
 */
function findIn(dirs, rel) {
  const base = rel.split('/').pop()
  for (const d of dirs) {
    if (!d) continue
    for (const candidate of [join(d, rel), join(d, base)]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/**
 * Explicit local sources only. Deliberately NO default that points into another plugin's tree:
 * the host owns this payload, and a stager that silently topped it up from `resources/plugins/**`
 * would hide exactly the dependency this change removes. `--download` is the other way to get bytes.
 */
const modelSources = () => [arg('--model-src')]
const runtimeSources = () => [arg('--runtime-src')]
const wheelSources = () => [arg('--wheels-src')]

// ── wheel-closure proof (issue #39-B) ─────────────────────────────────────────────────────────
//
// Read each wheel's OWN `Requires-Dist` metadata (node builtins only — a build gate must not need a
// Python toolchain) and assert every applicable dependency is satisfied by another staged wheel.
// `pip install --no-index --find-links <dir>` treats that directory as its whole index, so a wheel
// whose dependency is absent cannot install offline. `verify-bundled-payloads.mjs` re-runs this
// same proof off the packaged bytes (the code is duplicated there on purpose: a gate must not
// import the stager it guards).

/** PEP 503-ish normalisation so `huggingface_hub`, `huggingface-hub` and `HuggingFace.Hub` match. */
const canonicalName = (s) => String(s).trim().toLowerCase().replace(/[-_.]+/g, '-')
const wheelDistName = (file) => canonicalName(String(file).replace(/\\/g, '/').split('/').pop().split('-')[0])

/**
 * Read `<name>.dist-info/METADATA` out of a wheel with only node builtins: find the zip
 * end-of-central-directory, walk the central directory to the METADATA entry, then inflate its
 * local record. No dependency on a zip package (which would be a packaging-time install risk).
 */
function readWheelMetadata(path) {
  const size = statSync(path).size
  const fd = openSync(path, 'r')
  try {
    const tailLen = Math.min(size, 66_000)
    const tail = Buffer.alloc(tailLen)
    readSync(fd, tail, 0, tailLen, size - tailLen)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    if (eocd < 0) throw new Error('not a zip (no end-of-central-directory)')
    const count = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOff = tail.readUInt32LE(eocd + 16)
    const cd = Buffer.alloc(cdSize)
    readSync(fd, cd, 0, cdSize, cdOff)
    let p = 0
    for (let n = 0; n < count; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central-directory header')
      const method = cd.readUInt16LE(p + 10)
      const compSize = cd.readUInt32LE(p + 20)
      const nameLen = cd.readUInt16LE(p + 28)
      const extraLen = cd.readUInt16LE(p + 30)
      const commentLen = cd.readUInt16LE(p + 32)
      const localOff = cd.readUInt32LE(p + 42)
      const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8')
      p += 46 + nameLen + extraLen + commentLen
      if (!/\.dist-info\/METADATA$/.test(name)) continue
      const lh = Buffer.alloc(30)
      readSync(fd, lh, 0, 30, localOff)
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('bad local header')
      const dataOff = localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28)
      const raw = Buffer.alloc(compSize)
      readSync(fd, raw, 0, compSize, dataOff)
      const text = (method === 0 ? raw : inflateRawSync(raw)).toString('utf8')
      const out = { name: '', version: '', requires: [] }
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('Name:')) out.name = line.slice(5).trim()
        else if (line.startsWith('Version:')) out.version = line.slice(8).trim()
        else if (line.startsWith('Requires-Dist:')) out.requires.push(line.slice(14).trim())
      }
      return out
    }
    throw new Error('no .dist-info/METADATA in wheel')
  } finally {
    closeSync(fd)
  }
}

// ── a tiny PEP 508 marker evaluator (and/or/parens/==,!=,<,<=,>,>=) ────────────────────────────
// Enough for every marker the staged wheels carry (`python_version < "3.11"`,
// `platform_system == "Windows"`, `platform_machine == "amd64" or …`). An unknown variable is an
// ERROR, never a silent "false" — a marker we cannot evaluate must fail the gate, not skip a dep.

function markerTokens(src) {
  const out = []
  const re = /\s*(?:(?<str>"[^"]*"|'[^']*')|(?<op>==|!=|<=|>=|<|>)|(?<paren>[()])|(?<id>[A-Za-z_][A-Za-z0-9_]*))/y
  let i = 0
  while (i < src.length) {
    re.lastIndex = i
    const m = re.exec(src)
    if (!m || m.index !== i) throw new Error(`unparsable marker near ${JSON.stringify(src.slice(i))}`)
    const g = m.groups
    out.push(g.str ? { t: 'str', v: g.str.slice(1, -1) } : g.op ? { t: 'op', v: g.op } : g.paren ? { t: g.paren } : { t: 'id', v: g.id })
    i = re.lastIndex
  }
  return out
}

function versionCompare(a, b) {
  const numeric = (s) => /^\d+(\.\d+)*$/.test(s)
  if (numeric(a) && numeric(b)) {
    const x = a.split('.').map(Number)
    const y = b.split('.').map(Number)
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const l = x[i] ?? 0
      const r = y[i] ?? 0
      if (l !== r) return l < r ? -1 : 1
    }
    return 0
  }
  return a === b ? 0 : a < b ? -1 : 1
}

const cmpOp = (op, c) => (op === '==' ? c === 0 : op === '!=' ? c !== 0 : op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : op === '>=' ? c >= 0 : false)

/** Evaluate one PEP 508 marker against `env` (a plain variable→string map). */
function markerApplies(marker, env) {
  if (!marker) return true
  const toks = markerTokens(marker)
  let pos = 0
  const peek = () => toks[pos]
  const eat = (t) => (toks[pos] && toks[pos].t === t ? toks[pos++] : null)
  function atom() {
    if (eat('(')) {
      const v = orExpr()
      if (!eat(')')) throw new Error('marker: unbalanced parentheses')
      return v
    }
    const lhs = toks[pos++]
    if (!lhs || lhs.t !== 'id') throw new Error('marker: expected a variable')
    const op = toks[pos++]
    if (!op || op.t !== 'op') throw new Error('marker: expected an operator')
    const rhs = toks[pos++]
    if (!rhs || rhs.t !== 'str') throw new Error('marker: expected a quoted value')
    if (!(lhs.v in env)) throw new Error(`marker: unknown variable ${lhs.v}`)
    return cmpOp(op.v, versionCompare(String(env[lhs.v]), rhs.v))
  }
  function andExpr() {
    let v = atom()
    for (;;) {
      const w = peek()
      if (w && w.t === 'id' && w.v === 'and') { pos++; v = atom() && v } else return v
    }
  }
  function orExpr() {
    let v = andExpr()
    for (;;) {
      const w = peek()
      if (w && w.t === 'id' && w.v === 'or') { pos++; v = andExpr() || v } else return v
    }
  }
  const result = orExpr()
  if (pos !== toks.length) throw new Error('marker: trailing tokens')
  return result
}

/** The non-extra `Requires-Dist` entries of one wheel as { name, marker }. */
function wheelRequires(path) {
  const out = []
  for (const spec of readWheelMetadata(path).requires) {
    const semi = spec.indexOf(';')
    const left = semi >= 0 ? spec.slice(0, semi) : spec
    const marker = semi >= 0 ? spec.slice(semi + 1).trim() : null
    if (marker && /(^|[^A-Za-z_])extra\s*==/.test(marker)) continue
    const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(left)
    if (m) out.push({ name: canonicalName(m[1]), marker })
  }
  return out
}

/** The PEP 508 environment for a payload wheel-set platform (`darwin-arm64` / `win32-x64` / …). */
function closureEnv(wheelPlatform) {
  const win = wheelPlatform.startsWith('win32')
  const machine = wheelPlatform.endsWith('arm64') ? (win ? 'ARM64' : 'arm64') : win ? 'AMD64' : 'x86_64'
  return {
    python_version: CLOSURE_PY.version,
    python_full_version: CLOSURE_PY.full,
    sys_platform: win ? 'win32' : 'darwin',
    platform_system: win ? 'Windows' : 'Darwin',
    os_name: win ? 'nt' : 'posix',
    platform_machine: machine,
    platform_python_implementation: 'CPython',
    implementation_name: 'cpython',
  }
}

/**
 * Prove `wheelFiles` (absolute paths in ONE platform dir) is a complete offline closure for
 * `wheelPlatform`. Returns human-readable problems; empty = every dependency is satisfiable from
 * inside the set. Throws only if a wheel is unreadable/badly-formed (a hard staging error).
 */
function closureProblems(wheelFiles, wheelPlatform) {
  const env = closureEnv(wheelPlatform)
  const present = new Set(wheelFiles.map(wheelDistName))
  const problems = []
  for (const f of wheelFiles) {
    const base = f.split('/').pop()
    for (const r of wheelRequires(f)) {
      let applies
      try {
        applies = markerApplies(r.marker, env)
      } catch (e) {
        problems.push(`${base}: cannot evaluate marker on ${r.name} (${e.message})`)
        continue
      }
      if (applies && !present.has(r.name)) {
        problems.push(`${base} requires ${r.name}${r.marker ? ` [${r.marker}]` : ''} — no ${r.name} wheel is staged`)
      }
    }
  }
  return problems
}

/**
 * Resolve one payload file: already staged, else copy from a local source, else (with --download)
 * fetch it. `urlFn` is only called when a fetch is actually needed, so a normal run makes no
 * network request at all. Returns { rel, bytes, from } or throws with the reason it failed.
 */
async function materialise(out, rel, { sources, urlFn }) {
  const dest = join(out, rel)
  if (existsSync(dest)) return { rel, bytes: statSync(dest).size, from: 'staged' }
  if (CHECK) throw new Error(`missing ${rel} (run without --check to stage it)`)
  const local = findIn(sources, rel)
  if (local) {
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(local, dest)
    return { rel, bytes: statSync(dest).size, from: relative(REPO, local) }
  }
  if (!DOWNLOAD) {
    const looked = sources.filter(Boolean)
    throw new Error(
      `missing ${rel}: ${looked.length ? `not found in ${looked.join(', ')}` : 'no local source was given'}. ` +
        'Pass --model-src/--runtime-src/--wheels-src, or re-run with --download.',
    )
  }
  const url = await urlFn()
  await fetchTo(url, dest)
  return { rel, bytes: statSync(dest).size, from: url }
}

/** PyPI serves a file by its own filename; resolve the real URL through the JSON API. */
async function resolveWheelUrl(filename) {
  const [pkg, version] = filename.split('-')
  const meta = await (await fetch(`https://pypi.org/pypi/${pkg}/${version}/json`)).json()
  const hit = (meta.urls || []).find((u) => u.filename === filename)
  if (!hit) throw new Error(`${pkg} ${version} has no published wheel named ${filename}`)
  return hit.url
}

const fmtBytes = (n) => `${(n / 1048576).toFixed(1)} MiB`

async function stage(out) {
  const produced = []
  for (const f of MODEL_FILES) {
    const rel = `${MODEL_SUBDIR}/${f}`
    produced.push(await materialise(out, rel, { sources: modelSources(), urlFn: () => `${HF_BASE}/${f}?download=true` }))
  }
  for (const spec of Object.values(PLATFORMS)) {
    const name = tarballName(spec.pbs)
    produced.push(
      await materialise(out, `runtime/${name}`, {
        sources: runtimeSources(),
        urlFn: () => `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}/${name}`,
      }),
    )
    for (const whl of WHEELS[spec.wheels]) {
      produced.push(
        await materialise(out, `wheels/${spec.wheels}/${whl}`, {
          sources: wheelSources(),
          urlFn: async () => {
            try {
              return await resolveWheelUrl(whl)
            } catch (e) {
              throw new Error(`wheels/${spec.wheels}/${whl}: ${e.message}`)
            }
          },
        }),
      )
    }
  }
  return produced
}

/** Every payload file, relative to `out`, sorted — the manifest's file set. */
function payloadFiles(out) {
  const out_ = []
  for (const sub of ['models', 'runtime', 'wheels']) {
    const dir = join(out, sub)
    if (!existsSync(dir)) continue
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.isFile()) out_.push(relative(out, p).split('\\').join('/'))
      }
    }
    walk(dir)
  }
  return out_.sort()
}

/** The required file set implied by PLATFORMS + WHEELS + MODEL_FILES (independent of the tree). */
function requiredFiles() {
  const req = MODEL_FILES.map((f) => `${MODEL_SUBDIR}/${f}`)
  for (const spec of Object.values(PLATFORMS)) {
    req.push(`runtime/${tarballName(spec.pbs)}`)
    for (const whl of WHEELS[spec.wheels]) req.push(`wheels/${spec.wheels}/${whl}`)
  }
  return req.sort()
}

async function main() {
  const out = resolve(arg('--resources') ?? arg('--out') ?? DEFAULT_OUT)
  console.log(`approval payload ${out}${CHECK ? '  (--check: nothing will be written)' : ''}`)
  const problems = []

  if (!CHECK) {
    const produced = await stage(out)
    for (const p of produced) console.log(`  ${fmtBytes(p.bytes).padStart(9)}  ${p.rel}  ← ${p.from === 'staged' ? 'already staged' : p.from}`)
  }

  // 1. required set + byte/sha256 manifest
  const req = requiredFiles()
  const files = {}
  let total = 0
  for (const rel of req) {
    const p = join(out, rel)
    if (!existsSync(p)) {
      problems.push(`missing ${rel}`)
      continue
    }
    const bytes = statSync(p).size
    files[rel] = { bytes, sha256: await sha256(p) }
    total += bytes
  }
  // 2. a staged payload must not hold files the manifest does not describe (drift/tamper)
  const onDisk = payloadFiles(out)
  for (const rel of onDisk) if (!files[rel]) problems.push(`unexpected file in the payload: ${rel}`)

  // 3. per platform: tarball + every wheel package in the closure ROOTS (the top-level packages the
  //    host asks pip for), plus a platform-tagged onnxruntime.
  for (const [platform, spec] of Object.entries(PLATFORMS)) {
    const names = onDisk.filter((f) => f.startsWith(`wheels/${spec.wheels}/`)).map((f) => f.split('/').pop())
    for (const pkg of WHEEL_PKGS) {
      if (!names.some((n) => n.startsWith(`${pkg}-`))) problems.push(`${spec.wheels}: no ${pkg} wheel`)
    }
    if (!names.some((n) => /onnxruntime-.*macosx|onnxruntime-.*win_/.test(n))) {
      problems.push(`${spec.wheels}: no platform-tagged onnxruntime wheel`)
    }
    void platform
  }

  // 3b. the wheel set must be a CLOSED OFFLINE DEPENDENCY GRAPH (issue #39-B). An incomplete set
  //     installs fine here (the dev box is online) and fails only on a user's machine — so prove it
  //     now, off the bytes about to be shipped. A missing wheel means `pip --no-index --find-links`
  //     cannot resolve it offline.
  const closure = {}
  for (const [platform, spec] of Object.entries(PLATFORMS)) {
    const dir = join(out, 'wheels', spec.wheels)
    if (!existsSync(dir)) {
      problems.push(`wheels/${spec.wheels}/ is not staged`)
      continue
    }
    const wheelFiles = readdirSync(dir).filter((n) => n.endsWith('.whl')).map((n) => join(dir, n))
    let closureBs
    try {
      closureBs = closureProblems(wheelFiles, spec.wheels)
    } catch (e) {
      problems.push(`wheels/${spec.wheels}/: could not read a wheel (${e.message})`)
      continue
    }
    for (const p of closureBs) problems.push(`wheels/${spec.wheels}/ not a closed set: ${p}`)
    closure[spec.wheels] = {
      roots: CLOSURE_ROOTS,
      python: CLOSURE_PY.full,
      wheels: wheelFiles.length,
      complete: closureBs.length === 0,
    }
  }

  const oldPath = join(out, 'payload.json')
  let drift = []
  if (existsSync(oldPath)) {
    try {
      const prev = JSON.parse(readFileSync(oldPath, 'utf8'))
      for (const [rel, meta] of Object.entries(files)) {
        const was = prev.files?.[rel]
        if (!was) drift.push(`new ${rel}`)
        else if (was.sha256 !== meta.sha256 || was.bytes !== meta.bytes) drift.push(`changed ${rel}`)
      }
      for (const rel of Object.keys(prev.files ?? {})) if (!files[rel]) drift.push(`dropped ${rel}`)
    } catch {
      drift.push('payload.json is not valid JSON')
    }
  } else {
    drift.push('payload.json did not exist yet')
  }

  if (problems.length) {
    console.log(`\nstage-approval-model: ${problems.length} problem(s)`)
    for (const p of problems) console.log(`  - ${p}`)
    process.exit(1)
  }

  const manifest = {
    schemaVersion: 1,
    script: 'stage-approval-model.mjs',
    scriptVersion: SCRIPT_VERSION,
    stagedAt: new Date().toISOString(),
    model: {
      dir: MODEL_SUBDIR,
      files: MODEL_FILES,
      embedding: 'EmbeddingGemma-300M q8 ONNX, mean pooling + L2 normalization (max 2048 tokens)',
    },
    platforms: Object.fromEntries(
      Object.entries(PLATFORMS).map(([p, spec]) => [
        p,
        {
          python: PY_VER,
          pbsTarget: spec.pbs,
          runtime: `runtime/${tarballName(spec.pbs)}`,
          wheels: WHEELS[spec.wheels],
          // Why this exact set: the three host-requested packages + their ENTIRE transitive closure,
          // so `pip --no-index --find-links wheels/<platform>` resolves offline (issue #39-B).
          wheelRoots: CLOSURE_ROOTS,
          wheelClosure: closure[spec.wheels] ?? null,
        },
      ]),
    ),
    fileCount: Object.keys(files).length,
    totalBytes: total,
    files,
  }

  if (CHECK) {
    console.log(`stage-approval-model --check: OK — ${manifest.fileCount} file(s), ${fmtBytes(total)}`)
    if (drift.length) console.log(`  (payload.json note: ${drift.slice(0, 5).join(', ')}${drift.length > 5 ? ` … +${drift.length - 5}` : ''})`)
    return
  }
  writeFileSync(oldPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`\nstage-approval-model: ${manifest.fileCount} file(s), ${fmtBytes(total)} → ${relative(REPO, oldPath) || oldPath}`)
  if (drift.length) console.log(`  manifest drift vs the previous run: ${drift.slice(0, 8).join(', ')}${drift.length > 8 ? ` … +${drift.length - 8}` : ''}`)
}

try {
  await main()
} catch (err) {
  console.error(`stage-approval-model: FAILED\n  ${err.message}`)
  process.exit(1)
}
