#!/usr/bin/env node
/**
 * ideasEvidence.selfcheck — 灵感卡证据映射（#169，spec §4 Lane C）。
 *
 * run: node --import tsx apps/desktop/src/renderer/src/ideas/ideasEvidence.selfcheck.mjs
 *      （纯 node 也行：ideasEvidence.ts 不 import electron / 不碰 DOM）
 *
 * 打的是**真**实现（`./ideasEvidence.ts`）。
 *
 * 覆盖：
 *   ① session → 命中 onOpenSession，回调收到**正确 id**；artifact → onOpenArtifact。
 *   ② 未知 kind ⇒ **不抛**且**不可点**（clickable:false、onClick 不存在）。
 *   ③ run / kb / plugin ⇒ 已知但不可点（没有跳转目标）。
 *   ④ 有 kind 但回调没接线 ⇒ 不可点（不 phantom-click）。
 *   ⑤ 脏数据：null / 数字 / 字符串 / 数组 / 缺 id / 缺 kind / 空对象 ⇒ 不抛，跳过或不可点。
 *   ⑥ 回调自己抛异常 ⇒ 点下去也不炸（onClick 内部吞掉）。
 *   ⑦ 同 (kind,id) 只保留第一行（React key 不撞车）。
 *   ⑧ label 缺失 ⇒ 退到 id；id 也脏 ⇒ 整行跳过。
 *   ⑨ 非数组入参 ⇒ []。
 *   ⑩ 纯函数：同一入参跑两遍产出相同 key 序列（不依赖随机 / 时间）。
 *
 * 负向对照（§0 规则 3）：
 *   - 把 `if (kind === 'session')` 分支删掉（session 落到「未知 ⇒ 不可点」）
 *     → ① 的两条 session 断言变红。
 *   - 把未知 kind 的处理从「不可点」改成「有 id 就可点」
 *     → ② 变红（这就是「别猜证据」那条护栏）。
 *   - 把 `try/catch` 从 onClick 里删掉 → ⑥ 变红（错误冒到调用方）。
 */

import assert from 'node:assert/strict'

const { toEvidenceRow, mapIdeasEvidence, isKnownEvidenceKind } = await import('./ideasEvidence.ts')

let failures = 0
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failures++
    console.error(`FAIL ${name}: ${err.message}`)
  }
}

function spies() {
  const calls = { sessions: [], artifacts: [] }
  return {
    calls,
    handlers: {
      onOpenSession: (id) => calls.sessions.push(id),
      onOpenArtifact: (id) => calls.artifacts.push(id),
    },
  }
}

try {
  // ── ① session / artifact 映射到正确回调 ────────────────────────────────
  check('① session ⇒ 可点，点下去命中 onOpenSession 且 id 正确', () => {
    const s = spies()
    const row = toEvidenceRow({ kind: 'session', id: 'sess-42', label: '季度复盘' }, s.handlers)
    assert.ok(row, '没产出行')
    assert.equal(row.clickable, true)
    assert.equal(row.label, '季度复盘')
    assert.equal(typeof row.onClick, 'function')
    row.onClick()
    assert.deepEqual(s.calls.sessions, ['sess-42'], '回调没收到正确 id')
    assert.deepEqual(s.calls.artifacts, [], '不该碰 artifact 回调')
  })

  check('① artifact ⇒ 可点，点下去命中 onOpenArtifact 且 id 正确', () => {
    const s = spies()
    const row = toEvidenceRow({ kind: 'artifact', id: 'art-7', label: '差旅报告' }, s.handlers)
    assert.ok(row)
    assert.equal(row.clickable, true)
    row.onClick()
    assert.deepEqual(s.calls.artifacts, ['art-7'])
    assert.deepEqual(s.calls.sessions, [], '不该碰 session 回调')
  })

  check('① 两个回调接线时不会串台（点 session 不会开 artifact）', () => {
    const s = spies()
    const rows = mapIdeasEvidence(
      [
        { kind: 'session', id: 's1', label: 'A' },
        { kind: 'artifact', id: 'a1', label: 'B' },
      ],
      s.handlers,
    )
    assert.equal(rows.length, 2)
    rows[0].onClick()
    rows[1].onClick()
    assert.deepEqual(s.calls.sessions, ['s1'])
    assert.deepEqual(s.calls.artifacts, ['a1'])
  })

  // ── ② 未知 kind ⇒ 不抛 + 不可点 ────────────────────────────────────────
  // 'session ' 故意不在这个列表里：kind 会被 trim，' session ' 等价于 'session'
  // （宽容输入，不算未知 kind）。
  for (const kind of ['mystery', 'Session', 'SESSION', 'unknown', '']) {
    check(`② 未知 kind "${kind}" ⇒ 不抛且不可点`, () => {
      const s = spies()
      let row
      assert.doesNotThrow(() => {
        row = toEvidenceRow({ kind, id: 'x1', label: 'L' }, s.handlers)
      })
      if (row !== null) {
        assert.equal(row.clickable, false, `kind="${kind}" 竟然可点`)
        assert.equal(row.onClick, undefined, `kind="${kind}" 竟然有 onClick`)
        row.onClick?.()
      }
      assert.deepEqual(s.calls.sessions, [], '未知 kind 不许跳会话')
      assert.deepEqual(s.calls.artifacts, [], '未知 kind 不许开产物')
    })
  }

  check('② 未知 kind 在 mapIdeasEvidence 里也不抛（整批不炸）', () => {
    const s = spies()
    let rows
    assert.doesNotThrow(() => {
      rows = mapIdeasEvidence(
        [
          { kind: 'weird', id: 'w1', label: 'W' },
          { kind: 'session', id: 's1', label: 'S' },
        ],
        s.handlers,
      )
    })
    assert.equal(rows.length, 2, '合法的 session 行不该被未知 kind 拖下水')
    assert.equal(rows[0].clickable, false)
    assert.equal(rows[1].clickable, true)
  })

  // ── ③ run / kb / plugin 已知但不可点 ───────────────────────────────────
  for (const kind of ['run', 'kb', 'plugin']) {
    check(`③ ${kind} 行 ⇒ 非空、kind/label 正确、不可点`, () => {
      const s = spies()
      const row = toEvidenceRow({ kind, id: `${kind}-1`, label: `${kind} 标签` }, s.handlers)
      assert.ok(row)
      assert.equal(row.kind, kind)
      assert.equal(row.id, `${kind}-1`)
      assert.equal(row.label, `${kind} 标签`)
      assert.equal(row.clickable, false)
      assert.equal(row.onClick, undefined)
    })
  }

  // ── ④ 回调没接线 ⇒ 不可点 ──────────────────────────────────────────────
  check('④ session/artifact 但没接回调 ⇒ 不可点（不 phantom-click）', () => {
    for (const kind of ['session', 'artifact']) {
      const row = toEvidenceRow({ kind, id: 'x', label: 'L' })
      assert.ok(row, `${kind} 应仍然渲染成一行`)
      assert.equal(row.clickable, false, `${kind} 没有回调却可点`)
      assert.equal(row.onClick, undefined)
    }
    const rows = mapIdeasEvidence([{ kind: 'session', id: 'x', label: 'L' }])
    assert.equal(rows[0].clickable, false)
  })

  // ── ⑤ 脏数据 ───────────────────────────────────────────────────────────
  check('⑤ 脏 evidence ⇒ 不抛（null 行被跳过）', () => {
    for (const bad of [null, undefined, 42, 'str', true, [], [1, 2]]) {
      let row
      assert.doesNotThrow(() => {
        row = toEvidenceRow(bad, { onOpenSession: () => {} })
      }, `入参 ${JSON.stringify(bad)} 抛了`)
      assert.equal(row, null, `入参 ${JSON.stringify(bad)} 不该产出行`)
    }
  })

  check('⑤ 缺 kind / 缺 id / 空对象 ⇒ 跳过，不抛', () => {
    for (const bad of [{}, { id: 'x' }, { kind: 'session' }, { kind: '', id: 'x' }, { kind: 'session', id: '' }, { kind: 1, id: 'x' }, { kind: 'session', id: 42 }]) {
      let row
      assert.doesNotThrow(() => {
        row = toEvidenceRow(bad, { onOpenSession: () => {} })
      })
      assert.equal(row, null, `${JSON.stringify(bad)} 不该产出行`)
    }
  })

  check('⑤ evidence 不是数组 ⇒ []（不抛）', () => {
    for (const bad of [null, undefined, 42, 'str', {}, { length: 1 }]) {
      assert.doesNotThrow(() => {
        assert.deepEqual(mapIdeasEvidence(bad), [])
      })
    }
  })

  check('⑤ 数组里混脏元素 ⇒ 好行照出、坏行跳过', () => {
    const rows = mapIdeasEvidence([null, { kind: 'session', id: 's1', label: 'A' }, 42, { kind: 'session', id: '' }], {
      onOpenSession: () => {},
    })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, 's1')
  })

  // ── ⑥ 回调抛异常 ───────────────────────────────────────────────────────
  check('⑥ 回调自己抛 ⇒ onClick 不把异常抛给调用方', () => {
    const row = toEvidenceRow(
      { kind: 'session', id: 's1', label: 'A' },
      {
        onOpenSession: () => {
          throw new Error('dispatch 炸了')
        },
      },
    )
    assert.ok(row)
    assert.doesNotThrow(() => row.onClick(), '异常冒到了点击方')
  })

  // ── ⑦ 去重 ────────────────────────────────────────────────────────────
  check('⑦ 同 (kind,id) 只保留第一行（key 不撞车）', () => {
    const rows = mapIdeasEvidence(
      [
        { kind: 'session', id: 's1', label: '第一次' },
        { kind: 'session', id: 's1', label: '第二次' },
        { kind: 'artifact', id: 's1', label: '另一个 kind，同 id' },
      ],
      { onOpenSession: () => {}, onOpenArtifact: () => {} },
    )
    assert.equal(rows.length, 2, `去重后应为 2 行，实际 ${rows.length}`)
    assert.equal(rows[0].label, '第一次')
    assert.equal(rows[1].kind, 'artifact')
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, 'key 有重复')
  })

  // ── ⑧ label 回退 ──────────────────────────────────────────────────────
  check('⑧ label 缺失/空白 ⇒ 退到 id', () => {
    const row = toEvidenceRow({ kind: 'run', id: 'job-1', label: '   ' })
    assert.ok(row)
    assert.equal(row.label, 'job-1')
    const row2 = toEvidenceRow({ kind: 'run', id: 'job-2' })
    assert.equal(row2.label, 'job-2')
  })

  // ── ⑨ / ⑩ 确定性与 key 形状 ────────────────────────────────────────────
  check('⑨ 同一入参跑两遍 ⇒ key 序列完全一致', () => {
    const input = [
      { kind: 'session', id: 's1', label: 'A' },
      { kind: 'artifact', id: 'a1', label: 'B' },
      { kind: 'kb', id: 'kb-1', label: 'C' },
    ]
    const a = mapIdeasEvidence(input, { onOpenSession: () => {}, onOpenArtifact: () => {} }).map((r) => r.key)
    const b = mapIdeasEvidence(input, { onOpenSession: () => {}, onOpenArtifact: () => {} }).map((r) => r.key)
    assert.deepEqual(a, b)
    assert.deepEqual(a, ['session:s1', 'artifact:a1', 'kb:kb-1'])
  })

  check('⑩ isKnownEvidenceKind 只认五个 kind', () => {
    for (const k of ['session', 'artifact', 'run', 'kb', 'plugin']) assert.equal(isKnownEvidenceKind(k), true, k)
    for (const k of ['mystery', '', null, undefined, 1, {}]) assert.equal(isKnownEvidenceKind(k), false, String(k))
  })

  check('⑩ 行里没有意外字段（只 key/kind/id/label/clickable/onClick）', () => {
    const row = toEvidenceRow({ kind: 'plugin', id: 'plugin:models', label: '模型', evil: 'x' })
    assert.deepEqual(Object.keys(row).sort(), ['clickable', 'id', 'key', 'kind', 'label'])
  })
} finally {
  /* 纯内存夹具，无临时目录。 */
}

console.log(`\nideas/ideasEvidence.selfcheck: ${passed} ok, ${failures} failed`)
if (failures > 0) process.exit(1)
