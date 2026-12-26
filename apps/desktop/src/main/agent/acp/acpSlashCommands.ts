/**
 * acpSlashCommands.ts — defuse standalone slash-command tokens before text
 * enters `agy` and restore them in tool-call arguments/results.
 *
 * Why: `agy` splits prompts on Go `unicode.IsSpace` and interprets a leading
 * `/<command>` token as a CLI slash command. User prose or task text that
 * happens to contain `/plan` at a token boundary must stay literal text. We
 * insert U+2060 WORD JOINER immediately after the slash so the token no longer
 * starts with `/`; `restoreAcpSlashCommands` removes the joiner recursively
 * from structured values before they are shown or sent to tools.
 *
 * No electron imports: transitively bundled into agentWorker.js.
 */

export const ACP_SLASH_JOINER = '\u2060';

export const DEFAULT_ACP_SLASH_COMMANDS: readonly string[] = Object.freeze([
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'agy-customizations',
  'antigravity-guide',
  'run-workflow',
  'swarm'
]);

// Exact Go unicode.IsSpace set: '\t','\n','\v','\f','\r',' ',
// U+0085, U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000.
const GO_SPACE_CLASS =
  '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';

const MAX_CACHE_ENTRIES = 64;

interface CompiledPatterns {
  defuse: RegExp;
  restore: RegExp;
}

const patternCache = new Map<string, CompiledPatterns>();

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeCommands(commands?: Iterable<string>): string[] {
  const source = commands === undefined ? DEFAULT_ACP_SLASH_COMMANDS : commands;
  const unique = new Set<string>();
  for (const command of source) {
    if (typeof command === 'string' && command.length > 0) unique.add(command);
  }
  // Longest first so `/grill-me` is preferred over any prefix alternative.
  return [...unique].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function compilePatterns(commandList: string[]): CompiledPatterns {
  if (commandList.length === 0) {
    // A regex that never matches but keeps the same shape.
    return {
      defuse: /(?!)/g,
      restore: /(?!)/g
    };
  }
  const key = commandList.join('\u0000');
  const cached = patternCache.get(key);
  if (cached) return cached;

  const alternation = commandList.map(escapeRegexLiteral).join('|');
  const defuse = new RegExp(
    `(^|${GO_SPACE_CLASS})\\/(?:${alternation})(?=$|${GO_SPACE_CLASS})`,
    'gu'
  );
  const restore = new RegExp(`\\/${ACP_SLASH_JOINER}(${alternation})`, 'gu');
  const compiled = { defuse, restore };
  if (patternCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = patternCache.keys().next().value;
    if (oldest !== undefined) patternCache.delete(oldest);
  }
  patternCache.set(key, compiled);
  return compiled;
}

/**
 * Insert U+2060 after the slash of standalone `/<command>` tokens bounded by
 * start/end-of-string or a Go whitespace character.
 */
export function defuseAcpSlashCommands(
  text: string,
  commands?: Iterable<string>
): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  const commandList = normalizeCommands(commands);
  if (commandList.length === 0) return text;
  const { defuse } = compilePatterns(commandList);
  defuse.lastIndex = 0;
  const replaced = text.replace(
    defuse,
    (match: string, leading: string) => `${leading}/${ACP_SLASH_JOINER}${match.slice(leading.length + 1)}`
  );
  defuse.lastIndex = 0;
  return replaced;
}

function restoreString(text: string, commandList: string[]): string {
  if (typeof text !== 'string' || !text.includes(`/${ACP_SLASH_JOINER}`)) return text;
  if (commandList.length === 0) return text;
  const { restore } = compilePatterns(commandList);
  restore.lastIndex = 0;
  const restored = text.replace(restore, '/$1');
  restore.lastIndex = 0;
  return restored;
}

function restoreValue<T>(value: T, commandList: string[]): T {
  if (typeof value === 'string') return restoreString(value, commandList) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((entry) => restoreValue(entry, commandList)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = restoreValue(entry, commandList);
      }
      return out as T;
    }
  }
  return value;
}

/**
 * Remove inserted U+2060 joiners after `/` recursively across strings, arrays
 * and plain objects. Non-string primitives are returned untouched.
 */
export function restoreAcpSlashCommands<T>(value: T, commands?: Iterable<string>): T {
  const commandList = normalizeCommands(commands);
  if (commandList.length === 0) return value;
  return restoreValue(value, commandList);
}

export interface AcpSlashRestoreStream {
  push(chunk: string): string;
  flush(): string;
}

/**
 * Incremental restorer for streamed assistant text. Holds back a trailing
 * `/` or partial `/<U+2060><command>` suffix until the next chunk (or flush)
 * proves whether it is a defused slash command, so chunk boundaries never
 * leak U+2060 into emitted output.
 */
export function createAcpSlashRestoreStream(
  commands?: Iterable<string> | (() => Iterable<string>)
): AcpSlashRestoreStream {
  let pending = '';
  const resolveCommands = (): string[] =>
    normalizeCommands(typeof commands === 'function' ? commands() : commands);

  return {
    push(chunk: string): string {
      if (typeof chunk !== 'string' || chunk.length === 0) return '';
      const buf = pending + chunk;
      pending = '';
      const commandList = resolveCommands();
      if (commandList.length === 0) return buf;
      const maxCmdLen = commandList[0].length;
      const scanStart = Math.max(0, buf.length - (maxCmdLen + 1));
      for (let idx = scanStart; idx < buf.length; idx += 1) {
        if (buf[idx] !== '/') continue;
        const tail = buf.slice(idx);
        let hold = tail === '/' || tail === `/${ACP_SLASH_JOINER}`;
        if (!hold && tail.startsWith(`/${ACP_SLASH_JOINER}`)) {
          const after = tail.slice(2);
          hold = commandList.some(
            (cmd) => cmd.length > after.length && cmd.startsWith(after)
          );
        }
        if (!hold) continue;
        pending = tail;
        const ready = buf.slice(0, idx);
        return ready ? restoreString(ready, commandList) : '';
      }
      return restoreString(buf, commandList);
    },
    flush(): string {
      if (!pending) return '';
      const tail = pending;
      pending = '';
      const commandList = resolveCommands();
      return commandList.length === 0 ? tail : restoreString(tail, commandList);
    }
  };
}
