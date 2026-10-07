// 批注（评论）触发词：用户会照编辑器给的提示说「应用这些评论」，
// 技能必须认得这句话 —— 否则用户按提示说话，agent 却不知道要干嘛。
//
// 背景：编辑器批注区的斜杠命令提示已按用户要求改成自然语言
// （「在当前会话中发送“应用这些评论”让这些更改生效。」），
// 所以技能侧必须把这个短语列为触发词，且与文档说辞一致。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const skill = join(here, '..')
const read = (p) => readFileSync(join(skill, p), 'utf8')

let failed = 0
const check = (label, cond) => {
  if (cond) console.log('PASS', label)
  else {
    failed++
    console.error('FAIL', label)
  }
}

/** 纯函数：一份文档算不算「认得这句提示」。负向对照靠它证明有牙齿。 */
export function knowsCommentTrigger(doc) {
  return typeof doc === 'string' && doc.includes('应用这些评论')
}

const applyDoc = read('references/authoring/apply-comments.md')
const skillDoc = read('SKILL.md')

check('apply-comments.md 认「应用这些评论」', knowsCommentTrigger(applyDoc))
check('SKILL.md 触发段认「应用这些评论」', knowsCommentTrigger(skillDoc))
check(
  'apply-comments.md 与编辑器提示说辞一致（整句）',
  applyDoc.includes('在当前会话中发送“应用这些评论”让这些更改生效。'),
)
check('apply-comments.md 仍保留英文触发词', /apply (these )?comments/i.test(applyDoc))
check('apply-comments.md 仍指向 slide-authoring 改稿规范', applyDoc.includes('slide-authoring'))
check('SKILL.md 指路到 apply-comments.md', skillDoc.includes('apply-comments.md'))

// ── 负向对照：把触发词从文档里抽掉 → 上面的断言必须变红 ───────────────────────
{
  const stripped = applyDoc.replaceAll('应用这些评论', 'XXX')
  check('负向对照：抽掉触发词后，识别函数变红', knowsCommentTrigger(stripped) === false)
  check('负向对照：抽掉触发词后，整句断言也变红', !stripped.includes('在当前会话中发送“应用这些评论”让这些更改生效。'))
}

console.log(failed === 0 ? `comment-triggers.test: ALL PASSED` : `comment-triggers.test: ${failed} FAILED`)
if (failed) process.exit(1)
