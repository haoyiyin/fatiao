// tavern/llm.js — the two completion backends the web tavern can talk through.
//
//   'fatiao'  the host's one-shot LLM port (`completeOnce`): Fatiao's currently
//             selected model, zero extra configuration. No streaming (the page
//             shows a waiting state and then the whole reply) and the host caps
//             the output itself.
//   'custom'  any OpenAI-compatible /chat/completions endpoint configured on
//             the page (base URL / API key / model), called directly from this
//             pack with streaming enabled.
//
// Pure ESM, node builtins only (fetch is node 22 global). Both paths throw an
// Error with a human-readable message; server.js turns that into the stream's
// error frame.

/** Overall request budget for one generation. */
const REQUEST_TIMEOUT_MS = 300_000

/** Flatten a role-tagged transcript for the one-shot host port. */
export function flattenForHost(messages, charName, userName) {
  const lines = []
  for (const m of Array.isArray(messages) ? messages : []) {
    const text = contentText(m && m.content)
    if (!text.trim()) continue
    if (m.role === 'user') lines.push(`${userName || 'User'}: ${text}`)
    else if (m.role === 'assistant') lines.push(`${charName || 'Assistant'}: ${text}`)
    else lines.push(text)
  }
  return lines.join('\n\n')
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/**
 * Resolve the request parameters for one generation.
 * Precedence: page settings override > preset params > built-in fallback.
 * Fields that equal the provider default are omitted to stay compatible with
 * picky endpoints.
 */
export function resolveParams(preset, settings, genType) {
  const p = preset && typeof preset.params === 'object' && preset.params ? preset.params : {}
  const s = settings || {}
  const presetMax = num(p.maxTokens) ?? 0
  const maxTokens = num(s.maxTokens) && s.maxTokens > 0 ? s.maxTokens : presetMax > 0 ? presetMax : 1024
  const temperature = num(s.temperature) ?? num(p.temperature) ?? 1
  const topP = num(s.topP) ?? num(p.topP) ?? 1
  const stop = (Array.isArray(p.stop) ? p.stop : []).filter((x) => typeof x === 'string' && x.trim() !== '')
  return { maxTokens, temperature, topP, stop, genType: genType || 'normal' }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  return ''
}

function joinUrl(baseUrl, path) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('还没有填写接口地址')
  if (/\/chat\/completions$/i.test(base)) return base
  return base + '/chat/completions'
}

function friendlyHttpError(status, bodyText) {
  let detail = ''
  try {
    const parsed = JSON.parse(bodyText)
    detail = String(parsed?.error?.message || parsed?.message || '').slice(0, 300)
  } catch {
    detail = String(bodyText || '').replace(/\s+/g, ' ').slice(0, 300)
  }
  const tail = detail ? `：${detail}` : ''
  if (status === 401 || status === 403) return new Error(`接口拒绝了这次请求（${status}），请检查密钥与权限${tail}`)
  if (status === 404) return new Error(`接口地址或模型名不对（404），请检查 base URL 与模型名${tail}`)
  if (status === 429) return new Error(`上游限流了（429），稍后再试${tail}`)
  if (status >= 500) return new Error(`上游出错了（${status}）${tail}`)
  return new Error(`接口返回 ${status}${tail}`)
}

/**
 * Call the host's one-shot LLM port. `hostCall` is the pack bridge's
 * `host.call(name, args)`.
 */
async function completeViaFatiao({ hostCall, preset, settings, system, messages, charName, userName, genType, onDelta }) {
  const params = resolveParams(preset, settings, genType)
  // The host port takes {system, user} only, so the transcript is flattened.
  let user = flattenForHost(messages, charName, userName)
  if (genType === 'continue') {
    user += (user ? '\n\n' : '') + `Continue ${charName || 'the character'}'s last message. Do not repeat text that is already written.`
  }
  if (!user.trim()) user = '(continue)'
  let res
  try {
    res = await hostCall('completeOnce', { system: system || '', user })
  } catch (e) {
    throw new Error(`无法调用发条模型：${e instanceof Error ? e.message : String(e)}`)
  }
  if (!res || res.ok !== true) {
    const code = res && res.code === 'E_NOT_WIRED' ? '发条里还没有可用的模型，请在设置 → 模型里登录或配置一个模型' : '发条模型调用失败'
    throw new Error(`${code}${res && res.message ? `（${res.message}）` : ''}`)
  }
  // The host port is not streaming; surface the finished text as one delta so
  // the page shows it without waiting for the follow-up state refresh.
  const text = String(res.text || '')
  if (text && typeof onDelta === 'function') onDelta(text)
  return { text, stopReason: res.stopReason || 'stop', params }
}

/** Stream one OpenAI-compatible chat completion. */
async function completeViaCustom({ settings, preset, system, messages, genType, onDelta }) {
  const params = resolveParams(preset, settings, genType)
  const url = joinUrl(settings.baseUrl)
  const bodyMessages = []
  if (system && String(system).trim()) bodyMessages.push({ role: 'system', content: String(system) })
  for (const m of Array.isArray(messages) ? messages : []) {
    const text = contentText(m?.content)
    if (!text) continue
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : 'system'
    bodyMessages.push({ role, content: text })
  }
  if (genType === 'continue') {
    bodyMessages.push({ role: 'user', content: 'Continue the last message. Do not repeat text that is already written.' })
  }
  if (bodyMessages.length === 0) throw new Error('这次生成没有任何内容可发送')
  const payload = {
    model: settings.model || '',
    messages: bodyMessages,
    stream: true,
    max_tokens: params.maxTokens,
  }
  // temperature 1 / top_p 1 are provider defaults; omit them unless configured.
  if (params.temperature !== 1) payload.temperature = params.temperature
  if (params.topP !== 1) payload.top_p = params.topP
  if (params.stop.length) payload.stop = params.stop
  if (!payload.model) delete payload.model

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS)
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: ac.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw new Error('请求超时了，稍后重试')
    throw new Error(`连不上接口：${e instanceof Error ? e.message : String(e)}`)
  }

  try {
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw friendlyHttpError(res.status, text)
    }
    const ctype = String(res.headers.get('content-type') || '')
    let text = ''
    let streamError = null
    try {
      if (ctype.includes('text/event-stream') && res.body) {
        const decoder = new TextDecoder()
        let buf = ''
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk, { stream: true })
          let idx
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!line.startsWith('data:')) continue
            const data = line.slice(5).trim()
            if (!data || data === '[DONE]') continue
            let json
            try {
              json = JSON.parse(data)
            } catch {
              continue
            }
            const delta = json?.choices?.[0]?.delta
            const piece = typeof delta?.content === 'string' ? delta.content : contentText(delta?.content)
            const fallback = json?.choices?.[0]?.message?.content
            const out = piece || (typeof fallback === 'string' ? fallback : '')
            if (out) {
              text += out
              if (typeof onDelta === 'function') onDelta(out)
            }
          }
        }
      } else {
        const json = await res.json().catch(() => null)
        if (json && json.error) throw new Error(String(json.error.message || json.error))
        text = contentText(json?.choices?.[0]?.message?.content)
        if (!text) throw new Error('接口返回了空内容')
        if (typeof onDelta === 'function') onDelta(text)
      }
    } catch (e) {
      // A read failure after the headers is a mid-stream cut, not a connect
      // failure — keep whatever the user already saw instead of dropping it
      // and reporting the raw transport error (user-simulation chat M2 / RB-5).
      if (!text.trim()) throw e
      streamError = e
    }
    if (!text.trim()) throw new Error('接口返回了空内容')
    if (streamError) {
      return { text, stopReason: 'aborted', warning: '连接中断，这条回复不完整', params }
    }
    return { text, stopReason: 'stop', params }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Run one generation.
 *
 * @param {object} opts
 * @param {object} opts.settings resolved settings (see settings.js read())
 * @param {object} opts.preset   normalized preset (core/preset.js)
 * @param {string} opts.system   assembled system prompt
 * @param {Array}  opts.messages assembled message list (role/content)
 * @param {string} opts.charName card display name (fatiao flattening)
 * @param {string} opts.userName persona display name
 * @param {string} opts.genType  'normal' | 'continue'
 * @param {(chunk:string)=>void} [opts.onDelta]
 * @param {(name:string,args:unknown)=>Promise<unknown>} opts.hostCall
 */
export async function complete(opts) {
  if (opts.settings && opts.settings.source === 'custom') {
    return completeViaCustom(opts)
  }
  return completeViaFatiao(opts)
}
