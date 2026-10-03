// phone/numbers.js — the pack's number pool (<dataDir>/numbers.json).
//
// A "number" is one row, and the row is the account: which virtual number sends, which
// one receives, and what it is allowed to do. Multiple numbers live side by side (that
// is the point of the feature), so every record in store.js carries a numberId and every
// tool call resolves its `from` through findNumber() below — never through module state.
//
// One Twilio account holds them all, so there is no secret in this file and the whole
// pool is safe to show in the UI.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from './i18n.js'

/** A hard cap keeps a runaway sync from growing an unbounded picker. */
export const MAX_NUMBERS = 50

export function numbersFile(dataRoot) {
  return dataRoot ? join(dataRoot, 'agent', 'plugins', 'agent-phone', 'data', 'numbers.json') : null
}

export function writeJsonAtomic(file, value) {
  const dir = join(file, '..')
  const tmp = `${file}.tmp`
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf-8')
  renameSync(tmp, file)
}

function readJson(file, fallback) {
  if (!file || !existsSync(file)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback
    return parsed
  } catch {
    return fallback
  }
}

/**
 * `+8613800138000` from anything close: spaces, dashes, parens, `00` prefix, a leading
 * `tel:`. Returns null when there are no digits at all — the caller reports that, we never
 * fabricate a number.
 */
export function normalizePhone(input) {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  let s = raw.replace(/^tel:/i, '').replace(/[\s\-().]/g, '')
  if (s.startsWith('00')) s = `+${s.slice(2)}`
  if (!s.startsWith('+')) s = `+${s}`
  if (!/^\+\d{6,17}$/.test(s)) return null
  return s
}

export function readNumbers(dataRoot) {
  const raw = readJson(numbersFile(dataRoot), null)
  const rows = Array.isArray(raw?.numbers) ? raw.numbers : []
  const clean = rows
    .filter((r) => r && typeof r === 'object' && typeof r.phone === 'string')
    .slice(0, MAX_NUMBERS)
    .map((r) => ({
      id: String(r.id ?? ''),
      phone: r.phone,
      label: typeof r.label === 'string' ? r.label : '',
      enabled: r.enabled === undefined ? true : !!r.enabled,
      isDefault: !!r.isDefault,
      canSms: r.canSms === undefined ? true : !!r.canSms,
      canCall: r.canCall === undefined ? true : !!r.canCall,
      bridgeTo: typeof r.bridgeTo === 'string' ? r.bridgeTo : '',
      source: r.source === 'sync' ? 'sync' : 'manual',
      createdAt: Number.isFinite(r.createdAt) ? r.createdAt : 0,
    }))
    .filter((r) => r.id && r.phone)
  const nextNum = Number.isFinite(raw?.nextNum) && raw.nextNum > 0 ? Math.floor(raw.nextNum) : clean.length + 1
  return { numbers: clean, nextNum }
}

export function listNumbers(dataRoot) {
  const { numbers } = readNumbers(dataRoot)
  return numbers.slice().sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
    return (a.createdAt || 0) - (b.createdAt || 0)
  })
}

/**
 * Resolve a reference to a row: an id, a phone number (in any spelling), `default`/empty
 * (the default row), or — when nothing is marked default and exactly one row is usable —
 * that single row, so a one-number setup never has to be told which number to use.
 */
export function findNumber(dataRoot, ref) {
  const rows = listNumbers(dataRoot)
  if (!rows.length) return null
  const wanted = String(ref ?? '').trim()
  if (wanted && wanted !== 'default') {
    const byId = rows.find((r) => r.id === wanted)
    if (byId) return byId
    const phone = normalizePhone(wanted)
    if (phone) {
      const byPhone = rows.find((r) => r.phone === phone || r.phone.endsWith(phone.slice(1)))
      if (byPhone) return byPhone
    }
    return null
  }
  const def = rows.find((r) => r.isDefault && r.enabled)
  if (def) return def
  const usable = rows.filter((r) => r.enabled)
  if (usable.length === 1) return usable[0]
  const anyDefault = rows.find((r) => r.isDefault)
  return anyDefault ?? null
}

function persist(dataRoot, rows, nextNum) {
  writeJsonAtomic(numbersFile(dataRoot), { numbers: rows, nextNum })
}

/**
 * 清空号码池并把编号复位到起点（下一个号 = n1），返回被清掉的行。
 * 无条件写盘：即使池已被「移除」清空，陈旧的 nextNum 也必须回落 —— 否则「清除配置」之后
 * 新加的号会得到 n3 这种编号，而不是回到刚装好的 n1。
 */
export function clearNumbers(dataRoot) {
  if (!dataRoot) return []
  const { numbers } = readNumbers(dataRoot)
  persist(dataRoot, [], 1)
  return numbers
}

export function addNumber(dataRoot, input, locale = 'zh') {
  const phone = normalizePhone(input?.phone)
  if (!phone) {
    return { ok: false, message: t('err.poolBadPhone', { number: input?.phone ?? '' }, locale) }
  }
  const { numbers, nextNum } = readNumbers(dataRoot)
  if (numbers.length >= MAX_NUMBERS) {
    return { ok: false, message: t('err.poolFull', { max: MAX_NUMBERS }, locale) }
  }
  const dup = numbers.find((r) => r.phone === phone)
  if (dup) return { ok: false, message: t('err.poolDup', { phone, label: dup.label || dup.id }, locale) }
  const row = {
    id: `n${nextNum}`,
    phone,
    label: typeof input?.label === 'string' ? input.label.slice(0, 60) : '',
    enabled: input?.enabled === undefined ? true : !!input.enabled,
    isDefault: numbers.length === 0 ? true : !!input?.isDefault,
    canSms: input?.canSms === undefined ? true : !!input.canSms,
    canCall: input?.canCall === undefined ? true : !!input.canCall,
    bridgeTo: input?.bridgeTo ? normalizePhone(input.bridgeTo) ?? '' : '',
    source: input?.source === 'sync' ? 'sync' : 'manual',
    createdAt: Date.now(),
  }
  numbers.push(row)
  persist(dataRoot, numbers, nextNum + 1)
  return { ok: true, row }
}

export function updateNumber(dataRoot, id, patch, locale = 'zh') {
  const { numbers, nextNum } = readNumbers(dataRoot)
  const idx = numbers.findIndex((r) => r.id === String(id ?? ''))
  if (idx < 0) return { ok: false, message: t('err.noNumberId', { id: id ?? '' }, locale) }
  const row = { ...numbers[idx] }
  if (patch?.label !== undefined) row.label = String(patch.label).slice(0, 60)
  if (patch?.bridgeTo !== undefined) {
    const b = patch.bridgeTo ? normalizePhone(patch.bridgeTo) : ''
    if (patch.bridgeTo && !b) return { ok: false, message: t('err.badBridge', { value: patch.bridgeTo }, locale) }
    row.bridgeTo = b || ''
  }
  if (patch?.canSms !== undefined) row.canSms = !!patch.canSms
  if (patch?.canCall !== undefined) row.canCall = !!patch.canCall
  if (patch?.enabled !== undefined) row.enabled = !!patch.enabled
  numbers[idx] = row
  persist(dataRoot, numbers, nextNum)
  return { ok: true, row }
}

export function removeNumber(dataRoot, id, locale = 'zh') {
  const { numbers, nextNum } = readNumbers(dataRoot)
  const idx = numbers.findIndex((r) => r.id === String(id ?? ''))
  if (idx < 0) return { ok: false, message: t('err.noNumberId', { id: id ?? '' }, locale) }
  const [gone] = numbers.splice(idx, 1)
  // Never leave the pool without a default: the next usable row inherits it.
  if (gone.isDefault && numbers.length) {
    const heir = numbers.find((r) => r.enabled) ?? numbers[0]
    heir.isDefault = true
  }
  persist(dataRoot, numbers, nextNum)
  return { ok: true, removed: gone }
}

export function setDefault(dataRoot, id, locale = 'zh') {
  const { numbers, nextNum } = readNumbers(dataRoot)
  const target = numbers.find((r) => r.id === String(id ?? ''))
  if (!target) return { ok: false, message: t('err.noNumberId', { id: id ?? '' }, locale) }
  for (const r of numbers) r.isDefault = r.id === target.id
  persist(dataRoot, numbers, nextNum)
  return { ok: true, row: target }
}

/**
 * Merge the provider's own number list into the pool: unknown numbers are reported as
 * candidates (the UI offers them), known ones get their capability flags refreshed.
 * Never adds anything by itself — buying/using a number is the user's call.
 */
export function mergeProviderNumbers(dataRoot, providerRows) {
  const { numbers, nextNum } = readNumbers(dataRoot)
  const candidates = []
  let changed = false
  for (const p of providerRows ?? []) {
    const phone = normalizePhone(p?.phone)
    if (!phone) continue
    const row = numbers.find((r) => r.phone === phone)
    if (!row) {
      candidates.push({ phone, label: p.label || '', canSms: !!p.canSms, canCall: !!p.canCall })
      continue
    }
    if (p.canSms !== undefined && row.canSms !== !!p.canSms) { row.canSms = !!p.canSms; changed = true }
    if (p.canCall !== undefined && row.canCall !== !!p.canCall) { row.canCall = !!p.canCall; changed = true }
  }
  if (changed) persist(dataRoot, numbers, nextNum)
  return { candidates, pool: numbers }
}
