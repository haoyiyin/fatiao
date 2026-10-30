/**
 * compactionSummary.ts — chunked, model-aware compaction summarisation
 * (issue #193 wave 2, steps 2 + 3).
 *
 * THE DEFECT THIS CLOSES
 *
 * pi's three compaction paths (`manual`, `threshold`, `overflow`) all call
 * `compact(preparation, session.model, …)` (`dist/core/agent-session.js` L1396 /
 * L1624) and `generateSummary` then serialises ALL discarded history into ONE
 * user message (`dist/core/compaction/compaction.js:547-575`; per-tool-result
 * truncation 2000 chars, no total cap) for the model that is currently
 * selected. On a 200k+ token session that request is 150k+ tokens: the request
 * itself overflows, `_overflowRecoveryAttempted` is already spent, the run dies.
 * On the overflow path the summariser is also the model that just failed.
 *
 * pi's contract (`dist/core/extensions/types.d.ts:432` + `:799`): a
 * `session_before_compact` handler returning `{ compaction: CompactionResult }`
 * REPLACES pi's own summarisation for all three reasons; returning nothing
 * keeps pi's behaviour; `cancel` aborts. So this module returns `{compaction}`
 * only when it can do the job and `undefined` (NEVER `{cancel:true}`) on every
 * incomplete/failed path — pi's own path is then the fallback, which is
 * strictly better than aborting a run.
 *
 * SHAPE: pure logic + ONE thin pi seam.
 *   · nothing in the pure half imports pi (only `import type` would be needed
 *     and even that is avoided — the shapes are structural), so
 *     `compactionSummary.selfcheck.mjs` drives all of it with no provider,
 *     no model and no network;
 *   · `registerCompactionSummary` / `createCompactionSummaryExtension` are the
 *     only functions that touch a pi extension api, and `makeRuntimeAsk` is the
 *     only function that touches a model runtime.
 *
 * WHY THE CHAR COUNT IS A PORT AND NOT AN IMPORT
 *
 * `estimateSummarizationInput` must predict what `serializeConversation` would
 * put on the wire — that number decides whether a model "holds" the input, so
 * an optimistic estimate silently re-creates the overflow. pi is ESM-only and
 * the Electron main bundle is CJS, so pi cannot be imported statically here
 * (`piSession.ts` loads it with `await import` for exactly that reason) and this
 * module must stay loadable by a plain-node selfcheck. `serializeConversation`
 * is therefore mirrored below, field for field, and the selfcheck asserts the
 * port's LENGTH equals the real pi function's output length on fixtures that
 * cover every role — a divergence reds the gate instead of drifting silently.
 * (Same precedent as `contextUsage.ts`'s faithful port of pi's estimator.)
 */
import {
  COMPACTION_RESERVE_TOKENS,
  addTextToMix,
  createCharMix,
  mixTokenCost,
  textTokenCost,
} from './contextUsage'

/** Diag phase for one summarisation attempt (agent-diag.jsonl; never user copy). */
export const COMPACTION_SUMMARY_PHASE = 'context.compaction_summary'

/** Headroom (tokens) reserved for the summariser's own system prompt + the
 *  instruction/format text that rides on every slice request. */
export const SUMMARIZER_PROMPT_RESERVE_TOKENS = 2000

/** Never budget a slice below this — a floor keeps a nonsense/unknown window
 *  from producing an infinite number of tiny requests. */
export const MIN_SLICE_BUDGET_TOKENS = 2000

/** pi's own per-tool-result cap in `serializeConversation` (utils.js:74). */
const TOOL_RESULT_MAX_CHARS = 2000

/** The summariser's system prompt — pi's `SUMMARIZATION_SYSTEM_PROMPT`, verbatim
 *  (utils.js), so a summary produced here is interchangeable with pi's own. */
const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`

const INITIAL_INSTRUCTION = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use these sections: ## Goal, ## Constraints & Preferences, ## Progress, ## Key Decisions, ## Next Steps, ## Critical Context.

Keep each section concise. Preserve exact file paths, function names, and error messages.`

const UPDATE_INSTRUCTION = `The messages above are NEW conversation messages to incorporate into the existing summary provided under "## Previous summary".

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Next Steps based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Output ONE updated summary in the same sections.`

/** The marker the fold appends — asserted by the selfcheck (b). */
export const PREVIOUS_SUMMARY_MARKER = '## Previous summary'

// ── message shapes (structural: no pi import) ───────────────────────────────

/** One candidate summariser. Plain data — the host supplies the ORDER, this
 *  module only answers "does it hold the input". */
export interface CompactorModel {
  provider: string
  id: string
  contextWindow: number
}

/** The `CompactionPreparation` surface this module reads. */
export interface CompactionPreparationLike {
  firstKeptEntryId?: unknown
  tokensBefore?: unknown
  messagesToSummarize?: ReadonlyArray<unknown> | null
  turnPrefixMessages?: ReadonlyArray<unknown> | null
  previousSummary?: unknown
  settings?: { reserveTokens?: unknown } | null
  /** pi's own file bookkeeping for this compaction (Sets of absolute paths). */
  fileOps?: { read?: Set<string>; written?: Set<string>; edited?: Set<string> } | null
}

/** One completion on ONE model: `(system, userText) => Promise<string>`, plus the
 *  chosen model as a third argument so a seat can honour the model choice
 *  without a second resolution stack. */
export type CompactionAsk = (
  systemPrompt: string,
  userText: string,
  model: CompactorModel,
) => Promise<string>

// ── serialization port (see the header note) ────────────────────────────────

const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`
const COMPACTION_SUMMARY_SUFFIX = `
</summary>`
const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`
const BRANCH_SUMMARY_SUFFIX = `</summary>`

function bashExecutionToText(m: Record<string, unknown>): string {
  let text = `Ran \`${String(m.command ?? '')}\`\n`
  if (m.output) text += `\`\`\`\n${String(m.output)}\n\`\`\``
  else text += '(no output)'
  if (m.cancelled) text += '\n\n(command cancelled)'
  else if (typeof m.exitCode === 'number' && m.exitCode !== 0) {
    text += `\n\nCommand exited with code ${m.exitCode}`
  }
  if (m.truncated && m.fullOutputPath) {
    text += `\n\n[Output truncated. Full output: ${String(m.fullOutputPath)}]`
  }
  return text
}

/** pi's `convertToLlm` for the roles a transcript can carry. */
function toLlmLike(
  message: unknown,
): { role: 'user' | 'assistant' | 'toolResult'; content: unknown } | undefined {
  if (!message || typeof message !== 'object') return undefined
  const m = message as Record<string, unknown>
  switch (m.role) {
    case 'bashExecution':
      if (m.excludeFromContext) return undefined
      return { role: 'user', content: [{ type: 'text', text: bashExecutionToText(m) }] }
    case 'custom':
      return {
        role: 'user',
        content: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content,
      }
    case 'branchSummary':
      return {
        role: 'user',
        content: [{ type: 'text', text: BRANCH_SUMMARY_PREFIX + String(m.summary ?? '') + BRANCH_SUMMARY_SUFFIX }],
      }
    case 'compactionSummary':
      return {
        role: 'user',
        content: [
          { type: 'text', text: COMPACTION_SUMMARY_PREFIX + String(m.summary ?? '') + COMPACTION_SUMMARY_SUFFIX },
        ],
      }
    case 'user':
    case 'assistant':
    case 'toolResult':
      return m as { role: 'user' | 'assistant' | 'toolResult'; content: unknown }
    default:
      return undefined
  }
}

function textOfBlocks(content: unknown, joinWith: string): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join(joinWith)
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`
}

/** Mirror of pi's `serializeConversation` (same parts, same separators, same
 *  tool-result cap) — the selfcheck diffs this against the real function.
 *
 *  `serializeForSummaryParts` returns the PARTS (pi joins them with `\n\n`), so
 *  the chunker can accumulate the char mix incrementally instead of
 *  re-serialising a growing prefix per message (that would be O(n²) on a
 *  200k-token history, i.e. the very shape wave 1 removed from the slim search). */
export function serializeForSummaryParts(messages: ReadonlyArray<unknown>): string[] {
  const parts: string[] = []
  for (const raw of messages) {
    const msg = toLlmLike(raw)
    if (!msg) continue
    if (msg.role === 'user') {
      const content =
        typeof msg.content === 'string' ? msg.content : textOfBlocks(msg.content, '')
      if (content) parts.push(`[User]: ${content}`)
      continue
    }
    if (msg.role === 'assistant') {
      const textParts: string[] = []
      const thinkingParts: string[] = []
      const toolCalls: string[] = []
      const blocks = Array.isArray(msg.content) ? msg.content : []
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') textParts.push(b.text)
        else if (b.type === 'thinking' && typeof b.thinking === 'string') thinkingParts.push(b.thinking)
        else if (b.type === 'toolCall') {
          const args = (b.arguments && typeof b.arguments === 'object' ? b.arguments : {}) as Record<
            string,
            unknown
          >
          const argsStr = Object.entries(args)
            .map(([k, v]) => {
              try {
                return `${k}=${JSON.stringify(v)}`
              } catch {
                return `${k}=[unserializable]`
              }
            })
            .join(', ')
          toolCalls.push(`${String(b.name ?? '')}(${argsStr})`)
        }
      }
      if (thinkingParts.length > 0) parts.push(`[Assistant thinking]: ${thinkingParts.join('\n')}`)
      if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join('\n')}`)
      if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join('; ')}`)
      continue
    }
    const content = textOfBlocks(msg.content, '')
    if (content) parts.push(`[Tool result]: ${truncateForSummary(content, TOOL_RESULT_MAX_CHARS)}`)
  }
  return parts
}

/** pi's separator between serialized parts (`parts.join("\n\n")`). */
const PART_SEPARATOR = '\n\n'

export function serializeForSummary(messages: ReadonlyArray<unknown>): string {
  return serializeForSummaryParts(messages).join(PART_SEPARATOR)
}

// ── 2.2 estimate ────────────────────────────────────────────────────────────

/**
 * pi's `<read-files>` / `<modified-files>` trailer, ported so the extension
 * summary keeps the bookkeeping pi's own `compact()` appends. A summary that
 * silently drops "which files this session touched" is a behaviour regression
 * for the next turn, not a cosmetic one.
 */
export function formatFileOperations(fileOps: CompactionPreparationLike['fileOps']): {
  text: string
  readFiles: string[]
  modifiedFiles: string[]
} {
  const read = fileOps?.read instanceof Set ? [...fileOps.read] : []
  const written = fileOps?.written instanceof Set ? [...fileOps.written] : []
  const edited = fileOps?.edited instanceof Set ? [...fileOps.edited] : []
  const modified = new Set([...edited, ...written])
  const readFiles = read.filter((f) => !modified.has(f)).sort()
  const modifiedFiles = [...modified].sort()
  const sections: string[] = []
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join('\n')}\n</read-files>`)
  if (modifiedFiles.length > 0)
    sections.push(`<modified-files>\n${modifiedFiles.join('\n')}\n</modified-files>`)
  return { text: sections.length === 0 ? '' : `\n\n${sections.join('\n\n')}`, readFiles, modifiedFiles }
}

export function discardedHistory(preparation: CompactionPreparationLike | undefined): unknown[] {
  if (!preparation || typeof preparation !== 'object') return []
  const history = Array.isArray(preparation.messagesToSummarize)
    ? preparation.messagesToSummarize
    : []
  const prefix = Array.isArray(preparation.turnPrefixMessages)
    ? preparation.turnPrefixMessages
    : []
  // `turnPrefixMessages` continues `messagesToSummarize` — it is the prefix of
  // the turn being split, so appending it keeps conversation order.
  return [...history, ...prefix]
}

/**
 * The summarisation input pi would build, in chars and tokens.
 *
 * Tokens come from `contextUsage.ts`'s `textTokenCost` — the SAME
 * ascii-chars/4 + 1-token-per-wide-char classifier wave 1 added, so the CJK
 * conversation the product actually sells cannot be under-counted here (an
 * optimistic count is what picks a model that then overflows).
 */
export function estimateSummarizationInput(preparation: CompactionPreparationLike | undefined): {
  chars: number
  tokens: number
} {
  // pi calls generateSummary TWICE on a split turn (history, then turn prefix),
  // so the two blocks are separate strings there; measuring them separately is
  // the faithful (and slightly larger) number.
  const history = Array.isArray(preparation?.messagesToSummarize)
    ? serializeForSummaryParts(preparation!.messagesToSummarize as ReadonlyArray<unknown>)
    : []
  const prefix = Array.isArray(preparation?.turnPrefixMessages)
    ? serializeForSummaryParts(preparation!.turnPrefixMessages as ReadonlyArray<unknown>)
    : []
  let tokens = 0
  let chars = 0
  for (const parts of [history, prefix]) {
    const mix = createCharMix()
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) addTextToMix(mix, PART_SEPARATOR)
      addTextToMix(mix, parts[i]!)
      chars += parts[i]!.length + (i > 0 ? PART_SEPARATOR.length : 0)
    }
    tokens += mixTokenCost(mix)
  }
  return { chars, tokens }
}

// ── 2.1 model choice ────────────────────────────────────────────────────────

function finitePositive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** `provider/id` — the key `exclude` is compared by. */
export function modelKey(model: { provider?: unknown; id?: unknown } | null | undefined): string {
  const provider = typeof model?.provider === 'string' ? model.provider : ''
  const id = typeof model?.id === 'string' ? model.id : ''
  return provider && id ? `${provider}/${id}` : ''
}

/** Normalize anything model-shaped into the plain record the pure half uses.
 *  `null` when it cannot be identified at all. */
export function normalizeCompactorModel(value: unknown): CompactorModel | null {
  if (!value || typeof value !== 'object') return null
  const m = value as Record<string, unknown>
  const provider = typeof m.provider === 'string' ? m.provider : ''
  const id = typeof m.id === 'string' ? m.id : ''
  if (!provider || !id) return null
  return { provider, id, contextWindow: finitePositive(m.contextWindow) }
}

/**
 * Pick the model that can hold the discarded history.
 *
 * `candidates` is the HOST's ordered list (current run model, last assistant
 * model from the transcript, largest configured window) — never guessed here.
 * `exclude` is the model the session is about to switch TO: summarising with
 * the model that is about to fail is the whole defect on the overflow path.
 * A candidate whose window is smaller than the estimated input does not hold
 * it. `null` when nothing holds it — the caller then chunks with the largest
 * available model instead of giving up.
 */
export function pickCompactorModel(
  candidates: ReadonlyArray<CompactorModel | null | undefined> | null | undefined,
  preparation: CompactionPreparationLike | undefined,
  exclude?: string | null,
): CompactorModel | null {
  if (!candidates || candidates.length === 0) return null
  const needed = estimateSummarizationInput(preparation).tokens
  const excluded = typeof exclude === 'string' ? exclude : ''
  for (const candidate of candidates) {
    if (!candidate) continue
    const provider = typeof candidate.provider === 'string' ? candidate.provider : ''
    const id = typeof candidate.id === 'string' ? candidate.id : ''
    if (!provider || !id) continue
    if (excluded !== '' && `${provider}/${id}` === excluded) continue
    const window = finitePositive(candidate.contextWindow)
    if (window > 0 && window >= needed) return { provider, id, contextWindow: window }
  }
  return null
}

/** The largest usable candidate (the chunking fallback when nothing holds the
 *  whole input). `null` when the host gave nothing usable. */
export function largestCompactorModel(
  candidates: ReadonlyArray<CompactorModel | null | undefined> | null | undefined,
  exclude?: string | null,
): CompactorModel | null {
  if (!candidates || candidates.length === 0) return null
  const excluded = typeof exclude === 'string' ? exclude : ''
  let best: CompactorModel | null = null
  let bestWindow = 0
  for (const candidate of candidates) {
    if (!candidate) continue
    const provider = typeof candidate.provider === 'string' ? candidate.provider : ''
    const id = typeof candidate.id === 'string' ? candidate.id : ''
    if (!provider || !id) continue
    if (excluded !== '' && `${provider}/${id}` === excluded) continue
    const window = finitePositive(candidate.contextWindow)
    if (window > bestWindow) {
      bestWindow = window
      best = { provider, id, contextWindow: window }
    }
  }
  return best
}

/**
 * The host's ordered candidate list, normalised: current run model, the last
 * assistant model from the transcript, the largest configured window — in that
 * order, nulls and duplicates dropped. Lives here (not in a seat) because both
 * seats must supply the SAME order, and `pickCompactorModel` deliberately does
 * not guess it.
 */
export function canonicalCompactorModels(
  candidates: ReadonlyArray<unknown>,
): CompactorModel[] {
  const out: CompactorModel[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    const model = normalizeCompactorModel(raw)
    if (!model) continue
    const key = modelKey(model)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(model)
  }
  return out
}

/** Per-slice budget: window − reserve − the summariser's own prompt room,
 *  floored so an unknown/tiny window still yields a working (small) budget. */
export function sliceBudget(contextWindow: number, reserveTokens?: number | null): number {
  const window = finitePositive(contextWindow)
  const reserve =
    typeof reserveTokens === 'number' && Number.isFinite(reserveTokens) && reserveTokens >= 0
      ? reserveTokens
      : COMPACTION_RESERVE_TOKENS
  return Math.max(MIN_SLICE_BUDGET_TOKENS, window - reserve - SUMMARIZER_PROMPT_RESERVE_TOKENS)
}

// ── 2.3 chunking ────────────────────────────────────────────────────────────

function hasToolCall(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const m = message as Record<string, unknown>
  if (m.role !== 'assistant' || !Array.isArray(m.content)) return false
  for (const block of m.content) {
    if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'toolCall') {
      return true
    }
  }
  return false
}

/**
 * May a slice START at `index`? Only at a `user`/`assistant` message that is
 * not a toolCall carrier: a slice boundary there cannot separate a toolResult
 * from the assistant message that called it (toolResults are neither role, and
 * a carrier keeps its results in its own slice).
 */
export function canStartSliceAt(messages: ReadonlyArray<unknown>, index: number): boolean {
  if (index <= 0 || index >= messages.length) return false
  const message = messages[index]
  if (!message || typeof message !== 'object') return false
  const role = (message as Record<string, unknown>).role
  if (role !== 'user' && role !== 'assistant') return false
  return !hasToolCall(message)
}

/**
 * Incremental char accumulator for ONE slice: `append` takes the serialized
 * parts of the next message (already produced by `serializeForSummaryParts`),
 * `clone` has the same shape, and `tokens()` is the SAME classifier wave 1
 * added (one rounding of the accumulated mix).
 */
interface SliceAccumulator {
  append(parts: ReadonlyArray<string>): void
  clone(): SliceAccumulator
  tokens(): number
}

function makeSliceAccumulator(initial?: { ascii: number; wide: number; count: number }): SliceAccumulator {
  const mix = createCharMix()
  let count = 0
  if (initial) {
    mix.ascii = initial.ascii
    mix.wide = initial.wide
    count = initial.count
  }
  return {
    append(parts) {
      for (const part of parts) {
        if (count > 0) addTextToMix(mix, PART_SEPARATOR)
        addTextToMix(mix, part)
        count++
      }
    },
    clone() {
      return makeSliceAccumulator({ ascii: mix.ascii, wide: mix.wide, count })
    },
    tokens() {
      return mixTokenCost(mix)
    },
  }
}

const newSliceAccumulator = (): SliceAccumulator => makeSliceAccumulator()

/**
 * Split the discarded history into consecutive slices, each under
 * `budgetTokens` where the history allows it. A single message bigger than the
 * budget is passed through ALONE (pi's own per-tool-result truncation still
 * applies when it is serialised). A slice may exceed the budget only when the
 * next legal boundary is still far away — the alternative (cutting inside a
 * tool call/result group) would hand the summariser an orphaned result.
 */
export function chunkMessages(
  messages: ReadonlyArray<unknown>,
  budgetTokens: number,
): unknown[][] {
  const budget = Math.max(1, finitePositive(budgetTokens) || MIN_SLICE_BUDGET_TOKENS)
  const slices: unknown[][] = []
  let start = 0
  while (start < messages.length) {
    // Scan forward from `start`, accumulating the exact serialized size, and cut
    // at the LAST legal boundary that still fits. Scanning only this slice's own
    // messages keeps the whole thing O(n) for the history.
    let acc = newSliceAccumulator()
    let end = start
    let lastLegalEnd = -1
    while (end < messages.length) {
      const probe = acc.clone()
      probe.append(serializeForSummaryParts([messages[end]]))
      if (probe.tokens() > budget) break
      acc = probe
      end++
      if (canStartSliceAt(messages, end)) lastLegalEnd = end
    }
    if (end === messages.length) {
      slices.push(messages.slice(start))
      break
    }
    if (lastLegalEnd > start) {
      slices.push(messages.slice(start, lastLegalEnd))
      start = lastLegalEnd
      continue
    }
    // No legal boundary fits the budget: this is one unsplittable group (a huge
    // tool result, or a call/result group larger than the budget). Pass it
    // through ALONE (pi's own per-tool-result truncation still applies) and
    // resume after the next legal boundary.
    let boundary = end + 1
    while (boundary < messages.length && !canStartSliceAt(messages, boundary)) boundary++
    slices.push(messages.slice(start, boundary))
    start = boundary
  }
  return slices
}

// ── 2.4 map-reduce ──────────────────────────────────────────────────────────

export interface SliceRequest {
  /** 0-based slice index. */
  index: number
  /** Estimated tokens of the whole request (system prompt + user text). */
  inputTokens: number
  /** Messages in this slice. */
  messages: number
  /** True when this request carried a folded previous summary. */
  folded: boolean
}

export interface SliceSummaryResult {
  /** ONE summary (the last fold), never N paragraphs stapled together. */
  summary: string
  /** Number of slices = number of completion requests. */
  chunks: number
  /** The slices actually summarised, in order (one per request). */
  slices: unknown[][]
  /** One record per request, in order — the evidence for the selfcheck's bound. */
  requests: SliceRequest[]
}

/**
 * Map-reduce summarisation: summarise slice 1, then fold its summary into the
 * next request as `previousSummary` (pi's own update-prompt shape), so N slices
 * produce ONE coherent summary instead of N stapled paragraphs.
 *
 * `budgetTokens` is `sliceBudget(window, reserve)` — the CONVERSATION budget of
 * one request, leaving `SUMMARIZER_PROMPT_RESERVE_TOKENS` for the summariser's
 * own system prompt and instructions. The accumulated summary rides on every
 * later request, so it is charged against that same reserve: once the fold is
 * bigger than the reserve, the slices shrink instead of the request growing past
 * the window (the original defect one slice later).
 *
 * `ask` is injected — the selfcheck never touches a provider.
 */
export async function summarizeInSlices(args: {
  messages: ReadonlyArray<unknown>
  model: CompactorModel
  ask: CompactionAsk
  budgetTokens: number
  previousSummary?: string | null
}): Promise<SliceSummaryResult> {
  // `budgetTokens` is the CONVERSATION budget: `sliceBudget()` already subtracted
  // pi's `reserveTokens` AND the 2000-token prompt room, so a slice that fits it
  // leaves the summariser's own system prompt + instructions inside that room.
  const budget = Math.max(1, finitePositive(args.budgetTokens) || MIN_SLICE_BUDGET_TOKENS)
  const requests: SliceRequest[] = []
  const slices: unknown[][] = []
  let accumulated = typeof args.previousSummary === 'string' ? args.previousSummary : ''
  let offset = 0
  while (offset < args.messages.length) {
    const folded = accumulated !== ''
    // The carried summary rides on every later request, so it is charged
    // against the same conversation budget: once the fold grows, the slices
    // shrink — otherwise the fold would push the request past the window it is
    // trying to survive (the original defect, one slice later).
    const carried = folded ? textTokenCost(`${PREVIOUS_SUMMARY_MARKER}\n${accumulated}\n\n`) : 0
    const sliceBudgetNow = Math.max(1, budget - carried)
    const remaining = args.messages.slice(offset)
    const slice = chunkMessages(remaining, sliceBudgetNow)[0] ?? remaining
    const conversation = serializeForSummary(slice)
    let userText = `<conversation>\n${conversation}\n</conversation>\n\n`
    if (folded) userText += `${PREVIOUS_SUMMARY_MARKER}\n${accumulated}\n\n`
    userText += folded ? UPDATE_INSTRUCTION : INITIAL_INSTRUCTION
    requests.push({
      index: requests.length,
      // The WHOLE request as the provider sees it (system + user turn), so the
      // bound the gate asserts is the real one, not a partial sum.
      inputTokens: textTokenCost(`${SUMMARY_SYSTEM_PROMPT}\n\n${userText}`),
      messages: slice.length,
      folded,
    })
    slices.push(slice)
    offset += slice.length
    accumulated = await args.ask(SUMMARY_SYSTEM_PROMPT, userText, args.model)
  }
  return { summary: accumulated, chunks: slices.length, slices, requests }
}

// ── 2.5 the pi seam ─────────────────────────────────────────────────────────

export interface CompactionSummaryDeps {
  /** One completion on the chosen model. Absent → pi's own path (undefined). */
  ask?: CompactionAsk
  /** Ordered candidate list, resolved at HOOK time (resident sessions reuse the
   *  first run's factories, so a captured model would go stale). */
  candidates?: () => ReadonlyArray<CompactorModel | null | undefined>
  /** `provider/id` of the model the session is about to switch TO. */
  exclude?: () => string | null | undefined
  /** pi's live `reserveTokens` (defaults to `COMPACTION_RESERVE_TOKENS`). */
  reserveTokens?: () => number | undefined
  sessionId?: string
  runId?: string
  /** ONE diag row per invocation (`agent-diag.jsonl`). */
  onDiag?: (row: Record<string, unknown>) => void
}

export interface CompactionResultLike {
  summary: string
  firstKeptEntryId: string
  tokensBefore: number
  /** pi stores the file bookkeeping here and a later compaction re-reads it. */
  details?: { readFiles?: string[]; modifiedFiles?: string[] }
}

export interface SessionBeforeCompactResultLike {
  compaction: CompactionResultLike
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * The `session_before_compact` body.
 *
 * Behaviour is IDENTICAL for `manual` / `threshold` / `overflow` — `reason` and
 * `willRetry` only label the diag row. Anything missing or failing returns
 * `undefined` (never `{cancel:true}`): pi then summarises its own way, which is
 * strictly better than aborting the user's run.
 */
export async function handleSessionBeforeCompact(
  event: unknown,
  deps: CompactionSummaryDeps,
): Promise<SessionBeforeCompactResultLike | undefined> {
  const ev = (event && typeof event === 'object' ? event : {}) as Record<string, unknown>
  const preparation = (ev.preparation && typeof ev.preparation === 'object'
    ? ev.preparation
    : {}) as CompactionPreparationLike
  const reason = stringOf(ev.reason)
  const willRetry = ev.willRetry === true

  let chunks = 0
  let inputTokens = 0
  let modelKeyUsed = ''
  const emitDiag = (ok: boolean, error?: string): void => {
    if (!deps.onDiag) return
    const row: Record<string, unknown> = {
      phase: COMPACTION_SUMMARY_PHASE,
      reason,
      willRetry,
      model: modelKeyUsed,
      chunks,
      inputTokens,
      ok,
      ...(deps.sessionId === undefined ? {} : { sessionId: deps.sessionId }),
      ...(deps.runId === undefined ? {} : { runId: deps.runId }),
      ...(error === undefined ? {} : { error }),
    }
    try {
      deps.onDiag(row)
    } catch {
      /* diag must never break a run */
    }
  }
  /** Every incomplete path: ONE diag row, then hand back to pi's own path. */
  const bail = (error: string): undefined => {
    emitDiag(false, error)
    return undefined
  }

  try {
    {
      const est = estimateSummarizationInput(preparation)
      inputTokens = est.tokens
    }
    const ask = deps.ask
    if (typeof ask !== 'function') return bail('no_ask')
    const messages = discardedHistory(preparation)
    if (messages.length === 0) return bail('empty_history')
    const firstKeptEntryId = stringOf(preparation.firstKeptEntryId)
    if (firstKeptEntryId === '') return bail('no_first_kept_entry_id')
    const exclude = deps.exclude?.() ?? null
    const candidates = deps.candidates?.() ?? []
    // The model that HOLDS the whole input, else the largest available one with
    // chunking (a fallback that is still better than pi's single unbounded
    // request, and never an abort).
    const model = pickCompactorModel(candidates, preparation, exclude) ?? largestCompactorModel(candidates, exclude)
    if (!model) return bail('no_model')
    modelKeyUsed = modelKey(model)
    const budgetTokens = sliceBudget(model.contextWindow, deps.reserveTokens?.())
    const result = await summarizeInSlices({
      messages,
      model,
      ask,
      budgetTokens,
      previousSummary: typeof preparation.previousSummary === 'string' ? preparation.previousSummary : '',
    })
    chunks = result.chunks
    if (result.summary.trim() === '') return bail('empty_summary')
    // Keep pi's file bookkeeping: its own `compact()` appends the trailer AND
    // stores both lists in `details`, and a later compaction re-reads them
    // (`extractFileOperations`). Dropping either loses the session's file history.
    const files = formatFileOperations(preparation.fileOps)
    emitDiag(true)
    return {
      compaction: {
        summary: result.summary + files.text,
        firstKeptEntryId,
        tokensBefore: numberOr(preparation.tokensBefore, 0),
        details: { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
      },
    }
  } catch (err) {
    return bail(err instanceof Error ? err.message : String(err))
  }
}

/** Register the `session_before_compact` handler on a pi extension api. Split
 *  out from the factory so a selfcheck can drive it with a fake `pi`. */
export function registerCompactionSummary(pi: unknown, deps: CompactionSummaryDeps): void {
  const on = (pi as { on?: unknown } | null | undefined)?.on
  if (typeof on !== 'function') return
  ;(on as (event: string, handler: (...args: unknown[]) => unknown) => void).call(
    pi,
    'session_before_compact',
    (event: unknown) => handleSessionBeforeCompact(event, deps),
  )
}

/** The host-owned pi extension factory used by BOTH seats. */
export function createCompactionSummaryExtension(
  deps: CompactionSummaryDeps,
): (pi: unknown) => void {
  return (pi: unknown) => registerCompactionSummary(pi, deps)
}

// ── the thin runtime seam (both seats share it: no second resolver) ─────────

/** The `ModelRuntime.completeSimple` slice this module needs. */
export interface CompleterRuntime {
  completeSimple(
    model: unknown,
    context: unknown,
    options?: unknown,
  ): Promise<{ content?: Array<{ type?: string; text?: string }>; stopReason?: string; errorMessage?: string }>
}

/**
 * Build the `ask` for a seat: one completion on the CHOSEN model through the
 * runtime the seat already owns. `resolve` turns the plain `{provider,id}` back
 * into the seat's own pi `Model` — the seats pass `resolveModel(runtime, …)`,
 * so there is exactly one model-resolution stack in the app.
 */
export function makeRuntimeAsk(
  runtime: CompleterRuntime,
  resolve: (providerId: string, modelId: string) => unknown,
  opts?: { maxTokens?: number },
): CompactionAsk {
  const maxTokens = opts?.maxTokens ?? 4096
  return async (systemPrompt, userText, model) => {
    const piModel = resolve(model.provider, model.id)
    const response = await runtime.completeSimple(
      piModel,
      {
        systemPrompt,
        messages: [{ role: 'user', content: [{ type: 'text', text: userText }], timestamp: Date.now() }],
      },
      { maxTokens },
    )
    if (response?.stopReason === 'error') {
      throw new Error(`compaction summary failed: ${response.errorMessage ?? 'unknown error'}`)
    }
    const content = Array.isArray(response?.content) ? response.content : []
    return content
      .filter((c): c is { type: 'text'; text: string } => !!c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
  }
}
