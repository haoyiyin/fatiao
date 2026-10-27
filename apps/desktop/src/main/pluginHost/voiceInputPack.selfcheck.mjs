#!/usr/bin/env node
/**
 * pluginHost/voiceInputPack selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/voiceInputPack.selfcheck.mjs [packDir]
 *
 * Plain-node selfcheck (no deps, no TS imports). Verifies the `voice-input`
 * user-level plugin pack manifest + i18n against the strict Zod schema enforced
 * by the host. Reads the pack dir from argv[2], defaulting to
 * $APPDATA/Fatiao/agent/plugins/voice-input. Exits 1 on first failure.
 *
 * Part 1 (this file) covers plugin.json + locales.json. Part 2 (client.js
 * checks) will be appended by another worker.
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packDir =
  process.argv[2] ||
  join(process.env.APPDATA ?? '', 'Fatiao', 'agent', 'plugins', 'voice-input')

// CI / fresh machines: no user pack installed → skip (packDir is a dev-machine
// user plugin, not bundled in repo).
if (!process.argv[2] && !existsSync(packDir)) {
  console.log('SKIP voice-input user pack not installed (CI-safe)')
  process.exit(0)
}

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const TOP_KEYS = new Set([
  'id', 'name', 'description', 'nameEn', 'descriptionEn',
  'version', 'api', 'bricks', 'permissions', 'capabilities', 'pins',
])
const CAP_KEYS = new Set(['composer', 'media'])
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const VERSION_RE = /^\d+\.\d+\.\d+$/
const LOCALE_RE = /^[a-z]{2}$/

function readJson(relPath) {
  return JSON.parse(readFileSync(join(packDir, relPath), 'utf8'))
}

try {
  // ── plugin.json ──
  const manifest = readJson('plugin.json')
  check('plugin.json parses', !!manifest)

  check("plugin.json id === 'voice-input'", manifest.id === 'voice-input')
  check('plugin.json id matches slug regex', ID_RE.test(manifest.id))
  check('plugin.json api === 2', manifest.api === 2)
  check('plugin.json version matches semver regex', VERSION_RE.test(manifest.version))
  check('plugin.json name length ≤ 80', typeof manifest.name === 'string' && manifest.name.length <= 80)
  check('plugin.json nameEn is non-empty string',
    typeof manifest.nameEn === 'string' && manifest.nameEn.length > 0)
  check('plugin.json descriptionEn is non-empty string',
    typeof manifest.descriptionEn === 'string' && manifest.descriptionEn.length > 0)

  check("plugin.json bricks includes 'ui'", Array.isArray(manifest.bricks) && manifest.bricks.includes('ui'))
  check("plugin.json bricks includes 'i18n'", Array.isArray(manifest.bricks) && manifest.bricks.includes('i18n'))
  check('plugin.json bricks length ≤ 4', Array.isArray(manifest.bricks) && manifest.bricks.length <= 4)

  check("plugin.json permissions includes 'net.https'",
    Array.isArray(manifest.permissions) && manifest.permissions.includes('net.https'))

  check("plugin.json capabilities.composer.draft === 'rw'",
    manifest.capabilities?.composer?.draft === 'rw')
  check('plugin.json capabilities.media === true', manifest.capabilities?.media === true)

  check("plugin.json pins['conversation.input.left'] === true",
    manifest.pins?.['conversation.input.left'] === true)

  // strict-schema mirror: top-level keys ⊆ allowed set
  check('plugin.json top-level keys ⊆ allowed schema',
    Object.keys(manifest).every((k) => TOP_KEYS.has(k)))
  check('plugin.json capabilities top-level keys ⊆ {composer,media}',
    manifest.capabilities && Object.keys(manifest.capabilities).every((k) => CAP_KEYS.has(k)))

  // ── locales.json ──
  const locales = readJson('locales.json')
  check('locales.json parses', !!locales)

  const zhKeys = Object.keys(locales.zh ?? {})
  const enKeys = Object.keys(locales.en ?? {})
  check('locales.json zh and en key sets identical',
    zhKeys.length === enKeys.length &&
    zhKeys.every((k) => enKeys.includes(k)) &&
    enKeys.every((k) => zhKeys.includes(k)))

  check('locales.json every value is non-empty string',
    ['zh', 'en'].every((loc) =>
      Object.values(locales[loc] ?? {}).every((v) => typeof v === 'string' && v.length > 0)))

  check('locales.json locale keys match /^[a-z]{2}$/',
    Object.keys(locales).every((k) => LOCALE_RE.test(k)))
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error — ${e?.message ?? e}`)
}

// --- part 2: client.js checks (added in Step 2b) ---

try {
  const clientPath = join(packDir, 'ui', 'client.js')
  let code = ''
  try {
    code = readFileSync(clientPath, 'utf8')
    check('client.js exists at ui/client.js', true)
  } catch (e) {
    check('client.js exists at ui/client.js', false)
    throw e
  }

  // (b) static bans
  check('client.js no top-level import statement', !/^\s*import\s+/m.test(code))
  check('client.js no export statement', !/^\s*export\b/m.test(code))

  function stripComments(src) {
    return src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
  }
  const noComments = stripComments(code)
  check('client.js no require() outside comments', !/\brequire\s*\(/.test(noComments))

  check('client.js no JSX token', !/\bJSX\b/.test(code))
  const hasLineStartLt = code.split('\n').some((l) => /^\s*</.test(l))
  check('client.js no line starting with <', !hasLineStartLt)

  check('client.js body returns (ctx) => { ... }',
    /\breturn\s*\(\s*ctx\s*\)\s*=>/.test(code))

  // (c) constructability — mirror validateClientJs param list
  const ReactStub = {
    useState: (s) => [s, () => {}],
    createElement: () => ({}),
    Fragment: null,
  }
  const AntdStub = {
    Button: () => null,
    message: { error: () => {} },
    AudioOutlined: () => null,
    AudioMutedOutlined: () => null,
    Spin: () => null,
  }
  const StylesStub = { insert: () => {} }
  const noop = () => {}
  const hostStub = { call: noop }
  const harnessStub = {}
  const requireStub = noop
  const processStub = {}
  const BufferStub = {}
  const fetchStub = () => Promise.resolve()
  const fatiaoParamStub = {}

  let factory = null
  let constructErr = null
  try {
    factory = new Function(
      'React', 'antd', 'console', 'styles', 'host', 'harness', 'require',
      'process', 'Buffer', 'fatiao', 'fetch', 'setTimeout', 'setInterval',
      'clearTimeout', 'clearInterval',
      'return (()=>{\n' + code + '\n})()',
    )
  } catch (e) {
    constructErr = e
  }
  check('client.js constructs without SyntaxError', constructErr === null)
  if (constructErr) throw constructErr

  let calls = 0
  const ctx = {
    slots: {
      register: (o) => {
        const known =
          (o && o.name === 'conversation.input.left' && o.id === 'voice-input-mic') ||
          (o && o.name === 'plugin.config' && o.id === 'voice-input')
        if (!known) {
          throw new Error('unexpected register name/id: ' + o?.name + ' / ' + o?.id)
        }
        calls++
        return () => {}
      },
    },
    t: (k) => k,
    chrome: { get: (plugin, seat) => !(seat === 'plugin.config') },
    config: {},
    assets: {
      readCache: async () => ({ ok: false, fatiaoCode: 'E_PLUGIN_ASSET_NOT_FOUND' }),
      writeCache: async () => ({ ok: true, value: 1 }),
    },
    fatiao: { composer: { setDraft: async () => {} } },
    settings: { locale: 'zh' },
  }

  let inner = null
  let applyErr = null
  try {
    inner = factory(
      ReactStub, AntdStub, console, StylesStub, hostStub, harnessStub, requireStub,
      processStub, BufferStub, fatiaoParamStub, fetchStub, noop, noop, noop, noop,
    )
  } catch (e) {
    applyErr = e
  }
  check('client.js factory returns a function (the (ctx)=>{...} half)',
    typeof inner === 'function')
  check('client.js apply() did not throw', applyErr === null)

  let disposer = null
  if (typeof inner === 'function') {
    try {
      disposer = inner(ctx)
    } catch (e) {
      applyErr = e
    }
  }
  check('client.js registered both seats once each (mic + plugin.config)', calls === 2)
  check('client.js returned disposer is a function', typeof disposer === 'function')

  // (d) resample util — static assertions only; Node has no OfflineAudioContext.
  // ponytail: live numeric resample (output length ≈ duration*16000, Float32Array)
  // is verified in Step 4 QA under Chromium.
  const mStart = '// <voice-resample>'
  const mEnd = '// </voice-resample>'
  const si = code.indexOf(mStart)
  const ei = code.indexOf(mEnd)
  check('client.js has voice-resample block markers', si !== -1 && ei !== -1 && ei > si)
  let extracted = ''
  if (si !== -1 && ei !== -1) extracted = code.slice(si + mStart.length, ei).trim()
  let resFn = null
  try {
    // trim: a leading newline after `return` would trigger ASI and yield
    // undefined instead of the function.
    resFn = new Function('return ' + extracted)()
  } catch (e) {
    resErr = e
  }
  check('client.js resample util is a function', typeof resFn === 'function')
  check('client.js resample uses OfflineAudioContext', extracted.includes('OfflineAudioContext'))
  check('client.js resample uses targetRate 16000',
    /targetRate/.test(extracted) && /16000/.test(extracted))
  check('client.js resample creates 1 channel', extracted.includes('new OfflineAudioContext(1'))
  check('client.js resample returns getChannelData(0)', extracted.includes('getChannelData(0)'))
  check('client.js resample has no hand-rolled for/while loops',
    !/\bfor\s*\(/.test(extracted) && !/\bwhile\s*\(/.test(extracted))

  // (e) customCache static contract
  check("client.js env.useCustomCache = true", code.includes('env.useCustomCache = true'))
  check("client.js env.useBrowserCache = false", code.includes('env.useBrowserCache = false'))
  check("client.js env.remoteHost = 'https://huggingface.co/'",
    code.includes("env.remoteHost = 'https://huggingface.co/'"))
  check('client.js CHUNK = 32 * 1024 * 1024', code.includes('CHUNK = 32 * 1024 * 1024'))
  check("client.js dtype: 'q8'", code.includes("dtype: 'q8'"))
  check("client.js model 'Xenova/whisper-small'", code.includes("'Xenova/whisper-small'"))
  check("client.js language: 'chinese'", code.includes("language: 'chinese'"))
  check('client.js chunk_length_s: 30', code.includes('chunk_length_s: 30'))
  check('client.js stride_length_s: 5', code.includes('stride_length_s: 5'))
  check('client.js condition_on_previous_text: false',
    code.includes('condition_on_previous_text: false'))
  check('client.js calls fatiao.composer.setDraft(text)',
    code.includes('fatiao.composer.setDraft(text)'))

  const cStart = '// <voice-collapse>'
  const cEnd = '// </voice-collapse>'
  const csi = code.indexOf(cStart)
  const cei = code.indexOf(cEnd)
  check('client.js has voice-collapse block markers', csi !== -1 && cei !== -1 && cei > csi)
  let collapseFn = null
  let collapseErr = null
  if (csi !== -1 && cei !== -1) {
    try {
      collapseFn = new Function('return ' + code.slice(csi + cStart.length, cei).trim())()
    } catch (e) {
      collapseErr = e
    }
  }
  check('client.js collapseRepeated is a function', typeof collapseFn === 'function')
  check('client.js collapseRepeated extracted without throw', collapseErr === null)
  if (typeof collapseFn === 'function') {
    const looped = '( 詞曲:李文貴 ' + '曲:李文貴 '.repeat(40)
    const out = collapseFn(looped)
    check('collapseRepeated folds the looping 詞曲/曲 credits',
      typeof out === 'string' && out.includes('李文貴') && (out.match(/李文貴/g) || []).length <= 2 && out.length < 40)
    check('collapseRepeated leaves a short unique phrase alone',
      collapseFn('你好世界') === '你好世界')
  }

  const hStart = '// <voice-hallucination>'
  const hEnd = '// </voice-hallucination>'
  const hsi = code.indexOf(hStart)
  const hei = code.indexOf(hEnd)
  check('client.js has voice-hallucination block markers', hsi !== -1 && hei !== -1 && hei > hsi)
  let hallucFn = null
  if (hsi !== -1 && hei !== -1) {
    try {
      hallucFn = new Function('return ' + code.slice(hsi + hStart.length, hei).trim())()
    } catch (_) {}
  }
  check('client.js isCreditsHallucination is a function', typeof hallucFn === 'function')
  if (typeof hallucFn === 'function') {
    check('isCreditsHallucination drops the looping credits line',
      hallucFn('( 詞曲:李文貴 ' + '曲:李文貴 '.repeat(40)) === true)
    check('isCreditsHallucination drops an empty transcript', hallucFn('') === true)
    // Silence must be caught BEFORE the model: Whisper answers digital silence
    // with its YouTube-credits hallucination, which is what the user saw.
    const sStart = '// <voice-silence>'
    const sEnd = '// </voice-silence>'
    const ssi = code.indexOf(sStart)
    const sei = code.indexOf(sEnd)
    check('client.js has voice-silence block markers', ssi !== -1 && sei !== -1 && sei > ssi)
    let silentFn = null
    if (ssi !== -1 && sei !== -1) {
      try {
        silentFn = new Function('return ' + code.slice(ssi + sStart.length, sei).trim())()
      } catch (_) {}
    }
    check('client.js isSilentAudio is a function', typeof silentFn === 'function')
    if (typeof silentFn === 'function') {
      check('isSilentAudio flags digital silence', silentFn(new Float32Array(16000)) === true)
      check('isSilentAudio flags near-2e-34 capture', silentFn(new Float32Array([2e-34, -2e-34, 1e-34])) === true)
      // A live room is silent-enough: measured peak 0.0046 / rms 4.1e-4 on an
      // idle MacBook mic (the value that broke a peak-based gate).
      const room = new Float32Array(1600).fill(0.00041)
      check('isSilentAudio flags an idle room', silentFn(room) === true)
      // Real speech measured rms 0.19 on a synthesized Chinese utterance.
      const speech = new Float32Array(1600).fill(0.19)
      check('isSilentAudio keeps real speech', silentFn(speech) === false)
    }
    check('transcribe path consults the silence gate',
      /isSilentAudio\(audio\)[\s\S]{0,200}micSilent/.test(code))
    const locCheck = JSON.parse(readFileSync(join(packDir, 'locales.json'), 'utf8'))
    check('micSilent locale key present in every locale',
      Object.values(locCheck).every((d) => typeof d?.['error.micSilent'] === 'string' && d['error.micSilent'].length > 0))
    check('isCreditsHallucination keeps a real utterance',
      hallucFn('帮我把这个文件夹里的文件整理成一张表格') === false)
  }

  check('client.js transcribe opts disable cross-chunk prompting',
    code.includes('condition_on_previous_text: false'))
  check('client.js transcribe opts bound n-gram repeats',
    code.includes('no_repeat_ngram_size: 3'))
  check('client.js routes the transcript through polishAndCommit',
    code.includes('await polishAndCommit('))
  // Only a long dictation earns an LLM polish: the call costs 11-27s against an
  // auto-routed model, versus ~4s of local transcription.
  check('client.js defines the 10s polish threshold',
    /const POLISH_MIN_SECONDS = 10\b/.test(code))
  check('client.js measures the capture against the threshold',
    code.includes('audioBuffer.duration >= POLISH_MIN_SECONDS'))
  check('client.js skips polish on a short clip at both call sites',
    (code.match(/, !longEnough\)/g) || []).length === 2)
  check('client.js skips the LLM when asked, keeping the collapse gates',
    /if \(!skipPolish && ctx\.host[\s\S]{0,120}setPhase\('polishing'\)/.test(code))
  check('client.js asks the pack service (ctx.host.call polish)',
    code.includes("ctx.host.call('polish'"))
  check('client.js falls back to the raw transcript when polish fails',
    /polish skipped/.test(code) && !/throw new Error\('polish/.test(code))

  const piIdx = code.indexOf("'.p' + i")
  const metaIdx = code.indexOf('writeCache(name,')
  check('client.js writes .p parts before meta commit',
    piIdx !== -1 && metaIdx !== -1 && piIdx < metaIdx)

  // --- part 3: v2 (options.json, model menu, Alt toggle, icons, cacheFull) ---
  const optsPath = join(packDir, 'options.json')
  let opts = null
  try {
    opts = JSON.parse(readFileSync(optsPath, 'utf8'))
  } catch (_) {}
  check('options.json exists and parses', opts !== null)
  check('options.json has no model field',
    !opts.options.some((o) => o.key === 'model'))
  const scOpt = opts && Array.isArray(opts.options) ? opts.options.find((o) => o.key === 'shortcut') : null
  check('options.json shortcut field is select', scOpt && scOpt.type === 'select')
  check('options.json shortcut choices = [alt,alt+v,off]',
    scOpt && JSON.stringify(scOpt.choices) === JSON.stringify(['alt', 'alt+v', 'off']))
  check('options.json shortcut default = alt', scOpt && scOpt.default === 'alt')

  const locales = JSON.parse(readFileSync(join(packDir, 'locales.json'), 'utf8'))
  check('locales zh/en parity incl. v2 keys',
    JSON.stringify(Object.keys(locales.zh).sort()) === JSON.stringify(Object.keys(locales.en).sort()))
  check('locales has hotkey + cacheFull keys',
    locales.zh['button.tooltip.hotkey'] && locales.zh['error.cacheFull'] &&
    locales.en['button.tooltip.hotkey'] && locales.en['error.cacheFull'])

  check('client.js MODELS: small/base/medium/turbo repos',
    code.includes("'Xenova/whisper-small'") && code.includes("'Xenova/whisper-base'") &&
    code.includes("'Xenova/whisper-medium'") && code.includes("'onnx-community/whisper-large-v3-turbo'"))
  check('client.js MODELS dtypes q8,q8,q8,q4',
    code.includes("dtype: 'q8'") && code.includes("dtype: 'q4'"))
  check('client.js persists model selection in plugin cache (model.sel)',
    code.includes("readCache('model.sel')") && code.includes("writeCache('model.sel'") &&
    code.includes('currentModel === null') && code.includes('currentModel = key'))
  check('client.js resets asrPromise on model change',
    code.includes('lastModelKey !== modelKey') && code.includes('asrPromise = null'))
  check('client.js Alt toggle keydown+keyup listeners',
    code.includes("e.key === 'Alt'") && code.includes("addEventListener('keydown', onKeyDown)") &&
    code.includes("addEventListener('keyup', onKeyUp)") && code.includes('e.preventDefault()'))
  check('client.js reads ctx.config.shortcut with alt fallback',
    code.includes('ctx.config.shortcut') && code.includes("|| 'alt'"))
  check('client.js has alt+v combo branch',
    code.includes("sc === 'alt+v'") && code.includes("e.key.toLowerCase() === 'v'"))
  check('client.js has off disabled branch', code.includes("sc === 'off'"))
  check('client.js tooltip hint switches by shortcut mode',
    code.includes('button.tooltip.hotkeyCombo'))
  check('client.js remove button uses ctx.assets.deleteCache',
    code.includes('assets.deleteCache') && code.includes('config.remove'))
  check('client.js pack tier matches manifest entries by f.path',
    code.includes('manifest.files.some((f) => f && f.path === relPath)'))
  check('client.js cache keys use full remote URL (hub contract)',
    code.includes('/resolve/') && code.includes('https?') &&
    code.includes("'https://huggingface.co/' + repo + '/resolve/main/'") &&
    code.includes("'https://huggingface.co/' + manifest.repo + '/resolve/main/'") &&
    code.includes('NEVER short-circuit here'))
  check('client.js no antd icon references',
    !code.includes('antd.AudioOutlined') && !code.includes('antd.AudioMutedOutlined'))
  check('client.js mic SVG glyph present',
    code.includes("viewBox: '0 0 1024 1024'") && code.includes('fill: fill ||'))
  check('client.js cacheFull warning on E_PLUGIN_ASSET_TOO_LARGE',
    code.includes('E_PLUGIN_ASSET_TOO_LARGE') && code.includes('error.cacheFull'))
  check('client.js disposer removes key listeners',
    code.includes("removeEventListener('keydown'") && code.includes("removeEventListener('keyup'"))
  check('client.js toggleRef assigned after onClick declaration (no TDZ)',
    code.indexOf('const onClick') !== -1 &&
    code.indexOf('const onClick') < code.indexOf('toggleRef = onClick'))

  // --- part 3b: v3 model-list seat (plugin.config) i18n + wiring ---
  check('locales zh has config.bundled/config.download/error.modelNotDownloaded',
    locales.zh['config.bundled'] && locales.zh['config.download'] && locales.zh['error.modelNotDownloaded'])
  check('locales en has config.bundled/config.download/error.modelNotDownloaded',
    locales.en['config.bundled'] && locales.en['config.download'] && locales.en['error.modelNotDownloaded'])
  check('client.js config buttons are icon-only (no text children)',
    code.includes('DL_PATH') && code.includes('RM_PATH') &&
    code.includes("title: t('plugin.voice-input.config.download')") &&
    !code.includes('config.downloaded') && !code.includes('config.using'))
  check("client.js includes name: 'plugin.config'", code.includes("name: 'plugin.config'"))
  check("client.js includes 'config.downloadFailed'", code.includes('config.downloadFailed'))

  // --- part 4: v3 (models serve from pack/cache only; no auto-download) ---
  check('client.js env.allowRemoteModels = false (no network models)',
    code.includes('env.allowRemoteModels = false'))
  check('client.js env.allowLocalModels = true (config-validation contract)',
    code.includes('env.allowLocalModels = true'))
  check('client.js Response bodies use exact-byte copies (pooled Buffer guard)',
    code.includes('toExactArrayBuffer') &&
    code.includes('return new Response(toExactArrayBuffer(res.value))'))
  check('client.js storeFile extracted from put()',
    code.includes('storeFile') && code.includes('await storeFile(key'))
  check('client.js pack tier ordered before readCache assembly',
    code.indexOf('ram.has(key)') < code.indexOf("'models/'") &&
    code.indexOf("'models/'") < code.indexOf('assets.readCache(name)'))
  check("client.js default model fallback is 'base'",
    code.includes(": 'base'"))
  check('client.js references error.modelNotDownloaded',
    code.includes('error.modelNotDownloaded'))
  check('client.js cache hoisted: env.customCache = customCache',
    code.includes('env.customCache = customCache'))
  check('client.js buildCustomCache(assets) called exactly once (hoisted)',
    (code.match(/= buildCustomCache\(assets\)/g) || []).length === 1)

  // --- part 5: v4 synthesized beeps + page-switch discard ---
  check('client.js has beep helper using OscillatorNode',
    code.includes('beep(') && code.includes('OscillatorNode'))
  check('client.js disposer sets disposed = true', code.includes('disposed = true'))
  check('client.js disposed = true set before key-listener removal',
    code.indexOf('disposed = true') !== -1 &&
    code.indexOf('disposed = true') < code.indexOf("removeEventListener('keydown'"))
  check('client.js ≥4 disposed checkpoints',
    (code.match(/if \(disposed\)/g) || []).length >= 4)
  check('client.js beep helper is wrapped in try/catch',
    code.includes('beep') && code.includes('catch'))
  check("client.js calls beep('up') on record start", code.includes("beep('up')"))
  check("client.js calls beep('down') on stop", code.includes("beep('down')"))
  check('client.js switches to transcribing IMMEDIATELY on stop click (spinner always visible)',
    code.indexOf("beep('down')") < code.indexOf("setPhase('transcribing')") &&
    code.indexOf("setPhase('transcribing')") < code.indexOf('activeRecorder.stop()') &&
    (code.match(/setPhase\('transcribing'\)/g) || []).length === 1)
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (part 2) — ${e?.message ?? e}`)
}

// --- part 6: cloud tier contract (OpenAI-compatible /v1/audio/transcriptions) ---

try {
  const opts = readJson('options.json')
  const locales = readJson('locales.json')
  const cloudCode = readFileSync(join(packDir, 'ui', 'client.js'), 'utf8')
  const optByKey = (k) =>
    Array.isArray(opts.options) ? opts.options.find((o) => o.key === k) : null

  // 1. options.json cloud fields: type string + defaults.
  check("options.json cloudBaseUrl is 'string' with default 'https://api.openai.com'",
    optByKey('cloudBaseUrl')?.type === 'string' && optByKey('cloudBaseUrl')?.default === 'https://api.openai.com')
  check("options.json cloudApiKey is 'string' with default ''",
    optByKey('cloudApiKey')?.type === 'string' && optByKey('cloudApiKey')?.default === '')
  check("options.json cloudModel is 'string' with default 'whisper-1'",
    optByKey('cloudModel')?.type === 'string' && optByKey('cloudModel')?.default === 'whisper-1')

  // 2. multipart/form-data markers.
  check('client.js multipart boundary prefix present', cloudCode.includes('multipart/form-data; boundary='))
  check('client.js multipart file part header present',
    cloudCode.includes('Content-Disposition: form-data; name="file"'))
  check('client.js multipart audio.wav filename present', cloudCode.includes('audio.wav'))

  // 3. cloud endpoint + net fetch.
  check('client.js cloud endpoint /v1/audio/transcriptions', cloudCode.includes('/v1/audio/transcriptions'))
  check('client.js cloud posts via net.fetch or window.api.pluginsNetFetch',
    cloudCode.includes('ctx.net.fetch') || cloudCode.includes('window.api.pluginsNetFetch'))

  // 4. cloud model tier: MODELS.cloud + downloadedModelKeys skip + remove guard.
  check('client.js MODELS.cloud = { cloud: true }', cloudCode.includes('cloud: { cloud: true }'))
  check('client.js downloadedModelKeys skips cloud (key === cloud)', cloudCode.includes("if (key === 'cloud')"))
  check('client.js remove button guards cloud (key !== cloud)',
    cloudCode.includes("key !== 'base' && key !== 'cloud'"))

  // 5. cloud bypasses local ONNX pipeline.
  check("client.js ensureEngine early-returns null for cloud",
    cloudCode.includes("if (currentModel === 'cloud') return null"))
  const cloudBranchIdx = cloudCode.indexOf("if (currentModel === 'cloud') {")
  const ensureCallIdx = cloudCode.indexOf('const asr = await ensureEngine()')
  check('client.js onstop cloud branch precedes ensureEngine() call',
    cloudBranchIdx !== -1 && ensureCallIdx !== -1 && cloudBranchIdx < ensureCallIdx)

  // 6. cloud failure resets phase.
  check('client.js error.cloudFailed literal present', cloudCode.includes('error.cloudFailed'))
  check('client.js error.cloudNoKey literal present', cloudCode.includes('error.cloudNoKey'))
  const cloudFailedAt = cloudCode.indexOf('error.cloudFailed')
  check("client.js setPhaseRef('idle') occurs after error.cloudFailed",
    cloudFailedAt !== -1 && cloudCode.slice(cloudFailedAt).includes("setPhaseRef('idle')"))

  // 7. locale parity for cloud keys.
  const cloudLocales = ['config.cloud', 'error.cloudFailed', 'error.cloudNoKey']
  check('locales zh cloud keys present', cloudLocales.every((k) => locales.zh?.[k]))
  check('locales en cloud keys present', cloudLocales.every((k) => locales.en?.[k]))
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (part 6) — ${e?.message ?? e}`)
}

// --- part 7: backend.js polish service ---
try {
  const backendPath = join(packDir, 'backend.js')
  let backendSrc = ''
  try {
    backendSrc = readFileSync(backendPath, 'utf8')
    check('backend.js exists at pack root', true)
  } catch (e) {
    check('backend.js exists at pack root', false)
  }
  check('backend.js exports register(bridge)',
    /export\s+(async\s+)?function\s+register\s*\(/.test(backendSrc))
  check("backend.js registers the 'polish' service",
    /registerService\(\s*['"]polish['"]/.test(backendSrc))
  check("backend.js reaches the host LLM port (completeOnce)",
    /host\.call\(\s*['"]completeOnce['"]/.test(backendSrc))
  check('backend.js returns the original text on any failure',
    /return\s*\{\s*text\s*\}/.test(backendSrc))

  // Behavioural: stub the bridge, drive register(), assert both legs.
  const services = new Map()
  const calls = []
  const bridge = {
    slug: 'voice-input',
    registerService: (name, fn) => services.set(name, fn),
    host: {
      call: async (name, args) => {
        calls.push({ name, args })
        if (name !== 'completeOnce') throw new Error(`unexpected host call ${name}`)
        if (args.user === 'BOOM') throw new Error('provider down')
        if (args.user === 'BUSY') return { ok: false, message: 'busy' }
        return { ok: true, text: '整理后的句子' }
      },
    },
  }
  const mod = await import(pathToFileURL(backendPath).href)
  await mod.register(bridge)
  check('backend.js registered exactly one service', services.size === 1)
  const polish = services.get('polish')
  check('polish service is callable', typeof polish === 'function')

  const okRes = await polish({ text: '  嗯 那个 帮我 整理 一下  ' })
  check('polish returns the LLM text on success', okRes && okRes.text === '整理后的句子')
  check('polish passes the raw text to completeOnce',
    calls.length === 1 && calls[0].args.user === '嗯 那个 帮我 整理 一下')
  check('polish sends a system prompt that forbids commentary',
    typeof calls[0].args.system === 'string' && /ONLY the cleaned text/.test(calls[0].args.system))

  const throwRes = await polish({ text: 'BOOM' })
  check('polish falls back to the original text when the LLM throws',
    throwRes && throwRes.text === 'BOOM')
  const busyRes = await polish({ text: 'BUSY' })
  check('polish falls back to the original text when the LLM answers ok:false',
    busyRes && busyRes.text === 'BUSY')
  const emptyRes = await polish({ text: '   ' })
  check('polish short-circuits an empty transcript without calling the LLM',
    emptyRes && emptyRes.text === '')
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (part 7) — ${e?.message ?? e}`)
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
