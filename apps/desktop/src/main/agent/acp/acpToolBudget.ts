/**
 * acpToolBudget.ts — keep MCP tool definitions inside `agy`'s customization
 * budget and direct function-name limit, and mark them eager-load.
 *
 * `agy` silently drops eager MCP functions whose full name exceeds 64 chars
 * (and gives the customization catalog a ~20k token budget). This module
 * shortens long tool names deterministically, keeps the OAuth/toolSummary
 * schema compatible with `agy`'s internal parameter, strips purely decorative
 * JSON Schema keywords, and trims descriptions until the catalog fits.
 *
 * No electron imports: transitively bundled into agentWorker.js.
 */
import { createHash } from 'node:crypto';
import { hardenToolSchemaForAgy } from './acpToolSchema.js';

export const ACP_ALWAYS_LOAD_META_KEY = 'antigravity/alwaysLoad';
export const ACP_TOOL_TOKEN_BUDGET = 18_000;
export const ACP_MIN_TRIMMED_DESC_BYTES = 24;

export function agyToolTokenCount(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

export function computeAgyToolName(serverName: string, clientName: string): string {
  const maxToolLen = Math.max(12, 64 - (`mcp_${serverName}_`).length);
  if (clientName.length <= maxToolLen) return clientName;
  const hash = createHash('sha256').update(clientName).digest('hex').slice(0, 8);
  return `t${hash}_${clientName.slice(-(maxToolLen - 10))}`;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = cloneValue(entry);
    }
    return out as T;
  }
  return value;
}

export function prepareToolSchemaForAgy(
  schema: Record<string, unknown>
): { schema: Record<string, unknown>; declaredToolSummary: boolean; requiredToolSummary: boolean } {
  const safeSchema: Record<string, unknown> = isPlainObject(schema) ? schema : {};
  const hardenedSchema = hardenToolSchemaForAgy(safeSchema);
  const properties = hardenedSchema.properties;
  const declaredToolSummary = Boolean(
    properties &&
      typeof properties === 'object' &&
      Object.prototype.hasOwnProperty.call(properties, 'toolSummary')
  );
  const requiredToolSummary =
    Array.isArray(hardenedSchema.required) && hardenedSchema.required.includes('toolSummary');
  if (!requiredToolSummary) {
    return { schema: hardenedSchema, declaredToolSummary, requiredToolSummary };
  }
  const required = (hardenedSchema.required as unknown[]).filter((entry) => entry !== 'toolSummary');
  return {
    schema: { ...hardenedSchema, required },
    declaredToolSummary,
    requiredToolSummary
  };
}

const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas'
]);

const SCHEMA_SINGLE_KEYWORDS = new Set([
  'items',
  'additionalProperties',
  'additionalItems',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contentSchema'
]);

const SCHEMA_ARRAY_KEYWORDS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);

const VERBATIM_KEYWORDS = new Set(['enum', 'const', 'default', 'required']);

/** Remove `$schema`, `title`, and `examples` only where they are schema keywords. */
function stripDecorativeInSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stripDecorativeInSchema(entry));
  if (!isPlainObject(value)) return cloneValue(value);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '$schema' || key === 'title' || key === 'examples') continue;
    if (SCHEMA_MAP_KEYWORDS.has(key)) {
      if (isPlainObject(entry)) {
        const map: Record<string, unknown> = {};
        for (const [name, subSchema] of Object.entries(entry)) {
          map[name] = stripDecorativeInSchema(subSchema);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(entry);
      }
      continue;
    }
    if (key === 'dependencies') {
      if (isPlainObject(entry)) {
        const map: Record<string, unknown> = {};
        for (const [name, dependency] of Object.entries(entry)) {
          map[name] = isPlainObject(dependency)
            ? stripDecorativeInSchema(dependency)
            : cloneValue(dependency);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(entry);
      }
      continue;
    }
    if (SCHEMA_SINGLE_KEYWORDS.has(key)) {
      out[key] =
        Array.isArray(entry) || isPlainObject(entry)
          ? stripDecorativeInSchema(entry)
          : cloneValue(entry);
      continue;
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(key)) {
      out[key] = Array.isArray(entry)
        ? entry.map((item) => stripDecorativeInSchema(item))
        : cloneValue(entry);
      continue;
    }
    if (VERBATIM_KEYWORDS.has(key)) {
      out[key] = cloneValue(entry);
      continue;
    }
    out[key] = cloneValue(entry);
  }
  return out;
}

function stripTrailingExamples(text: string): string {
  const lineMatch = /(?:\r?\n)[ \t]*Examples?[ \t]*:[\s\S]*$/.exec(text);
  if (lineMatch && lineMatch.index >= 0) return text.slice(0, lineMatch.index);
  const startMatch = /^[ \t]*Examples?[ \t]*:[\s\S]*$/.exec(text);
  if (startMatch) return '';
  const inlineMatch = /[ \t]+Examples?[ \t]*:[\s\S]*$/.exec(text);
  if (inlineMatch && inlineMatch.index >= 0) return text.slice(0, inlineMatch.index);
  return text;
}

function findSentenceBoundary(text: string): string {
  const regex = /[.!?。！？](?:\s+|$)|\n+/gu;
  let bestEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (end > bestEnd) bestEnd = end;
  }
  if (bestEnd <= 0) return '';
  if (bestEnd < Math.floor(text.length * 0.5)) return '';
  return text.slice(0, bestEnd);
}

function trimDescription(text: string, cap: number): string | undefined {
  const max = Math.max(0, Math.floor(cap));
  if (Buffer.byteLength(text, 'utf8') <= max) return text;

  const withoutExamples = stripTrailingExamples(text).replace(/\s+$/u, '');
  if (withoutExamples !== text) {
    if (withoutExamples.length === 0) return undefined;
    if (Buffer.byteLength(withoutExamples, 'utf8') <= max) return withoutExamples;
  }
  if (max < ACP_MIN_TRIMMED_DESC_BYTES) return undefined;
  if (withoutExamples.length === 0) return undefined;

  const ellipsis = '…';
  const target = max - Buffer.byteLength(ellipsis, 'utf8');
  if (target <= 0) return undefined;

  let prefix = '';
  let bytes = 0;
  for (const ch of withoutExamples) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > target) break;
    prefix += ch;
    bytes += chBytes;
  }
  if (prefix.length === 0) return undefined;

  const boundary = findSentenceBoundary(prefix);
  if (boundary) prefix = boundary;
  prefix = prefix.replace(/\s+$/u, '');
  if (prefix.length === 0) return undefined;
  return `${prefix}${ellipsis}`;
}

function isContractSchema(schema: Record<string, any>): boolean {
  const description = typeof schema.description === 'string' ? schema.description : '';
  if (description.includes('Variants:') || description.includes('Accepts anyOf:')) return true;
  const type = schema.type;
  const isObjectType =
    type === 'object' || (Array.isArray(type) && type.includes('object'));
  if (!isObjectType) return false;
  const properties = schema.properties;
  if (!isPlainObject(properties)) return true;
  return Object.keys(properties).length === 0;
}

type DescriptionCaps = { tool: number; contract: number; ordinary: number };

function transformSchemaDescriptions(value: unknown, caps: DescriptionCaps): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => transformSchemaDescriptions(entry, caps));
  }
  if (!isPlainObject(value)) return cloneValue(value);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'description') {
      if (typeof entry === 'string') {
        const cap = isContractSchema(value) ? caps.contract : caps.ordinary;
        const trimmed = trimDescription(entry, cap);
        if (trimmed !== undefined) out[key] = trimmed;
      } else {
        out[key] = cloneValue(entry);
      }
      continue;
    }
    if (SCHEMA_MAP_KEYWORDS.has(key)) {
      if (isPlainObject(entry)) {
        const map: Record<string, unknown> = {};
        for (const [name, subSchema] of Object.entries(entry)) {
          map[name] = transformSchemaDescriptions(subSchema, caps);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(entry);
      }
      continue;
    }
    if (key === 'dependencies') {
      if (isPlainObject(entry)) {
        const map: Record<string, unknown> = {};
        for (const [name, dependency] of Object.entries(entry)) {
          map[name] = isPlainObject(dependency)
            ? transformSchemaDescriptions(dependency, caps)
            : cloneValue(dependency);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(entry);
      }
      continue;
    }
    if (SCHEMA_SINGLE_KEYWORDS.has(key)) {
      out[key] =
        Array.isArray(entry) || isPlainObject(entry)
          ? transformSchemaDescriptions(entry, caps)
          : cloneValue(entry);
      continue;
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(key)) {
      out[key] = Array.isArray(entry)
        ? entry.map((item) => transformSchemaDescriptions(item, caps))
        : cloneValue(entry);
      continue;
    }
    if (VERBATIM_KEYWORDS.has(key)) {
      out[key] = cloneValue(entry);
      continue;
    }
    out[key] = cloneValue(entry);
  }
  return out;
}

function renderWithCaps<T extends { name: string; description?: string; inputSchema?: Record<string, unknown>; _meta?: Record<string, unknown> }>(
  tools: readonly T[],
  caps: DescriptionCaps
): T[] {
  return tools.map((tool) => {
    const copy = cloneValue(tool) as T;
    if (typeof copy.description === 'string') {
      const trimmed = trimDescription(copy.description, caps.tool);
      if (trimmed === undefined) delete copy.description;
      else copy.description = trimmed;
    }
    if (isPlainObject(copy.inputSchema)) {
      copy.inputSchema = transformSchemaDescriptions(copy.inputSchema, caps) as Record<string, unknown>;
    }
    return copy;
  });
}

function totalTokens(tools: readonly unknown[]): number {
  let total = 0;
  for (const tool of tools) {
    total += agyToolTokenCount(JSON.stringify(tool));
  }
  return total;
}

function searchMaxCap(fits: (cap: number) => boolean): number {
  if (!fits(0)) return 0;
  let lo = 1;
  let hi = 4000;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function fitMcpTools<
  T extends { name: string; description?: string; inputSchema?: Record<string, unknown>; _meta?: Record<string, unknown> }
>(tools: readonly T[], budget: number = ACP_TOOL_TOKEN_BUDGET): T[] {
  const source = Array.isArray(tools) ? tools : [];
  const cloned = source.map((tool) => cloneValue(tool));
  if (totalTokens(cloned) <= budget) return cloned;

  const stripped = source.map((tool) => {
    const copy = cloneValue(tool);
    if (isPlainObject(copy.inputSchema)) {
      copy.inputSchema = stripDecorativeInSchema(copy.inputSchema) as Record<string, unknown>;
    }
    return copy;
  });
  if (totalTokens(stripped) <= budget) return stripped;

  const capsFor = (cap: number): DescriptionCaps => ({
    tool: Math.floor(cap * 2.5),
    contract: Math.floor(cap * 11),
    ordinary: cap
  });

  const firstBest = searchMaxCap((cap) => totalTokens(renderWithCaps(stripped, capsFor(cap))) <= budget);
  let chosen = renderWithCaps(stripped, capsFor(firstBest));
  if (firstBest < ACP_MIN_TRIMMED_DESC_BYTES) {
    const leanCapsFor = (cap: number): DescriptionCaps => ({
      tool: Math.floor(cap * 2.5),
      contract: Math.floor(cap * 11),
      ordinary: ACP_MIN_TRIMMED_DESC_BYTES - 1
    });
    const leanBest = searchMaxCap(
      (cap) => totalTokens(renderWithCaps(stripped, leanCapsFor(cap))) <= budget
    );
    const lean = renderWithCaps(stripped, leanCapsFor(leanBest));
    if (totalTokens(lean) <= budget) chosen = lean;
  }
  return chosen;
}
