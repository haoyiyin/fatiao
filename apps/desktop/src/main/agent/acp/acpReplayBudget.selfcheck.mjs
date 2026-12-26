#!/usr/bin/env node
/**
 * acpReplayBudget.selfcheck — gate for ACP replay budgeting, tail-preserving
 * history selection, and multi-prompt seed chunking.
 *
 * Why: ACP servers can cap a single session/prompt USER_INPUT payload; without
 * byte-budgeted replay assembly and chunked seeding, long replayed histories
 * lose the latest turns and the user's newest request at the tail.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpReplayBudget.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import {
  ACP_HISTORY_OMITTED_NOTE,
  ACP_HISTORY_OPENING_DONE_NOTE,
  ACP_SEED_CONTINUED_MARKER,
  ACP_SEED_CONTINUES_MARKER,
  DEFAULT_ACP_SINGLE_PROMPT_MAX_BYTES,
  buildStructuredAcpReplay,
  clipTextMiddleBytes,
  promptBlocksTextBytes,
  splitPromptBlocksForSeeding,
  splitTrailingCurrentTurn,
  supportsAcpSeedReplay,
  textPrefixWithinBytes,
  utf8ByteLength
} from './acpReplayBudget.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

const PNG_BASE64 = Buffer.from('89504e470d0a1a0a00000000', 'hex').toString('base64');

function blocksText(blocks) {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

function assertValidUtf8(text, label) {
  check(Buffer.from(text, 'utf8').toString('utf8') === text, `${label}: valid UTF-8 roundtrip`);
  check(!text.includes('\uFFFD'), `${label}: no replacement character`);
}

// ---------------------------------------------------------------------------
// 1. supportsAcpSeedReplay
// ---------------------------------------------------------------------------
eq(supportsAcpSeedReplay('1.5.16'), false, '1.5.16 below seed threshold');
eq(supportsAcpSeedReplay('1.5.17'), true, '1.5.17 meets seed threshold');
eq(supportsAcpSeedReplay('1.6.1'), true, '1.6.1 above seed threshold');
eq(supportsAcpSeedReplay('v2.0.0-beta.1'), true, 'v-prefixed prerelease still parses');
eq(supportsAcpSeedReplay(undefined), false, 'undefined version unsupported');
eq(supportsAcpSeedReplay(null), false, 'null version unsupported');
eq(supportsAcpSeedReplay(''), false, 'empty version unsupported');
eq(supportsAcpSeedReplay('unknown'), false, 'non-semver version unsupported');

// ---------------------------------------------------------------------------
// 2. Byte helpers: textPrefixWithinBytes / clipTextMiddleBytes
// ---------------------------------------------------------------------------
check(utf8ByteLength('中文🚀') === 3 + 3 + 4, 'utf8ByteLength CJK + emoji');
check(
  promptBlocksTextBytes([
    { type: 'text', text: 'abc' },
    { type: 'image', mimeType: 'image/png', data: PNG_BASE64 },
    { type: 'text', text: '中文' }
  ]) === 3 + 6,
  'promptBlocksTextBytes counts only text blocks'
);

eq(textPrefixWithinBytes('abcdefghij', 0), '', 'prefix with zero budget');
eq(textPrefixWithinBytes('', 10), '', 'prefix of empty text');
eq(textPrefixWithinBytes('abcdefghij', 5), 'abcde', 'ASCII prefix exact');
eq(textPrefixWithinBytes('中文测试', 5), '中', 'CJK prefix stays under byte cap');
eq(textPrefixWithinBytes('中文测试', 6), '中文', 'CJK prefix fits two chars at 6 bytes');
eq(textPrefixWithinBytes('🚀🎉abc', 4), '🚀', 'emoji prefix keeps whole surrogate pair');
eq(textPrefixWithinBytes('🚀🎉abc', 7), '🚀', 'emoji prefix avoids splitting second pair');
assertValidUtf8(textPrefixWithinBytes('🚀🎉abc', 7), 'emoji prefix');
eq(
  textPrefixWithinBytes('abcdefghij\nklmnopqrst', 14),
  'abcdefghij\n',
  'prefix prefers newline in last quarter'
);
check(
  textPrefixWithinBytes('a\nbbbbbbbbbbbbbbbb', 8) === 'a\nbbbbbb',
  'prefix ignores newline too early in the prefix'
);

const asciiText = 'A'.repeat(10_000);
const clippedAscii = clipTextMiddleBytes(asciiText, 1000);
check(utf8ByteLength(clippedAscii) <= 1000, 'ASCII middle clip respects max bytes');
check(clippedAscii.startsWith('A'.repeat(100)), 'ASCII middle clip keeps head');
check(clippedAscii.endsWith('A'.repeat(100)), 'ASCII middle clip keeps tail');
const asciiMarker = /\[\.\.\. omitted (\d+) bytes \.\.\.\]/.exec(clippedAscii);
check(Boolean(asciiMarker), 'default clip marker includes omitted byte count');
check(Number(asciiMarker[1]) > 0, 'omitted byte count is positive');

const mixedText = '中文🚀\n'.repeat(3000);
for (const limit of [129, 500, 2048, 40_000]) {
  const clipped = clipTextMiddleBytes(mixedText, limit);
  check(
    utf8ByteLength(clipped) <= limit,
    `mixed CJK/emoji clip respects max bytes (${limit})`
  );
  assertValidUtf8(clipped, `mixed clip ${limit}`);
  if (limit > 129 && utf8ByteLength(mixedText) > limit) {
    check(clipped.includes('[... omitted '), `mixed clip has marker (${limit})`);
  }
}

eq(clipTextMiddleBytes('hello world', 0), '', 'middle clip zero budget');
eq(clipTextMiddleBytes('hello world', 10), 'hello worl', 'middle clip falls back to prefix when tiny');
const customClipped = clipTextMiddleBytes('abcdefghij'.repeat(20), 60, '<cut>');
check(customClipped.includes('<cut>'), 'explicit marker is preserved');
check(utf8ByteLength(customClipped) <= 60, 'explicit marker clip respects cap');

// ---------------------------------------------------------------------------
// 3. splitTrailingCurrentTurn
// ---------------------------------------------------------------------------
eq(splitTrailingCurrentTurn([]), { history: [], current: [] }, 'empty split');

const singleUser = [{ role: 'user', content: 'hi' }];
eq(
  splitTrailingCurrentTurn(singleUser),
  { history: [], current: singleUser },
  'single user turn stays current'
);

const multiEndingUser = [
  { role: 'user', content: 'u1' },
  { role: 'assistant', content: 'a1' },
  { role: 'user', content: 'u2' }
];
const multiEndingUserSplit = splitTrailingCurrentTurn(multiEndingUser);
eq(multiEndingUserSplit.history.length, 2, 'multi-turn history length');
eq(multiEndingUserSplit.current.length, 1, 'multi-turn current length');
eq(multiEndingUserSplit.current[0].content, 'u2', 'multi-turn current is latest user');

const consecutiveUsers = [
  { role: 'user', content: 'u1' },
  { role: 'assistant', content: 'a1' },
  { role: 'user', content: 'u2' },
  { role: 'user', content: 'u3' }
];
const consecutiveSplit = splitTrailingCurrentTurn(consecutiveUsers);
eq(consecutiveSplit.history.length, 2, 'consecutive trailing users history');
eq(
  consecutiveSplit.current.map((m) => m.content),
  ['u2', 'u3'],
  'consecutive trailing users stay together'
);

const toolAssistant = {
  role: 'assistant',
  content: '',
  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }]
};
const endingTools = [
  { role: 'user', content: 'u1' },
  toolAssistant,
  { role: 'tool', tool_call_id: 'c1', content: 'r1' },
  { role: 'tool', tool_call_id: 'c2', content: 'r2' }
];
const endingToolsSplit = splitTrailingCurrentTurn(endingTools);
eq(endingToolsSplit.history.length, 1, 'tool turn history');
eq(endingToolsSplit.current.length, 3, 'tool turn includes assistant tool_calls + tools');
eq(endingToolsSplit.current[0], toolAssistant, 'assistant tool_calls belongs to current turn');

const endingAssistantPrefill = [
  { role: 'user', content: 'u1' },
  { role: 'assistant', content: 'prefill' }
];
const prefillSplit = splitTrailingCurrentTurn(endingAssistantPrefill);
eq(prefillSplit.history.length, 1, 'assistant prefill history');
eq(prefillSplit.current.length, 1, 'assistant prefill current');
eq(prefillSplit.current[0].content, 'prefill', 'assistant prefill content');

// ---------------------------------------------------------------------------
// 4. buildStructuredAcpReplay
// ---------------------------------------------------------------------------
{
  const systemText = 'You are a careful assistant.';
  const messages = [{ role: 'user', content: 'Hello fresh conversation' }];
  const result = buildStructuredAcpReplay(messages, {
    systemText,
    prefixParts: ['Prefix instruction.'],
    maxTotalBytes: 64 * 1024
  });
  const text = blocksText(result.blocks);
  check(!text.includes('<conversation_history>'), 'fresh turn has no history wrapper');
  check(!text.includes('<current_turn>'), 'fresh turn has no current_turn wrapper');
  check(text.includes('Prefix instruction.'), 'fresh turn keeps prefixParts');
  check(
    text.includes(`<external_system_instructions>\n${systemText}\n</external_system_instructions>`),
    'fresh turn keeps external system instructions exactly'
  );
  check(text.includes('Hello fresh conversation'), 'fresh turn keeps user message');
  check(result.stats.messagesBefore === 1 && result.stats.messagesAfter === 1, 'fresh turn message stats');
  check(result.stats.bytesBefore === result.stats.bytesAfter, 'fresh turn byte stats');
  check(result.stats.promptClipped === false, 'fresh turn not clipped');
}

{
  const messages = [
    { role: 'user', content: 'Find weather' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Paris"}' }
        }
      ]
    },
    {
      role: 'tool',
      tool_call_id: 'c1',
      name: 'get_weather',
      content: '{"temp":20}'
    },
    { role: 'assistant', content: 'It is 20C in Paris.' },
    { role: 'user', content: 'Thanks' }
  ];
  const result = buildStructuredAcpReplay(messages, { maxTotalBytes: 2 * 1024 * 1024 });
  const text = blocksText(result.blocks);
  check(text.includes('<conversation_history>'), 'small multi-turn has history wrapper');
  check(text.includes('<current_turn>'), 'small multi-turn has current_turn wrapper');
  check(
    text.includes('Assistant [tool_call id=c1]: get_weather({"city":"Paris"})'),
    'small multi-turn preserves assistant tool_call'
  );
  check(
    text.includes('Tool result [tool_call_id=c1 name=get_weather]: {"temp":20}'),
    'small multi-turn preserves tool result'
  );
  check(text.includes('Assistant: It is 20C in Paris.'), 'small multi-turn preserves assistant reply');
  check(text.includes('Thanks'), 'small multi-turn preserves latest user');
  check(result.stats.clippedMessages === 0, 'small multi-turn no clipped messages');
  check(result.stats.omittedMessages === 0, 'small multi-turn no omitted messages');
  check(result.stats.promptClipped === false, 'small multi-turn not clipped');
  check(
    result.stats.messagesBefore === 5 && result.stats.messagesAfter === 5,
    'small multi-turn keeps all messages'
  );
}

{
  const giant = 'G'.repeat(120 * 1024);
  const toolCalls = [1, 2, 3, 4].map((n) => ({
    id: `t${n}`,
    type: 'function',
    function: { name: 'analyze', arguments: JSON.stringify({ n }) }
  }));
  const hugeMessages = [
    { role: 'user', content: 'Run a long analysis and summarize.' },
    { role: 'assistant', content: '', tool_calls: toolCalls },
    { role: 'tool', tool_call_id: 't1', name: 'analyze', content: giant },
    { role: 'tool', tool_call_id: 't2', name: 'analyze', content: giant },
    { role: 'tool', tool_call_id: 't3', name: 'analyze', content: giant },
    { role: 'tool', tool_call_id: 't4', name: 'analyze', content: giant },
    { role: 'assistant', content: 'Completed the requested analysis with a concise summary.' },
    { role: 'user', content: 'Done' }
  ];

  const oldBudget = 112 * 1024;
  const oldResult = buildStructuredAcpReplay(hugeMessages, {
    maxTotalBytes: oldBudget
  });
  const oldText = blocksText(oldResult.blocks);
  check(
    promptBlocksTextBytes(oldResult.blocks) <= oldBudget,
    'huge history under 112 KiB respects budget'
  );
  check(oldText.includes('<current_turn>'), 'huge history under 112 KiB keeps current wrapper');
  check(oldText.includes('<current_turn>\nDone\n</current_turn>'), 'latest Done request intact');
  check(
    oldText.includes('Assistant: Completed the requested analysis with a concise summary.'),
    'recent assistant completion reply kept'
  );
  check(oldText.includes(ACP_HISTORY_OMITTED_NOTE), 'omitted history note present');
  check(
    oldText.includes(ACP_HISTORY_OPENING_DONE_NOTE),
    'opening-done note present when middle history omitted'
  );
  check(oldResult.stats.omittedMessages > 0, 'huge history under 112 KiB omits messages');
  check(oldResult.stats.promptClipped === true, 'huge history under 112 KiB marked clipped');
  check(
    oldResult.stats.bytesAfter < oldResult.stats.bytesBefore,
    'huge history under 112 KiB shrinks bytes'
  );

  const seedBudget = 1024 * 1024;
  const seedResult = buildStructuredAcpReplay(hugeMessages, {
    maxTotalBytes: seedBudget
  });
  const seedText = blocksText(seedResult.blocks);
  check(
    promptBlocksTextBytes(seedResult.blocks) <= seedBudget,
    'huge history under 1 MiB respects budget'
  );
  check(seedResult.stats.omittedMessages === 0, '1 MiB replay omits nothing');
  check(seedResult.stats.clippedMessages === 0, '1 MiB replay clips nothing');
  check(seedResult.stats.promptClipped === false, '1 MiB replay not clipped');
  check(seedText.includes(giant), '1 MiB replay keeps full giant tool output');
  check(
    seedText.split(giant).length - 1 === 4,
    '1 MiB replay keeps all four giant tool outputs'
  );
}

{
  const systemText = 'S'.repeat(90 * 1024);
  const historyMessages = [
    { role: 'user', content: 'Earlier request' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'a1', type: 'function', function: { name: 'work', arguments: '{}' } }]
    }
  ];
  for (let i = 0; i < 20; i += 1) {
    historyMessages.push({
      role: 'tool',
      tool_call_id: `a${i + 1}`,
      name: 'work',
      content: 'Y'.repeat(10 * 1024)
    });
  }
  historyMessages.push({ role: 'assistant', content: 'Earlier work complete.' });
  historyMessages.push({ role: 'user', content: 'Now do the new thing.' });

  const budget = 112 * 1024;
  const result = buildStructuredAcpReplay(historyMessages, {
    systemText,
    maxTotalBytes: budget
  });
  const text = blocksText(result.blocks);
  check(promptBlocksTextBytes(result.blocks) <= budget, 'massive system prompt respects budget');
  check(result.stats.headClipped === true, 'massive system prompt is clipped to share budget');
  const historyStart = text.indexOf('<conversation_history>\n');
  const historyEnd = text.indexOf('\n</conversation_history>');
  const currentStart = text.indexOf('<current_turn>\n');
  const currentEnd = text.indexOf('\n</current_turn>');
  check(historyStart >= 0 && historyEnd > historyStart, 'history wrapper survives massive system prompt');
  check(currentStart >= 0 && currentEnd > currentStart, 'current wrapper survives massive system prompt');
  const historyBody = text.slice(historyStart + '<conversation_history>\n'.length, historyEnd);
  const currentBody = text.slice(currentStart + '<current_turn>\n'.length, currentEnd);
  check(historyBody.trim().length > 0, 'history body is not starved to zero');
  check(currentBody.includes('Now do the new thing.'), 'current turn is not starved to zero');
}

{
  const expand = (value) => value.replace(/\//g, '\u2060/');
  const messages = [
    { role: 'user', content: '/very/long/path '.repeat(400) },
    { role: 'assistant', content: '/okay' },
    { role: 'user', content: 'look at /path '.repeat(150) }
  ];
  const budget = 4096;
  const result = buildStructuredAcpReplay(messages, {
    maxTotalBytes: budget,
    transformText: expand
  });
  check(
    promptBlocksTextBytes(result.blocks) <= budget,
    'transformText expansion still respects budget'
  );
  const text = blocksText(result.blocks);
  check(text.includes('\u2060'), 'transformText expansion was applied');
  check(result.stats.promptClipped === true, 'expanded replay reports clipping');
}

{
  const withImage = (text) => ({
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } }
    ]
  });
  const messages = [
    withImage('earlier image'),
    { role: 'assistant', content: 'seen' },
    withImage('current image')
  ];
  const result = buildStructuredAcpReplay(messages, { maxTotalBytes: 256 * 1024 });
  const images = result.blocks.filter((block) => block.type === 'image');
  check(images.length === 2, 'history and current image blocks both survive');
  check(images.every((block) => block.mimeType === 'image/png'), 'image blocks keep mime type');
  const text = blocksText(result.blocks);
  check(text.includes('earlier image'), 'history text with image survives');
  check(text.includes('current image'), 'current text with image survives');
}

// ---------------------------------------------------------------------------
// 5. splitPromptBlocksForSeeding
// ---------------------------------------------------------------------------
{
  const small = [{ type: 'text', text: 'hello 中文 🚀' }];
  const result = splitPromptBlocksForSeeding(small);
  eq(result.seeds, [], 'small prompt has no seed chunks');
  eq(result.finalPrompt, small, 'small prompt finalPrompt unchanged');
  const text = blocksText(result.finalPrompt);
  check(!text.includes(ACP_SEED_CONTINUES_MARKER), 'small prompt has no continues marker');
  check(!text.includes(ACP_SEED_CONTINUED_MARKER), 'small prompt has no continued marker');
}

{
  const unit = '段落中文🚀\n';
  const unitBytes = utf8ByteLength(unit);
  const halfText = unit.repeat(Math.ceil((155 * 1024) / unitBytes));
  const originalText = halfText + halfText;
  check(utf8ByteLength(originalText) > 300 * 1024, 'seed fixture exceeds 300 KiB');
  const imageBlock = { type: 'image', mimeType: 'image/png', data: PNG_BASE64 };
  const blocks = [
    { type: 'text', text: halfText },
    imageBlock,
    { type: 'text', text: halfText }
  ];

  const result = splitPromptBlocksForSeeding(blocks);
  const allChunks = [...result.seeds, result.finalPrompt];
  check(result.seeds.length >= 2, '300 KiB prompt splits into at least 3 chunks');
  check(allChunks.length === result.seeds.length + 1, 'final prompt is the last chunk');

  for (let i = 0; i < allChunks.length; i += 1) {
    const chunk = allChunks[i];
    check(
      promptBlocksTextBytes(chunk) <= DEFAULT_ACP_SINGLE_PROMPT_MAX_BYTES,
      `seed chunk ${i} respects 112 KiB cap`
    );
    const chunkText = blocksText(chunk);
    assertValidUtf8(chunkText, `seed chunk ${i}`);
    if (i > 0) {
      check(
        chunkText.startsWith(ACP_SEED_CONTINUED_MARKER),
        `seed chunk ${i} starts with continued marker`
      );
    } else {
      check(
        !chunkText.startsWith(ACP_SEED_CONTINUED_MARKER),
        'first chunk has no continued marker'
      );
    }
    if (i < allChunks.length - 1) {
      check(
        chunkText.endsWith(ACP_SEED_CONTINUES_MARKER),
        `seed chunk ${i} ends with continues marker`
      );
    } else {
      check(
        !chunkText.endsWith(ACP_SEED_CONTINUES_MARKER),
        'last chunk has no continues marker'
      );
    }
  }

  const strippedChunks = allChunks.map((chunk, i) => {
    let chunkText = blocksText(chunk);
    if (i > 0) {
      check(chunkText.startsWith(ACP_SEED_CONTINUED_MARKER), 'strip continued marker exists');
      chunkText = chunkText.slice(ACP_SEED_CONTINUED_MARKER.length);
    }
    if (i < allChunks.length - 1) {
      check(chunkText.endsWith(ACP_SEED_CONTINUES_MARKER), 'strip continues marker exists');
      chunkText = chunkText.slice(0, chunkText.length - ACP_SEED_CONTINUES_MARKER.length);
    }
    return chunkText;
  });
  const reconstructed = strippedChunks.join('');
  check(reconstructed === originalText, 'stripped chunks reconstruct original text byte-for-byte');
  check(
    utf8ByteLength(reconstructed) === utf8ByteLength(originalText),
    'reconstructed text byte length matches'
  );

  const images = allChunks.flat().filter((block) => block.type === 'image');
  eq(images.length, 1, 'image block preserved exactly once across chunks');
  eq(images[0], imageBlock, 'image block content unchanged');
}

console.log(`acpReplayBudget.selfcheck: ${assertions} assertions passed`);
