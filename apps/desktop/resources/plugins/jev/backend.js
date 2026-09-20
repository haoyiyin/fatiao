// jev/backend.js — TypeSafe Jev (System One) decision tools.
//
// Pure ESM register(bridge), loaded by the host via pathToFileURL. Runs in the
// main process; stdlib fetch only, no host services. Provider + API key live in
// dataRoot/agent/plugins/jev/config.json (written by the host config page).
//
// Tools (native, declared in tools.json):
//   decide — one or many typed questions (choice / score / noul) against a state
//   noul   — sugar for a single yes/no question
//
// No capability gate: instance tools (`plugin.jev.*`) are Stage-1 exempt once
// the pack is enabled. The key never leaves config.json and is never logged.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SLUG = 'jev'

const DEFAULTS = {
  provider: 'typesafe',
  'api-key': '',
  model: '',
  'custom-endpoint': '',
  'cloudflare-account-id': '',
  'timeout-ms': 60_000,
}

// Request/response shape is TypeSafe's `{state, questions}` everywhere except
// Cloudflare, which wraps the payload in `{model, input}` and returns it under
// `result`.
export const PROVIDERS = {
  typesafe: {
    label: 'TypeSafe 官方',
    url: () => 'https://api.typesafe.ai/v1/systemone',
    model: 'jev-latest',
  },
  openrouter: {
    label: 'OpenRouter',
    url: () => 'https://openrouter.ai/api/v1/systemone',
    model: 'jev-1.13',
  },
  vercel: {
    label: 'Vercel AI Gateway',
    url: () => 'https://ai-gateway.vercel.sh/typesafe/v1/systemone',
    model: 'typesafe-ai/jev',
  },
  cloudflare: {
    label: 'Cloudflare Workers AI',
    url: (c) =>
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(String(c['cloudflare-account-id'] || ''))}/ai/run`,
    model: 'typesafe/jev',
    wrap: true,
  },
  custom: {
    label: '自定义接口',
    url: (c) => String(c['custom-endpoint'] || ''),
    model: '',
  },
}

function num(v, fallback, min, max) {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

export function readConfig(dataRoot = process.env['FATIAO_DATA_ROOT'] || '', slug = SLUG) {
  const cfg = { ...DEFAULTS }
  if (!dataRoot) return cfg
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, 'agent', 'plugins', slug, 'config.json'), 'utf-8'))
    for (const k of Object.keys(DEFAULTS)) if (raw[k] !== undefined) cfg[k] = raw[k]
  } catch {
    /* first run: no config.json yet */
  }
  return cfg
}

export function resolveTarget(cfg) {
  const name = String(cfg.provider || 'typesafe')
  const p = PROVIDERS[name]
  if (!p) throw new Error(`未知的 provider：${name}（可选 typesafe/openrouter/vercel/cloudflare/custom）`)
  // FATIAO_JEV_ENDPOINT forces one endpoint for every provider (selfcheck and
  // behind-a-proxy setups); the provider still supplies wrap/model defaults.
  const override = String(process.env['FATIAO_JEV_ENDPOINT'] || '').trim()
  const url = override || String(p.url(cfg) || '').trim()
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(
      name === 'custom'
        ? 'provider=custom 需要先在插件配置页填写 custom-endpoint（完整请求地址，http/https）'
        : `provider=${name} 的接口地址无效`,
    )
  }
  const key = String(cfg['api-key'] || '').trim()
  if (!key && name !== 'custom') {
    throw new Error(`未配置 Jev API Key（${p.label}）：打开 插件 → Jev 判断 → 配置，填入 api-key`)
  }
  if (name === 'cloudflare' && !String(cfg['cloudflare-account-id'] || '').trim()) {
    throw new Error('provider=cloudflare 需要在插件配置页填写 cloudflare-account-id')
  }
  return {
    name,
    label: p.label,
    url,
    key,
    model: String(cfg.model || '').trim() || p.model,
    wrap: !!p.wrap,
    timeout: num(cfg['timeout-ms'], 60_000, 1_000, 300_000),
  }
}

/** Parse + validate the questions argument. Accepts a JSON string or object. */
export function coerceQuestions(raw) {
  let obj = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch (e) {
      throw new Error(`questions 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('questions 必须是 {"<id>": {type, instructions, criteria?}} 对象（JSON 字符串）')
  }
  const ids = Object.keys(obj)
  if (ids.length === 0) throw new Error('questions 至少要有 1 题')
  for (const id of ids) {
    const q = obj[id]
    if (!q || typeof q !== 'object' || Array.isArray(q)) throw new Error(`questions.${id} 必须是对象`)
    if (q.type !== 'choice' && q.type !== 'score' && q.type !== 'noul') {
      throw new Error(`questions.${id}.type 必须是 choice | score | noul`)
    }
    if (typeof q.instructions !== 'string' || !q.instructions.trim()) {
      throw new Error(`questions.${id}.instructions 必填（用一句话说明要判断什么）`)
    }
    if (q.type === 'choice') {
      const c = q.criteria
      if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).length === 0) {
        throw new Error(`questions.${id}.criteria 必须是 {选项: 释义} 对象（choice）`)
      }
    } else if (q.type === 'score') {
      const c = q.criteria
      if (!Array.isArray(c) || c.length < 2 || c.length > 10) {
        throw new Error(`questions.${id}.criteria 必须是 2–10 项有序等级数组（score）`)
      }
    }
  }
  return obj
}

function httpError(status, raw) {
  let detail = (raw || '').slice(0, 300)
  try {
    const j = JSON.parse(raw)
    detail = j.error?.message || j.error || j.message || j.detail || detail
  } catch {
    /* keep raw text */
  }
  const base = `Jev 调用失败（HTTP ${status}）`
  if (status === 401 || status === 403) {
    return `${base}：API Key 无效或无权限，检查插件配置页的 provider 与 api-key 是否匹配`
  }
  if (status === 429) return `${base}：限流或余额不足，稍后重试；${detail}`
  return `${base}：${detail}`
}

export async function callJev(cfg, args) {
  const state = args?.state
  if (typeof state !== 'string' || !state.trim()) {
    throw new Error('state 必填：要判断的材料（文本，或结构化场景下的 JSON 字符串）')
  }
  const questions = coerceQuestions(args?.questions)
  const target = resolveTarget(cfg)
  const model = (typeof args?.model === 'string' && args.model.trim()) || target.model

  const payload = target.wrap
    ? { model, input: { state, questions } }
    : { state, questions, ...(model ? { model } : {}) }

  let res
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(target.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(target.key ? { Authorization: `Bearer ${target.key}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(target.timeout),
      })
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new Error(`Jev 调用超时（${target.timeout}ms）：缩短 state 或提高配置页的 timeout-ms`)
      }
      throw new Error(`Jev 请求失败（${target.label}）：${e instanceof Error ? e.message : String(e)}`)
    }
    // Gateways answer 502/503/504 on transient upstream hiccups; one retry is
    // cheap (Jev is sub-second) and saves the agent from a spurious failure.
    if (attempt === 0 && (res.status === 502 || res.status === 503 || res.status === 504)) {
      await new Promise((r) => setTimeout(r, 600))
      continue
    }
    break
  }

  const raw = await res.text()
  if (!res.ok) throw new Error(httpError(res.status, raw))

  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error(`Jev 响应不是 JSON（HTTP ${res.status}）：${raw.slice(0, 200)}`)
  }
  if (data && data.success === false) {
    const msg =
      Array.isArray(data.errors) && data.errors.length
        ? data.errors.map((x) => x?.message || JSON.stringify(x)).join('; ')
        : 'unknown error'
    throw new Error(`Jev 调用失败（Cloudflare）：${msg}`)
  }
  const body = target.wrap && data && typeof data === 'object' && data.result ? data.result : data
  if (!body || typeof body !== 'object' || !body.answers) {
    throw new Error(`Jev 响应缺少 answers：${String(raw).slice(0, 200)}`)
  }
  return { model: body.model ?? model, answers: body.answers, usage: body.usage ?? null }
}

async function toolDecide(args) {
  const out = await callJev(readConfig(), args)
  return JSON.stringify(out, null, 2)
}

async function toolNoul(args) {
  const question = typeof args?.question === 'string' ? args.question.trim() : ''
  if (!question) throw new Error('question 必填：一句是非问题，例如 "Is this a refund request?"')
  const out = await callJev(readConfig(), {
    state: args?.state,
    model: args?.model,
    questions: { answer: { type: 'noul', instructions: question } },
  })
  const p = out.answers?.answer?.noul
  return JSON.stringify(
    { noul: typeof p === 'number' ? p : null, model: out.model, usage: out.usage },
    null,
    2,
  )
}

export function register(bridge) {
  bridge.registerTool('decide', toolDecide)
  bridge.registerTool('noul', toolNoul)
}
