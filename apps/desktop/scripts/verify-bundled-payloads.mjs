// verify-bundled-payloads.mjs — fail-closed gate for packs that only work with
// their payload present.
//
// Why this exists: the app package copies resources/plugins/** as-is. The heavy
// payloads (models, runtime, wheels, drivers) are gitignored and historically
// lived only in the workshop item, so the app shipped a hollow 1 MB shell and the
// plugin could not work until a ~900 MB subscription finished (or it quietly
// fetched everything from the internet). A packaging run that forgets to
// materialise the payload would look successful and ship the same broken state —
// so refuse to build instead.
//
//   node apps/desktop/scripts/verify-bundled-payloads.mjs           # check the repo tree
//   node apps/desktop/scripts/verify-bundled-payloads.mjs --dir <packaged resources dir>
//   node apps/desktop/scripts/verify-bundled-payloads.mjs --platform win32-x64
//
// Two payloads are NOT plugin packs and are checked as their own entries: the Office engine tree
// (`resources/office/<platform>/`, staged by stage-office-engine.mjs) and the approval payload
// (`resources/approval-model/`, staged by stage-approval-model.mjs). Both are extraResources
// entries and both would otherwise ship hollow.
//
// Exit 0 = every declared payload is present, 1 = something is missing.

import { createHash } from 'node:crypto'
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkEngineHelper } from './lib/payloadExecBits.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')

const argDir = process.argv.indexOf('--dir')
const root = argDir >= 0 ? process.argv[argDir + 1] : join(REPO, 'apps', 'desktop', 'resources', 'plugins')
const argPlatformIdx = process.argv.indexOf('--platform')
const argPlatform = argPlatformIdx >= 0 ? process.argv[argPlatformIdx + 1] : process.env.FATIAO_OFFICE_PLATFORM

// The Office engine payload (stage-office-engine.mjs) is not a plugin: it is a
// per-platform package tree copied straight into the installer by extraResources
// → <resources>/office/<platform>/. Same contract as the plugin packs above —
// a build that forgot to stage it must fail here, not ship a hollow engine.
// `engine` = the npm package actually staged; only linux-x64 differs (it ships
// the wasm payload under its own platform id).
const OFFICE_PLATFORMS = {
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'wasm',
  wasm: 'wasm',
}
const ENGINE_PREFIX = '@deepseek-ai/libreoffice-kit'
const officeRoot = argDir >= 0 ? join(root, 'office') : join(REPO, 'apps', 'desktop', 'resources', 'office')
// The approval payload is not a plugin either: `resources/approval-model/` is its own extraResources
// entry (→ <resources>/approval-model), holding the self-contained EmbeddingGemma-300M q8 ONNX
// model, the fitted head, the golden vectors, and the per-platform Node runtime (`node_modules/`,
// staged by stage-approval-engine.mjs). Same contract as the office engine: a build that forgot
// `stage-approval-model.mjs` must fail HERE, not ship a directory whose only failure mode is a
// silent escalation on the user's machine.
const approvalRoot = argDir >= 0 ? join(dirname(root), 'approval-model') : join(REPO, 'apps', 'desktop', 'resources', 'approval-model')
/** Hand-written engine launchers live here (not a payload platform) — see officePlatforms(). */
const ENGINE_BIN_DIR = 'bin'
const readFileText = (p) => readFileSync(p, 'utf8')

function sha256File(file) {
  return new Promise((res, rej) => {
    const h = createHash('sha256')
    createReadStream(file).on('data', (d) => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex')))
  })
}

function walkFiles(root, rel = '', out = []) {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) walkFiles(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

/**
 * Which platform directories to check. An explicit --platform (or
 * FATIAO_OFFICE_PLATFORM) is authoritative — the packaging scripts pass the
 * one they are about to build. Otherwise every staged platform is verified so a
 * manual run cannot pass by finding an unrelated target staged.
 */
function officePlatforms() {
  if (argPlatform) {
    if (!OFFICE_PLATFORMS[argPlatform]) return { error: `unknown --platform "${argPlatform}" (accepted: ${Object.keys(OFFICE_PLATFORMS).join(', ')})`, list: [] }
    return { list: [argPlatform] }
  }
  if (!existsSync(officeRoot)) return { list: [] }
  // `office/bin` 放的是手写启动器（dsoffice / dsoffice.cmd，P1-C3），不是 payload：
  // 按平台去门禁它只会误报「receipt.json missing / @deepseek-ai/libreoffice-kit-undefined」，
  // 进而让 package:* 脚本在打包前就红。启动器的存在性另有断言守（officeEngineStage.selfcheck）。
  return {
    list: readdirSync(officeRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== ENGINE_BIN_DIR)
      .map((d) => d.name)
      .sort(),
  }
}

/**
 * Read an .asar archive's directory table (P1-C4 gate: the kit must NOT be in the app bundle).
 * Hand-rolled rather than importing @electron/asar, which is only a transitive dependency of
 * electron-builder — a packaging gate must not depend on a package manager's dedupe luck.
 * Layout: u32 pickle size | u32 header size | <header pickle: u32 json length | JSON | padding>.
 * The JSON is located by its braces rather than by an offset, so padding/alignment changes cannot
 * silently produce a truncated read (which would parse-fail and disable the check).
 * Returns null when the layout is not recognised; the caller then reports a fact instead of
 * failing, so a future asar format change degrades to "not checked" instead of a false alarm.
 */
function readAsarFiles(asarPath) {
  let fd
  try {
    fd = openSync(asarPath, 'r')
    const prefix = Buffer.alloc(8)
    readSync(fd, prefix, 0, 8, 0)
    const headerLen = prefix.readUInt32LE(4)
    if (!headerLen || headerLen > 256 * 1024 * 1024) return null
    const buf = Buffer.alloc(headerLen)
    if (readSync(fd, buf, 0, headerLen, 8) !== headerLen) return null
    const start = buf.indexOf('{')
    const end = buf.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    const parsed = JSON.parse(buf.subarray(start, end + 1).toString('utf8'))
    return parsed && parsed.files ? parsed.files : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

async function checkOffice(platform) {
  const problems = []
  const dir = join(officeRoot, platform)
  const engine = OFFICE_PLATFORMS[platform]
  const name = `${ENGINE_PREFIX}-${engine}`
  const facts = []
  if (!existsSync(dir)) {
    problems.push(`not staged — run: node apps/desktop/scripts/stage-office-engine.mjs --platform ${platform}`)
  } else {
    const receiptPath = join(dir, 'receipt.json')
    let receipt
    if (!existsSync(receiptPath)) {
      problems.push('receipt.json missing (the staged tree was not produced by stage-office-engine.mjs)')
    } else {
      try {
        receipt = JSON.parse(readFileText(receiptPath))
      } catch (e) {
        problems.push(`receipt.json is not valid JSON (${e.message})`)
      }
    }
    const pkgDir = join(dir, 'node_modules', name)
    const manifestPath = join(pkgDir, 'prebuilds.json')
    if (!existsSync(join(pkgDir, 'package.json'))) problems.push(`payload missing node_modules/${name}/package.json`)
    if (!existsSync(manifestPath)) problems.push(`payload missing node_modules/${name}/prebuilds.json`)
    // MPL-2.0: the licence texts and the corresponding source ride along.
    for (const req of ['licenses', 'sources']) {
      if (!existsSync(join(pkgDir, req))) problems.push(`MPL-2.0 obligation: node_modules/${name}/${req}/ missing`)
    }
    if (receipt) {
      if (receipt.schemaVersion !== 1) problems.push(`receipt.schemaVersion ${receipt.schemaVersion} != 1`)
      if (receipt.platform !== platform) problems.push(`receipt.platform "${receipt.platform}" != "${platform}"`)
      if (receipt.engineTarget !== engine) problems.push(`receipt.engineTarget "${receipt.engineTarget}" != "${engine}"`)
      if (receipt.enginePackage !== name) problems.push(`receipt.enginePackage "${receipt.enginePackage}" != "${name}"`)
      if (typeof receipt.enginePackageVersion !== 'string') problems.push('receipt.enginePackageVersion missing')
      if (typeof receipt.stagedAt !== 'string' || Number.isNaN(Date.parse(receipt.stagedAt))) problems.push('receipt.stagedAt missing/not a date')
      if (typeof receipt.scriptVersion !== 'string') problems.push('receipt.scriptVersion missing')
      if (typeof receipt.enginePackageVersion === 'string' && typeof receipt.kitVersion === 'string' && receipt.enginePackageVersion !== receipt.kitVersion) {
        problems.push(`engine ${receipt.enginePackageVersion} != kit ${receipt.kitVersion}`)
      }
    }
    if (existsSync(manifestPath)) {
      let manifest
      try {
        manifest = JSON.parse(readFileText(manifestPath))
      } catch (e) {
        problems.push(`prebuilds.json is not valid JSON (${e.message})`)
      }
      if (manifest) {
        if (manifest.schemaVersion !== 1 || manifest.status !== 'built' || manifest.platform !== engine) {
          problems.push(`prebuilds.json is not a built ${engine} engine (status ${manifest.status}, platform ${manifest.platform})`)
        }
        const listed = Object.keys(manifest.files ?? {})
        if (!listed.length) problems.push('prebuilds.json.files is empty')
        let missing = 0
        let mismatched = 0
        let firstBad = ''
        for (const rel of listed) {
          const p = join(pkgDir, rel)
          if (!existsSync(p)) {
            missing++
            if (!firstBad) firstBad = `missing ${rel}`
            continue
          }
          const got = await sha256File(p)
          const receiptHash = receipt?.files?.[rel]
          if (got !== manifest.files[rel] || (receiptHash !== undefined && got !== receiptHash)) {
            mismatched++
            if (!firstBad) firstBad = `sha256 mismatch ${rel}`
          }
        }
        if (missing) problems.push(`${missing} file(s) named in prebuilds.json are absent (${firstBad})`)
        if (mismatched) problems.push(`${mismatched} file(s) do not match prebuilds.json/receipt sha256 (${firstBad})`)
        const onDisk = walkFiles(pkgDir)
        if (!problems.length) {
          const bytes = onDisk.reduce((n, f) => n + statSync(join(pkgDir, f)).size, 0)
          let longest = ''
          for (const f of onDisk) {
            const rel = `${platform}/node_modules/${name}/${f}`
            if (rel.length > longest.length) longest = rel
          }
          facts.push(`${listed.length} files, ${(bytes / 1048576).toFixed(1)} MiB, receipt+prebuilds sha256 verified, longest path ${longest.length} chars`)
        }
      }
    }
    // P1-C4: the kit BODY and its runtime dependency closure must ride in the same staged tree.
    // The launcher runs <dir>/node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js and the host
    // loads .../lib/index.js by absolute path; every ESM import they make resolves inside this
    // tree. An engine payload without the closure is exactly the "works in the repo, not in an
    // install" state this gate exists to catch, so it is verified file-by-file against the receipt.
    const kitDirName = 'node_modules/@deepseek-ai/libreoffice-kit'
    const kitDir = join(dir, kitDirName)
    if (!existsSync(join(kitDir, 'lib', 'cli.js'))) problems.push(`payload missing ${kitDirName}/lib/cli.js (the staged kit the launcher runs)`)
    if (!existsSync(join(kitDir, 'lib', 'index.js'))) problems.push(`payload missing ${kitDirName}/lib/index.js (the kit the host loads)`)
    if (!existsSync(join(kitDir, 'package.json'))) problems.push(`payload missing ${kitDirName}/package.json`)

    // The native helper must be executable where the OS needs it. macOS arm64 is a shipped target
    // (Steam), and a mode lost anywhere between staging and the user's machine becomes EACCES inside
    // posix_spawn — the app then reports E_OFFICE_ENGINE for every conversion, with no symptom on the
    // build machine (its own copy keeps the bit). Read from the file on disk, never from the receipt.
    const helper = checkEngineHelper(platform, pkgDir, walkFiles(pkgDir))
    problems.push(...helper.problems)
    facts.push(...helper.facts)
    if (receipt) {
      const closure = receipt.runtimeClosure
      if (!closure || typeof closure !== 'object') {
        problems.push('receipt.runtimeClosure missing — the tree was staged by an older stage-office-engine.mjs')
      } else {
        const pkgs = Object.keys(closure.packages ?? {})
        if (!pkgs.length) problems.push('receipt.runtimeClosure.packages is empty')
        for (const pkgName of pkgs) {
          if (!existsSync(join(dir, 'node_modules', pkgName, 'package.json'))) {
            problems.push(`runtime closure package missing: node_modules/${pkgName}/package.json`)
          }
        }
        const files = Object.entries(closure.files ?? {})
        if (!files.length) problems.push('receipt.runtimeClosure.files is empty')
        let closureBad = 0
        let closureFirstBad = ''
        for (const [rel, hash] of files) {
          const p = join(dir, 'node_modules', rel)
          if (!existsSync(p)) {
            closureBad++
            if (!closureFirstBad) closureFirstBad = `missing ${rel}`
            continue
          }
          if ((await sha256File(p)) !== hash) {
            closureBad++
            if (!closureFirstBad) closureFirstBad = `sha256 mismatch ${rel}`
          }
        }
        if (closureBad) problems.push(`${closureBad} runtime-closure file(s) missing/mismatched (${closureFirstBad})`)
        const licenseDir = join(dir, closure.licensesDir ?? 'licenses')
        const licenseCount = existsSync(licenseDir) ? readdirSync(licenseDir).length : 0
        if (!licenseCount) problems.push('runtime closure license texts missing (licenses/ is absent or empty)')
        if (!problems.length) facts.push(`${pkgs.length} kit/closure package(s), ${files.length} files hash-verified, ${licenseCount} license text(s)`)
      }
    }

    // P1-C4, the other half of "exactly one copy": the kit must NOT also sit inside app.asar.
    // Two copies resolve differently in different environments (the asar one cannot reach the
    // staged closure, and vice versa) — that divergence IS the bug this change removes, so the
    // gate refuses a build that reintroduces it.
    const resourcesRoot = dirname(officeRoot)
    const asarPath = join(resourcesRoot, 'app.asar')
    if (existsSync(asarPath)) {
      const files = readAsarFiles(asarPath)
      if (!files) {
        facts.push('app.asar directory table unreadable — kit-absence NOT checked here')
      } else {
        const bundled = files.node_modules && files.node_modules.files ? files.node_modules.files : {}
        if ('@deepseek-ai' in bundled) {
          problems.push('app.asar STILL contains node_modules/@deepseek-ai — the kit must ship only in the staged office tree (remove its asarUnpack/files inclusion)')
        }
        const unpacked = join(resourcesRoot, 'app.asar.unpacked', 'node_modules', '@deepseek-ai')
        if (existsSync(unpacked)) problems.push(`app.asar.unpacked still holds @deepseek-ai (${unpacked}) — a second copy of the kit`)
        if (!problems.length) facts.push('app.asar holds no @deepseek-ai copy')
      }
    }
  }
  return { problems, facts }
}

const office = officePlatforms()
const officeRows = []
if (office.error) {
  officeRows.push({ platform: '--platform', problems: [office.error] })
} else if (!office.list.length) {
  officeRows.push({ platform: '(any)', problems: [`no engine staged under ${officeRoot} — run: node apps/desktop/scripts/stage-office-engine.mjs --platform win32-x64`] })
} else {
  for (const platform of office.list) officeRows.push({ platform, ...(await checkOffice(platform)) })
}

/**
 * The approval payload's own requirement, stated INDEPENDENTLY of payload.json / the stager: the
 * manifest is verified, but a manifest that simply forgot a file must not pass. So the shipped
 * targets and the per-target native pair are re-derived here, and only then is the manifest used to
 * prove the bytes. Kept in sync with stage-approval-engine.mjs by hand (the gate must not import the
 * stager's table — a stager that dropped a platform would otherwise shrink the gate).
 *
 * The runtime is `onnxruntime-node` + `tokenizers` (no CPython, no wheels). Each shipped platform
 * must contribute exactly one `bin/napi-v6/<os>/<arch>/onnxruntime_binding.node` and one
 * `tokenizers.<plat>.node` under the payload's `node_modules/`; the payload is a single
 * non-platform-scoped extraResources entry, so all five live together.
 */
const APPROVAL = {
  shipped: ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64'],
  // platform → the npm bin tree `onnxruntime-node/dist/binding.js` requires by os+arch
  // (`../bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`).
  ortBin: {
    'darwin-arm64': 'darwin/arm64',
    'darwin-x64': 'darwin/x64',
    'win32-x64': 'win32/x64',
    'win32-arm64': 'win32/arm64',
    'linux-x64': 'linux/x64',
  },
  // platform → the one prebuilt `tokenizers/index.js` picks for it.
  tokenizersNative: {
    'darwin-arm64': 'tokenizers.darwin-arm64.node',
    'darwin-x64': 'tokenizers.darwin-x64.node',
    'win32-x64': 'tokenizers.win32-x64-msvc.node',
    'win32-arm64': 'tokenizers.win32-arm64-msvc.node',
    'linux-x64': 'tokenizers.linux-x64-gnu.node',
  },
  modelDir: 'models/embeddinggemma-300m-q8',
  modelFiles: ['model_quantized.onnx', 'model_quantized.onnx_data', 'tokenizer.json'],
  // Committed, git-side files the runtime cannot work without (never staged, never hashed into
  // payload.json — they are their own tracked artifacts).
  committed: ['head.json', 'embed-golden.json'],
  // The GPU/DirectML execution-provider files that must NEVER ride along: the engine asks for the
  // CPU EP only, and these are the bulk of a >400 MB payload. Stated as a regex list so the check
  // is on the bytes, not on a manifest that could omit them.
  forbidden: [
    /libonnxruntime_providers_cuda\.(so|dll|dylib)$/i,
    /libonnxruntime_providers_tensorrt\.(so|dll|dylib)$/i,
    /DirectML\.dll$/i,
    /dxcompiler\.dll$/i,
    /dxil\.dll$/i,
  ],
}

async function checkApprovalModel() {
  const problems = []
  const facts = []
  if (!existsSync(approvalRoot)) {
    return { problems: [`not staged — run: node apps/desktop/scripts/stage-approval-model.mjs`], facts }
  }
  // The git-side files the payload cannot work without (the fitted head and the golden corpus).
  for (const rel of APPROVAL.committed) {
    if (!existsSync(join(approvalRoot, rel))) problems.push(`missing ${rel} (it is committed, not staged)`)
  }
  for (const f of APPROVAL.modelFiles) {
    if (!existsSync(join(approvalRoot, APPROVAL.modelDir, f))) problems.push(`missing ${APPROVAL.modelDir}/${f}`)
  }

  // The Node runtime tree: `onnxruntime-node` + `onnxruntime-common` + `tokenizers`, resolved at
  // runtime by ABSOLUTE path from this directory.
  const nm = join(approvalRoot, 'node_modules')
  if (!existsSync(join(nm, 'onnxruntime-node', 'package.json'))) problems.push('node_modules/onnxruntime-node/package.json missing')
  if (!existsSync(join(nm, 'onnxruntime-common', 'package.json'))) problems.push('node_modules/onnxruntime-common/package.json missing')
  if (!existsSync(join(nm, 'tokenizers', 'index.js'))) problems.push('node_modules/tokenizers/index.js missing')

  // Per platform: the exact native pair. A build that staged only the machine it built on fails here
  // for every other shipped target — the whole point of the 5-platform set.
  const present = []
  for (const platform of APPROVAL.shipped) {
    const binding = join(nm, 'onnxruntime-node', 'bin', 'napi-v6', ...APPROVAL.ortBin[platform].split('/'), 'onnxruntime_binding.node')
    if (!existsSync(binding)) problems.push(`node_modules/onnxruntime-node/bin/napi-v6/${APPROVAL.ortBin[platform]}/onnxruntime_binding.node missing (${platform})`)
    const native = join(nm, 'tokenizers', APPROVAL.tokenizersNative[platform])
    if (!existsSync(native)) problems.push(`node_modules/tokenizers/${APPROVAL.tokenizersNative[platform]} missing (${platform})`)
    if (existsSync(binding) && existsSync(native)) present.push(platform)
  }

  // No GPU/DirectML provider file may have survived, and no native for a platform that is not
  // shipped (a stray darwin-universal.node / the CUDA .so are both "the payload got fat").
  if (existsSync(nm)) {
    const tree = walkFiles(nm)
    for (const rel of tree) {
      for (const re of APPROVAL.forbidden) {
        if (re.test(rel)) problems.push(`forbidden GPU/DirectML file in payload: node_modules/${rel}`)
      }
      if (rel.startsWith('tokenizers/') && rel.endsWith('.node')) {
        const file = rel.slice('tokenizers/'.length)
        if (!Object.values(APPROVAL.tokenizersNative).includes(file)) problems.push(`tokenizers native not shipped by any platform: node_modules/${rel}`)
      }
      const m = /^onnxruntime-node\/bin\/napi-v6\/([^/]+)\/([^/]+)\//.exec(rel)
      if (m) {
        const triple = `${m[1]}/${m[2]}`
        if (!Object.values(APPROVAL.ortBin).includes(triple)) problems.push(`onnxruntime-node native not shipped by any platform: node_modules/${rel}`)
      }
    }
  }

  // payload.json — bytes + sha256 per file, written by stage-approval-model.mjs.
  const manifestPath = join(approvalRoot, 'payload.json')
  let manifest
  if (!existsSync(manifestPath)) {
    problems.push('payload.json missing (the staged payload was not produced by stage-approval-model.mjs)')
  } else {
    try {
      manifest = JSON.parse(readFileText(manifestPath))
    } catch (e) {
      problems.push(`payload.json is not valid JSON (${e.message})`)
    }
  }
  if (manifest) {
    if (manifest.schemaVersion !== 2) problems.push(`payload.json schemaVersion ${manifest.schemaVersion} != 2`)
    if (!manifest.engine?.version?.ort || !manifest.engine?.version?.tokenizers) problems.push('payload.json engine.version (ort + tokenizers) missing')
    if (!manifest.platforms || typeof manifest.platforms !== 'object') problems.push('payload.json platforms missing')
    else {
      const declared = Object.keys(manifest.platforms).sort()
      const want = [...APPROVAL.shipped].sort()
      if (declared.join(',') !== want.join(',')) problems.push(`payload.json platforms are [${declared.join(', ')}], expected [${want.join(', ')}]`)
    }
    const entries = Object.entries(manifest.files ?? {})
    if (!entries.length) problems.push('payload.json files is empty')
    let bytes = 0
    let missing = 0
    let bad = 0
    let firstBad = ''
    for (const [rel, meta] of entries) {
      const p = join(approvalRoot, rel)
      if (!existsSync(p)) {
        missing++
        if (!firstBad) firstBad = `missing ${rel}`
        continue
      }
      bytes += statSync(p).size
      if (statSync(p).size !== meta.bytes || (await sha256File(p)) !== meta.sha256) {
        bad++
        if (!firstBad) firstBad = `sha256/size mismatch ${rel}`
      }
    }
    if (missing) problems.push(`${missing} file(s) named in payload.json are absent (${firstBad})`)
    if (bad) problems.push(`${bad} file(s) do not match payload.json sha256/size (${firstBad})`)
    if (!problems.length) {
      facts.push(`${entries.length} files, ${(bytes / 1048576).toFixed(1)} MiB, sha256 verified`)
      facts.push(`platforms: ${present.join(', ')}`)
      facts.push(`runtime: onnxruntime-node@${manifest.engine.version.ort} + tokenizers@${manifest.engine.version.tokenizers}`)
    }
  }
  return { problems, facts }
}

const approval = await checkApprovalModel()

/**
 * Each entry lists what a pack needs before it can work with no network at all.
 * `anyOf` = at least one of these must exist (platform variants), `allOf` = all must.
 */
const REQUIRED = {
  'voice-input': {
    why: 'offline speech-to-text: whisper weights + the bundled transformers.js / onnxruntime-web runtime',
    allOf: [
      'models/base',
      'vendor/transformers/transformers.min.js',
      'vendor/transformers/ort-wasm-simd-threaded.jsep.mjs',
      'vendor/transformers/ort-wasm-simd-threaded.jsep.wasm',
    ],
  },
  'computer-use': {
    why: 'the desktop driver binary (otherwise it is fetched from the internet on first use)',
    minFiles: { vendor: 1 },
  },
  // knowledge moved BACK into the installer on 2026-10-03 (pure-Node rewrite, user decision):
  // its local inference payload (onnxruntime-node + tokenizers + the embedding model) rides in
  // the pack so it works offline with no Python/venv. A missing payload means a silently broken
  // knowledge pack, so it must fail packaging here.
  knowledge: {
    why: 'offline local inference: onnxruntime-node + tokenizers + the embedding model + OCR/ASR payloads + the permissive wasm audio codecs, all in-pack (no Python/venv)',
    allOf: [
      'vendor/onnxruntime-node',
      'vendor/onnxruntime-common',
      'vendor/tokenizers',
      'vendor/ocr',
      'vendor/whisper',
      // brief #6: permissive-only codecs (mp3/flac/ogg). A missing set silently breaks audio
      // ingest, so it must fail packaging here rather than at runtime.
      'vendor/node_modules/@audio/decode-wav',
      'vendor/node_modules/libflacjs',
      'vendor/node_modules/minimp3-wasm',
      'vendor/node_modules/stb-vorbis',
    ],
    anyOf: ['vendor/embeddinggemma-300m', 'vendor/qwen3-embedding-0.6b'],
    minFiles: { vendor: 1 },
  },
}

// ddgs also left the bundle on 2026-10-02 (see crawl4ai / cf-publish above): the
// multi-engine search it used to provide now ships as the `web-search` skill, and the pack stays
// reachable through its workshop item for anyone who wants the offline Python runtime.

// crawl4ai / cf-publish were REMOVED from REQUIRED on 2026-10-02 (user decision):
// they no longer ship in the installer, so their payloads are no longer a packaging prerequisite.
// They live in the working tree and are delivered through their workshop items instead.
// (knowledge was removed then too, but moved BACK on 2026-10-03 — see its entry above.)

let failed = 0
let workerMissing = false
const rows = []
for (const [slug, spec] of Object.entries(REQUIRED)) {
  const dir = join(root, slug)
  const problems = []
  if (!existsSync(dir)) {
    problems.push('pack directory missing')
  } else {
    for (const rel of spec.allOf ?? []) if (!existsSync(join(dir, rel))) problems.push(`missing ${rel}`)
    if (spec.anyOf && !spec.anyOf.some((rel) => existsSync(join(dir, rel)))) {
      problems.push(`none of ${spec.anyOf.join(' | ')}`)
    }
    for (const [sub, min] of Object.entries(spec.minFiles ?? {})) {
      const p = join(dir, sub)
      const n = existsSync(p) ? readdirSync(p).length : 0
      if (n < min) problems.push(`${sub}/ has ${n} entries, needs >= ${min}`)
    }
    // a payload directory that exists but is empty is the failure mode this guards
    for (const sub of Object.keys(spec.minFiles ?? {})) {
      const p = join(dir, sub)
      if (existsSync(p) && statSync(p).isDirectory()) {
        // recursive: vendor/ nests one level per platform
        const bytes = (function walk(dir) {
          return readdirSync(dir).reduce((sum, f) => {
            const child = join(dir, f)
            return sum + (statSync(child).isDirectory() ? walk(child) : statSync(child).size)
          }, 0)
        })(p)
        if (bytes < 1024) problems.push(`${sub}/ holds ${bytes} bytes`)
      }
    }
  }
  rows.push({ slug, problems })
  if (problems.length) failed++
}

const width = Math.max(...rows.map((r) => r.slug.length))
for (const { slug, problems } of rows) {
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${slug.padEnd(width)}  ${problems.join('; ') || REQUIRED[slug].why}`)
}

// Office engine (per-platform payload tree, not a plugin pack).
const officeFailed = officeRows.filter((r) => r.problems.length).length
failed += officeFailed
const officeWidth = Math.max(6, ...officeRows.map((r) => r.platform.length))
for (const { platform, problems, facts } of officeRows) {
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${`office/${platform}`.padEnd(officeWidth + 7)}  ${problems.join('; ') || facts.join('; ')}`)
}

// approval-model (its own extraResources entry, not a plugin pack).
failed += approval.problems.length ? 1 : 0
console.log(`  ${approval.problems.length ? 'FAIL' : 'ok  '} ${'approval-model'.padEnd(width)}  ${approval.problems.join('; ') || approval.facts.join('; ')}`)

console.log(`\nverify-bundled-payloads: ${rows.length - (failed - officeFailed - (approval.problems.length ? 1 : 0))}/${rows.length} plugin packs, ${officeRows.length - officeFailed}/${officeRows.length} office engine platform(s), approval-model ${approval.problems.length ? 'FAIL' : 'ok'} (root: ${root})`)
if (failed) {
  console.log('Packaging aborted: run the payload staging step (see AGENTS.md, "真随包") before building.')
}
// The sandboxed agent runs out of this single-file bundle. electron-vite's production
// build empties out/, so a package built without re-running the worker build ships an
// app whose agent cannot start ("agentWorker.js not found").
if (argDir >= 0) {
  const candidates = [
    join(root, '..', 'app.asar.unpacked', 'out', 'main', 'agentWorker.js'), // packaged tree
    join(root, '..', '..', '..', 'out', 'main', 'agentWorker.js'), // repo (apps/desktop/out)
  ]
  if (!candidates.some((p) => existsSync(p))) {
    console.log(`  FAIL worker        agentWorker.js missing near ${root} - run the worker build before packaging`)
    workerMissing = true
  } else {
    console.log('  ok   worker        agentWorker.js')
  }
}
process.exit(failed || workerMissing ? 1 : 0)
