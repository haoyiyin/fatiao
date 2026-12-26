#!/usr/bin/env node
/**
 * acpSchemaAndSlash.selfcheck — gate for ACP tool-schema hardening and slash
 * command defusal.
 *
 * Why: MCP schemas from arbitrary servers can contain recursive `$ref`s,
 * draft-2020 combinators, tuple `prefixItems`, or non-RE2 regex patterns that
 * break `agy` function declarations; user text containing `/plan` at a token
 * boundary can be swallowed as an agy slash command. Both paths are pure
 * protocol helpers bundled into agentWorker.js, so they must stay side-effect
 * free and bounded.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpSchemaAndSlash.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import {
  expandToolSchema,
  ensureArrayItems,
  hardenToolSchemaForAgy,
  isRe2SafePattern,
  sanitizeRe2PatternString,
  sanitizeRe2PatternFields
} from './acpToolSchema.ts';
import {
  ACP_SLASH_JOINER,
  DEFAULT_ACP_SLASH_COMMANDS,
  createAcpSlashRestoreStream,
  defuseAcpSlashCommands,
  restoreAcpSlashCommands
} from './acpSlashCommands.ts';
import { prepareToolSchemaForAgy } from './acpToolBudget.ts';

let assertions = 0;
function check(condition, message) {
  assertions += 1;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions += 1;
  assert.deepEqual(actual, expected, message);
}

// ---------------------------------------------------------------------------
// 1. expandToolSchema: local $ref expansion, RFC 6901 escaping, cycles, limits
// ---------------------------------------------------------------------------
{
  const input = {
    $defs: {
      Address: {
        type: 'object',
        properties: {
          city: { type: 'string' },
          zip: { type: 'string' }
        },
        required: ['city']
      },
      'a/b~c': { type: 'integer', minimum: 1 }
    },
    type: 'object',
    properties: {
      home: { $ref: '#/$defs/Address' },
      escaped: { $ref: '#/$defs/a~1b~0c' }
    }
  };
  const snapshot = JSON.stringify(input);
  const expanded = expandToolSchema(input);
  eq(JSON.stringify(input), snapshot, 'expandToolSchema does not mutate input');
  check(!('$defs' in expanded), 'top-level $defs stripped');
  check(!('definitions' in expanded), 'top-level definitions stripped');
  eq(expanded.properties.home.type, 'object');
  eq(expanded.properties.home.properties.city.type, 'string');
  eq(expanded.properties.home.required, ['city']);
  eq(expanded.properties.escaped.type, 'integer');
  eq(expanded.properties.escaped.minimum, 1);

  // definitions variant + local `#/...` pointer
  const legacy = expandToolSchema({
    definitions: { Name: { type: 'string', minLength: 2 } },
    type: 'object',
    properties: { name: { $ref: '#/definitions/Name' } }
  });
  check(!('definitions' in legacy), 'legacy definitions stripped');
  eq(legacy.properties.name, { type: 'string', minLength: 2 });

  // Recursive cycle terminates with a hint instead of looping/crashing.
  const recursive = expandToolSchema({
    $defs: {
      Node: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          next: { $ref: '#/$defs/Node' }
        }
      }
    },
    type: 'object',
    properties: { root: { $ref: '#/$defs/Node' } }
  });
  check(!('$defs' in recursive), 'recursive $defs stripped');
  eq(recursive.properties.root.properties.value.type, 'string');
  const nextNode = recursive.properties.root.properties.next;
  check(
    typeof nextNode.description === 'string' && /Recursive schema reference/.test(nextNode.description),
    `recursive ref emits hint: ${JSON.stringify(nextNode)}`
  );

  // Depth limit guard.
  const deepDefs = {};
  for (let i = 0; i < 90; i += 1) {
    deepDefs[`D${i}`] = i === 89
      ? { type: 'string' }
      : { type: 'object', properties: { next: { $ref: `#/$defs/D${i + 1}` } } };
  }
  const deep = expandToolSchema({
    $defs: deepDefs,
    type: 'object',
    properties: { start: { $ref: '#/$defs/D0' } }
  });
  check(
    JSON.stringify(deep).includes('maximum depth'),
    'deep $ref chain stops at max depth with hint'
  );

  // Node/byte expansion limits terminate on branching recursion.
  const branchingDefs = {
    Tree: {
      type: 'object',
      properties: {
        a: { $ref: '#/$defs/Tree' },
        b: { $ref: '#/$defs/Tree' },
        c: { $ref: '#/$defs/Tree' },
        d: { $ref: '#/$defs/Tree' }
      }
    }
  };
  const branching = expandToolSchema({
    $defs: branchingDefs,
    type: 'object',
    properties: { root: { $ref: '#/$defs/Tree' } }
  });
  const branchingJson = JSON.stringify(branching);
  check(
    branchingJson.length > 0 &&
      (branchingJson.includes('limit') ||
        branchingJson.includes('maximum expanded size') ||
        branchingJson.includes('Recursive schema reference') ||
        branchingJson.includes('maximum depth')),
    'branching recursion is bounded with a hint'
  );
}

// ---------------------------------------------------------------------------
// 2. const lowering, allOf/anyOf/oneOf lowering, nullable type arrays
// ---------------------------------------------------------------------------
{
  const constString = expandToolSchema({ const: 'x' });
  eq(constString, { enum: ['x'], type: 'string' });
  eq(expandToolSchema({ const: 5 }).type, 'integer');
  eq(expandToolSchema({ const: 5 }).enum, [5]);
  eq(expandToolSchema({ const: 1.5 }).type, 'number');
  eq(expandToolSchema({ const: true }).type, 'boolean');
  const constNull = expandToolSchema({ const: null });
  check(!('const' in constNull), 'const removed for null');
  check(/null/i.test(String(constNull.description)), 'const null described');

  const mergedAllOf = expandToolSchema({
    allOf: [
      {
        type: 'object',
        properties: { a: { type: 'string' } },
        required: ['a'],
        minimum: 1,
        maximum: 20,
        description: 'First branch.'
      },
      {
        type: 'object',
        properties: { b: { type: 'number' } },
        required: ['b'],
        minimum: 5,
        maximum: 10,
        description: 'Second branch.'
      }
    ]
  });
  check(!('allOf' in mergedAllOf), 'allOf removed after merge');
  eq(mergedAllOf.type, 'object');
  check('a' in mergedAllOf.properties && 'b' in mergedAllOf.properties, 'allOf properties union');
  eq(mergedAllOf.required.slice().sort(), ['a', 'b']);
  eq(mergedAllOf.minimum, 5);
  eq(mergedAllOf.maximum, 10);
  check(mergedAllOf.description.includes('First branch.'), 'allOf keeps first branch description');
  check(mergedAllOf.description.includes('Second branch.'), 'allOf keeps second branch description');

  const conflictAllOf = expandToolSchema({
    allOf: [{ type: 'string' }, { type: 'number' }]
  });
  check(!('allOf' in conflictAllOf), 'conflicting allOf removed');
  eq(conflictAllOf.type, 'string');
  check(/conflict/i.test(String(conflictAllOf.description)), 'allOf conflict noted');

  const literalUnion = expandToolSchema({
    anyOf: [{ const: 'a' }, { const: 'b' }, { const: 3 }]
  });
  // Mixed literal families fall through to the incompatible-type path but
  // still remove the combinator.
  check(!('anyOf' in literalUnion), 'mixed anyOf removed');

  const literalSame = expandToolSchema({
    anyOf: [{ const: 'a' }, { const: 'b' }]
  });
  eq(literalSame.type, 'string');
  eq(literalSame.enum, ['a', 'b']);
  check(!('anyOf' in literalSame), 'literal anyOf lowered to enum');

  const nullableUnion = expandToolSchema({
    anyOf: [{ const: 'a' }, { type: 'null' }]
  });
  eq(nullableUnion.type, 'string');
  eq(nullableUnion.enum, ['a']);
  check(/null/i.test(String(nullableUnion.description)), 'nullable anyOf hint');

  const primitiveUnion = expandToolSchema({
    oneOf: [
      { type: 'string', minLength: 1 },
      { type: 'string', maxLength: 8 }
    ]
  });
  eq(primitiveUnion.type, 'string');
  check(!('oneOf' in primitiveUnion), 'primitive oneOf lowered');

  const objectUnion = expandToolSchema({
    oneOf: [
      {
        type: 'object',
        properties: { a: { type: 'string' }, common: { type: 'boolean' } },
        required: ['a', 'common'],
        description: 'Variant A'
      },
      {
        type: 'object',
        properties: { b: { type: 'number' }, common: { type: 'boolean' } },
        required: ['b', 'common'],
        description: 'Variant B'
      }
    ]
  });
  eq(objectUnion.type, 'object');
  check(!('oneOf' in objectUnion), 'object oneOf removed');
  check('a' in objectUnion.properties && 'b' in objectUnion.properties, 'object union properties');
  eq(objectUnion.required, ['common']);
  check(
    typeof objectUnion.description === 'string' && objectUnion.description.includes('Variants:'),
    'object union appends variant summary'
  );

  const incompatible = expandToolSchema({
    anyOf: [{ type: 'string' }, { type: 'number' }]
  });
  check(!('anyOf' in incompatible), 'incompatible anyOf removed');
  check(typeof incompatible.type === 'string', 'incompatible anyOf keeps structural type');
  check(
    typeof incompatible.description === 'string' && /anyOf/i.test(incompatible.description),
    'incompatible anyOf variant hint'
  );

  const nullableScalar = expandToolSchema({ type: ['string', 'null'] });
  eq(nullableScalar.type, 'string');
  check(/null/i.test(String(nullableScalar.description)), 'nullable type array hint');

  const multiType = expandToolSchema({ type: ['string', 'number', 'null'] });
  eq(multiType.type, 'string');
  check(/Accepted types/.test(String(multiType.description)), 'multi-type array hint');
  check(/null/i.test(String(multiType.description)), 'multi-type nullable hint');

  const preserved = expandToolSchema({
    type: 'object',
    description: 'root',
    default: { a: 1 },
    properties: {
      s: {
        type: 'string',
        format: 'date-time',
        minLength: 1,
        maxLength: 12,
        pattern: '^[a-z]+$',
        default: 'aa',
        enum: ['aa', 'bb']
      },
      n: { type: 'number', minimum: 0, maximum: 10 },
      arr: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string' } }
    },
    additionalProperties: false
  });
  eq(preserved.properties.s.format, 'date-time');
  eq(preserved.properties.s.minLength, 1);
  eq(preserved.properties.s.maxLength, 12);
  eq(preserved.properties.s.pattern, '^[a-z]+$');
  eq(preserved.properties.s.default, 'aa');
  eq(preserved.properties.s.enum, ['aa', 'bb']);
  eq(preserved.properties.n.minimum, 0);
  eq(preserved.properties.n.maximum, 10);
  eq(preserved.properties.arr.minItems, 1);
  eq(preserved.properties.arr.maxItems, 3);
  eq(preserved.properties.arr.items, { type: 'string' });
  eq(preserved.additionalProperties, false);
}

// ---------------------------------------------------------------------------
// 3. ensureArrayItems
// ---------------------------------------------------------------------------
{
  const input = {
    type: 'object',
    properties: {
      tags: { type: 'array', description: 'tag list' },
      nested: {
        type: 'object',
        properties: {
          matrix: { type: 'array', items: { type: 'array' } }
        }
      }
    }
  };
  const snapshot = JSON.stringify(input);
  const ensured = ensureArrayItems(input);
  eq(JSON.stringify(input), snapshot, 'ensureArrayItems does not mutate input');
  const tags = ensured.properties.tags;
  check(Array.isArray(tags.items?.anyOf), 'untyped array receives anyOf fallback');
  eq(tags.items.anyOf.length, 5);
  check(tags.description.includes('tag list'), 'existing array description preserved');
  check(tags.description.includes('permissive fallback'), 'fallback hint appended');
  const matrix = ensured.properties.nested.properties.matrix;
  eq(matrix.items.type, 'array');
  check(Array.isArray(matrix.items.items.anyOf), 'nested array inside typed items filled');
  check(
    matrix.items.description.includes('permissive fallback'),
    'nested array fallback hint appended'
  );

  const nestedArrays = ensureArrayItems({
    type: 'object',
    properties: {
      rows: {
        type: 'array',
        items: {
          type: 'object',
          properties: { cols: { type: 'array' } }
        }
      }
    }
  });
  const cols = nestedArrays.properties.rows.items.properties.cols;
  check(Array.isArray(cols.items.anyOf), 'array nested inside typed items filled');
  check(
    cols.description.includes('permissive fallback'),
    'nested array fallback hint appended'
  );

  const prefix = ensureArrayItems({
    type: 'array',
    prefixItems: [{ type: 'string' }, { type: 'string', enum: ['a', 'b'] }],
    description: 'pair'
  });
  check(!('prefixItems' in prefix), 'prefixItems dropped');
  eq(prefix.items.type, 'string');
  check(prefix.description.includes('pair'), 'prefixItems preserves description');
  check(prefix.description.includes('Tuple'), 'prefixItems appends tuple hint');

  const tuple = ensureArrayItems({
    type: 'array',
    items: [{ type: 'number' }, { type: 'number' }]
  });
  eq(tuple.items.type, 'number');
  check(!Array.isArray(tuple.items), 'tuple items replaced by schema');

  const typed = ensureArrayItems({
    type: 'array',
    items: { type: 'string', minLength: 2 }
  });
  eq(typed.items, { type: 'string', minLength: 2 });
  check(!('description' in typed), 'typed array gets no fallback hint');

  const itemsWithProps = ensureArrayItems({
    type: 'array',
    items: { properties: { x: { type: 'string' } } }
  });
  eq(itemsWithProps.items.type, 'object');

  const itemsWithEnum = ensureArrayItems({
    type: 'array',
    items: { enum: ['a', 'b'] }
  });
  eq(itemsWithEnum.items.type, 'string');

  const booleanItems = ensureArrayItems({ type: 'array', items: true });
  check(Array.isArray(booleanItems.items.anyOf), 'boolean items replaced by fallback');

  const harden = hardenToolSchemaForAgy({
    type: 'object',
    properties: {
      tags: { type: 'array' }
    }
  });
  check(
    Array.isArray(harden.properties.tags.items.anyOf) &&
      harden.properties.tags.items.anyOf.length === 5,
    'harden runs ensureArrayItems AFTER expansion so fallback union survives'
  );
}

// ---------------------------------------------------------------------------
// 4. RE2 pattern validation / sanitization
// ---------------------------------------------------------------------------
{
  check(isRe2SafePattern('^[a-z0-9_-]+$'), 'simple pattern is RE2 safe');
  check(isRe2SafePattern('foo|bar'), 'alternation is RE2 safe');
  check(isRe2SafePattern('(?:ab)+'), 'non-capturing group is RE2 safe');
  check(isRe2SafePattern('(?i)abc'), 'inline i flag is RE2 safe');
  check(isRe2SafePattern('\\u0041+'), 'JS \\uXXXX escape is translatable');
  check(!isRe2SafePattern('(?=a)'), 'lookahead rejected');
  check(!isRe2SafePattern('(?!a)'), 'negative lookahead rejected');
  check(!isRe2SafePattern('(?<=a)b'), 'lookbehind rejected');
  check(!isRe2SafePattern('(?<!a)b'), 'negative lookbehind rejected');
  check(!isRe2SafePattern('(a)\\1'), 'numeric backreference rejected');
  check(!isRe2SafePattern('(?<n>a)\\k<n>'), 'named backreference rejected');
  check(!isRe2SafePattern('a*+'), 'possessive *+ rejected');
  check(!isRe2SafePattern('a++'), 'possessive ++ rejected');
  check(!isRe2SafePattern('a++'), 'possessive ++ rejected (repeat)');
  check(!isRe2SafePattern('a?+'), 'possessive ?+ rejected');
  check(!isRe2SafePattern('a{2}+'), 'possessive }+ rejected');
  check(!isRe2SafePattern('(?x)abc'), 'unsupported inline flag rejected');
  check(!isRe2SafePattern('(abc'), 'unbalanced paren rejected');
  check(!isRe2SafePattern('abc)'), 'extra closing paren rejected');
  check(!isRe2SafePattern('[abc'), 'unbalanced bracket rejected');
  check(!isRe2SafePattern('abc\\'), 'trailing backslash rejected');

  eq(sanitizeRe2PatternString('^[a-z]+$'), { pattern: '^[a-z]+$' });
  eq(sanitizeRe2PatternString('\\u0041+'), { pattern: '\\x{41}+' });
  eq(sanitizeRe2PatternString('\\u{1F600}'), { pattern: '\\x{1f600}' });
  eq(sanitizeRe2PatternString('\\uD83D\\uDE00'), { pattern: '\\x{1f600}' });
  const unsafe = sanitizeRe2PatternString('^(?=a)b');
  check(unsafe.pattern === undefined && unsafe.hint?.includes('^(?=a)b'), 'unsafe pattern returns hint');

  const schema = {
    type: 'object',
    properties: {
      valid: { type: 'string', pattern: '^[a-z]+$' },
      translated: { type: 'string', pattern: '\\u0041+' },
      lookahead: { type: 'string', pattern: '^(?=a)b', description: 'Lookahead field' },
      lookbehind: { type: 'string', pattern: '(?<=a)b' },
      backref: { type: 'string', pattern: '(a)\\1' },
      possessive: { type: 'string', pattern: 'a++' },
      enumValues: {
        type: 'string',
        enum: ['(?=x)', '\\1'],
        default: '(?=x)'
      }
    }
  };
  const snapshot = JSON.stringify(schema);
  const sanitized = sanitizeRe2PatternFields(schema);
  eq(JSON.stringify(schema), snapshot, 'sanitizeRe2PatternFields does not mutate input');
  eq(sanitized.properties.valid.pattern, '^[a-z]+$');
  eq(sanitized.properties.translated.pattern, '\\x{41}+');
  check(!('pattern' in sanitized.properties.lookahead), 'lookahead pattern removed');
  check(
    sanitized.properties.lookahead.description.includes('Lookahead field') &&
      sanitized.properties.lookahead.description.includes('pattern: ^(?=a)b'),
    'stripped pattern moved into description preserving existing copy'
  );
  check(!('pattern' in sanitized.properties.lookbehind), 'lookbehind pattern removed');
  check(!('pattern' in sanitized.properties.backref), 'backreference pattern removed');
  check(!('pattern' in sanitized.properties.possessive), 'possessive pattern removed');
  eq(sanitized.properties.enumValues.enum, ['(?=x)', '\\1']);
  eq(sanitized.properties.enumValues.default, '(?=x)');
}

// ---------------------------------------------------------------------------
// 5. prepareToolSchemaForAgy integration
// ---------------------------------------------------------------------------
{
  const input = {
    $defs: {
      Tag: { const: 'alpha' }
    },
    type: 'object',
    properties: {
      tag: { $ref: '#/$defs/Tag' },
      values: { type: 'array' },
      code: { type: 'string', pattern: '^(?=x)y' },
      toolSummary: { type: 'string' }
    },
    required: ['tag', 'toolSummary']
  };
  const snapshot = JSON.stringify(input);
  const prepared = prepareToolSchemaForAgy(input);
  eq(JSON.stringify(input), snapshot, 'prepareToolSchemaForAgy does not mutate input');
  eq(prepared.declaredToolSummary, true);
  eq(prepared.requiredToolSummary, true);
  eq(prepared.schema.required, ['tag']);
  eq(prepared.schema.properties.tag, { enum: ['alpha'], type: 'string' });
  check(Array.isArray(prepared.schema.properties.values.items.anyOf), 'nested missing items hardened');
  check(!('$defs' in prepared.schema), 'nested $defs stripped');
  check(
    !('pattern' in prepared.schema.properties.code) &&
      prepared.schema.properties.code.description.includes('pattern: ^(?=x)y'),
    'unsafe nested pattern stripped and hinted'
  );

  const noSummary = prepareToolSchemaForAgy({
    type: 'object',
    properties: {
      tags: { type: 'array' }
    }
  });
  eq(noSummary.declaredToolSummary, false);
  eq(noSummary.requiredToolSummary, false);
  check(Array.isArray(noSummary.schema.properties.tags.items.anyOf), 'hardening applied without toolSummary');

  const nonObject = prepareToolSchemaForAgy(null);
  eq(nonObject.schema, { type: 'object', properties: {} });
}

// ---------------------------------------------------------------------------
// 6. Slash command defusal / restoration
// ---------------------------------------------------------------------------
{
  eq(ACP_SLASH_JOINER, '\u2060');
  check(Object.isFrozen(DEFAULT_ACP_SLASH_COMMANDS), 'default command list frozen');
  eq(DEFAULT_ACP_SLASH_COMMANDS, [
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

  const defused = (text, commands) => defuseAcpSlashCommands(text, commands);
  const restored = (text, commands) => restoreAcpSlashCommands(text, commands);
  const expected = (text) => text.replace(/\/(plan|compact|grill-me)/g, `/${ACP_SLASH_JOINER}$1`);

  eq(defused('/plan'), `/${ACP_SLASH_JOINER}plan`, 'start of string');
  eq(defused('please /plan'), `please /${ACP_SLASH_JOINER}plan`, 'end of string');
  eq(defused('run /plan now'), `run /${ACP_SLASH_JOINER}plan now`, 'space boundaries');
  eq(defused('a\t/plan\tb'), `a\t/${ACP_SLASH_JOINER}plan\tb`, 'tab boundaries');
  eq(defused('a\n/plan\nb'), `a\n/${ACP_SLASH_JOINER}plan\nb`, 'newline boundaries');
  eq(defused('a\u00a0/plan\u00a0b'), `a\u00a0/${ACP_SLASH_JOINER}plan\u00a0b`, 'NBSP boundaries');
  eq(defused('a\u3000/plan\u3000b'), `a\u3000/${ACP_SLASH_JOINER}plan\u3000b`, 'ideographic space boundaries');
  eq(defused('a\u0085/plan\u0085b'), `a\u0085/${ACP_SLASH_JOINER}plan\u0085b`, 'NEL boundaries');
  eq(
    defused('/plan /compact /grill-me'),
    `/${ACP_SLASH_JOINER}plan /${ACP_SLASH_JOINER}compact /${ACP_SLASH_JOINER}grill-me`,
    'multiple commands'
  );

  eq(defused('/deploy now', ['deploy']), `/${ACP_SLASH_JOINER}deploy now`, 'custom command list');
  eq(defused('/plan now', ['deploy']), '/plan now', 'custom list does not defuse defaults');

  const mustNotChange = [
    '/path/to/plan',
    'https://example.com/plan',
    '`/plan`',
    '/plan.',
    '/planning',
    '/Plan',
    '/skill:learn',
    '/plan/',
    '/plan:',
    'foo/plan',
    '/plan_extra',
    '"/plan"'
  ];
  for (const sample of mustNotChange) {
    eq(defused(sample), sample, `must not modify ${sample}`);
  }
  eq(defused('use `/plan` and /planning'), 'use `/plan` and /planning', 'mixed negatives untouched');

  eq(restored(`/${ACP_SLASH_JOINER}plan`), '/plan');
  eq(restored(`please /${ACP_SLASH_JOINER}plan now`), 'please /plan now');

  const roundtrip = 'Start /plan\n/compact\t/grill-me end';
  eq(restored(defused(roundtrip)), roundtrip, 'defuse/restore roundtrip');

  const nestedInput = {
    text: `run /${ACP_SLASH_JOINER}plan`,
    nested: {
      items: [`/${ACP_SLASH_JOINER}compact`, { label: `/${ACP_SLASH_JOINER}grill-me` }],
      untouched: '/plan'
    },
    count: 3,
    flag: true,
    empty: null
  };
  const nestedRestored = restoreAcpSlashCommands(nestedInput);
  eq(
    nestedRestored,
    {
      text: 'run /plan',
      nested: {
        items: ['/compact', { label: '/grill-me' }],
        untouched: '/plan'
      },
      count: 3,
      flag: true,
      empty: null
    },
    'recursive restore across objects/arrays/primitives'
  );
  eq(
    restoreAcpSlashCommands(`/${ACP_SLASH_JOINER}deploy`, ['deploy']),
    '/deploy',
    'restore custom command list'
  );

  // Cache stays bounded across many distinct command lists.
  for (let i = 0; i < 80; i += 1) {
    defuseAcpSlashCommands(`/cmd${i}`, [`cmd${i}`]);
  }
  eq(defused('/plan'), `/${ACP_SLASH_JOINER}plan`, 'default cache still works after churn');
  void expected;
}

// ---------------------------------------------------------------------------
// 7. Incremental slash-command restoration for streamed output
// ---------------------------------------------------------------------------
{
  const J = ACP_SLASH_JOINER;
  const collect = (stream, chunks) => {
    let out = '';
    for (const chunk of chunks) out += stream.push(chunk);
    out += stream.flush();
    return out;
  };

  // Single-chunk restoration and zero-latency normal text.
  {
    const s = createAcpSlashRestoreStream();
    eq(s.push(`run /${J}plan and /${J}compact now`), 'run /plan and /compact now', 'single chunk restored');
    eq(s.flush(), '', 'nothing pending after complete chunk');

    const plain = createAcpSlashRestoreStream();
    eq(plain.push('ordinary prose '), 'ordinary prose ', 'normal text passes through immediately');
    eq(plain.push('with /path stays'), 'with /path stays', 'non-command slash middle passes immediately');
    eq(plain.flush(), '', 'plain stream flush empty');
  }

  // Split right after '/' and right after '/<joiner>'.
  {
    const slash = createAcpSlashRestoreStream();
    eq(slash.push('handled /'), 'handled ', 'holds trailing slash');
    eq(slash.push(`${J}compact done`), '/compact done', 'restores split after slash');

    const joiner = createAcpSlashRestoreStream();
    eq(joiner.push(`run /${J}`), 'run ', 'holds slash+joiner');
    eq(joiner.push('plan now'), '/plan now', 'restores split after joiner');
  }

  // Split mid-command and char-by-char complex stream.
  {
    const mid = createAcpSlashRestoreStream();
    eq(mid.push(`run /${J}com`), 'run ', 'holds partial command prefix');
    eq(mid.push('pact'), '/compact', 'completes command at chunk end');

    const original = 'Start /plan, then /compact and /grill-me. Keep /path/to/plan and `/plan`.\nNext /learn /boost.';
    const defusedText = defuseAcpSlashCommands(original);
    check(defusedText.includes(J), 'fixture contains joiners after defusal');
    const charStream = createAcpSlashRestoreStream();
    const chunks = [...defusedText].map((ch) => charStream.push(ch));
    const assembled = chunks.join('') + charStream.flush();
    eq(assembled, original, 'char-by-char stream restores complex output');
  }

  // Prefix overlap: hold exact-prefix command until next chunk or flush.
  {
    const overlap = createAcpSlashRestoreStream(['plan', 'plan-v2']);
    eq(overlap.push(`/${J}plan`), '', 'holds command that is strict prefix of longer command');
    eq(overlap.push('-v2'), '/plan-v2', 'longer command restored');

    const overlapSpace = createAcpSlashRestoreStream(['plan', 'plan-v2']);
    eq(overlapSpace.push(`/${J}plan`), '', 'prefix overlap holds again');
    eq(overlapSpace.push(' now'), '/plan now', 'space resolves to shorter command');

    const overlapFlush = createAcpSlashRestoreStream(['plan', 'plan-v2']);
    eq(overlapFlush.push(`/${J}plan`), '', 'prefix overlap holds before EOF');
    eq(overlapFlush.flush(), '/plan', 'flush restores held prefix command');
  }

  // Non-command after slash and after slash+joiner.
  {
    const path = createAcpSlashRestoreStream();
    eq(path.push('path/'), 'path', 'holds trailing slash in path');
    eq(path.push('file'), '/file', 'non-command slash emitted without dropping slash');
    eq(path.flush(), '', 'path stream completed');

    const unknown = createAcpSlashRestoreStream();
    eq(collect(unknown, [`/${J}unknown`]), `/${J}unknown`, 'non-command after joiner preserved literally');
  }

  // Flush trailing slash / partial defused prefix at EOF.
  {
    const trailing = createAcpSlashRestoreStream();
    eq(trailing.push('ends /'), 'ends ', 'trailing slash buffered');
    eq(trailing.flush(), '/', 'trailing slash emitted on flush');

    const partial = createAcpSlashRestoreStream();
    eq(partial.push(`partial /${J}pl`), 'partial ', 'partial defused prefix buffered');
    eq(partial.flush(), `/${J}pl`, 'partial defused prefix emitted on flush');
    eq(partial.flush(), '', 'second flush is empty');
  }

  // Empty chunks and empty command lists.
  {
    const s = createAcpSlashRestoreStream();
    eq(s.push(''), '', 'empty chunk returns empty');
    eq(s.push(null), '', 'non-string chunk returns empty');
    const emptyCommands = createAcpSlashRestoreStream([]);
    eq(emptyCommands.push('raw /' + J + 'plan text'), 'raw /' + J + 'plan text', 'empty command list passes through');
    eq(emptyCommands.push('tail /'), 'tail /', 'empty command list emits buf without holding');
    eq(emptyCommands.flush(), '', 'empty list flush empty');
  }

  // Dynamic command supplier picks up newly advertised commands.
  {
    const dynamic = new Set(['alpha']);
    const s = createAcpSlashRestoreStream(() => dynamic);
    eq(s.push(`/${J}alpha`), '/alpha', 'known initial command restored');
    dynamic.add('customcmd');
    eq(s.push(`/${J}cust`), '', 'new command prefix held after dynamic add');
    eq(s.push('omcmd'), '/customcmd', 'dynamically added command restored');
    dynamic.add('a');
    eq(s.push('/a'), '/a', 'plain slash path unaffected by dynamic list');
    eq(s.flush(), '', 'dynamic stream flush empty');
  }
}

console.log(`✅ acpSchemaAndSlash.selfcheck passed (${assertions} assertions)`);
