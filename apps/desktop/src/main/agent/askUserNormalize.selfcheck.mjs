/**
 * Run: node --input-type=module apps/desktop/src/main/agent/askUserNormalize.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM)
 */
import { normalizeAskUserParams } from './askUserNormalize.ts'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const qwen = normalizeAskUserParams({
  questions: [
    {
      description: '你希望制作几页 PPT？',
      label: '页数选择',
      options: [
        { description: '精简版，3-4 页', label: '精简版 - 3-4 页' },
        { description: '标准版，5-8 页', label: '标准版 - 5-8 页' },
        { description: '详细版，10 页以上', label: '详细版 - 10 页+' },
      ],
    },
  ],
})
assert(qwen.ok, 'qwen alias ok')
if (qwen.ok) {
  assert(qwen.value.questions[0].question === '你希望制作几页 PPT？', 'question from description')
  assert(qwen.value.questions[0].header === '页数选择', 'header from label')
}

const miss = normalizeAskUserParams({
  questions: [{ options: [{ label: 'a', description: 'a' }, { label: 'b', description: 'b' }] }],
})
assert(!miss.ok && miss.error === 'missing_question', 'missing question')

const canon = normalizeAskUserParams({
  questions: [
    {
      question: '选页数？',
      header: '页数',
      options: [
        { label: '少', description: '3页' },
        { label: '多', description: '10页' },
      ],
    },
  ],
})
assert(canon.ok && canon.value.questions[0].question === '选页数？', 'canonical ok')

const twoSame = normalizeAskUserParams({
  questions: [
    { description: 'x', label: 'a', options: [{ label: '1', description: '1' }, { label: '2', description: '2' }] },
    { description: 'x', label: 'b', options: [{ label: '1', description: '1' }, { label: '2', description: '2' }] },
  ],
})
assert(!twoSame.ok && twoSame.error === 'duplicate_question', 'dup after coerce')

console.log('\naskUserNormalize.selfcheck: all passed')
