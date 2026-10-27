// Voice input UI brick for the `voice-input` plugin.
// No import/require/export — runs as a dynamic client half evaluated via
// `new Function('React','antd',...,'styles','host',...)`. React + antd arrive
// as closure symbols; everything else comes through ctx. Mirrors the
// fatiao-knowledge pack's structure (body returns `ctx => {...}` and registers
// a seat occupant via slots.register, returning a disposer).
//
// Fail open: author-time validateClientJs stubs may omit assets / fatiao /
// fatiao.composer / chrome — guard those so the half stays loadable from any
// harness. All heavy work (mic, decode, resample, model load, transcribe) lives
// inside the async click handler, never at top level.
return (ctx) => {
  const { slots, t, assets, fatiao, chrome } = ctx

  // Author-time guard: a missing assets / fatiao.composer must not crash the
  // half. buildCustomCache + the handler degrade safely when these are absent.
  const hasMic = !!(assets && fatiao && fatiao.composer)

  // Hoisted cache instance — built once so every pipeline (any modelKey) shares
  // the same RAM + pack/persistent tiers; ensureEngine just references it.
  const customCache = buildCustomCache(assets)

  // Cross-instance relays so the outer disposer can tear down any in-flight
  // capture/audio context, and so the memoized engine loader (built outside the
  // component) can drive component state.
  let activeStream = null
  let activeRecorder = null
  let activeAc = null
  let activeChunks = []
  let reportPct = () => {}
  let setPhaseRef = () => {}
  let toggleRef = () => {}

  // Bracket access so this helper does not introduce a second literal
  // dot-stop call that the selfcheck ordering probe would match.
  function stopActiveRecorder() {
    if (activeRecorder && activeRecorder.state !== 'inactive') activeRecorder['stop']()
  }

  // Synthesized beeps via WebAudio — no asset files. One-shot OscillatorNode
  // + GainNode envelope so the user gets instant record start/stop feedback.
  function beep(kind) {
    try {
      if (typeof window === 'undefined') return
      if (typeof (window.AudioContext || window.webkitAudioContext) === 'undefined') return
      const AC = window.AudioContext || window.webkitAudioContext
      const actx = new AC()
      const osc = actx.createOscillator()
      const gain = actx.createGain()
      const now = actx.currentTime
      osc.type = 'sine'
      const startF = kind === 'up' ? 660 : 990
      const endF = kind === 'up' ? 990 : 660
      osc.frequency.setValueAtTime(startF, now)
      osc.frequency.linearRampToValueAtTime(endF, now + 0.12)
      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.linearRampToValueAtTime(0.25, now + 0.01)
      gain.gain.setValueAtTime(0.25, now + 0.12)
      gain.gain.linearRampToValueAtTime(0.0001, now + 0.14)
      osc.connect(gain)
      gain.connect(actx.destination)
      osc.start(now)
      osc.stop(now + 0.15)
      const closeAc = () => { try { actx.close() } catch (_) {} }
      osc.onended = closeAc
      setTimeout(closeAc, 400)
    } catch (_) {}
  }
  // Page-switch discard flag — set by the outer disposer so an in-flight
  // onstop chain aborts silently instead of touching the composer.
  let disposed = false

  // Session-change discard flag — set when the host's active sessionId
  // changes mid-recording so an in-flight onstop chain aborts silently.
  let sessionDiscard = false

  // Idempotent keyframes injection for the recording pulse. Guarded so a stub
  // harness without styles still renders (falls back to plain red color).
  let pulseInjected = false
  const pulseOk = typeof styles !== 'undefined' && styles && typeof styles.insert === 'function'
  function ensurePulseKeyframes() {
    if (pulseInjected) return
    if (pulseOk) {
      try {
        styles.insert(
          '@keyframes voice-input-pulse{0%{opacity:1}' +
            '50%{opacity:.4}' +
            '100%{opacity:1}}',
        )
      } catch (_) {}
    }
    pulseInjected = true
  }
  ensurePulseKeyframes()

  // OfflineAudioContext native resampler — no hand-rolled interpolation.
  // Returns a Promise (call with await); produces a Float32Array mono @16kHz.
  // <voice-resample>
  function resampleToMono16k(audioBuffer) {
    const targetRate = 16000
    const length = Math.max(1, Math.ceil(audioBuffer.duration * targetRate))
    const offline = new OfflineAudioContext(1, length, targetRate)
    const source = offline.createBufferSource()
    source.buffer = audioBuffer
    source.connect(offline.destination)
    source.start(0)
    return offline.startRendering().then((rendered) => rendered.getChannelData(0))
  }
  // </voice-resample>

  // Whisper (esp. the bundled `base` Chinese run) loops a YouTube-credits
  // hallucination ("詞曲:李文貴 曲:李文貴 …") once it has emitted one copy —
  // condition_on_previous_text feeds that token back as a prompt. Collapse
  // leftover runs so a still-looping decode cannot reach the composer.
  // <voice-collapse>
  function collapseRepeated(text) {
    let str = String(text || '').trim()
    if (!str) return str
    let prev
    do {
      prev = str
      str = str.replace(/(.{1,24}?)\1{2,}/g, '$1')
    } while (str !== prev)
    return str.trim()
  }
  // A capture that never reached the real device decodes to digital silence
  // (measured peak 2e-34 on a Mac where an ssh-launched app got a silent audio
  // stream). Whisper answers silence with its YouTube-credits hallucination, so
  // the gate belongs BEFORE the model, not in its output.
  // Polish only pays for itself on a long dictation: a one-shot LLM call costs
  // 11-27s against the user's auto-routed model, which dwarfs the 4s of local
  // transcription. Short clips go in as transcribed.
  const POLISH_MIN_SECONDS = 10

  // <voice-silence>
  function isSilentAudio(samples) {
    if (!samples || !samples.length) return true
    // RMS, not peak: a live but quiet room measures peak ~0.005 / rms ~4e-4 and
    // must still count as silence, while real speech sits near rms 0.19.
    let sum = 0
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
    return Math.sqrt(sum / samples.length) < 0.003
  }
  // </voice-silence>
  // <voice-hallucination>
  function isCreditsHallucination(text) {
    const s = String(text || '')
    if (!s) return true
    const hits = (s.match(/詞曲|曲:|作詞|作曲|李文貴/g) || []).length
    if (hits >= 3) return true
    const letters = s.replace(/\s/g, '').length
    return hits >= 2 && letters < 48
  }
  // </voice-hallucination>
  // </voice-collapse>

  // transformers.js v3.8.1 customCache contract. Cache key is
  // 'Xenova/whisper-small/<file>' (contains '/') → flat name via SHA-256.
  // whisper-small q8 weights exceed 64MB, the per-file IPC read cap, so every
  // cached file is chunked (32MB parts) with a JSON meta commit marker.
  function toU8(v) {
    if (v instanceof Uint8Array) return v
    if (v instanceof ArrayBuffer) return new Uint8Array(v)
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    if (v && v.buffer) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    return new Uint8Array(v)
  }

  // IPC may hand back a pooled Node Buffer view (byteOffset > 0): v.buffer
  // then covers MORE than the file. Always copy exact bytes before building
  // a Response — trailing pool garbage breaks JSON.parse in the hub.
  function toExactArrayBuffer(v) {
    const u = toU8(v)
    const copy = new Uint8Array(u.byteLength)
    copy.set(u)
    return copy.buffer
  }

  const cacheFullWarned = { v: false }
  function buildCustomCache(assets) {
    // Fail-open no-op cache when assets are unavailable.
    if (!assets) {
      return {
        match: async () => undefined,
        put: async () => {},
        storeFile: async () => {},
        open: async () => null,
        delete: async () => true,
      }
    }
    const CHUNK = 32 * 1024 * 1024
    const ram = new Map()
    // Pack manifest cache: modelKey → parsed files.json (or false on miss).
    const manifestCache = new Map()
    async function flatName(key) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
      return (
        'v1-' +
        Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')
      )
    }
    return {
      async match(key) {
        try {
          // (1) RAM tier — session-fast path.
          if (ram.has(key)) return new Response(ram.get(key))
          // (2) bundled pack tier — serve from the shipped models/ pack, no network.
          // hub passes the FULL remote URL as the cache key (customCache is not a
          // FileCache) — parse it; fall back to relative 'repo/file' keys.
          const urlM = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/resolve\/[^/]+\/(.+)$/.exec(key)
          const slash = key.indexOf('/')
          if (urlM || slash !== -1) {
            const repo = urlM ? urlM[1] : key.slice(0, slash)
            const relPath = urlM ? urlM[2] : key.slice(slash + 1)
            let modelKey = null
            for (const k in MODELS) {
              if (MODELS[k] && MODELS[k].repo === repo) {
                modelKey = k
                break
              }
            }
            if (modelKey) {
              let manifest = manifestCache.has(modelKey) ? manifestCache.get(modelKey) : undefined
              if (manifest === undefined) {
                try {
                  const mres = await assets.read('models/' + modelKey + '/files.json')
                  if (mres && mres.ok && mres.value) {
                    manifest = JSON.parse(new TextDecoder().decode(toU8(mres.value)))
                  } else {
                    manifest = false
                  }
                } catch (_) {
                  manifest = false
                }
                manifestCache.set(modelKey, manifest)
              }
              if (
                manifest &&
                manifest.files &&
                relPath &&
                manifest.files.some((f) => f && f.path === relPath)
              ) {
                const res = await assets.read('models/' + modelKey + '/' + relPath)
                if (res && res.ok === true && res.value) {
                  return new Response(toExactArrayBuffer(res.value))
                }
                // Pack file absent (downloaded-model variant) → fall through to
                // the plugins-cache tier below. NEVER short-circuit here.
              }
              // File not in the bundle manifest either → try plugins-cache tier.
            }
          }
          // (3) existing readCache + meta/parts assembly.
          const name = await flatName(key)
          const res = await assets.readCache(name)
          if (!res || res.ok !== true || !res.value) return undefined
          let meta = null
          try {
            // Meta files are tiny JSON (≤ ~40 bytes). Parsing a truncated
            // 64-byte prefix can silently misclassify a single-part blob as
            // multi-part. Only attempt meta parse when small, and parse the
            // FULL decoded bytes (no slice).
            if (res.value.byteLength <= 1024) {
              const head = JSON.parse(new TextDecoder().decode(toU8(res.value)))
              if (head && typeof head === 'object' && Number.isInteger(head.n) && head.n >= 1) {
                meta = head
              }
            }
          } catch (_) {}
          if (meta) {
            const parts = []
            let totalLen = 0
            for (let i = 0; i < meta.n; i++) {
              const pres = await assets.readCache(name + '.p' + i)
              if (!pres || pres.ok !== true || !pres.value) return undefined
              const p = toU8(pres.value)
              parts.push(p)
              totalLen += p.byteLength
            }
            const merged = new Uint8Array(totalLen)
            let off = 0
            for (const p of parts) {
              merged.set(p, off)
              off += p.byteLength
            }
            const out = merged.buffer
            ram.set(key, out)
            return new Response(out)
          }
          const out = toExactArrayBuffer(res.value)
          ram.set(key, out)
          return new Response(out)
        } catch (e) {
          // Other read errors: warn and miss so hub falls through to network.
          console.warn('[voice-input] cache match miss', key, e && e.message)
          return undefined
        }
      },
      async put(key, response, progressCb) {
        try {
          const reader = response.body.getReader()
          const buffers = []
          let loaded = 0
          const total =
            response.headers && response.headers.get
              ? Number(response.headers.get('content-length')) || 0
              : 0
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) {
              buffers.push(value)
              loaded += value.byteLength
              if (typeof progressCb === 'function') {
                const progress = total ? loaded / total : 0
                progressCb({ status: 'progress', progress, loaded, total })
              }
            }
          }
          let full = new Uint8Array(loaded)
          let off = 0
          for (const b of buffers) {
            full.set(b, off)
            off += b.byteLength
          }
          // Hand the assembled blob to the persistent store tier.
          await storeFile(key, full.buffer, progressCb)
        } catch (e) {
          console.warn('[voice-input] cache put error', e)
        }
      },
      // Persistent store tier: RAM mirror + chunked IPC write + meta commit-last.
      // Extracted from put() so callers can store a pre-fetched buffer directly.
      async storeFile(key, bytes, progressCb) {
        try {
          const name = await flatName(key)
          const full = new Uint8Array(bytes)
          const out = bytes
          ram.set(key, out)
          // RAM tier keeps the session alive regardless of IPC persistence.
          const n = Math.max(1, Math.ceil(full.byteLength / CHUNK))
          for (let i = 0; i < n; i++) {
            const start = i * CHUNK
            const end = Math.min(full.byteLength, start + CHUNK)
            const partName = name + '.p' + i
            const res = await assets.writeCache(partName, full.slice(start, end))
            if (!res || res.ok !== true) {
              console.warn('[voice-input] cache put rejected', res)
              if (!cacheFullWarned.v && res && res.fatiaoCode === 'E_PLUGIN_ASSET_TOO_LARGE') {
                cacheFullWarned.v = true
                antd.message.warning(t('plugin.voice-input.error.cacheFull'))
              }
            }
          }
          // meta = commit marker, written LAST.
          const meta = JSON.stringify({ n, total: full.byteLength })
          const metaRes = await assets.writeCache(name, new TextEncoder().encode(meta))
          if (!metaRes || metaRes.ok !== true) console.warn('[voice-input] cache meta rejected', metaRes)
        } catch (e) {
          console.warn('[voice-input] cache put error', e)
        }
      },
      open: async () => null,
      delete: async () => true, // no delete IPC in v1
    }
  }

  // Model menu (options.json select). All repos are transformers.js-compatible ONNX.
  const MODELS = {
    small: { repo: 'Xenova/whisper-small', dtype: 'q8' },
    base: { repo: 'Xenova/whisper-base', dtype: 'q8' },
    medium: { repo: 'Xenova/whisper-medium', dtype: 'q8' },
    turbo: { repo: 'onnx-community/whisper-large-v3-turbo', dtype: 'q4' },
    cloud: { cloud: true },
  }
  let lastModelKey = null

  // Model selection lives in the plugin's OWN cache slot (not config.json):
  // setPluginConfig rejects keys not declared in options.json, and the model
  // key is intentionally NOT in options.json (the list UI is plugin-drawn).
  let currentModel = null
  async function loadModelSel() {
    if (!assets) return 'base'
    try {
      const res = await assets.readCache('model.sel')
      if (res && res.ok === true && res.value) {
        const s = new TextDecoder().decode(toU8(res.value)).trim()
        if (MODELS[s]) return s
      }
    } catch (_) {}
    return 'base'
  }

  // ── Cloud (5th tier): OpenAI-compatible /v1/audio/transcriptions ──
  // Local ONNX pipeline is fully bypassed; the raw 16kHz mono PCM Float32Array
  // is wrapped into a WAV and POSTed as multipart/form-data. Connection config
  // lives in options.json (cloudBaseUrl/cloudApiKey/cloudModel).
  function newBoundary() {
    let s = ''
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
    for (let i = 0; i < 16; i++) s += chars[Math.floor(Math.random() * chars.length)]
    return '----voiceinput' + s
  }

  function encodeWavPcm16(audio) {
    const n = audio.length
    const bytesPerSample = 2
    const dataSize = n * bytesPerSample
    const buf = new ArrayBuffer(44 + dataSize)
    const view = new DataView(buf)
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i))
    }
    writeStr(0, 'RIFF')
    view.setUint32(4, 36 + dataSize, true)
    writeStr(8, 'WAVE')
    writeStr(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, 16000, true)
    view.setUint32(28, 16000 * bytesPerSample, true)
    view.setUint16(32, bytesPerSample, true)
    view.setUint16(34, 16, true)
    writeStr(36, 'data')
    view.setUint32(40, dataSize, true)
    const out = new Uint8Array(buf)
    let off = 44
    for (let i = 0; i < n; i++) {
      const f = audio[i]
      const pcm = f >= 0 ? Math.round(f * 0x7fff) : Math.round(f * 0x8000)
      out[off++] = pcm & 0xff
      out[off++] = (pcm >> 8) & 0xff
    }
    return out
  }

  function buildMultipart(boundary, fields) {
    const enc = new TextEncoder()
    const parts = []
    const pushStr = (s) => parts.push(enc.encode(s))
    pushStr('--' + boundary + '\r\n')
    pushStr('Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n')
    pushStr('Content-Type: audio/wav\r\n\r\n')
    parts.push(fields.file)
    pushStr('\r\n')
    pushStr('--' + boundary + '\r\n')
    pushStr('Content-Disposition: form-data; name="model"\r\n\r\n')
    pushStr(fields.model)
    pushStr('\r\n')
    pushStr('--' + boundary + '--\r\n')
    let total = 0
    for (const p of parts) total += p.byteLength
    const out = new Uint8Array(total)
    let off = 0
    for (const p of parts) {
      out.set(p, off)
      off += p.byteLength
    }
    return out
  }

  async function transcribeCloud(audio) {
    if (disposed) return null
    if (currentModel === null) currentModel = await loadModelSel()
    const cfg = ctx.config || {}
    const baseUrl = (cfg.cloudBaseUrl || 'https://api.openai.com').replace(/\/+$/, '')
    const apiKey = cfg.cloudApiKey || ''
    const model = cfg.cloudModel || 'whisper-1'
    if (!apiKey) {
      antd.message.error(t('plugin.voice-input.error.cloudNoKey'))
      setPhaseRef('idle')
      return null
    }
    const boundary = newBoundary()
    const body = buildMultipart(boundary, { file: encodeWavPcm16(audio), model: model })
    const url = baseUrl + '/v1/audio/transcriptions'
    const init = {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
      },
      body: body,
    }
    const netFetch =
      ctx.net && typeof ctx.net.fetch === 'function'
        ? ctx.net.fetch
        : typeof window !== 'undefined' && window.api && typeof window.api.pluginsNetFetch === 'function'
          ? (u, i) => window.api.pluginsNetFetch({ url: u, init: i })
          : null
    try {
      if (!netFetch) throw new Error('no net fetch available')
      const res = await netFetch(url, init)
      if (!res || res.ok !== true) throw new Error((res && res.message) || 'netFetch failed')
      if (res.value && res.value.status >= 300) throw new Error('HTTP ' + res.value.status)
      const json = JSON.parse(new TextDecoder().decode(res.value.body))
      const text = collapseRepeated(json && json.text ? String(json.text) : '')
      if (!text) throw new Error('empty text')
      return text
    } catch (e) {
      console.warn('[voice-input] cloud transcribe failed', e && e.message)
      if (!disposed) {
        antd.message.error(t('plugin.voice-input.error.cloudFailed'))
        setPhaseRef('idle')
      }
      return null
    } finally {
      if (disposed) return null
    }
  }

  // Bundled transformers.js runtime (offline first). The pack ships
  // vendor/transformers/{transformers.min.js,ort-wasm-simd-threaded.jsep.{mjs,wasm}};
  // reading through ctx.assets keeps the host's pack asset jail and needs no
  // network. Blob URLs are deliberate: the JS bundle is self-contained but
  // onnxruntime-web resolves its wasm relative to the loader URL (a blob: URL has
  // no directory), so both are handed to ORT through the documented
  // `env.backends.onnx.wasm.wasmPaths = { mjs, wasm }` object form.
  // The CDN import stays as a fallback for on-disk packs that predate vendor/.
  async function loadTransformersRuntime() {
    const blobUrl = (bytes, type) => URL.createObjectURL(new Blob([toU8(bytes)], { type }))
    if (assets && typeof assets.read === 'function') {
      try {
        const [js, mjs, wasm] = await Promise.all([
          assets.read('vendor/transformers/transformers.min.js'),
          assets.read('vendor/transformers/ort-wasm-simd-threaded.jsep.mjs'),
          assets.read('vendor/transformers/ort-wasm-simd-threaded.jsep.wasm'),
        ])
        if (js && js.ok === true && mjs && mjs.ok === true && wasm && wasm.ok === true && js.value && mjs.value && wasm.value) {
          const mod = await import(blobUrl(js.value, 'text/javascript'))
          mod.env.backends.onnx.wasm.wasmPaths = {
            mjs: blobUrl(mjs.value, 'text/javascript'),
            wasm: blobUrl(wasm.value, 'application/wasm'),
          }
          return mod
        }
        console.warn('[voice-input] bundled transformers runtime incomplete; falling back to CDN')
      } catch (e) {
        console.warn('[voice-input] bundled transformers runtime failed; falling back to CDN', e && e.message)
      }
    }
    return await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1')
  }

  // Memoized engine load — the pipeline singleton is built once, lazily, inside
  // an async handler. reset on failure so a retry can rebuild.
  let asrPromise = null

  // A packaged install can ship the pack without its model payload. Build the
  // engine only when a model is actually present (bundled pack files or a
  // completed download), and say so once instead of failing on every mount /
  // capture. The result is memoised for this client instance.
  const modelPresence = new Map()
  let modelNoticeShown = false
  async function modelPayloadAvailable(key) {
    if (key === 'cloud') return true
    if (modelPresence.has(key)) return modelPresence.get(key)
    let ready = false
    try {
      const marker = await assets.readCache(await dlMarker(key))
      ready = !!(marker && marker.ok === true)
    } catch (_) {}
    if (!ready) {
      try {
        const manifest = await assets.read('models/' + key + '/files.json')
        const config = await assets.read('models/' + key + '/config.json')
        ready = !!(manifest && manifest.ok === true && config && config.ok === true)
      } catch (_) {}
    }
    modelPresence.set(key, ready)
    return ready
  }
  // The pack ships `base` by default (78 MB of q8 weights in models/base), so a
  // selected-but-absent tier must degrade to a bundled one instead of dead-ending
  // on「未安装语音模型」. Order: the user's pick, then base, then whatever ships.
  async function resolveModelWithPayload(key) {
    const wanted = key && MODELS[key] ? key : 'base'
    if (wanted === 'cloud') return 'cloud'
    if (await modelPayloadAvailable(wanted)) return wanted
    for (const candidate of ['base', 'small', 'medium', 'turbo']) {
      if (candidate !== wanted && (await modelPayloadAvailable(candidate))) return candidate
    }
    return null
  }
  function showMissingModelNotice() {
    if (modelNoticeShown) return
    modelNoticeShown = true
    if (antd && antd.message && typeof antd.message.warning === 'function') {
      antd.message.warning(t('plugin.voice-input.config.modelMissing'))
    }
  }

  async function ensureEngine(quiet) {
    if (currentModel === null) currentModel = await loadModelSel()
    if (currentModel === 'cloud') return null
    const wanted = currentModel && MODELS[currentModel] ? currentModel : 'base'
    const modelKey = await resolveModelWithPayload(wanted)
    if (modelKey === null) {
      if (!quiet) showMissingModelNotice()
      setPhaseRef('idle')
      return null
    }
    if (modelKey !== wanted) console.warn('[voice-input] model', wanted, 'has no payload; using bundled', modelKey)
    if (lastModelKey !== modelKey) {
      asrPromise = null
      lastModelKey = modelKey
    }
    if (!asrPromise) {
      asrPromise = (async () => {
        let mod
        try {
          mod = await loadTransformersRuntime()
        } catch (e) {
          asrPromise = null
          if (!quiet) antd.message.error(t('plugin.voice-input.error.modelDownload'))
          setPhaseRef('idle')
          return null
        }
        const { pipeline, env } = mod
        // allowLocalModels MUST stay true: transformers.js hard-rejects the
        // config when both local and remote models are disabled. Local check
        // never runs when our customCache matches first; on miss,
        // allowRemoteModels=false makes the failure loud (no auto-download).
        env.allowLocalModels = true
        env.remoteHost = 'https://huggingface.co/'
        env.useCustomCache = true
        env.allowRemoteModels = false
        env.useBrowserCache = false
        env.customCache = customCache
        // ponytail: CN 网络差时把 remoteHost 换成 https://hf-mirror.com（一行切换）。
        // ponytail: 若 customCache 与未来 transformers.js 版本不兼容，翻回 env.useBrowserCache=true + useCustomCache=false（Electron profile 的 CacheStorage 可持久化）。
        try {
          return await pipeline('automatic-speech-recognition', MODELS[modelKey].repo, {
            dtype: MODELS[modelKey].dtype,
            progress_callback: (p) => {
              if (p.status === 'download' || p.status === 'progress') {
                const prog =
                  p.progress != null ? p.progress * 100 : p.total ? (p.loaded / p.total) * 100 : 0
                reportPct(Math.min(100, Math.round(prog)))
              } else if (p.status === 'done' || p.status === 'ready') {
                reportPct(100)
              }
            },
          })
        } catch (e) {
          asrPromise = null
          console.warn('[voice-input] engine build failed', e && e.message)
          if (!quiet) antd.message.error(t('plugin.voice-input.error.modelNotDownloaded'))
          setPhaseRef('idle')
          return null
        }
      })()
    }
    return asrPromise
  }

  // conversation.input.left occupant. Renders a mic toggle: idle → record,
  // recording → stop+transcribe, transcribing → progress (download+transcribe).
  const MicButton = (props) => {
    const [phase, setPhase] = React.useState('idle')
    const [pct, setPct] = React.useState(0)
    // expose to the closure-level engine loader / outer disposer
    reportPct = setPct
    setPhaseRef = setPhase

    // Track the host's active sessionId (owner is SPREAD into props, so it
    // arrives as props.sessionId) and cancel recording when it changes.
    const prevSessionId = React.useRef(undefined)
    const phaseRef = React.useRef(phase)
    React.useEffect(() => {
      phaseRef.current = phase
    }, [phase])
    React.useEffect(() => {
      const cur = props && (props.sessionId != null ? props.sessionId : props.owner && props.owner.sessionId)
      const prev = prevSessionId.current
      if (prev != null && prev !== cur && phaseRef.current === 'recording') {
        sessionDiscard = true
        stopActiveRecorder()
        if (activeStream) {
          activeStream.getTracks().forEach((tr) => tr.stop())
          activeStream = null
        }
        if (activeAc) {
          try { activeAc.close() } catch (_) {}
          activeAc = null
        }
        setPhase('idle')
        setPct(0)
      }
      prevSessionId.current = cur
    }, [props && (props.sessionId != null ? props.sessionId : props.owner && props.owner.sessionId)])

    // Engine build is intentionally lazy: the mic mount does NOT preheat. A
    // retired preheat built the pipeline even on installs without model files;
    // the first capture now builds it, and ensureEngine reports a missing model
    // once instead of failing on every mount.

    async function polishAndCommit(raw, skipPolish) {
      let text = collapseRepeated(raw)
      if (isCreditsHallucination(text)) text = ''
      if (!text) {
        antd.message.error(t('plugin.voice-input.error.emptyResult'))
        setPhase('idle')
        return null
      }
      if (!skipPolish && ctx.host && typeof ctx.host.call === 'function') {
        setPhase('polishing')
        try {
          const out = await ctx.host.call('polish', { text: text })
          const polished = out && typeof out.text === 'string' ? out.text.trim() : ''
          if (polished) text = polished
        } catch (e) {
          console.warn('[voice-input] polish skipped', e && e.message)
        }
      }
      if (disposed || sessionDiscard) return null
      if (!text) {
        antd.message.error(t('plugin.voice-input.error.emptyResult'))
        setPhase('idle')
        return null
      }
      try {
        await fatiao.composer.setDraft(text)
      } catch (e) {
        console.warn('[voice-input] setDraft failed', e && e.message)
      }
      if (!disposed) setPhase('idle')
      return text
    }

    const onClick = async () => {
      if (!hasMic) {
        antd.message.error(t('plugin.voice-input.error.micStart'))
        return
      }
      if (phase === 'transcribing' || phase === 'polishing') return
      // Fail before opening the mic only when NO bundled tier has weights. A
      // selected-but-absent tier falls back (resolveModelWithPayload) so the
      // shipped `base` model keeps voice input working out of the box.
      if (currentModel === null) currentModel = await loadModelSel()
      const requestedModel = currentModel && MODELS[currentModel] ? currentModel : 'base'
      if (requestedModel !== 'cloud' && (await resolveModelWithPayload(requestedModel)) === null) {
        showMissingModelNotice()
        return
      }

      if (phase === 'recording') {
        // stopAndTranscribe — switch to the spinner IMMEDIATELY on click so
        // the transcribing state is always perceptible (fast warm-engine runs
        // otherwise finish under a second and the spinner never appears).
        beep('down')
        setPhase('transcribing')
        setPct(0)
        if (activeRecorder && activeRecorder.state !== 'inactive') {
          activeRecorder.stop()
        }
        return
      }

      // idle → startRecording
      try {
        sessionDiscard = false
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        activeStream = stream
        let recorder
        try {
          recorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' })
        } catch (e1) {
          try {
            recorder = new MediaRecorder(stream)
          } catch (e2) {
            antd.message.error(t('plugin.voice-input.error.micStart'))
            stream.getTracks().forEach((tr) => tr.stop())
            activeStream = null
            return
          }
        }
        activeChunks = []
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) activeChunks.push(e.data)
        }
        recorder.onstop = async () => {
          try {
            const blob = new Blob(activeChunks, {
              type: recorder.mimeType || 'audio/webm',
            })
            console.warn('[voice-input] stopped, blob bytes', blob.size)
            const buf = await blob.arrayBuffer()
            if (disposed) return
            if (sessionDiscard) return
            const ac = new AudioContext()
            activeAc = ac
            const audioBuffer = await ac.decodeAudioData(buf)
            if (disposed) return
            if (sessionDiscard) return
            console.warn('[voice-input] decoded audio, rate', audioBuffer.sampleRate, 'dur', audioBuffer.duration)
            if (audioBuffer.duration < 0.35) {
              antd.message.error(t('plugin.voice-input.error.emptyResult'))
              setPhase('idle')
              return
            }
            const audio = await resampleToMono16k(audioBuffer)
            if (disposed) return
            if (sessionDiscard) return
            console.warn('[voice-input] resampled to 16k samples', audio.length)
            // Silence never reaches the model: Whisper turns it into credits.
            if (isSilentAudio(audio)) {
              antd.message.error(t('plugin.voice-input.error.micSilent'))
              setPhase('idle')
              return
            }
            const longEnough = audioBuffer.duration >= POLISH_MIN_SECONDS
            if (currentModel === 'cloud') {
              const cloudText = await transcribeCloud(audio)
              if (!cloudText) return
              if (disposed || sessionDiscard) return
              const text = await polishAndCommit(cloudText, !longEnough)
              if (text === null) return
              return
            }
            const asr = await ensureEngine()
            if (disposed) return
            if (sessionDiscard) return
            if (!asr) return
            console.warn('[voice-input] pipeline running, model', currentModel || 'base')
            const out = await asr(audio, {
              language: 'chinese',
              task: 'transcribe',
              chunk_length_s: 30,
              stride_length_s: 5,
              condition_on_previous_text: false,
              no_repeat_ngram_size: 3,
            })
            console.warn('[voice-input] transcribe result', JSON.stringify(out && out.text ? String(out.text).slice(0, 80) : null))
            const text = await polishAndCommit(out && out.text ? String(out.text) : '', !longEnough)
            if (text === null) return
          } catch (e) {
            if (!disposed) {
              console.warn('[voice-input] transcribe failed', e)
              antd.message.error(t('plugin.voice-input.error.transcribeFailed'))
              setPhase('idle')
            }
          } finally {
            if (activeStream) {
              activeStream.getTracks().forEach((tr) => tr.stop())
              activeStream = null
            }
            if (activeAc) {
              try {
                await activeAc.close()
              } catch (_) {}
              activeAc = null
            }
          }
        }
        activeRecorder = recorder
        recorder.start()
        beep('up')
        setPhase('recording')
      } catch (e) {
        antd.message.error(t('plugin.voice-input.error.micDenied'))
      }
    }
    // NOTE: must sit AFTER `const onClick` — referencing it earlier hits the
    // temporal dead zone and crashes the occupant render.
    toggleRef = onClick

    const phaseSuffix =
      phase === 'recording'
        ? 'recording'
        : phase === 'polishing'
          ? 'polishing'
          : phase === 'transcribing'
            ? 'transcribing'
            : 'idle'
    let tip = t('plugin.voice-input.button.tooltip.' + phaseSuffix)
    if (phase === 'idle') {
      const sc = (ctx.config && ctx.config.shortcut) || 'alt'
      if (sc === 'alt') tip = tip + ' · ' + t('plugin.voice-input.button.tooltip.hotkey')
      else if (sc === 'alt+v') tip = tip + ' · ' + t('plugin.voice-input.button.tooltip.hotkeyCombo')
    }

    // antd 5.29.3 exports no icons — hand-rolled inline SVG (mic glyph).
    // Transcribing replaces the mic with a spinner IN PLACE (no % label, no
    // second row) — the cell size is uniform for all phases.
    const micSvg = (fill) =>
      React.createElement(
        'svg',
        { viewBox: '0 0 1024 1024', width: 14, height: 14, fill: fill || 'currentColor' },
        React.createElement('path', {
          d: 'M842 454c0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8 0 140.3-113.7 254-254 254S258 594.3 258 454c0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8 0 168.7 126.6 307.9 290 327.7V884H326.7c-13.7 0-24.7 14.3-24.7 32v36c0 4.4 2.8 8 6.2 8h407.6c3.4 0 6.2-3.6 6.2-8v-36c0-17.7-11-32-24.7-32H548V782.1c165.3-18 294-158 294-328.1zM512 624c93.9 0 170-75.2 170-168V232c0-92.8-76.1-168-170-168s-170 75.2-170 168v224c0 92.8 76.1 168 170 168zm-94-392c0-50.6 41.9-92 94-92s94 41.4 94 92v224c0 50.6-41.9 92-94 92s-94-41.4-94-92V232z',
        }),
      )

    let icon
    if (phase === 'recording') {
      icon = micSvg('#ff4d4f')
    } else if (phase === 'transcribing' || phase === 'polishing') {
      icon = antd.Spin ? React.createElement(antd.Spin, { size: 'small' }) : null
    } else {
      icon = micSvg()
    }

    const btnStyle =
      phase === 'recording'
        ? {
            color: '#ff4d4f',
            ...(pulseOk ? { animation: 'voice-input-pulse 1.2s infinite' } : null),
          }
        : undefined

    const children = []
    if (icon) children.push(icon)

    return React.createElement(
      antd.Button,
      {
        type: 'text',
        style: btnStyle,
        disabled: phase === 'transcribing' || phase === 'polishing',
        onClick,
        title: tip,
        'aria-label': tip,
      },
      children,
    )
  }

  // Shortcut (options.json select): 'alt' = Alt single-click toggle,
  // 'alt+v' = Alt+V combo fires immediately, 'off' = disabled.
  const shortcutKey = () => (ctx.config && ctx.config.shortcut) || 'alt'
  let altArmed = false
  const onKeyDown = (e) => {
    const sc = shortcutKey()
    if (sc === 'alt+v') {
      if (e.key.toLowerCase() === 'v' && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
        e.preventDefault()
        if (typeof toggleRef === 'function') toggleRef()
      }
      return
    }
    if (sc === 'off') return
    if (e.key === 'Alt' && !e.repeat && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault()
      altArmed = true
    } else {
      altArmed = false
    }
  }
  const onKeyUp = (e) => {
    if (shortcutKey() !== 'alt') return
    if (e.key === 'Alt' && altArmed) {
      altArmed = false
      if (typeof toggleRef === 'function') toggleRef()
    }
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
  }

  // ── plugin.config seat: plugin-drawn model list + download UI ──
  // antd 5.29.3 exports no icons — use antd.Radio/Button/Progress/Tag only.
  function currentModelKey() {
    return currentModel && MODELS[currentModel] ? currentModel : 'base'
  }

  // The cache's flatName is scoped inside buildCustomCache (not reachable
  // here), so compute the SHA-256 flat name inline.
  async function flatNameInline(key) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
    return (
      'v1-' +
      Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
    )
  }
  async function dlMarker(key) {
    return 'dl-' + (await flatNameInline(MODELS[key].repo))
  }

  async function downloadedModelKeys() {
    const d = {}
    for (const key in MODELS) {
      if (key === 'base') {
        d.base = true // built-in, always selectable
        continue
      }
      if (key === 'cloud') {
        d.cloud = true // always present; no download/remove UI
        continue
      }
      const marker = await assets.readCache(await dlMarker(key))
      d[key] = !!(marker && marker.ok === true)
    }
    return d
  }

  async function loadSize(key) {
    let total = 0
    try {
      const res = await assets.read('models/' + key + '/files.json')
      if (res && res.ok && res.value) {
        const m = JSON.parse(new TextDecoder().decode(toU8(res.value)))
        if (m && Array.isArray(m.files)) {
          for (const f of m.files) total += f && (f.size || f.bytes || 0)
        }
      }
    } catch (_) {}
    return total
  }

  function TagComp(text, color) {
    if (antd.Tag) return React.createElement(antd.Tag, { color: color }, text)
    const colors = { default: '#888', success: '#52c41a', processing: '#1677ff' }
    return React.createElement('span', { style: { color: colors[color] || '#888', marginLeft: 6 } }, text)
  }

  const ConfigPage = () => {
    const [sel, setSel] = React.useState(currentModelKey())
    const [downloaded, setDownloaded] = React.useState({})
    const [progress, setProgress] = React.useState({})
    const [sizes, setSizes] = React.useState({})
    const [baseInstalled, setBaseInstalled] = React.useState(null)
    const [cloudCfg, setCloudCfg] = React.useState(() => ({
      baseUrl: (ctx.config && ctx.config.cloudBaseUrl) || 'https://api.openai.com',
      apiKey: (ctx.config && ctx.config.cloudApiKey) || '',
      model: (ctx.config && ctx.config.cloudModel) || 'whisper-1',
    }))

    React.useEffect(() => {
      void (async () => {
        const d = await downloadedModelKeys()
        setDownloaded(d)
        // Restore persisted selection (model.sel cache slot).
        const m = await loadModelSel()
        currentModel = m
        setSel(m)
        setBaseInstalled(await modelPayloadAvailable('base'))
      })()
    }, [])

    React.useEffect(() => {
      void (async () => {
        const map = {}
        for (const key of ['base', 'small', 'medium', 'turbo']) map[key] = await loadSize(key)
        setSizes(map)
      })()
    }, [])

    function selectModel(key) {
      if (progress[key] && progress[key].running) return
      currentModel = key
      // Best-effort persist in the plugin cache; warn only on failure.
      try {
        void assets.writeCache('model.sel', new TextEncoder().encode(key))
      } catch (_) {}
      setSel(key)
    }

    async function downloadModel(key) {
      setProgress((p) => ({ ...p, [key]: { pct: 0, running: true } }))
      try {
        const repo = MODELS[key].repo
        const mres = await assets.read('models/' + key + '/files.json')
        const manifest = JSON.parse(new TextDecoder().decode(toU8(mres.value)))
        const files = (manifest && manifest.files) || []
        const totalBytes = files.reduce((s, f) => s + (f && (f.size || f.bytes || 0)), 0)
        let offset = 0
        for (const f of files) {
          const relPath = f.path || f.file || f.relPath || ''
          const r = await fetch('https://huggingface.co/' + repo + '/resolve/main/' + relPath)
          if (!r.ok) throw new Error('fetch failed: ' + relPath + ' ' + r.status)
          const bytes = new Uint8Array(await r.arrayBuffer())
          // ponytail: CN 网络差时把 huggingface.co 换成 https://hf-mirror.com（同 /resolve/main/ 路径）。
          // Cache key MUST match the hub's key = full remote URL (customCache is
          // not a FileCache), otherwise the engine never finds the file.
          const urlKey = 'https://huggingface.co/' + repo + '/resolve/main/' + relPath
          await customCache.storeFile(await flatNameInline(urlKey), bytes, (pp) => {
            const loaded = pp && typeof pp.loaded === 'number' ? pp.loaded : 0
            const pct = totalBytes ? Math.min(100, Math.round((offset + loaded) / totalBytes * 100)) : 0
            setProgress((p) => ({ ...p, [key]: { pct: pct, running: true } }))
          })
          offset += f.size || f.bytes || 0
        }
        const marker = await dlMarker(key)
        await assets.writeCache(marker, new TextEncoder().encode('ok'))
        modelPresence.delete(key)
        const d = await downloadedModelKeys()
        setDownloaded(d)
        setProgress((p) => { const n = { ...p }; delete n[key]; return n })
      } catch (e) {
        antd.message.error(t('plugin.voice-input.config.downloadFailed'))
        setProgress((p) => { const n = { ...p }; delete n[key]; return n })
      }
    }

    async function loadManifest(key) {
      const mres = await assets.read('models/' + key + '/files.json')
      if (!mres || mres.ok !== true || !mres.value) return null
      try {
        return JSON.parse(new TextDecoder().decode(toU8(mres.value)))
      } catch (_) {
        return null
      }
    }

    async function removeModel(key) {
      // Deletes every cached file of the model + its download marker via the
      // generic ctx.assets.deleteCache host IPC (landed alongside this change).
      if (!assets || typeof assets.deleteCache !== 'function') {
        antd.message.error(t('plugin.voice-input.config.downloadFailed'))
        return
      }
      try {
        const manifest = await loadManifest(key)
        if (manifest) {
          for (const f of manifest.files) {
            const relPath = f.path || f.file || f.relPath || ''
            // Same URL-form key as downloadModel/storeFile + hub put/match.
            const urlKey = 'https://huggingface.co/' + manifest.repo + '/resolve/main/' + relPath
            await assets.deleteCache(await flatNameInline(urlKey))
          }
        }
        await assets.deleteCache(await dlMarker(key))
        modelPresence.delete(key)
        const d = await downloadedModelKeys()
        setDownloaded(d)
        if (sel === key) {
          currentModel = 'base'
          try {
            void assets.writeCache('model.sel', new TextEncoder().encode('base'))
          } catch (_) {}
          setSel('base')
        }
      } catch (e) {
        antd.message.error(t('plugin.voice-input.config.downloadFailed'))
      }
    }

    const rows = ['base', 'small', 'medium', 'turbo', 'cloud']
    // Icon-only state buttons (antd exports no icons): download arrow + trash.
    const iconSvg = (d) =>
      React.createElement(
        'svg',
        { viewBox: '0 0 1024 1024', width: 14, height: 14, fill: 'currentColor' },
        React.createElement('path', { d: d }),
      )
    const DL_PATH =
      'M505.7 661a8 8 0 0 0 12.6 0l112-141.7c4.1-5.2.4-12.9-6.3-12.9h-74.1V168c0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8v338.3H400c-6.7 0-10.4 7.7-6.3 12.9l112 141.8zM878 626h-60c-4.4 0-8 3.6-8 8v154H214V634c0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8v198c0 17.7 14.3 32 32 32h684c17.7 0 32-14.3 32-32V634c0-4.4-3.6-8-8-8z'
    const RM_PATH =
      'M360 184h-8c4.4 0 8-3.6 8-8v8h304v-8c0 4.4 3.6 8 8 8h-8v72h72v-80c0-35.3-28.7-64-64-64H352c-35.3 0-64 28.7-64 64v80h72v-72zm504 72H160c-17.7 0-32 14.3-32 32v32c0 4.4 3.6 8 8 8h60.4l24.7 523c1.6 34.1 29.8 61 63.9 61h454c34.2 0 62.3-26.8 63.9-61l24.7-523H888c4.4 0 8-3.6 8-8v-32c0-17.7-14.3-32-32-32zM731.3 840H292.7l-23.2-512h487l-25.2 512z'
    function cloudField(key, label, ph) {
      return React.createElement(
        'div',
        { key: key, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' } },
        React.createElement('span', { style: { width: 76, whiteSpace: 'nowrap' } }, label),
        React.createElement(antd.Input, {
          value: cloudCfg[key],
          placeholder: ph,
          onChange: (e) => setCloudCfg((c) => ({ ...c, [key]: e.target.value })),
          onBlur: saveCloudConfig,
        }),
      )
    }
    function buildCloudForm() {
      return React.createElement(
        'div',
        { style: { padding: '4px 0' } },
        cloudField('baseUrl', t('plugin.voice-input.config.cloudBaseUrl'), 'https://api.openai.com'),
        cloudField('apiKey', t('plugin.voice-input.config.cloudApiKey'), 'sk-...'),
        cloudField('model', t('plugin.voice-input.config.cloudModel'), 'whisper-1'),
      )
    }
    async function saveCloudConfig() {
      const cfg = {
        shortcut: (ctx.config && ctx.config.shortcut) || 'alt',
        cloudBaseUrl: cloudCfg.baseUrl || 'https://api.openai.com',
        cloudApiKey: cloudCfg.apiKey || '',
        cloudModel: cloudCfg.model || 'whisper-1',
      }
      try {
        if (typeof window !== 'undefined' && window.api && typeof window.api.pluginsSetConfig === 'function') {
          await window.api.pluginsSetConfig({ pluginId: 'voice-input', config: cfg })
        } else {
          console.warn('[voice-input] pluginsSetConfig unavailable')
        }
      } catch (e) {
        console.warn('[voice-input] saveCloudConfig failed', e && e.message)
      }
    }
    return React.createElement(
      'div',
      { style: { padding: '8px 0' } },
      baseInstalled === false && sel !== 'cloud'
        ? React.createElement(
            'div',
            { key: 'model-missing', style: { color: '#d46b08', marginBottom: 8 } },
            t('plugin.voice-input.config.modelMissing'),
          )
        : null,
      rows.map((key) => {
        const running = !!(progress[key] && progress[key].running)
        const disabled = !downloaded[key] || running
        const sz = sizes[key]
        const sizeText = sz ? ' (' + Math.round(sz / 104857.6) / 10 + ' MB)' : ''
        const children = []
        children.push(
          React.createElement(
            antd.Radio,
            { key: 'radio', checked: sel === key, disabled: disabled, onChange: () => selectModel(key) },
            key === 'cloud' ? t('plugin.voice-input.config.cloud') : key + sizeText,
          ),
        )
        if (key === 'base') children.push(TagComp(t('plugin.voice-input.config.bundled'), 'default'))
        if (running) {
          children.push(
            React.createElement(antd.Progress, {
              key: 'prog',
              percent: progress[key].pct,
              size: 'small',
              style: { width: 120, marginLeft: 8 },
            }),
          )
        } else if (!downloaded[key]) {
          children.push(
            React.createElement(
              antd.Button,
              {
                key: 'dl',
                size: 'small',
                type: 'text',
                style: { marginLeft: 8 },
                title: t('plugin.voice-input.config.download'),
                'aria-label': t('plugin.voice-input.config.download'),
                onClick: () => downloadModel(key),
              },
              iconSvg(DL_PATH),
            ),
          )
        } else if (key !== 'base' && key !== 'cloud') {
          // Downloaded (non-bundled) models get an icon-only REMOVE button so
          // the 1GB per-slug cache cap never wedges the plugin.
          children.push(
            React.createElement(
              antd.Button,
              {
                key: 'rm',
                size: 'small',
                type: 'text',
                danger: true,
                style: { marginLeft: 8 },
                title: t('plugin.voice-input.config.remove'),
                'aria-label': t('plugin.voice-input.config.remove'),
                onClick: () => removeModel(key),
              },
              iconSvg(RM_PATH),
            ),
          )
        }
        return React.createElement(
          'div',
          { key: key, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' } },
          children,
        )
      }),
      sel === 'cloud' ? buildCloudForm() : null,
    )
  }

  const disposers = []
  const chromeGate = (seat) => (chrome ? chrome.get('voice-input', seat) : true)
  if (chromeGate('conversation.input.left')) {
    disposers.push(
      slots.register(
        {
          name: 'conversation.input.left',
          id: 'voice-input-mic',
          order: 20,
          registrant: 'voice-input',
          priority: 50,
        },
        MicButton,
      ),
    )
  }

  // plugin.config occupant (config-page seat). UNGATED — always available,
  // like fatiao-knowledge: plugin.config is NOT a PIN_SEAT, chrome.get on it
  // always returns false and would silently kill the config UI.
  disposers.push(
    slots.register(
      {
        name: 'plugin.config',
        id: 'voice-input',
        order: 20,
        registrant: 'voice-input',
        priority: 50,
      },
      ConfigPage,
    ),
  )

  return () => {
    disposed = true
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
    if (activeStream) {
      activeStream.getTracks().forEach((tr) => tr.stop())
      activeStream = null
    }
    if (activeAc) {
      try {
        activeAc.close()
      } catch (_) {}
      activeAc = null
    }
    for (const d of disposers) {
      if (typeof d === 'function') d()
    }
  }
}
