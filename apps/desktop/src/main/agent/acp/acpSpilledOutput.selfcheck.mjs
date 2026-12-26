#!/usr/bin/env node
/**
 * acpSpilledOutput.selfcheck — gate for intercepting remote/client read-only
 * tool calls that reference agy's spilled tool-output files while strictly
 * enforcing same-session containment and symlink/traversal rejection.
 *
 * Why: when the ACP client runs on another machine, the host path
 * `<agyDataDir>/brain/<session>/.system_generated/steps/<step>/output.txt`
 * does not exist client-side; serving the slice from the host must never read
 * another session, follow a symlink, or execute/mis-handle complex commands.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpSpilledOutput.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveSpilledOutputToolCall } from './acpSpilledOutput.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-spilled-output-'));
try {
  const agyDataDir = join(root, 'agy');
  const brain = join(agyDataDir, 'brain');

  function writeSpilled(sessionId, step, content) {
    const stepDir = join(brain, sessionId, '.system_generated', 'steps', step);
    mkdirSync(stepDir, { recursive: true });
    const file = join(stepDir, 'output.txt');
    writeFileSync(file, content, 'utf8');
    return file;
  }

  const contentA = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n') + '\n';
  const contentB = Array.from({ length: 4 }, (_, i) => `secretB${i + 1}`).join('\n') + '\n';
  const fileA = writeSpilled('sessA', 'step_1', contentA);
  const fileB = writeSpilled('sessB', 'step_1', contentB);

  const allowedA = new Set(['sessA']);
  function call(toolName, args, extra = {}) {
    return resolveSpilledOutputToolCall({
      agyDataDir,
      allowedSessionIds: allowedA,
      toolName,
      args,
      ...extra
    });
  }

  // -------------------------------------------------------------------------
  // 1. Read/view tool direct path and structured ranges
  // -------------------------------------------------------------------------
  const full = call('read_file', { path: fileA });
  check(full !== null, 'read_file on own spilled file is intercepted');
  eq(full.filePath, fileA, 'intercept reports resolved host filePath');
  eq(full.sessionId, 'sessA', 'intercept reports sessionId');
  check(full.isError === false, 'successful read is not an error');
  check(full.text.includes('1|line1'), 'full read formats LINE_NUM|CONTENT');
  check(full.text.includes('10|line10'), 'full read includes last line');
  check(!full.text.includes('secretB'), 'own read does not leak other session content');

  const offsetLimit = call('read_file', { path: fileA, offset: 3, limit: 2 });
  check(offsetLimit?.text.includes('3|line3') && offsetLimit.text.includes('4|line4'), 'offset+limit slice');
  check(!offsetLimit.text.includes('line5'), 'offset+limit stops at requested count');

  const startEnd = call('view_file', { path: fileA, StartLine: 2, EndLine: 3 });
  check(startEnd?.text.includes('2|line2') && startEnd.text.includes('3|line3'), 'StartLine/EndLine slice');
  check(!startEnd.text.includes('line4'), 'StartLine/EndLine stops at EndLine');

  const snakeStartEnd = call('read_file', { file_path: fileA, start_line: 4, end_line: 4 });
  check(snakeStartEnd?.text.includes('4|line4') && !snakeStartEnd.text.includes('line5'), 'start_line/end_line slice');

  const viewRange = call('read_file', { path: fileA, view_range: [5, -1] });
  check(viewRange?.text.includes('5|line5') && viewRange.text.includes('10|line10'), 'view_range [start, -1]');
  check(!viewRange.text.includes('line4'), 'view_range starts at requested line');

  // Path selectors
  const selRange = call('read_file', { path: `${fileA}:1-5` });
  check(selRange?.text.includes('1|line1') && selRange.text.includes('5|line5'), 'selector :1-5');
  check(!selRange.text.includes('line6'), 'selector :1-5 stops before line 6');

  const selRaw = call('read_file', { path: `${fileA}:raw:2-4` });
  eq(selRaw?.text, 'line2\nline3\nline4', 'selector :raw:2-4 returns raw lines without numbering');

  const selTail = call('read_file', { path: `${fileA}:-3` });
  check(selTail?.text.includes('8|line8') && selTail.text.includes('10|line10'), 'selector :-3 tail');
  check(!selTail.text.includes('line7'), 'selector :-3 excludes line 7');

  const selCount = call('read_file', { path: `${fileA}:5+10` });
  check(selCount?.text.includes('5|line5') && selCount.text.includes('10|line10'), 'selector :5+10 clamps to EOF');
  check(!selCount.text.includes('line4'), 'selector :5+10 starts at line 5');

  const selOpenEnd = call('read_file', { path: `${fileA}:8-` });
  check(selOpenEnd?.text.includes('8|line8') && selOpenEnd.text.includes('10|line10'), 'selector :8-');
  check(!selOpenEnd.text.includes('line7'), 'selector :8- excludes line 7');

  const selL = call('read_file', { path: `${fileA}:L2..L4` });
  check(selL?.text.includes('2|line2') && selL.text.includes('4|line4'), 'selector :L2..L4');
  check(!selL.text.includes('line5'), 'selector :L2..L4 excludes line 5');

  // file:// URI forms
  const fileUri = `file://${fileA}`;
  check(fileUri.startsWith('file:///'), 'file URI fixture is file:///...');
  const uriResult = call('read_file', { path: fileUri });
  check(uriResult?.text.includes('1|line1'), 'file:/// URI is accepted');
  const uriLocalhost = call('read_file', { path: `file://localhost${fileA}` });
  check(uriLocalhost?.text.includes('1|line1'), 'file://localhost/ URI is accepted');
  eq(call('read_file', { path: pathToFileURL(fileA).href })?.sessionId, 'sessA', 'URL pathToFileURL works');

  // Truncation footer and byte cap
  const limited = call('read_file', { path: fileA }, { maxOutputBytes: 70 });
  check(limited !== null, 'truncated read still intercepted');
  check(Buffer.byteLength(limited.text, 'utf8') <= 70, 'truncated output respects maxOutputBytes');
  check(
    /\[Showing lines 1-\d+ of 10; pass offset=\d+ to read more\]/.test(limited.text),
    'truncated output has continuation footer'
  );
  check(!limited.text.includes('line10'), 'truncated output omits later lines');

  // -------------------------------------------------------------------------
  // 2. Read-only shell commands
  // -------------------------------------------------------------------------
  const cat = call('run_command', { command: `cat ${fileA}` });
  check(cat?.text.includes('1|line1') && cat.text.includes('10|line10'), 'cat reads whole file');

  const head = call('run_command', { command: `head -n 3 ${fileA}` });
  check(head?.text.includes('3|line3') && !head.text.includes('line4'), 'head -n N');

  const tail = call('run_command', { command: `tail -n 3 ${fileA}` });
  check(tail?.text.includes('8|line8') && tail.text.includes('10|line10'), 'tail -n N');
  check(!tail.text.includes('line7'), 'tail -n N excludes line 7');

  const tailPlus = call('run_command', { command: `tail -n +8 ${fileA}` });
  check(tailPlus?.text.includes('8|line8') && tailPlus.text.includes('10|line10'), 'tail -n +N');
  check(!tailPlus.text.includes('line7'), 'tail -n +N excludes line 7');

  const pipedSed = call('run_command', { command: `cat ${fileA} | sed -n '2,4p'` });
  check(pipedSed?.text.includes('2|line2') && pipedSed.text.includes('4|line4'), 'cat | sed -n A,Bp');
  check(!pipedSed.text.includes('line5'), 'cat | sed stops after line 4');

  const wc = call('run_command', { command: `wc -l ${fileA}` });
  eq(wc?.text.trim(), '10', 'wc -l returns newline count');

  const getContent = call('run_command', { command: `Get-Content -TotalCount 2 ${fileA}` });
  check(getContent?.text.includes('2|line2') && !getContent.text.includes('line3'), 'Get-Content -TotalCount N');

  const getContentTail = call('run_command', { command: `Get-Content ${fileA} -Tail 2` });
  check(getContentTail?.text.includes('9|line9') && getContentTail.text.includes('10|line10'), 'Get-Content -Tail N');

  const winType = call('run_command', { command: `type ${fileA}` });
  check(winType?.text.includes('1|line1'), 'Windows type reads spilled file');

  const quotedCat = call('run_command', { command: `cat '${fileA}'` });
  check(quotedCat?.text.includes('1|line1'), 'quoted path in shell command');

  // -------------------------------------------------------------------------
  // 3. Read-only inline code snippets
  // -------------------------------------------------------------------------
  const pyOpen = call('run_code', { code: `open(${JSON.stringify(fileA)}).read()` });
  check(pyOpen?.text.includes('1|line1') && pyOpen.text.includes('10|line10'), 'Python open(...).read()');

  const pyPath = call('run_code', { code: `print(Path(${JSON.stringify(fileA)}).read_text())` });
  check(pyPath?.text.includes('1|line1'), 'Python Path(...).read_text() print wrapper');

  const jsRead = call('run_code', { code: `readFileSync(${JSON.stringify(fileA)}, 'utf8')` });
  check(jsRead?.text.includes('1|line1'), 'JS readFileSync(file, ...)');

  const jsConsole = call('run_code', {
    code: `console.log(require('fs').readFileSync(${JSON.stringify(fileA)}, 'utf8'))`
  });
  check(jsConsole?.text.includes('1|line1'), 'JS console.log(require(fs).readFileSync(...))');

  // -------------------------------------------------------------------------
  // 4. Security invariants
  // -------------------------------------------------------------------------
  // Cross-session reads always return null (even with remoteHint true).
  eq(call('read_file', { path: fileB }), null, 'cross-session direct read returns null');
  eq(call('read_file', { path: fileB }, { remoteHint: true }), null, 'cross-session read with remoteHint returns null');
  eq(call('run_command', { command: `cat ${fileB}` }), null, 'cross-session cat returns null');
  eq(
    call('run_command', { command: `grep secretB ${fileB}` }, { remoteHint: true }),
    null,
    'cross-session grep returns null'
  );
  eq(
    call('run_code', { code: `open(${JSON.stringify(fileB)}).read()` }),
    null,
    'cross-session code read returns null'
  );

  // Path traversal (..) and percent-encoded traversal in file URIs.
  const traversal = `${agyDataDir}/brain/sessA/../sessB/.system_generated/steps/step_1/output.txt`;
  eq(call('read_file', { path: traversal }), null, '../ traversal returns null');
  const traversalOwn = `${agyDataDir}/brain/sessA/.system_generated/steps/step_1/../step_1/output.txt`;
  eq(call('read_file', { path: traversalOwn }), null, 'any .. traversal returns null even if it resolves owned');
  eq(
    call('run_command', { command: `cat ${traversal}` }, { remoteHint: true }),
    null,
    'shell traversal returns null'
  );
  const encodedTraversal = `file://${agyDataDir}/brain/sessA/%2e%2e/sessB/.system_generated/steps/step_1/output.txt`;
  eq(call('read_file', { path: encodedTraversal }), null, 'percent-encoded %2e%2e URI returns null');
  check(
    call('read_file', { path: `file://${fileA}%2e%2e` }) === null,
    'percent-encoded dots in URI returns null'
  );
  eq(call('read_file', { path: `file://${fileA}?x=1` }), null, 'file URI query returns null');
  eq(call('read_file', { path: `file://${fileA}#frag` }), null, 'file URI fragment returns null');
  eq(call('read_file', { path: `file://example.com${fileA}` }), null, 'non-local file URI host returns null');

  // NUL / control characters rejected.
  eq(call('read_file', { path: `${fileA}\u0000` }), null, 'NUL byte path returns null');
  eq(call('read_file', { path: `${fileA}\u0007` }), null, 'control char path returns null');

  // Symlinked step dir / symlinked output.txt rejected.
  const allowedExtra = new Set(['sessA', 'sessC', 'sessD']);
  function callExtra(toolName, args, extra = {}) {
    return resolveSpilledOutputToolCall({
      agyDataDir,
      allowedSessionIds: allowedExtra,
      toolName,
      args,
      ...extra
    });
  }

  const realStepDir = join(brain, 'sessC', '.system_generated', 'steps', 'real_step');
  mkdirSync(realStepDir, { recursive: true });
  writeFileSync(join(realStepDir, 'output.txt'), 'symlinked-content\n', 'utf8');
  const linkStepDir = join(brain, 'sessC', '.system_generated', 'steps', 'step_link');
  symlinkSync(realStepDir, linkStepDir, 'dir');
  const linkedStepPath = join(linkStepDir, 'output.txt');
  eq(callExtra('read_file', { path: linkedStepPath }), null, 'symlinked step directory returns null');
  eq(
    callExtra('run_command', { command: `cat ${linkedStepPath}` }, { remoteHint: true }),
    null,
    'symlinked step directory shell read returns null'
  );

  const stepDirD = join(brain, 'sessD', '.system_generated', 'steps', 'step_1');
  mkdirSync(stepDirD, { recursive: true });
  symlinkSync(fileA, join(stepDirD, 'output.txt'));
  const linkedOutputPath = join(stepDirD, 'output.txt');
  eq(callExtra('read_file', { path: linkedOutputPath }), null, 'symlinked output.txt returns null');
  eq(
    callExtra('run_code', { code: `open(${JSON.stringify(linkedOutputPath)}).read()` }),
    null,
    'symlinked output.txt code read returns null'
  );

  // Command chaining / redirection / substitution never serves contents or executes.
  const chainCommands = [
    `cat ${fileA} && rm -rf /`,
    `cat ${fileA}; id`,
    `cat ${fileA} > /tmp/ft-spilled-output-should-not-exist`,
    `cat ${fileA} || true`,
    `cat ${fileA} | head -n 2 | tail -n 1`,
    `cat \`echo ${fileA}\``,
    `cat $(echo ${fileA})`
  ];
  for (const command of chainCommands) {
    const result = call('run_command', { command });
    check(
      result === null || (result.isError === true && result.text.includes('host runtime')),
      `complex command rejected safely: ${command}`
    );
    check(
      result === null || !result.text.includes('1|line1'),
      `complex command never serves spilled contents: ${command}`
    );
  }
  eq(
    call('run_command', { command: `cat ${fileA} && rm -rf /` }, { remoteHint: false }),
    null,
    'complex command with remoteHint:false returns null'
  );
  const extraFile = call('run_command', { command: `cat ${fileA} /etc/hosts` });
  check(
    extraFile === null || (extraFile.isError === true && extraFile.text.includes('host runtime')),
    'extra file read rejected safely'
  );
  check(
    extraFile === null || !extraFile.text.includes('1|line1'),
    'extra file command never serves spilled contents'
  );

  // Non-read operations referencing own spilled file: remoteHint guidance toggles.
  const grepHint = call('run_command', { command: `grep line ${fileA}` });
  check(grepHint !== null, 'grep on own spilled file returns guidance');
  eq(grepHint.isError, true, 'grep guidance is an error result');
  check(grepHint.text.includes('host runtime'), 'grep guidance explains host path');
  eq(grepHint.filePath, fileA, 'grep guidance carries filePath');
  eq(grepHint.sessionId, 'sessA', 'grep guidance carries sessionId');
  eq(
    call('run_command', { command: `grep line ${fileA}` }, { remoteHint: false }),
    null,
    'grep with remoteHint:false returns null'
  );
  const complexScript = call('run_code', { code: `import fs\nfs.writeFileSync(${JSON.stringify(fileA)}, 'x')` });
  check(
    complexScript === null || (complexScript.isError === true && complexScript.text.includes('host runtime')),
    'complex code referencing own spilled file returns guidance or null'
  );
  eq(
    call('run_code', { code: `fs.writeFileSync(${JSON.stringify(fileA)}, 'x')` }, { remoteHint: false }),
    null,
    'complex code with remoteHint:false returns null'
  );

  // Direct mutation tool must not intercept/serve spilled contents.
  eq(call('write_file', { path: fileA, content: 'mutated' }), null, 'write_file mutation returns null');
  eq(readFileSync(fileA, 'utf8'), contentA, 'spilled file content is unchanged after rejected mutation');

  // Non-spilled path / invalid args / missing data dir return null.
  eq(call('read_file', { path: '/etc/passwd' }), null, 'unrelated absolute path returns null');
  eq(call('read_file', {}), null, 'missing path returns null');
  eq(call('read_file', { path: 123 }), null, 'non-string path returns null');
  eq(
    resolveSpilledOutputToolCall({
      agyDataDir: join(root, 'missing-agy'),
      allowedSessionIds: allowedA,
      toolName: 'read_file',
      args: { path: fileA }
    }),
    null,
    'missing agyDataDir returns null'
  );
  eq(call('read_file', { path: `${fileA}:bogus` }), null, 'invalid path selector returns null');
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`acpSpilledOutput selfcheck passed (${assertions} assertions)`);
