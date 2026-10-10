// approvalCopy selfcheck — failed-row approval copy wiring (plain-node, file-text).
// Run from apps/desktop dir:
//   node src/renderer/src/chat/approvalCopy.selfcheck.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

if (failed > 0) { console.log(`\n${failed} FAIL(s)`); process.exit(1); }
console.log('\napprovalCopy selfcheck: all green');
