// approvalCopy selfcheck — failed-row approval copy wiring (plain-node, file-text)
// plus the main-process approval sentence copy for `chat.react` (#8).
// Run from apps/desktop dir (tsx required for the .ts import):
//   node --import tsx src/renderer/src/chat/approvalCopy.selfcheck.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalCopy, prettyTool } from '../../../main/activity/approvalCopy.ts';

const dir = dirname(fileURLToPath(import.meta.url));
const streamRowsSrc = readFileSync(join(dir, 'StreamRows.tsx'), 'utf8');
const i18nSrc = readFileSync(join(dir, '../i18n/i18n.ts'), 'utf8');
const toolApprovalSrc = readFileSync(join(dir, '../../../main/agent/toolApproval.ts'), 'utf8');

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`);
  else { failed++; console.log(`FAIL  ${name}`); }
}

// ── i18n keys zh+en exact ──
check('i18n-zh-approvalNeeded', i18nSrc.includes(`'toolRow.approvalNeeded': '需要你的确认'`));
check('i18n-zh-approvalDenied', i18nSrc.includes(`'toolRow.approvalDenied': '自动审批已拒绝'`));
check('i18n-en-approvalNeeded', i18nSrc.includes(`'toolRow.approvalNeeded': 'Needs your confirmation'`));
check('i18n-en-approvalDenied', i18nSrc.includes(`'toolRow.approvalDenied': 'Auto-approval denied'`));

// ── StreamRows prefix literals ──
check('streamrows-needed-prefix-literal', streamRowsSrc.includes(`APPROVAL_NEEDED_PREFIX = 'auto-approval: user confirmation needed'`));
check('streamrows-denied-prefix-literal', streamRowsSrc.includes(`APPROVAL_DENIED_PREFIX = 'auto-approval denied'`));

// ── StreamRows mapping function + branches ──
check('streamrows-approvalSummaryOf-exported', /export function approvalSummaryOf\(/.test(streamRowsSrc));
check('streamrows-needed-branch-startsWith', streamRowsSrc.includes('startsWith(APPROVAL_NEEDED_PREFIX)'));
check('streamrows-denied-branch-startsWith', streamRowsSrc.includes('startsWith(APPROVAL_DENIED_PREFIX)'));
check('streamrows-needed-branch-live', streamRowsSrc.includes('if (content.startsWith(APPROVAL_NEEDED_PREFIX)) {'));
check('streamrows-denied-branch-live', streamRowsSrc.includes('if (content.startsWith(APPROVAL_DENIED_PREFIX)) {'));
check('streamrows-needed-branch-key', streamRowsSrc.includes('toolRow.approvalNeeded'));
check('streamrows-denied-branch-key', streamRowsSrc.includes('toolRow.approvalDenied'));

// ── Wired into failed-row summary ──
check('streamrows-wired-into-failed-row-summary', streamRowsSrc.includes('approvalSummaryOf(message.content'));

// ── Pure (no hooks inside mapping function) ──
{
  const m = streamRowsSrc.match(/export function approvalSummaryOf\([\s\S]*?\n\}/);
  const body = m ? m[0] : '';
  check('streamrows-mapping-pure-no-hooks', body.length > 0 && !/useState|useEffect|useRef|useSettings|useContext/.test(body));
}

// ── toolApproval prefixes byte-identical ──
check('toolapproval-needed-prefix-intact', toolApprovalSrc.includes(`'auto-approval: user confirmation needed'`));
check('toolapproval-denied-prefix-intact', toolApprovalSrc.includes(`'auto-approval denied'`));

// ── Main-process approval copy: chat.react must read as a sentence, not a tool id ──
check(
  'approvalcopy-chat-react-label-zh',
  prettyTool('chat.react', 'zh') === '消息表情回应',
  prettyTool('chat.react', 'zh'),
);
check(
  'approvalcopy-chat-react-label-en',
  prettyTool('chat.react', 'en') === 'Emoji reaction',
  prettyTool('chat.react', 'en'),
);
{
  const allowedZh = approvalCopy(
    { toolName: 'chat.react', allow: true, source: 'auto', reason: 'run permission 允许 (allow)' },
    'zh',
  );
  check('approvalcopy-chat-react-allowed-zh', allowedZh.title === '允许了 消息表情回应', allowedZh.title);
  check('approvalcopy-chat-react-allowed-zh-detail', allowedZh.detail === '自动模式 · 允许', allowedZh.detail);
  check('approvalcopy-chat-react-no-raw-id-zh', !allowedZh.title.includes('chat'), allowedZh.title);

  const deniedZh = approvalCopy({ toolName: 'chat.react', allow: false, source: 'ask', reason: 'user denied' }, 'zh');
  check('approvalcopy-chat-react-denied-zh', deniedZh.title === '拒绝了 消息表情回应', deniedZh.title);
  check('approvalcopy-chat-react-denied-zh-detail', deniedZh.detail === '需要你确认 · 你拒绝了', deniedZh.detail);

  const allowedEn = approvalCopy({ toolName: 'chat.react', allow: true, source: 'auto', reason: '' }, 'en');
  check('approvalcopy-chat-react-allowed-en', allowedEn.title === 'Allowed Emoji reaction', allowedEn.title);
  check('approvalcopy-chat-react-no-raw-id-en', !allowedEn.title.includes('chat.react'), allowedEn.title);

  const deniedEn = approvalCopy({ toolName: 'chat.react', allow: false, source: 'ask', reason: 'user denied' }, 'en');
  check('approvalcopy-chat-react-denied-en', deniedEn.title === 'Denied Emoji reaction', deniedEn.title);
  check('approvalcopy-chat-react-denied-en-detail', deniedEn.detail === 'Needs your OK · you denied it', deniedEn.detail);
}

if (failed > 0) { console.log(`\n${failed} FAIL(s)`); process.exit(1); }
console.log('\napprovalCopy selfcheck: all green');
