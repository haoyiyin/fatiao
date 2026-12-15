#!/usr/bin/env node
// stage-kb-node.mjs — materialise the pure-Node knowledge pack's runtime payload into
// apps/desktop/resources/plugins/knowledge/vendor/ so the installer can ship it
// (electron-builder extraResources → <resources>/plugins/knowledge) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS
// The knowledge pack was rewritten from the retired Python/venv sidecar to a pure-ESM
// runtime (`kb-node/**`) that runs onnxruntime-node + tokenizers inside the Electron
// main process. That runtime plus the embedding models, OCR and ASR models and the
// wasm audio codecs are a gitignored payload under `<pack>/vendor/`. Before this
// script they were placed by hand: a clean clone had an EMPTY payload, and a build
// that skipped the hand step shipped a knowledge pack that failed only on a user's
// machine. `vendor/` is gitignored, so this script is the only committed record of
// what ships; `verify-bundled-payloads.mjs` now refuses a build whose payload is
// missing (knowledge was moved back into the installer on 2026-10-04).
//
// WHY THE PAYLOAD IS SHAPED THIS WAY
// - `vendor/` is NOT a node_modules directory, so a bare `require('onnxruntime-node')`
//   could not find it. `kb-node/vendor.cjs` installs one scoped `Module._resolveFilename`
//   rewrite for onnxruntime-node / onnxruntime-common / tokenizers (only for requiring
//   files that live under `<pack>/vendor`), so those three live as plain directories
//   (`vendor/<name>/`). The wasm audio codecs are ordinary npm packages, so they get a
//   REAL nested `node_modules/` (vendor/node_modules/@audio/...) and resolve normally.
// - The payload ships ONE platform's native binaries. onnxruntime-node's npm tarball
//   carries `bin/napi-v6/<os>/<arch>/**` for six targets (~247 MB unpacked); the app
//   ships four (win32-x64, win32-arm64, darwin-arm64, linux-x64, from the
//   `package:*` scripts + electron-builder*.yml), so `--platform` keeps only the
//   requested `<os>/<arch>`. tokenizers is NOT pure JS — it ships one
//   `tokenizers.<platform>.node` per target (13 of them, ~65 MB unpacked); the same
//   `--platform` keeps exactly one.
// - Models are pinned to immutable HuggingFace revisions (the `resolve/<rev>` URL), and
//   every single file is hash-verified after download. The OCR/whisper hashes are the
//   ones recorded in the S2/S3 spike docs; the embedding-model hashes were computed
//   here (they were previously only known by hand).
//
//   node apps/desktop/scripts/stage-kb-node.mjs --list
//   node apps/desktop/scripts/stage-kb-node.mjs --platform linux-x64
//   node apps/desktop/scripts/stage-kb-node.mjs --platform win32-x64 --fresh --out /tmp/kb
//   node apps/desktop/scripts/stage-kb-node.mjs --platform all      # union of all four, for the workshop item
//   node apps/desktop/scripts/stage-kb-node.mjs --verify            # re-verify vendor/ vs its manifest
//   node apps/desktop/scripts/stage-kb-node.mjs --verify --against <dir>   # tree diff
//   node apps/desktop/scripts/stage-kb-node.mjs --platform win32-x64 --msvc-only   # host VC++ runtime only → resources/msvc/<platform>/ (no models)
//
// `--platform` takes one target (the installer ships one), a comma list, or `all` —
// the workshop item is a single item subscribed from every platform, so its payload has
// to be the union, while the packaging chain keeps asking for exactly one.
//
// Exit 0 = staged + every staged byte hash-verified (or --verify clean). The build
// directory is a sibling of the destination and is only renamed into place at the very
// end — a failed run never leaves a half-staged payload, and the previous tree is kept
// until the swap succeeds.
//
// Runtime must never fetch: this script is the ONLY place a download is legitimate, and
// `kb-node/**` contains no code that reaches the network.

import { createHash } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, existsSync, readdirSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_VERSION = '1.0.0'
const HERE = dirname(fileURLToPath(import.meta.url))
const APP = resolve(HERE, '..')
const REPO = resolve(APP, '..', '..')
const PACK = join(APP, 'resources', 'plugins', 'knowledge')
const DEFAULT_OUT = join(PACK, 'vendor')

// The app ships exactly these targets (apps/desktop/package.json `package*` scripts +
// electron-builder.yml win/mac/linux sections). mac-x64 is not built.
const PLATFORMS = ['win32-x64', 'win32-arm64', 'darwin-arm64', 'linux-x64']
/** tokenizers' per-platform `.node` suffix (`tokenizers.<suffix>.node`). */
const TOKENIZERS_NODE = {
  'win32-x64': 'win32-x64-msvc',
  'win32-arm64': 'win32-arm64-msvc',
  'darwin-arm64': 'darwin-arm64',
  'linux-x64': 'linux-x64-gnu',
}

// ── pinned Windows native runtime (VC++ 2015-2022) ────────────────────────────────────────────
// onnxruntime-node / tokenizers are MSVC-built and import msvcp140(.1)/vcruntime140(.1). A fresh
// Windows machine without the redistributable cannot load them, so the 9 DLLs ship inside the pack
// and `kb-node/vendor.cjs` prepends `vendor/msvc/<platform>/` to PATH before requiring anything.
// The set grew from the KB-original 4 (msvcp140(.1)/vcruntime140(.1)) to 9: the office engine's
// native helper (libreoffice-kit.exe) dies at spawn with 0xC0000135 on a fresh Win11 VM without the
// redist, and bisecting showed the 4-DLL dir was insufficient while a 9-DLL dir lets it start —
// so the pack stages the full CRT-adjacent set the redist cabinet carries for this arch.
// The DLLs come out of the official burn-bundle redistributable (content-addressed URL, so the
// exe sha256 is fixed by the URL); 7za is used ONLY here at staging time, never at runtime.
// Extraction recipe (version-agnostic — never hardcode cab names like `a12`):
//   1. `7za x VC_redist.<arch>.exe` → the UX container (sanity check that 7za can read the bundle)
//   2. the burn payload is appended after the first embedded cabinet → slice from `MSCF_off+cbCabinet`
//   3. `7za x tail.bin` → a0..aN; the cab that lists `msvcp140.dll_<suffix>` carries the runtime
const NATIVE_RUNTIME = {
  'win32-x64': {
    exe: 'vc_redist.x64.exe',
    url: 'https://download.visualstudio.microsoft.com/download/pr/bd1c8d9d-ba95-4eee-bc6e-df1fcc876373/CC0FF0EB1DC3F5188AE6300FAEF32BF5BEEBA4BDD6E8E445A9184072096B713B/VC_redist.x64.exe',
    sha256: 'cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b',
    suffix: 'amd64',
    files: {
      'concrt140.dll': { bytes: 324208, sha256: '2405355f0a58067b258f8df33c327e3a3d716eaac5a3a5aebb757842d85bd376' },
      'msvcp140.dll': { bytes: 557728, sha256: '0f885b509a685d2bbfa652fed26b5fb31d88fbdab0a978c641d1c7b8aa460aa9' },
      'msvcp140_1.dll': { bytes: 35952, sha256: 'bfad5aef4c63a669e3c140655cdfdf395b6c979b400a447bd5dcb65ed8826c3d' },
      'msvcp140_2.dll': { bytes: 280200, sha256: '3ea06f0ee098b4823cb79599df3780e7f23cce52c19aac31d2a0d47efe33a5e9' },
      'msvcp140_atomic_wait.dll': { bytes: 50304, sha256: '640b2aefced484d0368eea5bdd06addd0658a3a70a49256e560d6923b404a479' },
      'msvcp140_codecvt_ids.dll': { bytes: 31872, sha256: 'f2069a52880ec885ee7f0511186100eb7fada0411a2b4948fafea7735b878a18' },
      'vccorlib140.dll': { bytes: 352384, sha256: '19839407c3fdbc824e5bce189bf68ddf8097f12ec28b757797ffa0415c144ddd' },
      'vcruntime140.dll': { bytes: 124544, sha256: 'd5e4d9a3e835fa679450145d6a7d94e36573a509317111904d9b3712c30d9066' },
      'vcruntime140_1.dll': { bytes: 49792, sha256: '1f2d41c4aa5db0bc33ebf7b66d72943a817d7ce6cbe880502a9403823633093f' },
    },
  },
  'win32-arm64': {
    exe: 'vc_redist.arm64.exe',
    url: 'https://download.visualstudio.microsoft.com/download/pr/d7450eb5-03e1-436d-9e7e-deb5fe4759b3/5139E1440C3A20B92153A4DB561C069A0175AAF76C276C3E5B6F56099EDCF4B0/VC_redist.arm64.exe',
    sha256: '5139e1440c3a20b92153a4db561c069a0175aaf76c276c3e5b6f56099edcf4b0',
    suffix: 'arm64',
    files: {
      'concrt140.dll': { bytes: 722488, sha256: '599bc7eaec13274536cc3ec2d18e810e79bc9eb915237b4ee6d25081b6926214' },
      'msvcp140.dll': { bytes: 1372216, sha256: '045faeab0b5710816ae160ea20dae8495ffc11bb51feca15d22aaf7ff3752cb3' },
      'msvcp140_1.dll': { bytes: 50744, sha256: 'af9dd287c5e5d47186fec391099e140bf9e758245d39c78e94f8cb4ffaada1e5' },
      'msvcp140_2.dll': { bytes: 520248, sha256: '17dd07ea186d419e1803a4b25785644b59d4346dd1a00df709fb6eb403baa11e' },
      'msvcp140_atomic_wait.dll': { bytes: 86048, sha256: '4384e35592b7be1f0b80718eba2f779060d73c3e232eb1bfadf8a4cb9b14601f' },
      'msvcp140_codecvt_ids.dll': { bytes: 41520, sha256: '6e075254adab66a80e1624b656fbe81043c23149e5045871b2eccc4c7ff589ce' },
      'vccorlib140.dll': { bytes: 888352, sha256: '1b6511898e2d52815e059ecdf9635dd6bc86b487057cf3eb1bf4798d87855fb7' },
      'vcruntime140.dll': { bytes: 199200, sha256: 'd8a8513921544569837e400d37cc71302819967ae6defa932266a7ecb41dbaf9' },
      'vcruntime140_1.dll': { bytes: 53320, sha256: '42b5f76f1f0ae03c93fc4c107adf83c5f14e86032474860032cfe672d0836546' },
    },
  },
}
const MSVC_FILES = ['concrt140.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_2.dll', 'msvcp140_atomic_wait.dll', 'msvcp140_codecvt_ids.dll', 'vccorlib140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']

// ── pinned npm packages ──────────────────────────────────────────────────────────────────────
// `dest` is relative to <out>. Non-audio runtimes resolve through kb-node/vendor.cjs, so they
// are plain directories; the audio codecs live under node_modules/ so Node resolves them.
// Tarball sha256 is verified before extraction; every staged file is hashed into the manifest.
const NPM_PACKAGES = [
  {
    name: 'onnxruntime-node', version: '1.24.1', dest: 'onnxruntime-node', prune: 'ort',
    sha256: '57181cf6e6e711b155c5b942d591fd63ded0b5de5c4922d51fd994e7f6ac2772',
    tarball: 'https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.24.1.tgz',
  },
  {
    name: 'onnxruntime-common', version: '1.24.1', dest: 'onnxruntime-common', prune: 'none',
    sha256: '57bda861c35bc2359277befbe6ba50a5169d6c122c877ea36a67a03041880f2f',
    tarball: 'https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-1.24.1.tgz',
  },
  {
    name: 'tokenizers', version: '0.23.2', dest: 'tokenizers', prune: 'tokenizers',
    sha256: 'd5196036d6e7ef5934659618ef8f911080bf95f6ba6a2e42c243196a0ea50bc4',
    tarball: 'https://registry.npmjs.org/tokenizers/-/tokenizers-0.23.2.tgz',
  },
  // brief #6 — permissive-only wasm audio codecs (zero copyleft, incl. upstream C licences).
  // Removed as copyleft: @audio/decode-aac (GPL-2.0), codec-parser (LGPL-3.0, pulled by
  // flac/vorbis/opus) and the mpg123 path (LGPL-2.1 upstream). Evidence + full licence table:
  // docs/plans/lane-reports/audio-containers-licence.md. `.m4a`/Ogg-Opus are now explicit
  // E_KB_AUDIO_UNAVAILABLE; do not re-add a decoder without a permissive licence.
  { name: '@audio/decode-wav', version: '2.0.0', dest: 'node_modules/@audio/decode-wav', prune: 'none', sha256: 'dcd5d86921f3e114d86440ec14f959f3aeb962cf4b44765721a893280a76b94d', tarball: 'https://registry.npmjs.org/@audio/decode-wav/-/decode-wav-2.0.0.tgz' },
  { name: 'libflacjs', version: '5.6.0', dest: 'node_modules/libflacjs', prune: 'flacjs', sha256: '0657428606da333c5f48a6a3e95ef56cbcaba2e75ef09b2b963d27500befc8d8', tarball: 'https://registry.npmjs.org/libflacjs/-/libflacjs-5.6.0.tgz' },
  { name: 'minimp3-wasm', version: '0.1.0', dest: 'node_modules/minimp3-wasm', prune: 'none', sha256: 'c6143c39fa1d66fbf5f26147ba16800fffd0aad93631d3349329ee2cc18f50ba', tarball: 'https://registry.npmjs.org/minimp3-wasm/-/minimp3-wasm-0.1.0.tgz' },
  { name: 'stb-vorbis', version: '0.0.6', dest: 'node_modules/stb-vorbis', prune: 'none', sha256: 'c9b539e71303f17bfb2fbcfd546fa905d1e25b045a3bd15454e6caf072f52659', tarball: 'https://registry.npmjs.org/stb-vorbis/-/stb-vorbis-0.0.6.tgz' },
]

// ── pinned HuggingFace / GitHub payload files ────────────────────────────────────────────────
// Models resolve at an immutable revision (`resolve/<rev>`), never `main`. The three
// revisions were read from the HF API on 2026-10-03.
// A China-network box commonly cannot reach huggingface.co / raw.githubusercontent.com (measured
// on the x64-win lane: curl -> 000 for both, while registry.npmjs.org answers 200). Both bases are
// env-overridable so a mirror can stage the same bytes — every file below is pinned by sha256, so a
// mirror serving different content fails loudly instead of shipping silently:
//   HF_ENDPOINT=https://hf-mirror.com node scripts/stage-kb-node.mjs --platform win32-x64
const HF_BASE = (process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/+$/, '')
const GH_RAW_BASE = (process.env.GH_RAW_BASE || 'https://raw.githubusercontent.com').replace(/\/+$/, '')
const HF = {
  gemma: `${HF_BASE}/onnx-community/embeddinggemma-300m-ONNX/resolve/5090578d9565bb06545b4552f76e6bc2c93e4a66`,
  whisper: `${HF_BASE}/onnx-community/whisper-tiny/resolve/ff4177021cc41f7db950912b73ea4fdf7d01d8e7`,
}
const FILE_PINS = [
  // Stage 1 embedding model (int8; model_quantized.onnx + its external-data sidecar).
  { dest: 'embeddinggemma-300m/model_quantized.onnx', url: `${HF.gemma}/onnx/model_quantized.onnx`, bytes: 567874, sha256: '172efde319fe1542dc41f31be6154910b05b78f7a861c265c4600eec906bd6d8' },
  { dest: 'embeddinggemma-300m/model_quantized.onnx_data', url: `${HF.gemma}/onnx/model_quantized.onnx_data`, bytes: 308890624, sha256: '705626e28e4c23c82ade34566b4197d97f534c12275fa406dfb71e9937d388c0' },
  { dest: 'embeddinggemma-300m/config.json', url: `${HF.gemma}/config.json`, bytes: 1765, sha256: '6e1f06404b7163e0325ed2ea3e6781cde50f4a50b31780a95ad0d30e8404d77b' },
  { dest: 'embeddinggemma-300m/special_tokens_map.json', url: `${HF.gemma}/special_tokens_map.json`, bytes: 662, sha256: '2f7b0adf4fb469770bb1490e3e35df87b1dc578246c5e7e6fc76ecf33213a397' },
  { dest: 'embeddinggemma-300m/tokenizer.json', url: `${HF.gemma}/tokenizer.json`, bytes: 20323312, sha256: '4dda02faaf32bc91031dc8c88457ac272b00c1016cc679757d1c441b248b9c47' },
  { dest: 'embeddinggemma-300m/tokenizer_config.json', url: `${HF.gemma}/tokenizer_config.json`, bytes: 1156830, sha256: '3ca953eea6c3c9fcda9cf3df22949ff18b216f7c74bd6459230f3f1013953f3a' },
  // Whisper-tiny q4 (hashes from docs/plans/kb-audio-spike.md §3.1).
  { dest: 'whisper/encoder_model_q4.onnx', url: `${HF.whisper}/onnx/encoder_model_q4.onnx`, bytes: 9020667, sha256: '45a55cedf1ff46606520f5938ed40c94bd4f6b38beb2a646eed8636225342488' },
  { dest: 'whisper/decoder_model_merged_q4.onnx', url: `${HF.whisper}/onnx/decoder_model_merged_q4.onnx`, bytes: 86713702, sha256: 'a7573efde84f7d018d59e50e7f860c03e26623d68e23eb6037b76135367e72eb' },
  { dest: 'whisper/config.json', url: `${HF.whisper}/config.json`, bytes: 2243, sha256: '46aeea0a406afbeb563fc8e59ca10609203df4299af6a83f73752fef369efd2d' },
  { dest: 'whisper/generation_config.json', url: `${HF.whisper}/generation_config.json`, bytes: 3772, sha256: 'f5c67e5a4f7102f8cb4d058bc95da276bbc19eeec997267c3bb0f25ef68facd1' },
  { dest: 'whisper/preprocessor_config.json', url: `${HF.whisper}/preprocessor_config.json`, bytes: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
  { dest: 'whisper/special_tokens_map.json', url: `${HF.whisper}/special_tokens_map.json`, bytes: 2194, sha256: 'e67ae3a0aaa99abcd9f187138e12db1f65c16a14761c50ef10eef2c174a7a691' },
  { dest: 'whisper/tokenizer.json', url: `${HF.whisper}/tokenizer.json`, bytes: 2480466, sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
  { dest: 'whisper/tokenizer_config.json', url: `${HF.whisper}/tokenizer_config.json`, bytes: 282683, sha256: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce' },
  // PP-OCRv4 det/cls/rec + dict (URLs + hashes from docs/plans/kb-ocr-spike.md §2).
  { dest: 'ocr/ch_PP-OCRv4_det_infer.onnx', url: `${HF_BASE}/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx`, bytes: 4745517, sha256: 'd2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9' },
  { dest: 'ocr/ch_PP-OCRv4_rec_infer.onnx', url: `${HF_BASE}/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx`, bytes: 10857958, sha256: '48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b' },
  { dest: 'ocr/ch_ppocr_mobile_v2.0_cls_infer.onnx', url: `${HF_BASE}/SWHL/RapidOCR/resolve/main/PP-OCRv1/ch_ppocr_mobile_v2.0_cls_infer.onnx`, bytes: 585532, sha256: 'e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c' },
  { dest: 'ocr/ppocr_keys_v1.txt', url: `${GH_RAW_BASE}/PaddlePaddle/PaddleOCR/main/ppocr/utils/ppocr_keys_v1.txt`, bytes: 26250, sha256: 'a1c84d9bdb9ab29043c58896224d32941783eb821629618416dcb08f12886492' },
]

// ── cli ──────────────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const arg = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const flag = (name) => argv.includes(name)
function die(msg) {
  console.error(`stage-kb-node: ${msg}`)
  process.exit(1)
}
const fmtBytes = (n) => `${(n / 1048576).toFixed(1)} MiB`

// ── hashing / downloading ────────────────────────────────────────────────────────────────────
async function sha256File(file) {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

// A mirror that accepts the request and then stalls mid-body hangs a bare fetch() forever:
// measured on x64-win against hf-mirror.com, node's fetch sat at 0 bytes for 25+ minutes on the
// 914 MB q4 model while `curl -L` on the same URL pulled it at 4.2 MB/s. Abort a transfer that
// produces no byte for STALL_MS, retry, and only then give up — a hang is the one failure mode a
// caller cannot distinguish from slowness.
const STALL_MS = 90_000
const FETCH_ATTEMPTS = 3

async function fetchOnce(url, tmp) {
  const ac = new AbortController()
  let lastByte = Date.now()
  const watchdog = setInterval(() => {
    if (Date.now() - lastByte > STALL_MS) ac.abort()
  }, 10_000)
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ac.signal })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        lastByte = Date.now()
        cb(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(tmp))
  } finally {
    clearInterval(watchdog)
  }
}

async function fetchTo(url, dest, expectedSha256) {
  if (existsSync(dest) && (await sha256File(dest)) === expectedSha256) return { dest, cached: true }
  await mkdir(dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  let lastErr
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      await fetchOnce(url, tmp)
      lastErr = undefined
      break
    } catch (err) {
      lastErr = err
      await rm(tmp, { force: true })
      if (attempt < FETCH_ATTEMPTS) console.warn(`  retry ${attempt}/${FETCH_ATTEMPTS - 1} after ${err.message}`)
    }
  }
  if (lastErr) throw lastErr
  const got = await sha256File(tmp)
  if (got !== expectedSha256) {
    await rm(tmp, { force: true })
    throw new Error(`sha256 mismatch for ${url}\n  expected ${expectedSha256}\n  got      ${got}`)
  }
  await rename(tmp, dest)
  return { dest, cached: false }
}

function tarExtract(tgz, dir) {
  const r = spawnSync('tar', ['-xzf', tgz, '-C', dir, '--strip-components=1'], { encoding: 'utf8' })
  if (r.error) throw new Error(`tar failed to run (${r.error.message}); a system tar is required to unpack an npm tarball`)
  if (r.status !== 0) throw new Error(`tar exited ${r.status}: ${(r.stderr || '').trim()}`)
}

async function walkFiles(root, rel = '', out = []) {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walkFiles(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

// ── package pruning ──────────────────────────────────────────────────────────────────────────
function ortDirs(platform) {
  const [os, arch] = platform.split('-')
  return { os, arch, rel: join('bin', 'napi-v6', os, arch).split('\\').join('/') }
}
function keepFn(pkg, platform) {
  if (pkg.prune === 'ort') {
    const { rel } = ortDirs(platform)
    return (r) => !r.startsWith('bin/napi-v6/') || r.startsWith(`${rel}/`)
  }
  if (pkg.prune === 'tokenizers') {
    const node = `tokenizers.${TOKENIZERS_NODE[platform]}.node`
    return (r) => !/^tokenizers\..+\.node$/.test(r) || r === node
  }
  if (pkg.prune === 'flacjs') {
    // The libflacjs tarball carries doc/ (2.6 MB), tools/, example/, types-compat/, src/ and the dev
    // + wasm dist variants (8.5 MB unpacked). Only the asm.js build and its .mem are loaded.
    return (r) =>
      r === 'LICENSE' || r === 'package.json' ||
      r === 'dist/libflac.min.js' || r === 'dist/libflac.min.js.mem' ||
      r.startsWith('lib/')
  }
  return () => true
}
async function assertPlatformPayload(pkg, dir, platform) {
  if (pkg.prune === 'ort') {
    const { rel } = ortDirs(platform)
    const p = join(dir, rel)
    const n = existsSync(p) ? readdirSync(p).length : 0
    if (!n) throw new Error(`${pkg.name} has no prebuild for --platform ${platform} (expected ${rel}/ with >=1 file)`)
  }
  if (pkg.prune === 'tokenizers') {
    const node = `tokenizers.${TOKENIZERS_NODE[platform]}.node`
    if (!existsSync(join(dir, node))) throw new Error(`${pkg.name} has no ${node} for --platform ${platform}`)
  }
}

async function copyKept(srcDir, destDir, keep) {
  for (const rel of await walkFiles(srcDir)) {
    if (!keep(rel)) continue
    const dst = join(destDir, rel)
    await mkdir(dirname(dst), { recursive: true })
    await cp(join(srcDir, rel), dst)
  }
}

// ── Windows native runtime (VC++ redistributable) ──────────────────────────────────────────────
let _p7za
function path7za() {
  if (_p7za) return _p7za
  const require = createRequire(import.meta.url)
  let p
  try {
    p = require('7zip-bin').path7za
  } catch (err) {
    throw new Error(`缺 7za — 7zip-bin is not installed (${err.message}). Run: pnpm install`)
  }
  if (!p || !existsSync(p)) throw new Error(`缺 7za — 7zip-bin does not expose a usable path7za (${p || 'undefined'})`)
  // pnpm/electron-builder may drop the exec bit on 7zip-bin's data file; restore it rather than
  // failing the whole staging run with an opaque EACCES from spawnSync.
  if (process.platform !== 'win32') {
    try { chmodSync(p, 0o755) } catch { /* best effort; spawn will surface the real error */ }
  }
  _p7za = p
  return p
}

function run7za(args) {
  const r = spawnSync(path7za(), args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error) throw new Error(`7za failed to run (${r.error.message}) — 缺 7za or it is not executable`)
  if (r.status !== 0) throw new Error(`7za ${args[0]} ${args[1]} exited ${r.status}: ${(r.stderr || '').trim()}`)
  return r.stdout || ''
}

/** Offset of the burn payload: right after the first embedded cabinet (its `cbCabinet` is at +8). */
function appendedPayloadOffset(exe) {
  const off = exe.indexOf(Buffer.from('MSCF'))
  if (off < 0) throw new Error('no MSCF cabinet header in the redistributable (unexpected vc_redist layout)')
  const cb = exe.readUInt32LE(off + 8)
  if (!cb) throw new Error('MSCF header has cbCabinet=0 (unexpected vc_redist layout)')
  return off + cb
}

async function extractNativeRuntime(platform, exePath, destDir) {
  const rt = NATIVE_RUNTIME[platform]
  const work = await mkdtemp(join(tmpdir(), 'kb-node-msvc-'))
  try {
    // 1 — UX container (also a clear failure if 7za cannot read the bundle at all).
    run7za(['x', exePath, '-y', `-o${join(work, 'ux')}`])
    // 2 — slice the appended payload.
    const exe = await readFile(exePath)
    const tail = join(work, 'tail.bin')
    await writeFile(tail, exe.subarray(appendedPayloadOffset(exe)))
    const payload = join(work, 'payload')
    run7za(['x', tail, '-y', `-o${payload}`])
    // 3 — the cab that actually carries this architecture's runtime, found by content (not index).
    const marker = `msvcp140.dll_${rt.suffix}`
    let cab
    for (const e of await readdir(payload, { withFileTypes: true })) {
      if (!e.isFile() || !/^a\d+$/.test(e.name)) continue
      const p = join(payload, e.name)
      let listing
      // Not every `aN` is itself a cabinet; `7za l` exits non-zero on the plain payload files.
      try { listing = run7za(['l', p]) } catch { continue }
      if (listing.includes(marker)) { cab = p; break }
    }
    if (!cab) throw new Error(`no cabinet inside ${rt.exe} lists ${marker}`)
    const pick = join(work, 'pick')
    run7za(['e', cab, '-y', `-o${pick}`, ...MSVC_FILES.map((n) => `${n}_${rt.suffix}`)])
    await mkdir(destDir, { recursive: true })
    for (const name of MSVC_FILES) {
      const src = join(pick, `${name}_${rt.suffix}`)
      if (!existsSync(src)) throw new Error(`cabinet for ${marker} is missing ${name}_${rt.suffix}`)
      await cp(src, join(destDir, name))
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function stageMsvc(buildDir, platforms, layout = 'msvc') {
  const targets = platforms.filter((p) => NATIVE_RUNTIME[p])
  let cached = 0
  let downloaded = 0
  for (const platform of targets) {
    const rt = NATIVE_RUNTIME[platform]
    await mkdir(TARBALL_CACHE, { recursive: true })
    const exePath = join(TARBALL_CACHE, rt.exe)
    const got = await fetchTo(rt.url, exePath, rt.sha256)
    if (got.cached) cached++
    else downloaded++
    const destDir = layout === 'msvc' ? join(buildDir, 'msvc', platform) : join(buildDir, platform)
    await extractNativeRuntime(platform, exePath, destDir)
    for (const name of MSVC_FILES) {
      const meta = rt.files[name]
      const p = join(destDir, name)
      const bytes = (await stat(p)).size
      const sha256 = await sha256File(p)
      if (bytes !== meta.bytes || sha256 !== meta.sha256) {
        throw new Error(`msvc/${platform}/${name}: staged ${bytes}B ${sha256} but the pinned table expects ${meta.bytes}B ${meta.sha256}`)
      }
    }
  }
  return { targets: targets.length, cached, downloaded }
}

// ── staging ──────────────────────────────────────────────────────────────────────────────────
const TARBALL_CACHE = join(tmpdir(), 'fatiao-kb-node-tarballs')

async function materialiseFile(dest, pin, reuseDirs) {
  for (const dir of reuseDirs) {
    const cand = join(dir, pin.dest)
    if (existsSync(cand) && (await sha256File(cand)) === pin.sha256) {
      await mkdir(dirname(dest), { recursive: true })
      await cp(cand, dest)
      return 'reused'
    }
  }
  await fetchTo(pin.url, dest, pin.sha256)
  return 'downloaded'
}

async function stageNpm(buildDir, pkg, platform, work) {
  const tgz = join(TARBALL_CACHE, `${pkg.name.replace(/[/@]/g, '_')}-${pkg.version}.tgz`)
  await mkdir(TARBALL_CACHE, { recursive: true })
  await fetchTo(pkg.tarball, tgz, pkg.sha256)
  const extract = join(work, `pkg-${pkg.name.replace(/[/@]/g, '_')}`)
  await rm(extract, { recursive: true, force: true })
  await mkdir(extract, { recursive: true })
  tarExtract(tgz, extract)
  const destDir = join(buildDir, pkg.dest)
  await mkdir(destDir, { recursive: true })
  await copyKept(extract, destDir, keepFn(pkg, platform))
  await assertPlatformPayload(pkg, destDir, platform)
}

async function writeManifest(buildDir, platforms) {
  const files = {}
  let total = 0
  for (const rel of (await walkFiles(buildDir)).sort()) {
    if (rel === 'manifest.json') continue
    const p = join(buildDir, rel)
    const bytes = (await stat(p)).size
    files[rel] = { bytes, sha256: await sha256File(p) }
    total += bytes
  }
  const manifest = {
    schemaVersion: 1,
    script: 'stage-kb-node.mjs',
    scriptVersion: SCRIPT_VERSION,
    platform: platforms.join('+'),
    platforms,
    generatedAt: new Date().toISOString(),
    // Pinned source coordinates: what a reproduction re-downloads from.
    pins: {
      npm: NPM_PACKAGES.map((p) => ({ name: p.name, version: p.version, dest: p.dest, sha256: p.sha256, tarball: p.tarball })),
      files: FILE_PINS.map((p) => ({ dest: p.dest, url: p.url, bytes: p.bytes, sha256: p.sha256 })),
      msvc: platforms.filter((p) => NATIVE_RUNTIME[p]).map((p) => ({
        platform: p,
        exe: NATIVE_RUNTIME[p].exe,
        url: NATIVE_RUNTIME[p].url,
        sha256: NATIVE_RUNTIME[p].sha256,
        suffix: NATIVE_RUNTIME[p].suffix,
        files: NATIVE_RUNTIME[p].files,
      })),
    },
    fileCount: Object.keys(files).length,
    totalBytes: total,
    files,
  }
  await writeFile(join(buildDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

async function publish(buildDir, out) {
  const backup = `${out}.old-${process.pid}`
  const hadOut = existsSync(out)
  if (hadOut) await rename(out, backup)
  try {
    await rename(buildDir, out)
  } catch (err) {
    if (hadOut) await rename(backup, out)
    throw err
  }
  if (hadOut) await rm(backup, { recursive: true, force: true })
}

async function stage({ platforms, out, fresh, fromDirs, msvcOnly }) {
  for (const platform of platforms) {
    if (!PLATFORMS.includes(platform)) die(`unknown --platform "${platform}" (accepted: ${PLATFORMS.join(', ')})`)
  }
  const reuseDirs = fresh ? [] : [out, ...fromDirs].filter(Boolean)
  // Host-owned MSVC staging (#31): --msvc-only writes each Windows platform to
  // <out>/<platform>/ (default out = resources/msvc), replacing that platform
  // dir atomically and leaving sibling platforms untouched.
  if (msvcOnly) {
    const targets = platforms.filter((p) => NATIVE_RUNTIME[p])
    if (!targets.length) die(`--msvc-only needs a Windows platform (got: ${platforms.join(', ')})`)
    await mkdir(out, { recursive: true })
    for (const platform of targets) {
      await mkdir(dirname(out), { recursive: true })
      const buildDir = await mkdtemp(join(dirname(out), '.msvc-stage-'))
      let published = false
      try {
        const one = await stageMsvc(buildDir, [platform], 'host')
        // stageMsvc(host layout) wrote <buildDir>/<platform>/; publish it atomically.
        await publish(join(buildDir, platform), join(out, platform))
        published = true
        console.log(`stage-kb-node --msvc-only: ${platform} → ${join(relative(REPO, out) || out, platform)}`)
        console.log(`  msvc runtime  ${one.targets} platform(s) from ${TARBALL_CACHE} (${one.cached} cached, ${one.downloaded} downloaded)`)
      } finally {
        if (!published) await rm(buildDir, { recursive: true, force: true })
        else await rm(buildDir, { recursive: true, force: true })
      }
    }
    return
  }
  const work = await mkdtemp(join(tmpdir(), 'kb-node-stage-'))
  await mkdir(dirname(out), { recursive: true })
  const buildDir = await mkdtemp(join(dirname(out), '.kb-node-stage-'))
  let published = false
  try {
    let reused = 0
    let downloaded = 0
    if (!msvcOnly) {
      for (const pin of FILE_PINS) {
        const how = await materialiseFile(join(buildDir, pin.dest), pin, reuseDirs)
        if (how === 'reused') reused++
        else downloaded++
      }
      // One keepFn pass per platform, into the SAME build dir: the per-platform natives (ORT
      // bin/napi-v6/<os>/<arch>/, tokenizers.<triple>.node) accumulate, the platform-agnostic ones
      // (wasm codecs, model files) are re-copied identically. That union is what the workshop item
      // needs, because a single item is subscribed from every platform — the installer only ever
      // needs one platform, so the packaging chain keeps passing a single target here.
      for (const pkg of NPM_PACKAGES) {
        for (const platform of platforms) await stageNpm(buildDir, pkg, platform, work)
      }
    }
    const msvc = await stageMsvc(buildDir, platforms)
    const manifest = await writeManifest(buildDir, platforms)
    await publish(buildDir, out)
    published = true
    console.log(`stage-kb-node: ${platforms.join('+')} → ${relative(REPO, out) || out}`)
    console.log(`  files         ${manifest.fileCount} (${fmtBytes(manifest.totalBytes)})`)
    if (!msvcOnly) {
      console.log(`  npm           ${NPM_PACKAGES.length} package(s) from pinned tarballs (cached in ${TARBALL_CACHE})`)
      console.log(`  model files   ${FILE_PINS.length} pinned (${reused} reused, ${downloaded} downloaded)`)
    }
    if (msvc.targets) console.log(`  msvc runtime  ${msvc.targets} platform(s) from ${TARBALL_CACHE} (${msvc.cached} cached, ${msvc.downloaded} downloaded)`)
    else console.log(`  msvc runtime  none for ${platforms.join('+')}`)
    console.log(`  manifest      ${join(relative(REPO, out) || out, 'manifest.json')}`)
  } finally {
    if (!published) await rm(buildDir, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
}

// ── verify / compare ─────────────────────────────────────────────────────────────────────────
async function verify(out, against) {
  const manifestPath = join(out, 'manifest.json')
  if (!existsSync(manifestPath)) die(`no manifest at ${manifestPath} — stage first`)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const problems = []
  const present = new Set(await walkFiles(out))
  present.delete('manifest.json')
  let ok = 0
  for (const [rel, meta] of Object.entries(manifest.files)) {
    if (!present.has(rel)) {
      problems.push(`missing ${rel}`)
      continue
    }
    const p = join(out, rel)
    const bytes = (await stat(p)).size
    if (bytes !== meta.bytes) problems.push(`${rel}: ${bytes} bytes, manifest says ${meta.bytes}`)
    const got = await sha256File(p)
    if (got !== meta.sha256) problems.push(`${rel}: sha256 ${got}, manifest says ${meta.sha256}`)
    else ok++
  }
  for (const rel of present) if (!manifest.files[rel]) problems.push(`unexpected file not in manifest: ${rel}`)

  console.log(`stage-kb-node --verify: ${out}`)
  console.log(`  platform      ${manifest.platform}`)
  console.log(`  files         ${ok}/${manifest.fileCount} match the manifest, ${problems.length} problem(s)`)
  for (const p of problems) console.log(`  - ${p}`)

  if (against) await compareTrees(out, against)
  if (problems.length) process.exit(1)
}

async function compareTrees(a, b) {
  const fa = new Set((await walkFiles(a)).filter((r) => r !== 'manifest.json'))
  const fb = new Set((await walkFiles(b)).filter((r) => r !== 'manifest.json'))
  const onlyA = []
  const onlyB = []
  const differing = []
  let identical = 0
  for (const rel of fa) {
    if (!fb.has(rel)) {
      onlyA.push(rel)
      continue
    }
    const ha = await sha256File(join(a, rel))
    const hb = await sha256File(join(b, rel))
    if (ha === hb) identical++
    else differing.push(rel)
  }
  for (const rel of fb) if (!fa.has(rel)) onlyB.push(rel)
  console.log(`\nstage-kb-node --compare`)
  console.log(`  A = ${a}`)
  console.log(`  B = ${b}`)
  console.log(`  identical     ${identical}`)
  console.log(`  differing     ${differing.length}${differing.length ? `: ${differing.slice(0, 10).join(', ')}` : ''}`)
  console.log(`  only in A     ${onlyA.length}${onlyA.length ? `: ${onlyA.slice(0, 20).join(', ')}` : ''}`)
  console.log(`  only in B     ${onlyB.length}${onlyB.length ? `: ${onlyB.slice(0, 20).join(', ')}` : ''}`)
}

// ── list ─────────────────────────────────────────────────────────────────────────────────────
function list() {
  console.log('accepted --platform targets (from apps/desktop/package.json `package*` + electron-builder*.yml):\n')
  for (const p of PLATFORMS) {
    const { rel } = ortDirs(p)
    console.log(`  ${p.padEnd(13)} onnxruntime-node ${rel}/   tokenizers tokenizers.${TOKENIZERS_NODE[p]}.node`)
  }
  console.log('\npinned npm payload:')
  for (const p of NPM_PACKAGES) {
    console.log(`  ${`${p.name}@${p.version}`.padEnd(38)} → ${p.dest.padEnd(38)} prune=${p.prune}`)
    console.log(`      ${p.sha256}  ${p.tarball}`)
  }
  console.log('\npinned model / OCR / ASR files:')
  for (const f of FILE_PINS) {
    console.log(`  ${f.dest.padEnd(46)} ${String(f.bytes).padStart(10)} B`)
    console.log(`      ${f.sha256}  ${f.url}`)
  }
  console.log('\nWindows VC++ native runtime (vendor/msvc/<platform>/):')
  for (const [platform, rt] of Object.entries(NATIVE_RUNTIME)) {
    console.log(`  ${platform.padEnd(13)} ${rt.exe} (suffix _${rt.suffix})`)
    console.log(`      ${rt.sha256}  ${rt.url}`)
    for (const [name, meta] of Object.entries(rt.files)) {
      console.log(`      ${name.padEnd(22)} ${String(meta.bytes).padStart(9)} B  ${meta.sha256}`)
    }
  }
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────
if (flag('--list')) {
  list()
} else if (flag('--verify')) {
  const out = resolve(arg('--out') ?? DEFAULT_OUT)
  const against = arg('--against')
  await verify(out, against ? resolve(against) : undefined)
} else {
  const rawPlatform = arg('--platform')
  if (!rawPlatform) die('missing --platform (use --list for accepted targets; "all" = every platform, for the workshop item)')
  const platforms = rawPlatform === 'all'
    ? [...PLATFORMS]
    : rawPlatform.split(',').map((s) => s.trim()).filter(Boolean)
  const msvcOnly = flag('--msvc-only')
  const out = resolve(arg('--out') ?? (msvcOnly ? join(APP, 'resources', 'msvc') : DEFAULT_OUT))
  const fromDirs = (arg('--from') ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((p) => resolve(p))
  try {
    await stage({ platforms, out, fresh: flag('--fresh'), fromDirs, msvcOnly })
  } catch (err) {
    console.error(`stage-kb-node: FAILED\n  ${err.message}`)
    process.exit(1)
  }
}
