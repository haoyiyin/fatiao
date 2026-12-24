// Zero-dependency multilingual tokenizer + deterministic phase-vector encoder for the
// structured fact store. Pure Node/TS — no Electron imports so it
// runs under both electron-vite and `node --import tsx`.

import { createHash } from 'node:crypto'

// ── Normalisation ───────────────────────────────────────────────────

export function normalizeText(text: string): string {
  if (!text) return ''
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
}

// ── Stopwords (EN / ZH / RU / DE / ES / FR) ────────────────────────

const STOPWORDS = new Set<string>([
  // English
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'of', 'to', 'in', 'on', 'at', 'by',
  'for', 'with', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do',
  'does', 'did', 'have', 'has', 'had', 'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him',
  'her', 'us', 'them', 'my', 'your', 'his', 'its', 'our', 'their', 'this', 'that', 'these',
  'those', 'there', 'here', 'what', 'which', 'who', 'whom', 'when', 'where', 'why', 'how', 'not',
  'no', 'yes', 'so', 'than', 'too', 'very', 'can', 'will', 'would', 'should', 'could', 'may',
  'might', 'must', 'just', 'also', 'about', 'into', 'over', 'after', 'before', 'between', 'up',
  'down', 'out', 'off', 'again', 'any', 'all', 'some', 'more', 'most', 'such', 'only', 'own',
  'same', 'other', 'each', 'few', 'both', 'because', 'while', 'during', 'through', 'above',
  'below', 'under', 'once', 'now', 'please', 'really', 'actually', 'still', 'even', 'ever',
  // Chinese (single-character / common bigram fragments)
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '和', '与', '就', '也',
  '都', '而', '及', '或', '但', '被', '把', '给', '让', '对', '为', '以', '之', '其', '于', '吗',
  '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '很', '太', '更', '最', '个', '些', '有', '没', '不',
  '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '我', '你', '请',
  // Russian
  'и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со', 'как', 'а', 'то', 'все', 'она', 'так',
  'его', 'но', 'да', 'ты', 'к', 'у', 'же', 'вы', 'за', 'бы', 'по', 'только', 'ее', 'мне', 'было',
  'вот', 'от', 'меня', 'еще', 'нет', 'о', 'из', 'ему', 'теперь', 'когда', 'даже', 'ну', 'вдруг',
  'ли', 'если', 'уже', 'или', 'ни', 'быть', 'был', 'него', 'до', 'вас', 'нибудь', 'опять', 'уж',
  'вам', 'ведь', 'там', 'потом', 'себя', 'ничего', 'ей', 'может', 'они', 'тут', 'где', 'есть',
  'надо', 'ней', 'для', 'мы', 'тебя', 'их', 'чем', 'была', 'сам', 'чтоб', 'без', 'будто', 'чего',
  'раз', 'тоже', 'себе', 'под', 'будет', 'ж', 'тогда', 'кто', 'этот', 'того', 'потому', 'этого',
  'какой', 'совсем', 'ним', 'здесь', 'этом', 'один', 'почти', 'мой', 'тем', 'чтобы', 'нее',
  'были', 'куда', 'зачем', 'всех', 'никогда', 'можно', 'при', 'наконец', 'два', 'об', 'другой',
  'хоть', 'после', 'над', 'больше', 'тот', 'через', 'эти', 'нас', 'про', 'всего', 'них', 'какая',
  'много', 'разве', 'сказала', 'три', 'эту', 'моя', 'впрочем', 'хорошо', 'свою', 'этой', 'перед',
  'иногда', 'лучше', 'чуть', 'том', 'нельзя', 'такой', 'им', 'более', 'всегда', 'конечно', 'всю',
  // German
  'der', 'die', 'das', 'und', 'oder', 'aber', 'ich', 'du', 'er', 'sie', 'es', 'wir', 'ihr', 'ein',
  'eine', 'einen', 'einem', 'eines', 'nicht', 'mit', 'von', 'zu', 'zum', 'zur', 'auf', 'aus', 'bei',
  'nach', 'vor', 'uber', 'unter', 'durch', 'fur', 'gegen', 'ohne', 'um', 'im', 'am', 'ist', 'sind',
  'war', 'waren', 'wird', 'werden', 'hat', 'haben', 'hatte', 'dass', 'wenn', 'wie', 'was', 'wer',
  'wo', 'auch', 'noch', 'schon', 'nur', 'sehr', 'mehr', 'als', 'man', 'sich', 'mich', 'dich',
  'uns', 'euch', 'mein', 'dein', 'sein', 'ihre', 'dieser', 'diese', 'dieses', 'jeder', 'alle',
  // Spanish
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'o', 'pero', 'que', 'de', 'del',
  'en', 'con', 'por', 'para', 'sin', 'sobre', 'entre', 'hasta', 'desde', 'como', 'cuando', 'donde',
  'yo', 'tu', 'el', 'ella', 'nosotros', 'vosotros', 'ellos', 'ellas', 'me', 'te', 'se', 'nos',
  'le', 'les', 'lo', 'mi', 'mis', 'su', 'sus', 'este', 'esta', 'estos', 'estas', 'ese', 'esa',
  'es', 'son', 'era', 'eran', 'fue', 'fueron', 'ser', 'estar', 'esta', 'estan', 'hay', 'tiene',
  'tienen', 'muy', 'mas', 'pero', 'porque', 'tambien', 'si', 'no', 'ya', 'todo', 'todos', 'cada',
  // French
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'et', 'ou', 'mais', 'que', 'qui', 'quoi',
  'dans', 'sur', 'sous', 'avec', 'sans', 'pour', 'par', 'vers', 'chez', 'entre', 'comme', 'quand',
  'ou', 'je', 'tu', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'me', 'te', 'se', 'lui',
  'leur', 'leurs', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses', 'ce', 'cet', 'cette',
  'ces', 'est', 'sont', 'etait', 'etaient', 'etre', 'avoir', 'ai', 'as', 'a', 'avons', 'avez',
  'ont', 'pas', 'ne', 'plus', 'tres', 'tout', 'tous', 'toute', 'toutes', 'meme', 'aussi', 'encore',
  'deja', 'bien', 'fait', 'faire', 'peut', 'peuvent', 'doit', 'doivent',
])

// Pure function-character CJK bigrams: never discriminative on their own.
const CJK_FUNCTION_BIGRAMS = new Set<string>([
  '什么', '我们', '你们', '他们', '可以', '就是', '这个', '那个', '没有', '一个', '还是', '因为',
  '所以', '如果', '但是', '已经', '非常', '比较', '或者', '以及', '关于', '进行', '使用', '一下',
  '知道', '觉得', '需要', '应该', '不能', '不是', '에는', 'には', 'です', 'ます', 'した', 'こと',
  'もの',
])

const CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g
const LATIN_TOKEN_RE = /[\p{L}\p{N}_-]+/gu
const HAS_CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/
const HANGUL_RE = /[\uac00-\ud7af]/

// ── Stemming ────────────────────────────────────────────────────────

export function stemWord(word: string): string {
  let w = word
  if (w.length <= 2) return w

  // English light suffix strip
  if (/^[a-z]+$/.test(w)) {
    if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y'
    if (w.length > 4 && w.endsWith('sses')) return w.slice(0, -2)
    if (w.length > 4 && w.endsWith('ing')) {
      w = w.slice(0, -3)
      if (w.length > 2 && w[w.length - 1] === w[w.length - 2]) w = w.slice(0, -1)
      return w
    }
    if (w.length > 3 && w.endsWith('ed')) {
      w = w.slice(0, -2)
      if (w.length > 2 && w[w.length - 1] === w[w.length - 2]) w = w.slice(0, -1)
      return w
    }
    if (w.length > 4 && w.endsWith('ly')) return w.slice(0, -2)
    if (w.length > 3 && w.endsWith('es')) return w.slice(0, -2)
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1)
    return w
  }

  // Cyrillic / European light suffix strip
  const suffixes = [
    'ование', 'ения', 'ание', 'ого', 'ему', 'ами', 'ями', 'ями', 'ых', 'их', 'ая', 'ое', 'ые',
    'ую', 'ий', 'ый', 'ой', 'ов', 'ев', 'ам', 'ям', 'аx', 'ях', 'ах', 'en', 'er', 'es', 'em',
    'os', 'as', 'es', 'es', 'ent', 'ons', 'ez', 'er', 'ir', 're',
  ]
  for (const suf of suffixes) {
    if (w.length > suf.length + 2 && w.endsWith(suf)) return w.slice(0, -suf.length)
  }
  return w
}

// ── Token extraction ────────────────────────────────────────────────

export interface ExtractedTokens {
  words: string[]
  stems: string[]
  bigrams: string[]
  distinctive: string[]
}

function isStopword(token: string): boolean {
  return STOPWORDS.has(token)
}

export function extractTokens(text: string): ExtractedTokens {
  const norm = normalizeText(text)
  const words: string[] = []
  const stems: string[] = []
  const bigrams: string[] = []
  const distinctive: string[] = []
  const seenWord = new Set<string>()
  const seenStem = new Set<string>()
  const seenBigram = new Set<string>()
  const seenDistinct = new Set<string>()

  const pushDistinct = (tok: string): void => {
    if (!seenDistinct.has(tok)) {
      seenDistinct.add(tok)
      distinctive.push(tok)
    }
  }

  // Latin / Cyrillic / European tokens (skip runs containing CJK/Kana/Hangul)
  for (const m of norm.matchAll(LATIN_TOKEN_RE)) {
    const raw = m[0]
    if (HAS_CJK_RE.test(raw)) continue
    const cleaned = raw.replace(/^[-_]+|[-_]+$/g, '')
    if (!cleaned) continue
    // Split hyphen/underscore compounds into parts, keep the compound too.
    const parts = cleaned.split(/[-_]+/).filter(Boolean)
    for (const part of parts) {
      if (part.length < 2) continue
      if (isStopword(part)) continue
      if (!seenWord.has(part)) {
        seenWord.add(part)
        words.push(part)
      }
      const stem = stemWord(part)
      if (stem && stem.length >= 2 && !isStopword(stem) && !seenStem.has(stem)) {
        seenStem.add(stem)
        stems.push(stem)
      }
      if (/^[a-z\u0400-\u04ff]+$/.test(part) && part.length >= 6) pushDistinct(stem || part)
    }
  }

  // CJK / Kana / Hangul contiguous runs → overlapping 2-char bigrams
  for (const m of norm.matchAll(CJK_RUN_RE)) {
    const run = m[0]
    if (run.length < 2) continue
    const runBigrams: string[] = []
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2)
      if (CJK_FUNCTION_BIGRAMS.has(bg)) continue
      if (bg.length < 2) continue
      runBigrams.push(bg)
      if (!seenBigram.has(bg)) {
        seenBigram.add(bg)
        bigrams.push(bg)
      }
    }
    const isHangulRun = HANGUL_RE.test(run)
    const isDistinctive = runBigrams.length >= 5 || (isHangulRun && run.length >= 4)
    if (isDistinctive) {
      for (const bg of runBigrams) pushDistinct(bg)
    }
  }

  return { words, stems, bigrams, distinctive }
}

// ── Negation polarity ───────────────────────────────────────────────

const EN_NEGATION_RE =
  /\b(?:not|never|no longer|don['’]?t|doesn['’]?t|didn['’]?t|won['’]?t|cannot|can['’]?t|hate|avoid|forbid|disable|without|stop using|dislike)\b/i

const ZH_NEGATION_MARKERS = [
  '不要', '不再', '从不', '讨厌', '禁止', '避免', '没有', '不是', '并非', '拒绝', '弃用', '不用',
  '别用', '不喜欢', '不', '别',
]

export function hasNegationPolarity(text: string): boolean {
  const norm = normalizeText(text).replace(/[’]/g, "'")
  if (!norm) return false
  if (EN_NEGATION_RE.test(norm)) return true
  for (const marker of ZH_NEGATION_MARKERS) {
    if (norm.includes(marker)) return true
  }
  return false
}

// ── Invariants ──────────────────────────────────────────────────────

export interface ExtractedInvariants {
  numbers: string[]
  versions: string[]
  paths: string[]
  hosts: string[]
  emails: string[]
  negated: boolean
}

function uniqLower(items: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const v = item.trim().toLowerCase().replace(/[.,;:!?)]+$/g, '')
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

export function extractInvariants(text: string): ExtractedInvariants {
  const raw = text ?? ''
  const versions = uniqLower(raw.match(/\bv?\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.]+)?\b/gi) ?? [])
  const numbers = uniqLower(raw.match(/\b\d+(?:[.,]\d+)*\b/g) ?? [])
  const paths = uniqLower([
    ...(raw.match(/(?<![\w])\/[\w.@-]+(?:\/[\w.@-]+)+/g) ?? []),
    ...(raw.match(/[A-Za-z]:\\[^\s"'`]+/g) ?? []),
  ])
  const emails = uniqLower(raw.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? [])
  const urls = raw.match(/https?:\/\/[^\s"'<>]+/gi) ?? []
  const bareHosts = raw.match(/\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|cn|co|app|local|edu|gov)\b/gi) ?? []
  const hosts = uniqLower([...urls, ...bareHosts])
  return { numbers, versions, paths, hosts, emails, negated: hasNegationPolarity(raw) }
}

// ── Phatic / trivial detector ───────────────────────────────────────

const PHATIC_SET = new Set<string>([
  'hi', 'hello', 'hey', 'ok', 'okay', 'thanks', 'thx', 'yes', 'no', 'good', 'nice', 'great',
  'sure', 'cool', 'fine', 'bye', 'goodbye', 'yo', 'yep', 'nope', 'alright', 'got it',
  '你好', '您好', '在吗', '好的', '好', '谢谢', '感谢', '收到', '明白', '嗯', '哦', '哈哈',
  '继续', '开始', '测试',
])

export function isPhaticOrTrivial(text: string): boolean {
  const norm = normalizeText(text).trim()
  if (!norm) return true
  const compact = norm.replace(/[\s!?。，,.!~～…]+/g, ' ').trim()
  if (!compact) return true
  if (/^\/\S+/.test(compact)) return true
  if (PHATIC_SET.has(compact)) return true
  const noPunct = compact.replace(/[!?。，,.!~～…]+/g, '').trim()
  if (PHATIC_SET.has(noPunct)) return true
  const tokens = extractTokens(text)
  if (tokens.stems.length === 0 && tokens.bigrams.length < 2) return true
  return false
}

// ── Overlap scorer ──────────────────────────────────────────────────

export interface TokenOverlapScore {
  score: number
  matchedStems: number
  matchedBigrams: number
  distinctiveHits: number
}

function intersectionCount(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const setB = new Set(b)
  const setA = new Set(a)
  let n = 0
  for (const v of setA) if (setB.has(v)) n++
  return n
}

export function tokenOverlapScore(queryTokens: ExtractedTokens, docTokens: ExtractedTokens): TokenOverlapScore {
  const matchedStems = intersectionCount(queryTokens.stems, docTokens.stems)
  const matchedBigrams = intersectionCount(queryTokens.bigrams, docTokens.bigrams)
  const distinctiveHits = intersectionCount(queryTokens.distinctive, docTokens.distinctive)

  const queryMass =
    new Set(queryTokens.stems).size +
    new Set(queryTokens.bigrams).size +
    new Set(queryTokens.distinctive).size * 0.5
  if (queryMass <= 0) {
    return { score: 0, matchedStems, matchedBigrams, distinctiveHits }
  }
  const raw = (matchedStems + matchedBigrams * 0.9 + distinctiveHits * 0.5) / queryMass
  const score = Math.max(0, Math.min(1, raw))
  return { score, matchedStems, matchedBigrams, distinctiveHits }
}

// ── Circular phase-vector encoding ─────────────────────────────────

export const PHASE_DIM = 128
export const TWO_PI = Math.PI * 2

const _atomCache = new Map<string, Float32Array>()
const ATOM_CACHE_MAX = 2048

export function atomPhase(label: string): Float32Array {
  const key = normalizeText(label) || label || '∅'
  const cached = _atomCache.get(key)
  if (cached) {
    // Refresh LRU position.
    _atomCache.delete(key)
    _atomCache.set(key, cached)
    return cached
  }

  const phases = new Float32Array(PHASE_DIM)
  const bytesNeeded = PHASE_DIM * 2
  const blocks: Buffer[] = []
  let collected = 0
  let counter = 0
  while (collected < bytesNeeded) {
    const digest = createHash('sha256').update(`${key}#${counter}`).digest()
    blocks.push(digest)
    collected += digest.length
    counter++
  }
  const buf = Buffer.concat(blocks)
  for (let i = 0; i < PHASE_DIM; i++) {
    const u16 = buf.readUInt16LE(i * 2)
    phases[i] = (u16 / 65536) * TWO_PI
  }

  while (_atomCache.size >= ATOM_CACHE_MAX) {
    const oldest = _atomCache.keys().next().value
    if (typeof oldest !== 'string') break
    _atomCache.delete(oldest)
  }
  _atomCache.set(key, phases)
  return phases
}

export function bindPhase(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(PHASE_DIM)
  for (let i = 0; i < PHASE_DIM; i++) {
    out[i] = (a[i] + b[i]) % TWO_PI
  }
  return out
}

export function unbindPhase(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(PHASE_DIM)
  for (let i = 0; i < PHASE_DIM; i++) {
    let v = (a[i] - b[i]) % TWO_PI
    if (v < 0) v += TWO_PI
    out[i] = v
  }
  return out
}

export function bundlePhases(vectors: Float32Array[], weights?: number[]): Float32Array {
  const out = new Float32Array(PHASE_DIM)
  if (vectors.length === 0) return out
  for (let i = 0; i < PHASE_DIM; i++) {
    let sinSum = 0
    let cosSum = 0
    for (let j = 0; j < vectors.length; j++) {
      const w = weights && typeof weights[j] === 'number' ? weights[j] : 1
      const theta = vectors[j][i]
      sinSum += w * Math.sin(theta)
      cosSum += w * Math.cos(theta)
    }
    let angle = Math.atan2(sinSum, cosSum)
    if (angle < 0) angle += TWO_PI
    out[i] = angle
  }
  return out
}

export function phaseSimilarity(a: Float32Array, b: Float32Array): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    sum += Math.cos(a[i] - b[i])
  }
  return sum / a.length
}

export function serializePhaseVec(vec: Float32Array): Buffer {
  const buf = Buffer.alloc(PHASE_DIM * 4)
  for (let i = 0; i < PHASE_DIM; i++) {
    buf.writeFloatLE(vec[i] ?? 0, i * 4)
  }
  return buf
}

export function deserializePhaseVec(buf: Buffer | Uint8Array | null): Float32Array | null {
  if (!buf) return null
  const bytes = buf instanceof Buffer ? buf : Buffer.from(buf)
  if (bytes.length < PHASE_DIM * 4) return null
  const out = new Float32Array(PHASE_DIM)
  for (let i = 0; i < PHASE_DIM; i++) {
    out[i] = bytes.readFloatLE(i * 4)
  }
  return out
}

export interface EncodeFactInput {
  content: string
  entities?: string[]
  keywords?: string[]
  category?: string
}

function phaseAtomList(labels: string[], prefix: string, weight: number): Array<{ vec: Float32Array; w: number }> {
  const out: Array<{ vec: Float32Array; w: number }> = []
  const seen = new Set<string>()
  for (const label of labels) {
    const clean = normalizeText(label)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push({ vec: atomPhase(`${prefix}:${clean}`), w: weight })
  }
  return out
}

export function encodeFactVector(input: EncodeFactInput): Float32Array {
  const tokens = extractTokens(input.content ?? '')
  const vectors: Float32Array[] = []
  const weights: number[] = []

  const add = (vec: Float32Array, w: number): void => {
    vectors.push(vec)
    weights.push(w)
  }

  for (const item of phaseAtomList(tokens.stems, 'tok', 1)) add(item.vec, item.w)
  for (const item of phaseAtomList(tokens.bigrams, 'tok', 1)) add(item.vec, item.w)
  for (const item of phaseAtomList(tokens.distinctive, 'tok', 1.2)) add(item.vec, item.w)

  for (const entity of input.entities ?? []) {
    const clean = normalizeText(entity)
    if (!clean) continue
    add(bindPhase(atomPhase('entity'), atomPhase(clean)), 0.75)
  }
  for (const kw of input.keywords ?? []) {
    const clean = normalizeText(kw)
    if (!clean) continue
    add(bindPhase(atomPhase('kw'), atomPhase(clean)), 0.7)
  }
  if (input.category) {
    add(atomPhase(`cat:${normalizeText(input.category)}`), 0.35)
  }

  if (vectors.length === 0) {
    add(atomPhase(`raw:${normalizeText(input.content ?? '')}`), 1)
  }
  return bundlePhases(vectors, weights)
}

export function encodeQueryVector(query: string, entities?: string[]): Float32Array {
  const tokens = extractTokens(query ?? '')
  const vectors: Float32Array[] = []
  const weights: number[] = []

  for (const item of phaseAtomList(tokens.stems, 'tok', 1)) {
    vectors.push(item.vec)
    weights.push(item.w)
  }
  for (const item of phaseAtomList(tokens.bigrams, 'tok', 1)) {
    vectors.push(item.vec)
    weights.push(item.w)
  }
  for (const item of phaseAtomList(tokens.distinctive, 'tok', 1.2)) {
    vectors.push(item.vec)
    weights.push(item.w)
  }
  for (const entity of entities ?? []) {
    const clean = normalizeText(entity)
    if (!clean) continue
    vectors.push(bindPhase(atomPhase('entity'), atomPhase(clean)))
    weights.push(0.75)
  }
  if (vectors.length === 0) {
    vectors.push(atomPhase(`raw:${normalizeText(query ?? '')}`))
    weights.push(1)
  }
  return bundlePhases(vectors, weights)
}
