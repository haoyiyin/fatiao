#!/usr/bin/env node
/**
 * acpWorkspaceAndMedia.selfcheck — gate for the ACP PreToolUse tool gate
 * (`.agents/hooks.json` + `.agents/tool-gate.cjs`) and multimodal prompt block
 * conversion (`acpPromptContent`).
 *
 * Why: ACP sessions run with built-in tools disabled via workspace files and a
 * hook gate; a regression in command quoting, Electron `ELECTRON_RUN_AS_NODE`
 * handling, or image/document block conversion would either break every turn or
 * silently drop user attachments.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpWorkspaceAndMedia.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACP_ATTACHMENTS_DIR_ENV,
  ACP_ATTACHMENTS_SUBDIR,
  ACP_HOOKS_FILENAME,
  ACP_PLAN_MODE_TOOLS,
  ACP_TOOL_GATE_FILENAME,
  ACP_TOOL_GATE_WRAPPER_FILENAME,
  buildAcpToolGateCommand,
  buildAcpToolGateScript,
  isAcpOrchestratorModel,
  isAcpPlanModeToolCall,
  isSessionAttachmentReadAllowed,
  writeAcpWorkspaceFiles
} from './acpWorkspace.ts';
import {
  ACP_EARLIER_IMAGE_OMITTED_NOTE,
  DEFAULT_ACP_EARLIER_IMAGE_BYTES,
  DEFAULT_ACP_EARLIER_IMAGE_COUNT,
  DEFAULT_ACP_PROMPT_MEDIA_LIMIT_BYTES,
  DEFAULT_ACP_PROMPT_MEDIA_SHARE,
  MAX_ACP_IMAGE_BYTES,
  MAX_ACP_STAGED_MEDIA_BYTES,
  MAX_ACP_TEXT_DOCUMENT_BYTES,
  MAX_ACP_TURN_STAGED_MEDIA_BYTES,
  buildAcpPromptBlocks,
  decodedBase64ByteLength,
  detectAcpMediaLimitError,
  detectAcpUndecodableImageError,
  extractMessageImages,
  extractMessageStagedMedia,
  fitAcpPromptMedia,
  isGeminiMediaModel,
  leaveOutUndecodableImages,
  messageHasStageableMedia,
  messagesHaveStageableMedia,
  sniffImageMime,
  stageAcpMessageMedia
} from './acpPromptContent.ts';
import { buildPromptText } from './acpSessionPool.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}
function throws(fn, message) {
  assertions++;
  assert.throws(fn, message);
}

const PNG = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const PNG_ALT = Buffer.from('89504e470d0a1a0a01020304', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a46494600', 'hex');
const GIF = Buffer.from('47494638396101000100', 'hex');
const WEBP = Buffer.from('524946460400000057454250', 'hex');

function dataUri(mime, bytes) {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function runShell(command, stdin, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      env: { ...process.env, ...(extraEnv || {}) }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
  });
}

function runNodeGate(gatePath, stdin, extraEnv, extraArgs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [gatePath, ...(extraArgs || [])], {
      env: { ...process.env, ...(extraEnv || {}) }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
  });
}

const root = await mkdtemp(join(tmpdir(), 'fatiao-acp-workspace-media-'));

try {
  // -------------------------------------------------------------------------
  // Image sniffing and extraction
  // -------------------------------------------------------------------------
  eq(sniffImageMime(PNG), 'image/png');
  eq(sniffImageMime(JPEG), 'image/jpeg');
  eq(sniffImageMime(GIF), 'image/gif');
  eq(sniffImageMime(WEBP), 'image/webp');
  eq(sniffImageMime(Buffer.from('not an image')), null);
  check(MAX_ACP_IMAGE_BYTES === 20 * 1024 * 1024, 'MAX_ACP_IMAGE_BYTES');
  check(MAX_ACP_TEXT_DOCUMENT_BYTES === 2 * 1024 * 1024, 'MAX_ACP_TEXT_DOCUMENT_BYTES');

  const extracted = extractMessageImages({
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: dataUri('image/png', PNG) } },
      { type: 'input_image', image_url: dataUri('image/jpeg', JPEG) },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/gif', data: GIF.toString('base64') }
      },
      { type: 'image_url', image_url: dataUri('image/jpg', WEBP) }
    ]
  });
  eq(
    extracted.map((img) => img.mimeType),
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
  );
  for (const img of extracted) {
    check(img.data.length > 0, 'extracted base64 data');
    check(
      img.sha256 === createHash('sha256').update(Buffer.from(img.data, 'base64')).digest('hex'),
      'sha256 matches decoded bytes'
    );
  }
  eq(new Set(extracted.map((img) => img.sha256)).size, 4, 'distinct sha256 digests');

  const mislabeled = extractMessageImages({
    role: 'user',
    content: [{ type: 'image_url', image_url: dataUri('image/jpg', PNG) }]
  });
  eq(mislabeled[0].mimeType, 'image/png', 'sniffed mime overrides image/jpg header');

  // Invalid / remote image inputs are rejected cleanly by extraction.
  eq(
    extractMessageImages({
      role: 'user',
      content: [
        { type: 'image_url', image_url: 'data:image/png;base64,!!!!' },
        { type: 'image_url', image_url: dataUri('image/png', Buffer.from('spoofed')) },
        { type: 'image_url', image_url: 'https://example.com/image.png' }
      ]
    }),
    []
  );

  // -------------------------------------------------------------------------
  // buildAcpPromptBlocks: placeholders and modal flags
  // -------------------------------------------------------------------------
  const placeholderMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'bad inputs' },
        { type: 'image_url', image_url: 'data:image/png;base64,!!!!' },
        { type: 'image_url', image_url: dataUri('image/png', Buffer.from('spoofed')) },
        { type: 'image_url', image_url: 'https://example.com/image.png' }
      ]
    }
  ];
  let placeholderBlocks;
  try {
    placeholderBlocks = buildAcpPromptBlocks(placeholderMessages);
  } catch (error) {
    assert.fail(`buildAcpPromptBlocks threw on invalid image input: ${error}`);
  }
  assertions++;
  check(
    placeholderBlocks.length === 1 &&
      placeholderBlocks[0].type === 'text' &&
      placeholderBlocks[0].text.includes('[Image omitted:'),
    'invalid and remote images render as text placeholders'
  );
  check(
    !placeholderBlocks.some((block) => block.type === 'image'),
    'no image blocks for invalid images'
  );

  const noImageSupport = buildAcpPromptBlocks(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image_url', image_url: dataUri('image/png', PNG) }
        ]
      }
    ],
    { supportsImages: false }
  );
  eq(noImageSupport.some((block) => block.type === 'image'), false);
  check(
    noImageSupport.every((block) => block.type === 'text') &&
      noImageSupport[0].text.includes('[Image omitted:'),
    'supportsImages false emits placeholder only'
  );

  // Multi-turn interleaved text/images preserve order and distinct images.
  const multiTurn = buildAcpPromptBlocks([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'before' },
        { type: 'image_url', image_url: dataUri('image/png', PNG) },
        { type: 'text', text: 'after' }
      ]
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'second' },
        { type: 'image_url', image_url: dataUri('image/jpeg', JPEG) }
      ]
    }
  ]);
  eq(multiTurn.length, 4);
  eq(multiTurn[0], { type: 'text', text: 'before' });
  eq(multiTurn[1], {
    type: 'image',
    mimeType: 'image/png',
    data: PNG.toString('base64')
  });
  eq(multiTurn[2], { type: 'text', text: 'after\n\nsecond' });
  eq(multiTurn[3], {
    type: 'image',
    mimeType: 'image/jpeg',
    data: JPEG.toString('base64')
  });

  // -------------------------------------------------------------------------
  // Text-only parity with buildPromptText
  // -------------------------------------------------------------------------
  const textOnlyMessages = [
    { role: 'system', content: 'system rules' },
    { role: 'user', content: 'user question' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'lookup', arguments: '{"q":"x"}' }
        }
      ]
    },
    {
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'lookup',
      content: '{"ok":true}'
    },
    { role: 'assistant', content: 'final answer' }
  ];
  const expectedText = buildPromptText(textOnlyMessages);
  eq(buildAcpPromptBlocks(textOnlyMessages), [{ type: 'text', text: expectedText }]);
  eq(buildPromptText([]), '');
  eq(buildAcpPromptBlocks([]), []);

  const arrayTextMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'part-a' },
        { type: 'text', text: 'part-b' }
      ]
    }
  ];
  eq(buildAcpPromptBlocks(arrayTextMessages), [
    { type: 'text', text: buildPromptText(arrayTextMessages) }
  ]);

  eq(
    buildAcpPromptBlocks([{ role: 'user', content: 'hi' }], { prefixText: 'SYS' }),
    [{ type: 'text', text: 'SYS\n\nhi' }]
  );

  const transformed = buildAcpPromptBlocks(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'a' },
          { type: 'image_url', image_url: dataUri('image/png', PNG) },
          { type: 'text', text: 'b' }
        ]
      }
    ],
    { transformText: (value) => `<<${value}>>` }
  );
  eq(transformed[0], { type: 'text', text: '<<a>>' });
  eq(transformed[1], {
    type: 'image',
    mimeType: 'image/png',
    data: PNG.toString('base64')
  });
  eq(transformed[2], { type: 'text', text: '<<b>>' });

  // Tool result with inline text + image parts.
  const toolMultimodal = buildAcpPromptBlocks([
    {
      role: 'tool',
      tool_call_id: 'call_2',
      name: 'snap',
      content: [
        { type: 'text', text: 'line one' },
        { type: 'image_url', image_url: dataUri('image/webp', WEBP) }
      ]
    }
  ]);
  eq(toolMultimodal.length, 2);
  eq(toolMultimodal[0], {
    type: 'text',
    text: 'Tool result [tool_call_id=call_2 name=snap]: line one'
  });
  eq(toolMultimodal[1], {
    type: 'image',
    mimeType: 'image/webp',
    data: WEBP.toString('base64')
  });

  // -------------------------------------------------------------------------
  // Inline text/JSON documents and unsupported binary documents
  // -------------------------------------------------------------------------
  const fileBlocks = buildAcpPromptBlocks([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'see attached' },
        {
          type: 'file',
          file: {
            file_data: Buffer.from('{"a":1}').toString('base64'),
            filename: 'data.json'
          }
        }
      ]
    }
  ]);
  const fileText = fileBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  check(fileText.includes('[File: data.json (application/json)]'), fileText);
  check(fileText.includes('{"a":1}'), fileText);

  const docBlocks = buildAcpPromptBlocks([
    {
      role: 'user',
      content: [
        {
          type: 'document',
          title: 'notes.txt',
          source: {
            type: 'base64',
            media_type: 'text/plain',
            data: Buffer.from('hello doc').toString('base64')
          }
        }
      ]
    }
  ]);
  const docText = docBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  check(docText.includes('[Document: notes.txt (text/plain)]'), docText);
  check(docText.includes('hello doc'), docText);

  const pdfBlocks = buildAcpPromptBlocks([
    {
      role: 'user',
      content: [
        {
          type: 'document',
          title: 'report.pdf',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: Buffer.from('%PDF-1.4').toString('base64')
          }
        }
      ]
    }
  ]);
  const pdfText = pdfBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  check(pdfText.includes('[Document omitted:'), pdfText);
  check(pdfText.includes('report.pdf'), pdfText);
  check(pdfText.includes('is not a text document'), pdfText);
  check(!pdfText.includes('%PDF-1.4'), 'binary PDF bytes not inlined');

  // -------------------------------------------------------------------------
  // Prompt media budget: decoded length, 30 MiB / 24 MiB fitting, earlier
  // image caps, undecodable image omission, and error detection
  // -------------------------------------------------------------------------
  eq(DEFAULT_ACP_PROMPT_MEDIA_LIMIT_BYTES, 30 * 1024 * 1024);
  eq(DEFAULT_ACP_PROMPT_MEDIA_SHARE, 0.8);
  eq(DEFAULT_ACP_EARLIER_IMAGE_COUNT, 3);
  eq(DEFAULT_ACP_EARLIER_IMAGE_BYTES, 4 * 1024 * 1024);
  eq(ACP_EARLIER_IMAGE_OMITTED_NOTE, '[an earlier image, not attached again]');

  eq(decodedBase64ByteLength(''), 0);
  eq(decodedBase64ByteLength('   '), 0);
  for (const length of [0, 1, 2, 3, 4, 5, 10, 255, 4096]) {
    const encoded = Buffer.alloc(length, 0x61).toString('base64');
    eq(decodedBase64ByteLength(encoded), length, `decoded length ${length}`);
    eq(decodedBase64ByteLength(`  ${encoded}\n`), length, `trimmed length ${length}`);
  }

  const makeImageBlock = (size, mimeType = 'image/png') => ({
    type: 'image',
    mimeType,
    data: Buffer.alloc(size, 0x62 + (size % 20)).toString('base64')
  });
  {
    const earlierOld = makeImageBlock(10);
    const earlierMid = makeImageBlock(20);
    const earlierNew = makeImageBlock(30);
    const current = makeImageBlock(40);
    const blocks = [
      { type: 'text', text: 'old' },
      earlierOld,
      { type: 'text', text: 'mid' },
      earlierMid,
      earlierNew,
      { type: 'text', text: 'current' },
      current
    ];
    const fit = fitAcpPromptMedia(blocks, {
      currentTurnImageCount: 1,
      maxEarlierImages: 2,
      maxEarlierImageBytes: 1000,
      maxTotalBytes: 1000
    });
    eq(fit.droppedEarlierImages, 1);
    eq(fit.droppedCurrentImages, 0);
    eq(fit.totalImageBytes, 20 + 30 + 40);
    eq(fit.blocks[0], { type: 'text', text: 'old' });
    eq(fit.blocks[1], {
      type: 'text',
      text: ACP_EARLIER_IMAGE_OMITTED_NOTE
    });
    eq(fit.blocks[3], earlierMid);
    eq(fit.blocks[4], earlierNew);
    eq(fit.blocks[5], { type: 'text', text: 'current' });
    eq(fit.blocks[6], current);
  }

  {
    const blocks = [makeImageBlock(30), makeImageBlock(30), makeImageBlock(30)];
    const fit = fitAcpPromptMedia(blocks, {
      maxEarlierImages: 3,
      maxEarlierImageBytes: 50,
      maxTotalBytes: 1000
    });
    eq(fit.droppedEarlierImages, 2);
    eq(fit.droppedCurrentImages, 0);
    eq(fit.totalImageBytes, 30);
    eq(fit.blocks[0], { type: 'text', text: ACP_EARLIER_IMAGE_OMITTED_NOTE });
    eq(fit.blocks[1], { type: 'text', text: ACP_EARLIER_IMAGE_OMITTED_NOTE });
    eq(fit.blocks[2], blocks[2]);
  }

  {
    const earlier = makeImageBlock(10);
    const currentOlder = makeImageBlock(60);
    const currentNewest = makeImageBlock(60);
    const fit = fitAcpPromptMedia([earlier, currentOlder, currentNewest], {
      currentTurnImageCount: 2,
      maxEarlierImages: 3,
      maxEarlierImageBytes: 1000,
      maxTotalBytes: 100
    });
    eq(fit.droppedEarlierImages, 0);
    eq(fit.droppedCurrentImages, 1);
    eq(fit.totalImageBytes, 70);
    eq(fit.blocks[0], earlier);
    eq(fit.blocks[1], {
      type: 'text',
      text: '[an image was omitted because total inline media exceeded the limit]'
    });
    eq(fit.blocks[2], currentNewest);
  }

  {
    const blocks = [
      { type: 'text', text: 'a' },
      makeImageBlock(150),
      { type: 'text', text: 'b' }
    ];
    const fit = fitAcpPromptMedia(blocks, {
      currentTurnImageCount: 5,
      maxTotalBytes: 100
    });
    eq(fit.droppedEarlierImages, 0);
    eq(fit.droppedCurrentImages, 1);
    eq(fit.totalImageBytes, 0);
    eq(fit.blocks[1], {
      type: 'text',
      text: '[an image was omitted because total inline media exceeded the limit]'
    });
    eq(fit.blocks[0], blocks[0]);
    eq(fit.blocks[2], blocks[2]);
  }

  {
    const textBlocks = [
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' }
    ];
    const fit = fitAcpPromptMedia(textBlocks);
    eq(fit, {
      blocks: textBlocks,
      totalImageBytes: 0,
      droppedEarlierImages: 0,
      droppedCurrentImages: 0
    });
    eq(fitAcpPromptMedia([], {}).blocks, []);
  }

  {
    const keepImage = makeImageBlock(12, 'image/png');
    const dropImage = makeImageBlock(24, 'image/jpeg');
    const dropSha = createHash('sha256')
      .update(Buffer.from(dropImage.data, 'base64'))
      .digest('hex');
    const textBlock = { type: 'text', text: 'keep me' };
    const result = leaveOutUndecodableImages(
      [textBlock, keepImage, dropImage],
      new Set([dropSha])
    );
    eq(result.omittedCount, 1);
    eq(result.blocks[0], textBlock);
    eq(result.blocks[1], keepImage);
    eq(result.blocks[2], {
      type: 'text',
      text: '[An image (image/jpeg) was here; it could not be decoded and was omitted]'
    });
    const none = leaveOutUndecodableImages([keepImage], new Set());
    eq(none.omittedCount, 0);
    eq(none.blocks, [keepImage]);
  }

  eq(detectAcpMediaLimitError('Invalid prompt: total inline media exceeds 30 MB limit'), {
    limitBytes: 30 * 1024 * 1024
  });
  eq(detectAcpMediaLimitError('TOTAL INLINE MEDIA EXCEEDS 64 MB LIMIT rejected'), {
    limitBytes: 64 * 1024 * 1024
  });
  eq(detectAcpMediaLimitError('total inline media exceeds limit'), null);
  eq(detectAcpMediaLimitError('some unrelated upstream error'), null);

  eq(detectAcpUndecodableImageError('Invalid prompt: prompt[2]: failed to decode image'), {
    promptIndex: 2
  });
  eq(detectAcpUndecodableImageError('Invalid prompt: prompt[0]: unsupported image format'), {
    promptIndex: 0
  });
  eq(detectAcpUndecodableImageError('Invalid prompt: prompt[5]: image data is corrupt'), {
    promptIndex: 5
  });
  eq(detectAcpUndecodableImageError('failed to decode image'), {});
  eq(detectAcpUndecodableImageError('image could not be decoded'), {});
  eq(detectAcpUndecodableImageError('Invalid prompt: prompt[1]: missing text field'), null);
  eq(detectAcpUndecodableImageError('Invalid prompt: prompt[3]: image count exceeds limit'), null);
  eq(detectAcpUndecodableImageError(''), null);

  // -------------------------------------------------------------------------
  // Workspace files + generated hook gate
  // -------------------------------------------------------------------------
  const ws = join(root, 'workspace');
  await mkdir(ws, { recursive: true });
  const firstResult = await writeAcpWorkspaceFiles(ws, {
    serverName: 'fatiao_client_tools'
  });
  eq(firstResult, {});

  const agentsPath = join(ws, 'AGENTS.md');
  const skillsPath = join(ws, '.agents', 'skills.json');
  const gatePath = join(ws, '.agents', ACP_TOOL_GATE_FILENAME);
  const hooksPath = join(ws, '.agents', ACP_HOOKS_FILENAME);
  const wrapperPath = join(ws, '.agents', ACP_TOOL_GATE_WRAPPER_FILENAME);

  for (const file of [agentsPath, skillsPath, gatePath, hooksPath]) {
    await access(file);
    assertions++;
  }
  check(
    (await readFile(gatePath, 'utf8')).includes("require('node:fs')"),
    'tool-gate.cjs is self-contained CommonJS'
  );
  check(
    buildAcpToolGateScript('fatiao_client_tools').includes('call_mcp_tool'),
    'gate script checks call_mcp_tool'
  );

  if (process.platform !== 'win32') {
    eq((await stat(gatePath)).mode & 0o777, 0o700, 'tool-gate.cjs mode 0700');
  }

  const hooksJson = JSON.parse(await readFile(hooksPath, 'utf8'));
  const preToolUse = hooksJson['tool-gate']?.PreToolUse;
  check(Array.isArray(preToolUse) && preToolUse.length === 1, 'hooks.json PreToolUse');
  eq(preToolUse[0].matcher, '*');
  const hookDef = preToolUse[0].hooks[0];
  eq(hookDef.type, 'command');
  eq(hookDef.timeout, 10);
  check(typeof hookDef.command === 'string' && hookDef.command.length > 0, 'hook command');
  if (process.platform !== 'win32') {
    check(
      hookDef.command.startsWith('env ELECTRON_RUN_AS_NODE=1 '),
      `POSIX command sets ELECTRON_RUN_AS_NODE: ${hookDef.command}`
    );
    check(hookDef.command.includes(`'${gatePath}'`), 'POSIX command quotes gate path');
  }

  const oldDate = new Date(1_000_000_000_000);
  for (const file of [agentsPath, skillsPath, gatePath, hooksPath]) {
    await utimes(file, oldDate, oldDate);
  }
  const beforeTimes = new Map();
  for (const file of [agentsPath, skillsPath, gatePath, hooksPath]) {
    beforeTimes.set(file, (await stat(file)).mtimeMs);
  }
  await writeAcpWorkspaceFiles(ws, { serverName: 'fatiao_client_tools' });
  for (const file of [agentsPath, skillsPath, gatePath, hooksPath]) {
    eq((await stat(file)).mtimeMs, beforeTimes.get(file), `${file} not rewritten when unchanged`);
  }

  if (process.platform !== 'win32') {
    // Real spawn through /bin/sh -c with the exact hooks.json command.
    const hookCommand = hookDef.command;
    const runGate = async (payload) => {
      const result = await runShell(hookCommand, payload);
      eq(result.code, 0, `hook exit code (${result.stderr})`);
      return JSON.parse(result.stdout.trim());
    };

    eq(
      await runGate({
        toolCall: {
          name: 'mcp_fatiao_client_tools_read_file',
          arguments: { path: 'a.txt' }
        }
      }),
      { decision: 'allow' }
    );
    eq(
      await runGate({
        toolCall: {
          name: 'call_mcp_tool',
          arguments: { ServerName: 'fatiao_client_tools', ToolName: 'read_file' }
        }
      }),
      { decision: 'allow' }
    );
    eq(
      await runGate({
        toolCall: {
          name: 'call_mcp_tool',
          arguments: { serverName: 'fatiao_client_tools', ToolName: 'read_file' }
        }
      }),
      { decision: 'allow' }
    );

    const wrongServer = await runGate({
      toolCall: {
        name: 'call_mcp_tool',
        arguments: { ServerName: 'other_server', ToolName: 'x' }
      }
    });
    eq(wrongServer, {
      decision: 'deny',
      reason: 'call_mcp_tool is turned off in this session. Use only the provided MCP tools.'
    });

    for (const toolName of ['read_file', 'run_command', 'search_web']) {
      eq(await runGate({ toolCall: { name: toolName, arguments: {} } }), {
        decision: 'deny',
        reason: `${toolName} is turned off in this session. Use only the provided MCP tools.`
      });
    }

    const emptyName = await runGate({ toolCall: { name: '' } });
    eq(emptyName, {
      decision: 'deny',
      reason: 'This tool is turned off in this session. Use only the provided MCP tools.'
    });

    const malformed = await runGate('{not valid json');
    eq(malformed, {
      decision: 'deny',
      reason: 'This tool is turned off in this session. Use only the provided MCP tools.'
    });

    // Stale Windows wrapper is removed on POSIX.
    await writeFile(wrapperPath, 'stale');
    await writeAcpWorkspaceFiles(ws, { serverName: 'fatiao_client_tools' });
    await assert.rejects(() => access(wrapperPath), (err) => err.code === 'ENOENT');
    assertions++;
  }

  // enableToolGate: false removes all hook artifacts.
  await writeFile(wrapperPath, 'stale');
  const disabledResult = await writeAcpWorkspaceFiles(ws, {
    serverName: 'fatiao_client_tools',
    enableToolGate: false
  });
  eq(disabledResult, {});
  for (const file of [hooksPath, gatePath, wrapperPath]) {
    await assert.rejects(() => access(file), (err) => err.code === 'ENOENT');
    assertions++;
  }
  await access(agentsPath);
  await access(skillsPath);
  assertions += 2;

  // -------------------------------------------------------------------------
  // Windows command generation
  // -------------------------------------------------------------------------
  const winWrapperPath = 'C:\\Users\\tester\\.agents\\tool-gate.cmd';
  const winCommand = buildAcpToolGateCommand({
    gatePath: 'C:\\Users\\测试\\.agents\\tool-gate.cjs',
    serverName: 'fatiao_client_tools',
    execPath: 'C:\\Users\\测试\\node.exe',
    platform: 'win32',
    wrapperPath: winWrapperPath
  });
  eq(winCommand.command, `"${winWrapperPath}"`);
  eq(winCommand.env, {
    FATIAO_ACP_HOOK_RUNTIME: 'C:\\Users\\测试\\node.exe',
    FATIAO_ACP_HOOK_GATE: 'C:\\Users\\测试\\.agents\\tool-gate.cjs'
  });
  check(
    winCommand.wrapperContent.includes('@echo off\r\nsetlocal DisableDelayedExpansion\r\n'),
    'Windows wrapper header'
  );
  check(
    winCommand.wrapperContent.includes('set "ELECTRON_RUN_AS_NODE=1"'),
    'Windows wrapper sets ELECTRON_RUN_AS_NODE'
  );
  check(
    winCommand.wrapperContent.includes('"%FATIAO_ACP_HOOK_RUNTIME%"') &&
      winCommand.wrapperContent.includes('"%FATIAO_ACP_HOOK_GATE%"'),
    'Windows wrapper references env tokens for non-ASCII paths'
  );
  check(
    [...winCommand.wrapperContent].every((ch) => ch.charCodeAt(0) <= 0x7e),
    'Windows wrapper content stays ASCII'
  );

  const winAsciiCommand = buildAcpToolGateCommand({
    gatePath: 'C:\\work\\.agents\\tool-gate.cjs',
    serverName: 'fatiao_client_tools',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    wrapperPath: winWrapperPath
  });
  eq(winAsciiCommand.env, undefined);
  check(
    winAsciiCommand.wrapperContent.includes('"C:\\Program Files\\nodejs\\node.exe"'),
    'Windows literal runtime path is quoted'
  );
  check(
    winAsciiCommand.wrapperContent.includes('"mcp_fatiao_client_tools_*"'),
    'Windows default allowed pattern passed'
  );

  throws(
    () =>
      buildAcpToolGateCommand({
        gatePath: 'C:\\work\\.agents\\tool-gate.cjs',
        serverName: 'fatiao_client_tools',
        platform: 'win32',
        wrapperPath: 'C:\\work\\bad&path\\tool-gate.cmd'
      }),
    'unsafe Windows wrapper path rejected'
  );
  throws(
    () =>
      buildAcpToolGateCommand({
        gatePath: '/tmp/gate\n.cjs',
        serverName: 'fatiao_client_tools',
        execPath: '/usr/bin/node',
        platform: 'linux'
      }),
    'POSIX control character in gate path rejected'
  );

  const posixQuote = buildAcpToolGateCommand({
    gatePath: "/tmp/a'b/gate.cjs",
    serverName: 'fatiao_client_tools',
    execPath: '/usr/bin/node',
    platform: 'linux'
  });
  check(
    posixQuote.command.includes("'/tmp/a'\\''b/gate.cjs'"),
    'POSIX single quotes shell-escaped'
  );

  const winWs = join(root, 'win-workspace');
  await mkdir(winWs, { recursive: true });
  const windowsExecPath = 'C:\\Users\\测试\\node.exe';
  const winResult = await writeAcpWorkspaceFiles(winWs, {
    serverName: 'fatiao_client_tools',
    platform: 'win32',
    execPath: windowsExecPath
  });
  eq(winResult, { hooksEnv: { FATIAO_ACP_HOOK_RUNTIME: windowsExecPath } });
  const winWsWrapper = join(winWs, '.agents', ACP_TOOL_GATE_WRAPPER_FILENAME);
  const winWsHooks = JSON.parse(
    await readFile(join(winWs, '.agents', ACP_HOOKS_FILENAME), 'utf8')
  );
  eq(
    winWsHooks['tool-gate'].PreToolUse[0].hooks[0].command,
    `"${winWsWrapper}"`
  );
  const winWrapperContent = await readFile(winWsWrapper, 'utf8');
  check(
    winWrapperContent.includes('ELECTRON_RUN_AS_NODE=1'),
    'written Windows wrapper sets ELECTRON_RUN_AS_NODE'
  );
  check(
    winWrapperContent.includes('"%FATIAO_ACP_HOOK_RUNTIME%"'),
    'written Windows wrapper uses runtime env token'
  );
  // -------------------------------------------------------------------------
  // Orchestrator model and plan-mode tool helpers
  // -------------------------------------------------------------------------
  for (const model of [
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'google-antigravity-acp/gemini-pro-orchestrator-neon',
    'Orchestrator (Neon)',
    'orchestrator-carbon'
  ]) {
    check(isAcpOrchestratorModel(model), `orchestrator model: ${model}`);
  }
  for (const model of ['gemini-4-neon-high', 'claude-opus-5-5-high', '']) {
    check(!isAcpOrchestratorModel(model), `non-orchestrator model: ${model}`);
  }
  eq([...ACP_PLAN_MODE_TOOLS], ['enter_plan_mode', 'exit_plan_mode']);

  for (const toolCall of [
    { name: 'enter_plan_mode' },
    { toolName: 'exit_plan_mode' },
    { title: 'Run enter_plan_mode' },
    { title: 'enter_plan_mode?' },
    { rawInput: { name: 'Run exit_plan_mode?' } },
    { name: '  exit_plan_mode  ' }
  ]) {
    check(isAcpPlanModeToolCall(toolCall), `plan mode call: ${JSON.stringify(toolCall)}`);
  }
  for (const toolCall of [
    null,
    'enter_plan_mode',
    { name: 'run_command' },
    { name: 'enter_plan_mode_extra' },
    { title: 'my enter_plan_mode' },
    { rawInput: { name: 'view_file' } },
    {}
  ]) {
    check(!isAcpPlanModeToolCall(toolCall), `non-plan call: ${JSON.stringify(toolCall)}`);
  }

  // -------------------------------------------------------------------------
  // Orchestrator workspace gating
  // -------------------------------------------------------------------------
  const orchWs = join(root, 'orchestrator-workspace');
  await mkdir(orchWs, { recursive: true });
  await writeAcpWorkspaceFiles(orchWs, {
    serverName: 'fatiao_client_tools',
    orchestrator: true
  });
  const orchAgents = await readFile(join(orchWs, 'AGENTS.md'), 'utf8');
  check(orchAgents.includes('enter_plan_mode'), 'orchestrator AGENTS mentions enter_plan_mode');
  check(orchAgents.includes('exit_plan_mode'), 'orchestrator AGENTS mentions exit_plan_mode');
  check(orchAgents.includes('run_command'), 'orchestrator AGENTS lists disabled builtins');
  check(
    orchAgents.includes('mcp_fatiao_client_tools_*'),
    'orchestrator AGENTS keeps MCP tools'
  );
  const orchHooks = JSON.parse(
    await readFile(join(orchWs, '.agents', ACP_HOOKS_FILENAME), 'utf8')
  );
  const orchCommand = orchHooks['tool-gate'].PreToolUse[0].hooks[0].command;
  check(
    orchCommand.includes('enter_plan_mode') && orchCommand.includes('exit_plan_mode'),
    'orchestrator hook passes plan-mode tool patterns'
  );
  if (process.platform !== 'win32') {
    const runOrchGate = async (payload) => {
      const result = await runShell(orchCommand, payload);
      eq(result.code, 0, `orchestrator hook exit code (${result.stderr})`);
      return JSON.parse(result.stdout.trim());
    };
    for (const toolName of ['enter_plan_mode', 'exit_plan_mode']) {
      eq(await runOrchGate({ toolCall: { name: toolName, arguments: {} } }), {
        decision: 'allow'
      });
      eq(
        await runOrchGate({
          toolCall: { name: `mcp_fatiao_client_tools_${toolName}`, arguments: {} }
        }),
        { decision: 'allow' }
      );
    }
    for (const toolName of ['run_command', 'read_file', 'write_file']) {
      eq(await runOrchGate({ toolCall: { name: toolName, arguments: {} } }), {
        decision: 'deny',
        reason: `${toolName} is turned off in this session. Use only the provided MCP tools.`
      });
    }
  }
  // Default workspace still denies plan-mode tools.
  const defaultWs = join(root, 'default-workspace');
  await mkdir(defaultWs, { recursive: true });
  await writeAcpWorkspaceFiles(defaultWs, { serverName: 'fatiao_client_tools' });
  const defaultHooks = JSON.parse(
    await readFile(join(defaultWs, '.agents', ACP_HOOKS_FILENAME), 'utf8')
  );
  if (process.platform !== 'win32') {
    const defaultCommand = defaultHooks['tool-gate'].PreToolUse[0].hooks[0].command;
    for (const toolName of ['enter_plan_mode', 'exit_plan_mode']) {
      const result = await runShell(defaultCommand, {
        toolCall: { name: toolName, arguments: {} }
      });
      eq(result.code, 0);
      eq(JSON.parse(result.stdout.trim()), {
        decision: 'deny',
        reason: `${toolName} is turned off in this session. Use only the provided MCP tools.`
      });
    }
  }

  // mediaAttachments mode documents scoped read tools without allowing bare names.
  const mediaWs = join(root, 'media-workspace');
  await mkdir(mediaWs, { recursive: true });
  await writeAcpWorkspaceFiles(mediaWs, {
    serverName: 'fatiao_client_tools',
    mediaAttachments: true
  });
  const mediaAgents = await readFile(join(mediaWs, 'AGENTS.md'), 'utf8');
  check(
    mediaAgents.includes('read_file') &&
      mediaAgents.includes('view_file') &&
      mediaAgents.includes(`${ACP_ATTACHMENTS_SUBDIR}/`),
    'mediaAttachments AGENTS scopes read_file/view_file to attachments/'
  );
  const mediaHooks = JSON.parse(
    await readFile(join(mediaWs, '.agents', ACP_HOOKS_FILENAME), 'utf8')
  );
  const mediaCommand = mediaHooks['tool-gate'].PreToolUse[0].hooks[0].command;
  check(
    !mediaCommand.includes("'read_file'") && !mediaCommand.includes("'view_file'"),
    'mediaAttachments does not add bare read_file/view_file patterns'
  );

  // -------------------------------------------------------------------------
  // Scoped attachment read guard (direct + generated tool gate)
  // -------------------------------------------------------------------------
  const attachmentsDir = join(root, ACP_ATTACHMENTS_SUBDIR);
  await mkdir(attachmentsDir, { recursive: true });
  const attachmentBytes = Buffer.from('%PDF-1.7 staged');
  const attachmentSha = createHash('sha256').update(attachmentBytes).digest('hex');
  const attachmentName = `${attachmentSha}.pdf`;
  const attachmentPath = join(attachmentsDir, attachmentName);
  await writeFile(attachmentPath, attachmentBytes);

  const siblingOutside = join(root, 'outside.pdf');
  await writeFile(siblingOutside, attachmentBytes);
  const symlinkPath = join(
    attachmentsDir,
    `${createHash('sha256').update('symlink-target').digest('hex')}.pdf`
  );
  await symlink(siblingOutside, symlinkPath);
  const nonShaPath = join(attachmentsDir, 'notes.txt');
  await writeFile(nonShaPath, 'notes');

  check(
    isSessionAttachmentReadAllowed('read_file', { Path: attachmentPath }, attachmentsDir),
    'attachment read_file allowed'
  );
  check(
    isSessionAttachmentReadAllowed(
      'view_file',
      {
        AbsolutePath: attachmentPath,
        StartLine: 1,
        EndLine: 10,
        ByteOffset: 0,
        toolSummary: 'inspect',
        DocumentOptions: { page: 1 },
        AudioOptions: {},
        VideoOptions: {},
        ImageOptions: {}
      },
      attachmentsDir
    ),
    'attachment view_file with metadata allowed'
  );
  check(
    isSessionAttachmentReadAllowed(
      'read_file',
      { Path: `file://${attachmentPath}` },
      attachmentsDir
    ),
    'attachment file:// URL allowed'
  );
  check(
    !isSessionAttachmentReadAllowed('read_file', { Path: '/etc/hosts' }, attachmentsDir),
    'arbitrary host file denied'
  );
  check(
    !isSessionAttachmentReadAllowed('read_file', { Path: siblingOutside }, attachmentsDir),
    'sibling outside file denied'
  );
  check(
    !isSessionAttachmentReadAllowed('read_file', { Path: symlinkPath }, attachmentsDir),
    'symlink inside attachments directory denied'
  );
  check(
    !isSessionAttachmentReadAllowed('read_file', { Path: nonShaPath }, attachmentsDir),
    'non-sha256 filename denied'
  );
  check(
    !isSessionAttachmentReadAllowed(
      'read_file',
      { Path: `${attachmentsDir}/../${ACP_ATTACHMENTS_SUBDIR}/${attachmentName}` },
      attachmentsDir
    ),
    'dot-dot traversal denied'
  );
  check(
    !isSessionAttachmentReadAllowed(
      'read_file',
      { Path: `file://${attachmentsDir}/%2e%2e/${ACP_ATTACHMENTS_SUBDIR}/${attachmentName}` },
      attachmentsDir
    ),
    'percent-encoded traversal denied'
  );
  check(
    !isSessionAttachmentReadAllowed(
      'read_file',
      { Path: attachmentPath, extra: true },
      attachmentsDir
    ),
    'unknown argument key denied'
  );
  check(
    !isSessionAttachmentReadAllowed(
      'read_file',
      { Path: attachmentPath, path: attachmentPath },
      attachmentsDir
    ),
    'case-insensitive duplicate path keys denied'
  );
  check(
    !isSessionAttachmentReadAllowed('run_command', { Path: attachmentPath }, attachmentsDir),
    'non-read tool denied'
  );
  check(
    !isSessionAttachmentReadAllowed('read_file', { Path: attachmentPath }, 'relative/dir'),
    'relative attachments directory denied'
  );

  if (process.platform !== 'win32') {
    const attachmentGatePath = join(defaultWs, '.agents', ACP_TOOL_GATE_FILENAME);
    const runAttachmentGate = async (payload, env) => {
      const result = await runNodeGate(
        attachmentGatePath,
        payload,
        { [ACP_ATTACHMENTS_DIR_ENV]: attachmentsDir, ...(env || {}) },
        ['mcp_fatiao_client_tools_*']
      );
      eq(result.code, 0, `attachment gate exit code (${result.stderr})`);
      return JSON.parse(result.stdout.trim());
    };
    eq(
      await runAttachmentGate({
        toolCall: {
          name: 'read_file',
          arguments: {
            Path: attachmentPath,
            StartLine: 1,
            toolSummary: 'pdf',
            DocumentOptions: { page: 1 },
            AudioOptions: {},
            VideoOptions: {}
          }
        }
      }),
      { decision: 'allow' }
    );
    eq(
      await runAttachmentGate({
        toolCall: { name: 'view_file', arguments: { file_path: attachmentPath } }
      }),
      { decision: 'allow' }
    );
    for (const args of [
      { Path: '/etc/hosts' },
      { Path: siblingOutside },
      { Path: symlinkPath },
      { Path: nonShaPath },
      { Path: `${attachmentsDir}/../${ACP_ATTACHMENTS_SUBDIR}/${attachmentName}` },
      { Path: `file://${attachmentsDir}/%2e%2e/${ACP_ATTACHMENTS_SUBDIR}/${attachmentName}` },
      { Path: attachmentPath, extra: true },
      { Path: attachmentPath, path: attachmentPath }
    ]) {
      const decision = await runAttachmentGate({
        toolCall: { name: 'read_file', arguments: args }
      });
      eq(decision.decision, 'deny', `attachment gate denies ${JSON.stringify(args)}`);
    }
    const noEnvResult = await runNodeGate(
      attachmentGatePath,
      { toolCall: { name: 'read_file', arguments: { Path: attachmentPath } } },
      { [ACP_ATTACHMENTS_DIR_ENV]: '' },
      ['mcp_fatiao_client_tools_*']
    );
    eq(JSON.parse(noEnvResult.stdout.trim()).decision, 'deny');
  }

  // -------------------------------------------------------------------------
  // Gemini media model + multimodal extraction and staging
  // -------------------------------------------------------------------------
  for (const model of ['gemini-2.5-pro', 'google/gemini-2.5-flash', 'GEMINI-3']) {
    check(isGeminiMediaModel(model), `gemini media model: ${model}`);
  }
  for (const model of ['claude-sonnet-4', 'gpt-5', '']) {
    check(!isGeminiMediaModel(model), `non-gemini media model: ${model}`);
  }
  eq(MAX_ACP_STAGED_MEDIA_BYTES, 25 * 1024 * 1024);
  eq(MAX_ACP_TURN_STAGED_MEDIA_BYTES, 30 * 1024 * 1024);

  const pdfBytes = Buffer.from('%PDF-1.7 media bytes');
  const audioBytes = Buffer.from('RIFF....WAVEfmt ');
  const inputAudioBytes = Buffer.from('OggS input audio');
  const videoBytes = Buffer.from('....ftypqt  ');
  const filePdfBytes = Buffer.from('%PDF-1.4 file part');
  const toBase64 = (value) => value.toString('base64');
  const shaOf = (value) => createHash('sha256').update(value).digest('hex');

  const mediaMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'review these' },
      {
        type: 'document',
        title: 'report.pdf',
        source: { type: 'base64', media_type: 'application/pdf', data: toBase64(pdfBytes) }
      },
      {
        type: 'audio',
        title: 'clip.wav',
        source: { type: 'base64', media_type: 'audio/wav', data: toBase64(audioBytes) }
      },
      {
        type: 'input_audio',
        input_audio: { data: toBase64(inputAudioBytes), format: 'ogg' }
      },
      {
        type: 'video',
        title: 'demo.mov',
        source: { type: 'base64', media_type: 'video/quicktime', data: toBase64(videoBytes) }
      },
      {
        type: 'file',
        file: {
          filename: 'spec.pdf',
          file_data: `data:application/pdf;base64,${toBase64(filePdfBytes)}`
        }
      }
    ]
  };
  const extractedMedia = extractMessageStagedMedia(mediaMessage);
  eq(
    extractedMedia.map((item) => [item.kind, item.mediaType, item.ext, item.title]),
    [
      ['pdf', 'application/pdf', 'pdf', 'report.pdf'],
      ['audio', 'audio/wav', 'wav', 'clip.wav'],
      ['audio', 'audio/ogg', 'ogg', ''],
      ['video', 'video/quicktime', 'mov', 'demo.mov'],
      ['pdf', 'application/pdf', 'pdf', 'spec.pdf']
    ]
  );
  eq(
    extractedMedia.map((item) => item.sha256),
    [pdfBytes, audioBytes, inputAudioBytes, videoBytes, filePdfBytes].map(shaOf)
  );
  eq(
    extractedMedia.map((item) => item.byteLength),
    [pdfBytes, audioBytes, inputAudioBytes, videoBytes, filePdfBytes].map((b) => b.length)
  );
  check(messageHasStageableMedia(mediaMessage), 'messageHasStageableMedia true');
  check(messagesHaveStageableMedia([{ role: 'user', content: 'plain' }, mediaMessage]), 'messagesHaveStageableMedia true');
  check(
    !messageHasStageableMedia({ role: 'user', content: [{ type: 'text', text: 'nothing' }] }),
    'messageHasStageableMedia false'
  );
  check(!messagesHaveStageableMedia([{ role: 'user', content: 'nothing' }]), 'messagesHaveStageableMedia false');
  eq(
    extractMessageStagedMedia({
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: '!!!!' } },
        { type: 'input_audio', input_audio: { data: 'not-base64', format: 'wav' } }
      ]
    }),
    []
  );

  const stagedDir = join(root, 'staged-attachments');
  const mediaSnapshot = JSON.stringify(mediaMessage);
  const staged = stageAcpMessageMedia(mediaMessage, { attachmentsDir: stagedDir });
  eq(JSON.stringify(mediaMessage), mediaSnapshot, 'stageAcpMessageMedia does not mutate input');
  check(staged.message !== mediaMessage, 'staged message is a copy');
  eq(staged.stagedFiles.length, 5);
  eq(staged.bytesStaged, pdfBytes.length + audioBytes.length + inputAudioBytes.length + videoBytes.length + filePdfBytes.length);
  eq(staged.omittedCount, 0);
  const stagedExpectations = [
    { bytes: pdfBytes, ext: 'pdf', what: 'a PDF', title: 'report.pdf' },
    { bytes: audioBytes, ext: 'wav', what: 'an audio file', title: 'clip.wav' },
    { bytes: inputAudioBytes, ext: 'ogg', what: 'an audio file', title: '' },
    { bytes: videoBytes, ext: 'mov', what: 'a video', title: 'demo.mov' },
    { bytes: filePdfBytes, ext: 'pdf', what: 'a PDF', title: 'spec.pdf' }
  ];
  const expectedStagedFiles = stagedExpectations.map(({ bytes, ext }) =>
    join(stagedDir, `${shaOf(bytes)}.${ext}`)
  );
  eq(staged.stagedFiles, expectedStagedFiles);
  for (let i = 0; i < expectedStagedFiles.length; i++) {
    const { bytes, what, title } = stagedExpectations[i];
    const path = expectedStagedFiles[i];
    const disk = await readFile(path);
    check(disk.equals(bytes), `staged file bytes match for ${path}`);
    const textPart = staged.message.content[i + 1];
    eq(textPart.type, 'text');
    const titleSuffix = title ? ` (${title})` : '';
    eq(
      textPart.text,
      `[The user attached ${what}${titleSuffix}: ${path}. Read it with your file reading tool before answering.]`
    );
  }
  const stagedDirEntries = await readdir(stagedDir);
  check(
    stagedDirEntries.every((name) => !name.endsWith('.part')),
    'no leftover .part staging files'
  );

  // Repeated staging deduplicates and does not rewrite existing files.
  const oldStagedDate = new Date(1_000_000_000_000);
  await utimes(expectedStagedFiles[0], oldStagedDate, oldStagedDate);
  const beforeRepeatStat = await stat(expectedStagedFiles[0]);
  const stagedAgain = stageAcpMessageMedia(mediaMessage, { attachmentsDir: stagedDir });
  const afterRepeatStat = await stat(expectedStagedFiles[0]);
  eq(afterRepeatStat.mtimeMs, beforeRepeatStat.mtimeMs, 'existing staged file not rewritten');
  eq(stagedAgain.stagedFiles, expectedStagedFiles);
  check((await readFile(expectedStagedFiles[0])).equals(pdfBytes), 'existing staged file intact');

  // Size limits omit cleanly.
  const smallStage = stageAcpMessageMedia(mediaMessage, {
    attachmentsDir: join(root, 'limited-stage'),
    maxFileBytes: 8
  });
  eq(smallStage.stagedFiles, []);
  eq(smallStage.bytesStaged, 0);
  eq(smallStage.omittedCount, 5);
  check(
    smallStage.message.content.slice(1).every(
      (part) => part.type === 'text' && part.text.includes('exceeds media staging size limit')
    ),
    'maxFileBytes omission notes'
  );
  const turnLimited = stageAcpMessageMedia(
    {
      role: 'user',
      content: [
        {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: toBase64(pdfBytes) }
        },
        {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: toBase64(filePdfBytes) }
        }
      ]
    },
    {
      attachmentsDir: join(root, 'turn-limited-stage'),
      remainingTurnBytes: pdfBytes.length + 1
    }
  );
  eq(turnLimited.stagedFiles.length, 1);
  eq(turnLimited.bytesStaged, pdfBytes.length);
  eq(turnLimited.omittedCount, 1);
  check(
    turnLimited.message.content[1].text.includes(
      '[Attachment omitted: pdf exceeds media staging size limit]'
    ),
    'remainingTurnBytes omission note'
  );

  // -------------------------------------------------------------------------
  // URL documents and non-Gemini audio/video graceful fallback
  // -------------------------------------------------------------------------
  const urlDocBlocks = buildAcpPromptBlocks([
    {
      role: 'user',
      content: [
        {
          type: 'document',
          title: 'remote.pdf',
          source: { type: 'url', url: 'https://example.com/remote.pdf' }
        }
      ]
    }
  ]);
  const urlDocText = urlDocBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  check(
    urlDocText.includes(
      '[Document: remote.pdf at https://example.com/remote.pdf; its content is not attached here. Fetch the URL with a tool to read it.]'
    ),
    urlDocText
  );

  const unstagedMediaBlocks = buildAcpPromptBlocks([
    {
      role: 'user',
      content: [
        { type: 'input_audio', input_audio: { data: toBase64(audioBytes), format: 'wav' } },
        {
          type: 'audio',
          source: { type: 'base64', media_type: 'audio/wav', data: toBase64(audioBytes) }
        },
        {
          type: 'video',
          source: { type: 'base64', media_type: 'video/mp4', data: toBase64(videoBytes) }
        },
        {
          type: 'audio',
          source: { type: 'url', url: 'https://example.com/a.wav' }
        }
      ]
    }
  ]);
  const unstagedMediaText = unstagedMediaBlocks
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('\n');
  check(
    unstagedMediaText.includes(
      '[Audio omitted: inline audio attachments are only supported on Gemini models]'
    ),
    unstagedMediaText
  );
  check(
    unstagedMediaText.includes(
      '[Video omitted: inline video attachments are only supported on Gemini models]'
    ),
    unstagedMediaText
  );

} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`✅ acpWorkspaceAndMedia.selfcheck passed (${assertions} assertions)`);
