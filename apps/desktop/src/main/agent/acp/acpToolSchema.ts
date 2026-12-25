/**
 * acpToolSchema.ts — pure JSON Schema hardening for MCP tool declarations
 * forwarded to `agy` / Gemini function declarations.
 *
 * Why: MCP servers routinely publish JSON Schema draft 2020-12 constructs
 * (`$defs`/`$ref`, `const`, `anyOf`/`oneOf`/`allOf`, nullable type arrays,
 * tuple `prefixItems`, JavaScript-only regex features) that Gemini function
 * declaration validation rejects or silently misinterprets. This module lowers
 * those constructs into a compact, predictable object schema without ever
 * mutating the caller's input.
 *
 * Ordering contract (`hardenToolSchemaForAgy`):
 *   1. `expandToolSchema`     — inline refs, lower combinators/const/type arrays
 *   2. `ensureArrayItems`     — fill/merge array `items` (must run AFTER step 1,
 *                               otherwise step 1 would collapse the permissive
 *                               fallback `anyOf` union back into one branch)
 *   3. `sanitizeRe2PatternFields` — strip patterns RE2 cannot compile
 *
 * No electron imports: transitively bundled into agentWorker.js.
 */

const MAX_EXPANSION_DEPTH = 64;
const MAX_EXPANDED_NODES = 8192;
const MAX_EXPANDED_BYTES = 256 * 1024;

type SchemaObj = Record<string, unknown>;

const VERBATIM_KEYWORDS = new Set([
  'enum',
  'const',
  'default',
  'required',
  'examples',
  'example'
]);

const MAP_SCHEMA_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas'
]);

const SINGLE_SCHEMA_KEYWORDS = new Set([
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

const ARRAY_SCHEMA_KEYWORDS = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems'
]);

const BOUND_LOWER_KEYWORDS = ['minimum', 'minLength', 'minItems', 'minProperties'] as const;
const BOUND_UPPER_KEYWORDS = ['maximum', 'maxLength', 'maxItems', 'maxProperties'] as const;

function isPlainObject(value: unknown): value is SchemaObj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneValue(entry)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: SchemaObj = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = cloneValue(entry);
    }
    return out as T;
  }
  return value;
}

function appendDescription(existing: unknown, hint: string): string {
  const base = typeof existing === 'string' ? existing : '';
  if (!hint) return base;
  if (!base) return hint;
  if (base.includes(hint)) return base;
  return `${base} ${hint}`;
}

function inferTypeFromValue(value: unknown): string | undefined {
  if (value === null) return undefined;
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'number':
      return Number.isInteger(value) ? 'integer' : 'number';
    case 'object':
      return 'object';
    default:
      return undefined;
  }
}

function inferUniformEnumType(values: unknown[]): string | undefined {
  if (values.length === 0) return undefined;
  let candidate: string | undefined;
  for (const value of values) {
    const type = inferTypeFromValue(value);
    if (!type) return undefined;
    if (type === 'number' || type === 'integer') {
      if (candidate && candidate !== 'number' && candidate !== 'integer') return undefined;
      candidate = candidate === 'integer' && type === 'integer' ? 'integer' : 'number';
      continue;
    }
    if (candidate && candidate !== type) return undefined;
    candidate = type;
  }
  return candidate;
}

function limitFallback(description: string): SchemaObj {
  return { type: 'object', description };
}

function guardExpandedSize(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  let bytes = 0;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return limitFallback('Schema could not be serialized; structure omitted.');
  }
  if (bytes > MAX_EXPANDED_BYTES) {
    return limitFallback('Schema exceeded the maximum expanded size; structure omitted.');
  }
  return value;
}

function resolveJsonPointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith('#')) return undefined;
  const fragment = ref.slice(1);
  if (fragment === '') return root;
  if (!fragment.startsWith('/')) return undefined;
  const segments = fragment
    .slice(1)
    .split('/')
    .map((rawSegment) => {
      let segment = rawSegment;
      try {
        segment = decodeURIComponent(segment);
      } catch {
        // Keep the raw segment when percent decoding fails.
      }
      return segment.replace(/~1/g, '/').replace(/~0/g, '~');
    });
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (isPlainObject(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
      current = current[segment];
      continue;
    }
    return undefined;
  }
  return current;
}

interface ExpandState {
  root: SchemaObj;
  activeRefs: Set<string>;
  nodes: number;
  nodesExhausted: boolean;
}

function normalizeConstAndType(node: SchemaObj): SchemaObj {
  const out: SchemaObj = { ...node };
  if (Object.prototype.hasOwnProperty.call(out, 'const')) {
    const value = out.const;
    delete out.const;
    if (value === null) {
      out.description = appendDescription(out.description, 'Allowed value: null.');
    } else {
      out.enum = [cloneValue(value)];
      if (out.type === undefined) {
        const inferred = inferTypeFromValue(value);
        if (inferred) out.type = inferred;
      }
    }
  }
  if (Array.isArray(out.type)) {
    const types = [...new Set(out.type.filter((entry): entry is string => typeof entry === 'string'))];
    const nullable = types.includes('null');
    const nonNull = types.filter((entry) => entry !== 'null');
    if (nonNull.length === 1) {
      out.type = nonNull[0];
      if (nullable) out.description = appendDescription(out.description, 'Can be null.');
    } else if (nonNull.length > 1) {
      out.type = nonNull[0];
      const hint = `${nullable ? 'Can be null. ' : ''}Accepted types: ${nonNull.join(' | ')}.`;
      out.description = appendDescription(out.description, hint);
    } else if (nullable) {
      delete out.type;
      out.description = appendDescription(out.description, 'Can be null.');
    } else {
      delete out.type;
    }
  }
  return out;
}

function expandMapSchemas(value: unknown, state: ExpandState, depth: number): unknown {
  if (!isPlainObject(value)) return cloneValue(value);
  const out: SchemaObj = {};
  for (const [key, entry] of Object.entries(value)) {
    if (state.nodes >= MAX_EXPANDED_NODES) {
      state.nodesExhausted = true;
      out[key] = limitFallback('Schema expansion limit reached; structure omitted.');
      continue;
    }
    out[key] = expandNode(entry, state, depth + 1);
  }
  return out;
}

function expandDependencies(value: unknown, state: ExpandState, depth: number): unknown {
  if (!isPlainObject(value)) return cloneValue(value);
  const out: SchemaObj = {};
  for (const [key, entry] of Object.entries(value)) {
    if (Array.isArray(entry)) {
      out[key] = cloneValue(entry);
    } else if (isPlainObject(entry)) {
      out[key] = expandNode(entry, state, depth + 1);
    } else {
      out[key] = cloneValue(entry);
    }
  }
  return out;
}

function expandBaseFields(node: SchemaObj, state: ExpandState, depth: number): SchemaObj {
  const out: SchemaObj = {};
  for (const [key, value] of Object.entries(node)) {
    if (
      key === '$ref' ||
      key === '$defs' ||
      key === 'definitions' ||
      key === 'allOf' ||
      key === 'anyOf' ||
      key === 'oneOf'
    ) {
      continue;
    }
    if (MAP_SCHEMA_KEYWORDS.has(key)) {
      out[key] = expandMapSchemas(value, state, depth);
      continue;
    }
    if (key === 'dependencies') {
      out[key] = expandDependencies(value, state, depth);
      continue;
    }
    if (VERBATIM_KEYWORDS.has(key)) {
      out[key] = cloneValue(value);
      continue;
    }
    if (key === 'items') {
      if (Array.isArray(value)) {
        out[key] = value.map((entry) => expandNode(entry, state, depth + 1));
      } else if (isPlainObject(value)) {
        out[key] = expandNode(value, state, depth + 1);
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (SINGLE_SCHEMA_KEYWORDS.has(key)) {
      if (isPlainObject(value)) {
        out[key] = expandNode(value, state, depth + 1);
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (ARRAY_SCHEMA_KEYWORDS.has(key)) {
      out[key] = Array.isArray(value)
        ? value.map((entry) => expandNode(entry, state, depth + 1))
        : cloneValue(value);
      continue;
    }
    out[key] = cloneValue(value);
  }
  return out;
}

function typesCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  return (a === 'number' && b === 'integer') || (a === 'integer' && b === 'number');
}

function intersectType(a: string, b: string): string | undefined {
  if (a === b) return a;
  if ((a === 'number' && b === 'integer') || (a === 'integer' && b === 'number')) {
    return 'integer';
  }
  return undefined;
}

interface MergeOutcome {
  schema: SchemaObj;
  conflict: boolean;
}

function mergeIntersection(a: SchemaObj, b: SchemaObj): MergeOutcome {
  const out: SchemaObj = { ...a };
  let conflict = false;

  for (const [key, value] of Object.entries(b)) {
    if (key === 'description') {
      if (typeof value === 'string') {
        out.description = appendDescription(out.description, value);
      }
      continue;
    }
    if (key === 'required') {
      const existing = Array.isArray(out.required) ? out.required : [];
      const incoming = Array.isArray(value) ? value : [];
      const merged = [...existing];
      for (const entry of incoming) {
        if (!merged.includes(entry)) merged.push(entry);
      }
      out.required = merged;
      continue;
    }
    if (key === 'type') {
      const current = typeof out.type === 'string' ? out.type : undefined;
      const incoming = typeof value === 'string' ? value : undefined;
      if (current && incoming) {
        const merged = intersectType(current, incoming);
        if (!merged) {
          conflict = true;
        } else {
          out.type = merged;
        }
      } else if (incoming) {
        out.type = incoming;
      }
      continue;
    }
    if (key === 'properties' && isPlainObject(value)) {
      const existingProps = isPlainObject(out.properties) ? out.properties : {};
      const mergedProps: SchemaObj = { ...existingProps };
      for (const [propName, propSchema] of Object.entries(value)) {
        const currentProp = mergedProps[propName];
        if (isPlainObject(currentProp) && isPlainObject(propSchema)) {
          const nested = mergeIntersection(currentProp, propSchema);
          mergedProps[propName] = nested.schema;
          if (nested.conflict) conflict = true;
        } else if (currentProp === undefined) {
          mergedProps[propName] = cloneValue(propSchema);
        }
      }
      out.properties = mergedProps;
      continue;
    }
    if ((BOUND_LOWER_KEYWORDS as readonly string[]).includes(key)) {
      const current = out[key];
      if (typeof current === 'number' && typeof value === 'number') {
        out[key] = Math.max(current, value);
      } else if (current === undefined) {
        out[key] = value;
      }
      continue;
    }
    if ((BOUND_UPPER_KEYWORDS as readonly string[]).includes(key)) {
      const current = out[key];
      if (typeof current === 'number' && typeof value === 'number') {
        out[key] = Math.min(current, value);
      } else if (current === undefined) {
        out[key] = value;
      }
      continue;
    }
    if (key === 'enum') {
      if (Array.isArray(out.enum) && Array.isArray(value)) {
        const currentValues = out.enum;
        out.enum = value.filter((entry) =>
          currentValues.some((existing) => Object.is(existing, entry))
        );
      } else if (out.enum === undefined) {
        out.enum = cloneValue(value);
      }
      continue;
    }
    if (key === 'items') {
      if (isPlainObject(out.items) && isPlainObject(value)) {
        const nested = mergeIntersection(out.items, value);
        out.items = nested.schema;
        if (nested.conflict) conflict = true;
      } else if (out.items === undefined) {
        out.items = cloneValue(value);
      }
      continue;
    }
    if (key === 'additionalProperties') {
      if (out.additionalProperties === undefined) {
        out.additionalProperties = cloneValue(value);
      } else if (
        isPlainObject(out.additionalProperties) &&
        isPlainObject(value)
      ) {
        const nested = mergeIntersection(out.additionalProperties, value);
        out.additionalProperties = nested.schema;
        if (nested.conflict) conflict = true;
      } else if (value === false) {
        out.additionalProperties = false;
      }
      continue;
    }
    if (out[key] === undefined) {
      out[key] = cloneValue(value);
    }
  }

  return { schema: out, conflict };
}

function mergeAllOfBranches(base: SchemaObj, branches: SchemaObj[]): SchemaObj {
  let current = base;
  let conflict = false;
  for (const branch of branches) {
    const outcome = mergeIntersection(current, branch);
    current = outcome.schema;
    if (outcome.conflict) conflict = true;
  }
  if (conflict) {
    current.description = appendDescription(
      current.description,
      'Combined schema branches had conflicting types; kept the first structural type.'
    );
  }
  return current;
}

function isNullSchema(node: SchemaObj): boolean {
  if (node.type === 'null') return true;
  if (Array.isArray(node.type) && node.type.length === 1 && node.type[0] === 'null') return true;
  if (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === null) return true;
  const structuralKeys = Object.keys(node).filter((key) => key !== 'description');
  if (
    structuralKeys.length === 0 &&
    typeof node.description === 'string' &&
    /Allowed value:\s*null/i.test(node.description)
  ) {
    return true;
  }
  return false;
}

function summarizeBranch(node: SchemaObj): string {
  if (typeof node.title === 'string' && node.title.trim()) return node.title.trim();
  if (typeof node.description === 'string' && node.description.trim()) {
    const first = node.description.trim().split(/[.\n]/)[0]?.trim() ?? '';
    if (first) return first.length > 80 ? `${first.slice(0, 77)}...` : first;
  }
  if (isPlainObject(node.properties)) {
    const keys = Object.keys(node.properties);
    if (keys.length > 0) return `{${keys.join(', ')}}`;
  }
  if (typeof node.type === 'string') return node.type;
  if (Array.isArray(node.enum)) {
    return node.enum
      .slice(0, 4)
      .map((value) => JSON.stringify(value))
      .join('|');
  }
  return 'value';
}

function isLiteralOnlyBranch(node: SchemaObj): boolean {
  if (!Array.isArray(node.enum) || node.enum.length === 0) return false;
  const allowedKeys = new Set(['type', 'enum', 'description', 'default', 'title']);
  return Object.keys(node).every((key) => allowedKeys.has(key));
}

function unionValues<T>(lists: T[][]): T[] {
  const out: T[] = [];
  for (const list of lists) {
    for (const entry of list) {
      if (!out.some((existing) => Object.is(existing, entry))) out.push(entry);
    }
  }
  return out;
}

function mergeUnionProperty(a: SchemaObj, b: SchemaObj): SchemaObj {
  if (Array.isArray(a.enum) && Array.isArray(b.enum)) {
    const merged: SchemaObj = { ...a, enum: unionValues([a.enum, b.enum]) };
    if (typeof merged.type !== 'string') {
      const inferred = inferUniformEnumType(merged.enum as unknown[]);
      if (inferred) merged.type = inferred;
    }
    if (typeof b.description === 'string') {
      merged.description = appendDescription(merged.description, b.description);
    }
    return merged;
  }
  if (typeof a.type === 'string' && a.type === b.type) {
    const merged: SchemaObj = { ...a };
    if (typeof b.description === 'string') {
      merged.description = appendDescription(merged.description, b.description);
    }
    for (const key of BOUND_LOWER_KEYWORDS) {
      const av = a[key];
      const bv = b[key];
      if (typeof av === 'number' && typeof bv === 'number') merged[key] = Math.min(av, bv);
    }
    for (const key of BOUND_UPPER_KEYWORDS) {
      const av = a[key];
      const bv = b[key];
      if (typeof av === 'number' && typeof bv === 'number') merged[key] = Math.max(av, bv);
    }
    return merged;
  }
  const merged: SchemaObj = { anyOf: [cloneValue(a), cloneValue(b)] };
  const descriptions = [a.description, b.description].filter(
    (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
  );
  if (descriptions.length > 0) merged.description = descriptions.join(' ');
  return merged;
}

function lowerUnionBranches(
  base: SchemaObj,
  branches: SchemaObj[],
  keyword: 'anyOf' | 'oneOf'
): SchemaObj {
  const nullable = branches.some(isNullSchema);
  const nonNull = branches.filter((branch) => !isNullSchema(branch));
  const nullableHint = 'Can be null.';

  if (nonNull.length === 0) {
    const out: SchemaObj = { ...base };
    out.description = appendDescription(out.description, nullableHint);
    return out;
  }

  if (nonNull.length === 1) {
    const outcome = mergeIntersection(base, nonNull[0]);
    const out = outcome.schema;
    if (nullable) out.description = appendDescription(out.description, nullableHint);
    return out;
  }

  // All literal branches (enum/const lowered to enum): combine into one enum.
  if (nonNull.every(isLiteralOnlyBranch)) {
    const out: SchemaObj = { ...base };
    const enumValues = unionValues(
      nonNull.map((branch) => (branch.enum as unknown[]).map((entry) => cloneValue(entry)))
    );
    out.enum = enumValues;
    if (typeof out.type !== 'string') {
      const inferred = inferUniformEnumType(enumValues);
      if (inferred) out.type = inferred;
    }
    const descriptions = nonNull
      .map((branch) => branch.description)
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
    for (const description of descriptions) {
      out.description = appendDescription(out.description, description);
    }
    if (nullable) out.description = appendDescription(out.description, nullableHint);
    return out;
  }

  // Same primitive family: choose common type and union literal values.
  const primitiveTypes = new Set(['string', 'number', 'integer', 'boolean']);
  const branchTypes = nonNull.map((branch) =>
    typeof branch.type === 'string' ? branch.type : undefined
  );
  const allPrimitive = branchTypes.every(
    (type): type is string => typeof type === 'string' && primitiveTypes.has(type)
  );
  if (allPrimitive) {
    const families = new Set(
      branchTypes.map((type) => (type === 'integer' || type === 'number' ? 'number' : type))
    );
    if (families.size === 1) {
      const family = [...families][0];
      const out: SchemaObj = { ...base };
      if (family === 'number') {
        out.type = branchTypes.every((type) => type === 'integer') ? 'integer' : 'number';
      } else {
        out.type = family;
      }
      if (nonNull.every((branch) => Array.isArray(branch.enum))) {
        const enumValues = unionValues(
          nonNull.map((branch) => (branch.enum as unknown[]).map((entry) => cloneValue(entry)))
        );
        out.enum = enumValues;
      }
      for (const description of nonNull
        .map((branch) => branch.description)
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)) {
        out.description = appendDescription(out.description, description);
      }
      if (nullable) out.description = appendDescription(out.description, nullableHint);
      return out;
    }
  }

  // All object branches: merge properties, intersect required, summarize variants.
  const allObject = nonNull.every(
    (branch) =>
      branch.type === 'object' ||
      (branch.type === undefined && isPlainObject(branch.properties))
  );
  if (allObject) {
    const out: SchemaObj = { ...base };
    out.type = typeof out.type === 'string' ? out.type : 'object';
    const properties: SchemaObj = {};
    if (isPlainObject(out.properties)) {
      for (const [key, value] of Object.entries(out.properties)) {
        properties[key] = cloneValue(value);
      }
    }
    for (const branch of nonNull) {
      if (!isPlainObject(branch.properties)) continue;
      for (const [key, value] of Object.entries(branch.properties)) {
        if (!isPlainObject(value)) {
          if (properties[key] === undefined) properties[key] = cloneValue(value);
          continue;
        }
        const existing = properties[key];
        if (isPlainObject(existing)) {
          properties[key] = mergeUnionProperty(existing, value);
        } else {
          properties[key] = cloneValue(value);
        }
      }
    }
    out.properties = properties;

    const branchRequiredLists = nonNull.map((branch) =>
      Array.isArray(branch.required)
        ? branch.required.filter((entry): entry is string => typeof entry === 'string')
        : []
    );
    let intersection: string[] = branchRequiredLists[0] ?? [];
    for (const list of branchRequiredLists.slice(1)) {
      intersection = intersection.filter((entry) => list.includes(entry));
    }
    const baseRequired = Array.isArray(out.required)
      ? out.required.filter((entry): entry is string => typeof entry === 'string')
      : [];
    out.required = [...new Set([...baseRequired, ...intersection])];

    const summaries = nonNull.map(summarizeBranch);
    const variantHint = `Variants: ${summaries.join(' | ')}.`;
    out.description = appendDescription(out.description, variantHint);
    if (nullable) out.description = appendDescription(out.description, nullableHint);
    return out;
  }

  // Incompatible branch types: keep one clean structural type + variant hint.
  const out: SchemaObj = { ...base };
  if (typeof out.type !== 'string') {
    const definedTypes = branchTypes.filter(
      (type): type is string => typeof type === 'string' && type.length > 0
    );
    const uniqueTypes = [...new Set(definedTypes)];
    if (uniqueTypes.includes('object')) out.type = 'object';
    else if (uniqueTypes.includes('array')) out.type = 'array';
    else if (uniqueTypes.includes('string')) out.type = 'string';
    else if (uniqueTypes.includes('number') || uniqueTypes.includes('integer')) out.type = 'number';
    else if (uniqueTypes.includes('boolean')) out.type = 'boolean';
    else out.type = 'object';
  }
  const typeSummary =
    [...new Set(branchTypes.filter((type): type is string => typeof type === 'string'))].join(' | ') ||
    'value';
  const summaries = nonNull.map(summarizeBranch);
  const hint = `Accepts ${keyword}: ${typeSummary}. Variants: ${summaries.join(' | ')}.`;
  out.description = appendDescription(out.description, hint);
  if (nullable) out.description = appendDescription(out.description, nullableHint);
  return out;
}

function expandNode(raw: unknown, state: ExpandState, depth: number): unknown {
  if (depth > MAX_EXPANSION_DEPTH) {
    return limitFallback('Schema nesting exceeded the maximum depth; structure omitted.');
  }
  if (state.nodes >= MAX_EXPANDED_NODES) {
    state.nodesExhausted = true;
    return limitFallback('Schema expansion limit reached; structure omitted.');
  }
  state.nodes += 1;

  if (!isPlainObject(raw)) return cloneValue(raw);
  const node = raw;

  if (typeof node.$ref === 'string' && node.$ref.startsWith('#')) {
    const ref = node.$ref;
    const siblings: SchemaObj = {};
    for (const [key, value] of Object.entries(node)) {
      if (key !== '$ref') siblings[key] = value;
    }
    const target = resolveJsonPointer(state.root, ref);
    if (!isPlainObject(target)) {
      const rest: SchemaObj = { ...siblings };
      rest.description = appendDescription(
        rest.description,
        `Unresolved schema reference ${ref}; structure omitted.`
      );
      return guardExpandedSize(expandNode(rest, state, depth + 1));
    }
    if (state.activeRefs.has(ref)) {
      const baseType =
        typeof siblings.type === 'string'
          ? siblings.type
          : typeof target.type === 'string'
            ? target.type
            : 'object';
      const description = appendDescription(
        typeof siblings.description === 'string' ? siblings.description : target.description,
        `Recursive schema reference ${ref} truncated.`
      );
      return { type: baseType, description };
    }
    state.activeRefs.add(ref);
    try {
      const merged: SchemaObj = { ...target };
      for (const [key, value] of Object.entries(siblings)) {
        if (
          key === 'description' &&
          typeof merged.description === 'string' &&
          typeof value === 'string'
        ) {
          merged.description = appendDescription(merged.description, value);
        } else {
          merged[key] = value;
        }
      }
      return guardExpandedSize(expandNode(merged, state, depth + 1));
    } finally {
      state.activeRefs.delete(ref);
    }
  }

  let working = normalizeConstAndType(expandBaseFields(node, state, depth));

  if (Array.isArray(node.allOf) && node.allOf.length > 0) {
    const branches = node.allOf
      .map((branch) => expandNode(branch, state, depth + 1))
      .filter((branch): branch is SchemaObj => isPlainObject(branch));
    if (branches.length > 0) {
      working = mergeAllOfBranches(working, branches);
    }
  }

  for (const keyword of ['anyOf', 'oneOf'] as const) {
    const rawBranches = node[keyword];
    if (!Array.isArray(rawBranches) || rawBranches.length === 0) continue;
    const branches = rawBranches.map((branch) => expandNode(branch, state, depth + 1));
    const plainBranches = branches.filter((branch): branch is SchemaObj =>
      isPlainObject(branch)
    );
    if (plainBranches.length === 0) {
      working.description = appendDescription(
        working.description,
        `Empty ${keyword} branches were ignored.`
      );
      continue;
    }
    working = lowerUnionBranches(working, plainBranches, keyword);
  }

  // Guarantee normalized const/type after merges too.
  working = normalizeConstAndType(working);
  return guardExpandedSize(working);
}

/**
 * Expand local JSON Pointer `$ref`s and lower draft 2020-12 combinators/const/
 * nullable type arrays into a Gemini-friendly schema tree. Never mutates `root`.
 */
export function expandToolSchema(root: Record<string, unknown>): Record<string, unknown> {
  const safeRoot: SchemaObj = isPlainObject(root) ? root : {};
  const state: ExpandState = {
    root: safeRoot,
    activeRefs: new Set<string>(),
    nodes: 0,
    nodesExhausted: false
  };
  const expanded = expandNode(safeRoot, state, 0);
  const out: SchemaObj = isPlainObject(expanded) ? expanded : {};
  // Definitions are fully inlined; drop the now-dead definition tables.
  delete out.$defs;
  delete out.definitions;
  return out;
}

// ---------------------------------------------------------------------------
// ensureArrayItems
// ---------------------------------------------------------------------------

const PERMISSIVE_ITEM_SCHEMA: SchemaObj = {
  anyOf: [
    { type: 'string' },
    { type: 'number' },
    { type: 'integer' },
    { type: 'boolean' },
    { type: 'object' }
  ]
};

function hasTypedItemsSchema(items: unknown): items is SchemaObj {
  if (!isPlainObject(items)) return false;
  if (typeof items.type === 'string' || Array.isArray(items.type)) return true;
  if (Array.isArray(items.anyOf) || Array.isArray(items.oneOf) || Array.isArray(items.allOf)) {
    return true;
  }
  if (Array.isArray(items.enum) || items.const !== undefined) return true;
  if (isPlainObject(items.properties)) return true;
  if (items.items !== undefined) return true;
  if (typeof items.$ref === 'string') return true;
  return false;
}

function permissiveItemSchema(description?: string): SchemaObj {
  const out = cloneValue(PERMISSIVE_ITEM_SCHEMA);
  if (description) out.description = description;
  return out;
}

function inferMergedTupleItemSchema(branches: unknown[]): SchemaObj {
  const plain = branches.filter((branch): branch is SchemaObj => isPlainObject(branch));
  if (plain.length === 0) return permissiveItemSchema();
  if (plain.length === 1) return cloneValue(plain[0]);

  const typeOf = (branch: SchemaObj): string | undefined => {
    if (typeof branch.type === 'string') return branch.type;
    if (isPlainObject(branch.properties)) return 'object';
    if (Array.isArray(branch.enum)) return inferUniformEnumType(branch.enum);
    return undefined;
  };
  const types = plain.map(typeOf);
  const defined = types.filter((type): type is string => typeof type === 'string');
  const families = new Set(
    defined.map((type) => (type === 'number' || type === 'integer' ? 'number' : type))
  );

  if (defined.length === plain.length && families.size === 1) {
    const family = [...families][0];
    if (family === 'object') {
      const properties: SchemaObj = {};
      for (const branch of plain) {
        if (!isPlainObject(branch.properties)) continue;
        for (const [key, value] of Object.entries(branch.properties)) {
          if (!isPlainObject(value)) {
            if (properties[key] === undefined) properties[key] = cloneValue(value);
            continue;
          }
          const existing = properties[key];
          properties[key] = isPlainObject(existing)
            ? mergeUnionProperty(existing, value)
            : cloneValue(value);
        }
      }
      const requiredLists = plain.map((branch) =>
        Array.isArray(branch.required)
          ? branch.required.filter((entry): entry is string => typeof entry === 'string')
          : []
      );
      let intersection = requiredLists[0] ?? [];
      for (const list of requiredLists.slice(1)) {
        intersection = intersection.filter((entry) => list.includes(entry));
      }
      const out: SchemaObj = { type: 'object', properties };
      if (intersection.length > 0) out.required = intersection;
      return out;
    }
    const out: SchemaObj = {
      type:
        family === 'number'
          ? defined.every((type) => type === 'integer')
            ? 'integer'
            : 'number'
          : family
    };
    if (plain.every((branch) => Array.isArray(branch.enum))) {
      out.enum = unionValues(
        plain.map((branch) => (branch.enum as unknown[]).map((entry) => cloneValue(entry)))
      );
    }
    if (family === 'array') {
      const itemSchemas = plain
        .map((branch) => branch.items)
        .filter((entry): entry is SchemaObj => isPlainObject(entry));
      if (itemSchemas.length > 0) out.items = inferMergedTupleItemSchema(itemSchemas);
    }
    if (family === 'string') {
      const minLengths = plain
        .map((branch) => branch.minLength)
        .filter((entry): entry is number => typeof entry === 'number');
      const maxLengths = plain
        .map((branch) => branch.maxLength)
        .filter((entry): entry is number => typeof entry === 'number');
      if (minLengths.length === plain.length) out.minLength = Math.min(...minLengths);
      if (maxLengths.length === plain.length) out.maxLength = Math.max(...maxLengths);
    }
    return out;
  }

  // Incompatible tuple positions: preserve each schema as an explicit union.
  const seen = new Set<string>();
  const unique: SchemaObj[] = [];
  for (const branch of plain) {
    const key = JSON.stringify(branch);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cloneValue(branch));
  }
  if (unique.length === 1) return unique[0];
  return { anyOf: unique };
}

function normalizeArrayNode(out: SchemaObj): SchemaObj {
  const declaresArray =
    out.type === 'array' || (Array.isArray(out.type) && out.type.includes('array'));
  if (!declaresArray) return out;

  const prefix = Array.isArray(out.prefixItems) ? out.prefixItems : null;
  const tupleItems = Array.isArray(out.items) ? out.items : null;
  if (prefix || tupleItems) {
    const branches: unknown[] = [...(prefix ?? []), ...(tupleItems ?? [])];
    delete out.prefixItems;
    out.items = inferMergedTupleItemSchema(branches);
    out.description = appendDescription(
      out.description,
      'Tuple item schemas were merged into a single item schema.'
    );
    return out;
  }

  const items = out.items;
  if (isPlainObject(items)) {
    let itemSchema: SchemaObj = items;
    if (itemSchema.type === undefined && isPlainObject(itemSchema.properties)) {
      itemSchema = { ...itemSchema, type: 'object' };
    }
    if (itemSchema.type === undefined && Array.isArray(itemSchema.enum)) {
      const inferred = inferUniformEnumType(itemSchema.enum);
      if (inferred) itemSchema = { ...itemSchema, type: inferred };
    }
    out.items = itemSchema;
    if (hasTypedItemsSchema(itemSchema)) return out;
  } else if (hasTypedItemsSchema(items)) {
    return out;
  }

  const existingDescription =
    isPlainObject(items) && typeof items.description === 'string'
      ? items.description
      : undefined;
  out.items = permissiveItemSchema(existingDescription);
  out.description = appendDescription(
    out.description,
    'Untyped array items received a permissive fallback.'
  );
  return out;
}

function ensureArrayItemsNode(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map((entry) => ensureArrayItemsNode(entry));
  if (!isPlainObject(raw)) return cloneValue(raw);

  const out: SchemaObj = {};
  for (const [key, value] of Object.entries(raw)) {
    if (MAP_SCHEMA_KEYWORDS.has(key)) {
      if (isPlainObject(value)) {
        const map: SchemaObj = {};
        for (const [name, subSchema] of Object.entries(value)) {
          map[name] = ensureArrayItemsNode(subSchema);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (key === 'dependencies') {
      if (isPlainObject(value)) {
        const map: SchemaObj = {};
        for (const [name, dependency] of Object.entries(value)) {
          map[name] = Array.isArray(dependency)
            ? cloneValue(dependency)
            : ensureArrayItemsNode(dependency);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (VERBATIM_KEYWORDS.has(key)) {
      out[key] = cloneValue(value);
      continue;
    }
    if (key === 'items') {
      if (Array.isArray(value)) {
        out[key] = value.map((entry) => ensureArrayItemsNode(entry));
      } else if (isPlainObject(value)) {
        out[key] = ensureArrayItemsNode(value);
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (SINGLE_SCHEMA_KEYWORDS.has(key)) {
      out[key] = isPlainObject(value) ? ensureArrayItemsNode(value) : cloneValue(value);
      continue;
    }
    if (ARRAY_SCHEMA_KEYWORDS.has(key)) {
      out[key] = Array.isArray(value)
        ? value.map((entry) => ensureArrayItemsNode(entry))
        : cloneValue(value);
      continue;
    }
    out[key] = cloneValue(value);
  }

  return normalizeArrayNode(out);
}

/**
 * Walk every schema container and make sure array-typed nodes carry a typed
 * `items` schema. Never mutates the input tree.
 */
export function ensureArrayItems(node: unknown): unknown {
  return ensureArrayItemsNode(node);
}

// ---------------------------------------------------------------------------
// RE2 pattern sanitization
// ---------------------------------------------------------------------------

interface TranslationResult {
  ok: boolean;
  pattern: string;
  reason?: string;
}

function isHexString(text: string): boolean {
  return /^[0-9a-fA-F]+$/.test(text);
}

function translateRe2UnicodeEscapes(source: string): TranslationResult {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= source.length) {
      // Trailing backslash: let the syntax pass flag it.
      out += '\\';
      i += 1;
      continue;
    }
    const next = source[i + 1];
    if (next !== 'u') {
      out += ch + next;
      i += 2;
      continue;
    }
    // JS \uXXXX or \u{XXXX}
    if (source[i + 2] === '{') {
      const close = source.indexOf('}', i + 3);
      if (close < 0) return { ok: false, pattern: source, reason: 'unterminated unicode escape' };
      const hex = source.slice(i + 3, close);
      if (!hex || hex.length > 6 || !isHexString(hex)) {
        return { ok: false, pattern: source, reason: 'invalid unicode escape' };
      }
      const codePoint = parseInt(hex, 16);
      if (
        !Number.isFinite(codePoint) ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return { ok: false, pattern: source, reason: 'unsafe unicode escape' };
      }
      out += `\\x{${codePoint.toString(16)}}`;
      i = close + 1;
      continue;
    }
    const hex = source.slice(i + 2, i + 6);
    if (hex.length !== 4 || !isHexString(hex)) {
      return { ok: false, pattern: source, reason: 'invalid unicode escape' };
    }
    const codeUnit = parseInt(hex, 16);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      // High surrogate: only safe when a low surrogate immediately follows.
      if (source[i + 6] !== '\\' || source[i + 7] !== 'u') {
        return { ok: false, pattern: source, reason: 'unpaired surrogate escape' };
      }
      const lowHex = source.slice(i + 8, i + 12);
      if (lowHex.length !== 4 || !isHexString(lowHex)) {
        return { ok: false, pattern: source, reason: 'invalid surrogate escape' };
      }
      const low = parseInt(lowHex, 16);
      if (low < 0xdc00 || low > 0xdfff) {
        return { ok: false, pattern: source, reason: 'unpaired surrogate escape' };
      }
      const codePoint = 0x10000 + ((codeUnit - 0xd800) << 10) + (low - 0xdc00);
      out += `\\x{${codePoint.toString(16)}}`;
      i += 12;
      continue;
    }
    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return { ok: false, pattern: source, reason: 'unpaired surrogate escape' };
    }
    out += `\\x{${codeUnit.toString(16)}}`;
    i += 6;
  }
  return { ok: true, pattern: out };
}

function validateRe2Syntax(pattern: string): boolean {
  let parenDepth = 0;
  let inClass = false;
  let prevWasQuantifier = false;
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (i + 1 >= pattern.length) return false; // trailing backslash
      const next = pattern[i + 1];
      if (next === 'u') return false; // JS unicode escape not RE2 syntax
      if ((next === 'x' || next === 'p' || next === 'P') && pattern[i + 2] === '{') {
        const close = pattern.indexOf('}', i + 3);
        if (close < 0) return false;
        i = close + 1;
        prevWasQuantifier = false;
        continue;
      }
      if (!inClass) {
        if (/[0-9]/.test(next)) return false; // numeric backreference
        if (next === 'k') {
          if (pattern[i + 2] === '<') return false; // named backreference
        }
      }
      i += 2;
      prevWasQuantifier = false;
      continue;
    }
    if (inClass) {
      if (ch === ']') {
        inClass = false;
      }
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      i += 1;
      // A leading ^ and/or ] are literal in some engines; skip them safely.
      if (pattern[i] === '^') i += 1;
      if (pattern[i] === ']') i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        const third = pattern[i + 2];
        if (third === '=' || third === '!') return false; // lookahead
        if (third === '<') {
          const fourth = pattern[i + 3];
          if (fourth === '=' || fourth === '!') return false; // lookbehind
          return false; // JS (?<name>...) named group is not RE2 syntax
        }
        if (third === 'P') {
          if (pattern[i + 3] === '<') {
            // RE2 Python-style named capture group (?P<name>...)
          } else if (pattern[i + 3] === '=') {
            return false; // named backreference
          } else {
            return false;
          }
        } else if (third === ':') {
          // Non-capturing group.
        } else {
          // Inline flags: only i, m, s, U (and '-') are supported by RE2.
          let j = i + 2;
          let flagChars = '';
          while (j < pattern.length && pattern[j] !== ':' && pattern[j] !== ')') {
            flagChars += pattern[j];
            j += 1;
          }
          if (j >= pattern.length) return false;
          if (!flagChars) return false;
          for (const flag of flagChars) {
            if (!'imsU-'.includes(flag)) return false;
          }
        }
      }
      parenDepth += 1;
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) return false;
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === ']') return false; // stray closing bracket
    if (ch === '*' || ch === '?') {
      prevWasQuantifier = true;
      i += 1;
      continue;
    }
    if (ch === '+') {
      // Possessive quantifiers: *+, ++, ?+, {m,n}+.
      if (prevWasQuantifier) return false;
      prevWasQuantifier = true;
      i += 1;
      continue;
    }
    if (ch === '{') {
      const quantifier = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(i));
      if (quantifier) {
        prevWasQuantifier = true;
        i += quantifier[0].length;
        continue;
      }
      prevWasQuantifier = false;
      i += 1;
      continue;
    }
    prevWasQuantifier = false;
    i += 1;
  }
  if (inClass) return false;
  if (parenDepth !== 0) return false;
  if (pattern.endsWith('\\')) return false;
  return true;
}

/**
 * Return true when `source` contains no constructs RE2 rejects (and any JS
 * `\uXXXX` / `\u{...}` escapes can be safely translated to `\x{...}`).
 */
export function isRe2SafePattern(source: string): boolean {
  if (typeof source !== 'string') return false;
  const translated = translateRe2UnicodeEscapes(source);
  if (!translated.ok) return false;
  return validateRe2Syntax(translated.pattern);
}

/**
 * Validate/translate a pattern string for RE2. Returns `pattern` when the
 * pattern can be sent to RE2 (translated when needed), otherwise returns a
 * `hint` to append to the schema description.
 */
export function sanitizeRe2PatternString(
  original: string
): { pattern?: string; hint?: string } {
  if (typeof original !== 'string') {
    return { hint: `pattern: ${String(original)}` };
  }
  const translated = translateRe2UnicodeEscapes(original);
  if (!translated.ok || !validateRe2Syntax(translated.pattern)) {
    return { hint: `pattern: ${original}` };
  }
  return { pattern: translated.pattern };
}

function sanitizeRe2Node(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map((entry) => sanitizeRe2Node(entry));
  if (!isPlainObject(raw)) return cloneValue(raw);

  const out: SchemaObj = {};
  let strippedPatternHint: string | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'pattern' && typeof value === 'string') {
      const sanitized = sanitizeRe2PatternString(value);
      if (sanitized.pattern !== undefined) {
        out.pattern = sanitized.pattern;
      } else if (sanitized.hint) {
        strippedPatternHint = sanitized.hint;
      }
      continue;
    }
    if (MAP_SCHEMA_KEYWORDS.has(key)) {
      if (isPlainObject(value)) {
        const map: SchemaObj = {};
        for (const [name, subSchema] of Object.entries(value)) {
          map[name] = sanitizeRe2Node(subSchema);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (key === 'dependencies') {
      if (isPlainObject(value)) {
        const map: SchemaObj = {};
        for (const [name, dependency] of Object.entries(value)) {
          map[name] = Array.isArray(dependency)
            ? cloneValue(dependency)
            : sanitizeRe2Node(dependency);
        }
        out[key] = map;
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (VERBATIM_KEYWORDS.has(key)) {
      out[key] = cloneValue(value);
      continue;
    }
    if (key === 'items') {
      if (Array.isArray(value)) {
        out[key] = value.map((entry) => sanitizeRe2Node(entry));
      } else if (isPlainObject(value)) {
        out[key] = sanitizeRe2Node(value);
      } else {
        out[key] = cloneValue(value);
      }
      continue;
    }
    if (SINGLE_SCHEMA_KEYWORDS.has(key)) {
      out[key] = isPlainObject(value) ? sanitizeRe2Node(value) : cloneValue(value);
      continue;
    }
    if (ARRAY_SCHEMA_KEYWORDS.has(key)) {
      out[key] = Array.isArray(value)
        ? value.map((entry) => sanitizeRe2Node(entry))
        : cloneValue(value);
      continue;
    }
    out[key] = cloneValue(value);
  }

  // If pattern was stripped, preserve the description and append the hint.
  if (strippedPatternHint !== undefined) {
    out.description = appendDescription(
      typeof raw.description === 'string' ? raw.description : '',
      strippedPatternHint
    );
  }
  return out;
}

/**
 * Walk schema containers and strip non-RE2 `pattern` fields, moving the
 * original pattern text into `description`. Verbatim value maps such as
 * `enum` / `const` / `default` are never touched.
 */
export function sanitizeRe2PatternFields<T>(node: T): T {
  return sanitizeRe2Node(node) as T;
}

// ---------------------------------------------------------------------------
// hardenToolSchemaForAgy
// ---------------------------------------------------------------------------

/**
 * Normalize an MCP tool schema for Gemini function declarations:
 * `expandToolSchema` → `ensureArrayItems` → `sanitizeRe2PatternFields`.
 * The ordering is deliberate: `expandToolSchema` collapses combinators, so
 * `ensureArrayItems` must run afterwards to keep the permissive item `anyOf`
 * union intact.
 */
export function hardenToolSchemaForAgy(
  schema: Record<string, unknown>
): Record<string, unknown> {
  const safeSchema: SchemaObj = isPlainObject(schema) ? schema : {};
  const expanded = expandToolSchema(safeSchema);
  const withItems = ensureArrayItems(expanded);
  const sanitized = sanitizeRe2PatternFields(withItems);
  const out: SchemaObj = isPlainObject(sanitized) ? { ...sanitized } : {};
  out.type = 'object';
  if (!isPlainObject(out.properties)) out.properties = {};
  return out;
}
