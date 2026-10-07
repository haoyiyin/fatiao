// 交付（发卡）必须是「有宿主时的必需步」，且不限文件类型。
//
// 背景：技能曾把「产物导入卡」写成**可选宿主增强**，还硬性规定「宿主能力不得出现在必需步骤里」，
// 结果 agent 从不发卡 —— 用户拿不到可点的卡，也就无法打开编辑器预览/编辑/导出。
// 这个测试把口径钉死：交付步必须在、必须点名 artifact.import、必须是不限类型的口径，
// 并且用一次变异对照证明断言真的会红。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILL = readFileSync(join(HERE, '..', 'SKILL.md'), 'utf8')
const ADAPTERS = readFileSync(join(HERE, '..', 'references', 'host-adapters.md'), 'utf8')

let pass = 0
let fail = 0
const t = (name, fn) => {
  try {
    fn()
    console.log(`PASS ${name}`)
    pass++
  } catch (e) {
    console.error(`FAIL ${name}: ${e.message}`)
    fail++
  }
}

/** 断言：这份 SKILL.md 把「交付」写成了有宿主时的必需步，且不限文件类型。 */
function checkDelivery(skillMd) {
  const problems = []
  // 1) 必须存在交付步，且点名 artifact.import
  if (!/artifact\.import/.test(skillMd)) problems.push('SKILL.md 未出现 artifact.import')
  // 2) 交付步必须是必需口径（不能省 / 必需 / 必做）
  if (!/（这一步不能省）|（这一步不可省）|交付不是可选|有宿主时.{0,6}必需|必做/.test(skillMd)) {
    problems.push('SKILL.md 未把交付写成必需（缺少「不能省/必需/必做」口径）')
  }
  // 3) 旧的可选口径必须消失：不能再规定「产物导入卡不得出现在必需步骤里」
  if (/产物导入卡[^。\n]{0,40}不得/.test(skillMd)) {
    problems.push('SKILL.md 仍把产物导入卡列为不得进入必需步骤的（旧）可选增强')
  }
  if (/宿主能力（[^）]*产物导入卡[^）]*）\s*\*\*不得\*\*/.test(skillMd)) {
    problems.push('SKILL.md 仍声明宿主能力（含导入卡）不得出现在必需步骤里')
  }
  // 4) 类型不限的口径
  if (!/文件类型不限/.test(skillMd)) problems.push('SKILL.md 未声明发卡不限文件类型')
  // 5) 预览/打开由宿主决定，不是 agent 的职责
  if (!/由宿主.{0,8}决定/.test(skillMd)) problems.push('SKILL.md 未说明预览/打开由宿主决定')
  // 6) cwd 硬约束要写清
  if (!/cwd/.test(skillMd)) problems.push('SKILL.md 未写清路径必须在会话 cwd 内')
  return problems
}

t('SKILL.md: 交付是有宿主时的必需步 + 不限类型', () => {
  const problems = checkDelivery(SKILL)
  assert.deepEqual(problems, [], problems.join(' / '))
})

t('host-adapters.md: 交付被列为例外条款（增强可选、交付必需）', () => {
  assert.match(ADAPTERS, /交付[^\n]{0,30}必需/)
  assert.match(ADAPTERS, /artifact\.import/)
  assert.match(ADAPTERS, /文件类型不限/)
  assert.match(ADAPTERS, /由\*\*宿主\*\*决定|由宿主决定/)
  assert.match(ADAPTERS, /会话工作目录内|cwd/)
})

t('负向对照：删掉交付步 → 断言必须红', () => {
  const mutated = SKILL.replace(/# 5\) \*\*交付\*\*[\s\S]*?(?=\n```)/, '')
  assert.ok(mutated.length < SKILL.length, '变异没生效（正则没删到东西）')
  const problems = checkDelivery(mutated)
  assert.ok(problems.length > 0, '删掉交付步后断言仍然全绿 —— 这个测试没有牙齿')
})

t('负向对照：把「文件类型不限」改成类型白名单 → 断言必须红', () => {
  const mutated = SKILL.replace(/\*\*文件类型不限\*\*/g, '仅限 html 与 pdf')
  assert.notEqual(mutated, SKILL, '变异没生效')
  const problems = checkDelivery(mutated)
  assert.ok(problems.some((p) => p.includes('不限文件类型')), '类型白名单未被抓住')
})

console.log(`delivery.test: ${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
