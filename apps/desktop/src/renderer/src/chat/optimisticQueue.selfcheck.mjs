// WHY this selfcheck exists: pressing Enter during a run used to clear the
// composer and then show NOTHING for three to four seconds, because the queue
// strip was derived only from the authoritative `queue_update` mirror. The
// optimistic row module is what closes that gap, and every property below is a
// measured requirement of the fix, not a stylistic preference:
//   (a) a row must be visible while the mirror is still empty;
//   (b) the authoritative snapshot must leave exactly one row per text, never a
//       duplicate pair (mirror row plus its own optimistic twin);
//   (c) two sends of the same text must be counted, so one queued occurrence may
//       only retire one row (naive text matching would collapse both);
//   (d) a snapshot from ANOTHER session must never retire rows here;
//   (e) cancelling one row must remove exactly that client id;
//   (f) the list is capped and dead sessions are collectable, so a session whose
//       events never arrive cannot grow an unbounded renderer-side list.
//
// Run from the repo root:
//   node --import tsx apps/desktop/src/renderer/src/chat/optimisticQueue.selfcheck.mjs
//
// Pure Node: no electron import, no renderer import, temp dir cleaned in finally.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  OPTIMISTIC_QUEUE_MAX,
  addOptimistic,
  createOptimisticQueue,
  dropOptimistic,
  dropSessionOptimistic,
  gcOptimistic,
  isOptimisticId,
  mergeQueueView,
  reconcileOptimistic,
} from './optimisticQueue.ts'

const workDir = mkdtempSync(join(tmpdir(), 'fatiao-optimistic-queue-'))
let checks = 0
const ok = (label) => {
  checks += 1
  console.log(`  ok ${checks} - ${label}`)
}

const texts = (rows) => rows.map((row) => row.text)

try {
  // (a) A send taken while busy is visible with a completely empty mirror.
  {
    const queue = createOptimisticQueue()
    addOptimistic(queue, 's1', 'first while busy', 1000)
    const view = mergeQueueView([], queue, 's1')
    assert.equal(view.length, 1, '(a) empty mirror must still render the optimistic row')
    assert.equal(view[0].text, 'first while busy')
    assert.ok(isOptimisticId(view[0].id), '(a) the row id must be renderer-owned so cancel can target it')
    ok('(a) optimistic row is visible before any queue_update arrives')
  }

  // (b) The authoritative snapshot retires the optimistic twin: exactly one row
  // per text remains, and it is the mirror row rather than a leftover duplicate.
  {
    const queue = createOptimisticQueue()
    addOptimistic(queue, 's1', 'check the logs')
    const retired = reconcileOptimistic(queue, 's1', [], ['check the logs'])
    assert.equal(retired, 1, '(b) the snapshot must retire the optimistic row')
    const mirrorRows = [{ id: 'q1', text: 'check the logs', createdAt: 0 }]
    const view = mergeQueueView(mirrorRows, queue, 's1')
    assert.equal(view.length, 1, '(b) one queued text must render exactly one row')
    assert.equal(view[0].id, 'q1', '(b) the surviving row must be the authoritative one')
    ok('(b) snapshot arrival leaves exactly one row per text')
  }

  // (c) Count-aware reconciliation. One snapshot occurrence against two sends of
  // the same text retires exactly one row; the second snapshot retires the rest.
  {
    const queue = createOptimisticQueue()
    addOptimistic(queue, 's1', 'ok')
    addOptimistic(queue, 's1', 'ok')
    assert.equal(mergeQueueView([], queue, 's1').length, 2)
    assert.equal(reconcileOptimistic(queue, 's1', [], ['ok']), 1, '(c) one occurrence retires one row only')
    const afterFirst = mergeQueueView([{ id: 'q1', text: 'ok', createdAt: 0 }], queue, 's1')
    assert.equal(afterFirst.length, 2, '(c) the second send is still only optimistic and must stay visible')
    assert.equal(reconcileOptimistic(queue, 's1', [], ['ok', 'ok']), 1, '(c) the next snapshot retires the remainder')
    const afterSecond = mergeQueueView(
      [
        { id: 'q1', text: 'ok', createdAt: 0 },
        { id: 'q2', text: 'ok', createdAt: 0 },
      ],
      queue,
      's1',
    )
    assert.equal(afterSecond.length, 2, '(c) two queued texts must render exactly two rows, not four')
    ok('(c) two identical texts reconcile count-aware, one row retired per occurrence')
  }

  // (d) Session isolation: a snapshot for another session must not touch rows.
  {
    const queue = createOptimisticQueue()
    addOptimistic(queue, 's1', 'mine')
    assert.equal(reconcileOptimistic(queue, 's2', [], ['mine']), 0, '(d) another session must not reconcile')
    assert.equal(mergeQueueView([], queue, 's1').length, 1, '(d) the original row must survive')
    assert.equal(mergeQueueView([], queue, 's2').length, 0, '(d) the row must never leak into another session')
    ok('(d) a different-session snapshot does not reconcile')
  }

  // (e) Cancel targets exactly one client id and leaves a same-text sibling.
  {
    const queue = createOptimisticQueue()
    const first = addOptimistic(queue, 's1', 'same text')
    const second = addOptimistic(queue, 's1', 'same text')
    assert.ok(first && second)
    assert.equal(dropOptimistic(queue, 's1', first.id), true, '(e) the named row must be dropped')
    const left = mergeQueueView([], queue, 's1')
    assert.equal(left.length, 1, '(e) only one row may be removed')
    assert.equal(left[0].id, second.id, '(e) the wrong row was removed')
    assert.equal(dropOptimistic(queue, 's1', first.id), false, '(e) dropping an absent id must report no change')
    ok('(e) cancel removes only the matching client id')
  }

  // (f) Cap and garbage collection.
  {
    const queue = createOptimisticQueue()
    for (let i = 0; i < OPTIMISTIC_QUEUE_MAX + 5; i++) addOptimistic(queue, 's1', `send ${i}`)
    const view = mergeQueueView([], queue, 's1')
    assert.equal(view.length, OPTIMISTIC_QUEUE_MAX, '(f) the list must stay capped')
    assert.equal(view[view.length - 1].text, `send ${OPTIMISTIC_QUEUE_MAX + 4}`, '(f) the cap must evict oldest first')

    addOptimistic(queue, 'dead', 'orphan')
    assert.equal(gcOptimistic(queue, ['s1']), 1, '(f) a deleted session must be collected')
    assert.equal(mergeQueueView([], queue, 'dead').length, 0, '(f) the deleted session must keep no rows')
    assert.equal(mergeQueueView([], queue, 's1').length, OPTIMISTIC_QUEUE_MAX, '(f) a live session must keep its rows')

    assert.equal(dropSessionOptimistic(queue, 's1'), true, '(f) a terminal event must clear the session')
    assert.equal(mergeQueueView([], queue, 's1').length, 0)
    ok('(f) cap evicts oldest and deleted sessions are collected')
  }

  // A rejected send must be able to remove exactly the row it created, and an
  // empty text must never mint a row at all.
  {
    const queue = createOptimisticQueue()
    assert.equal(addOptimistic(queue, 's1', '   '), undefined, 'blank text must not create a row')
    const entry = addOptimistic(queue, 's1', 'will be rejected')
    assert.ok(entry && isOptimisticId(entry.id))
    assert.equal(dropOptimistic(queue, 's1', entry.id), true)
    assert.equal(mergeQueueView([], queue, 's1').length, 0, 'a rejected send must leave no ghost row')
    ok('rejected send drops exactly its own row and blank text creates none')
  }

  // Ids must be stable and unique across sessions and calls, because cancel and
  // rejection both address a row by id alone.
  {
    const queue = createOptimisticQueue()
    const a = addOptimistic(queue, 's1', 'x')
    const b = addOptimistic(queue, 's2', 'x')
    assert.ok(a && b)
    assert.notEqual(a.id, b.id, 'ids must differ even for identical text in two sessions')
    assert.equal(a.id, 'opt:1')
    assert.equal(b.id, 'opt:2')
    ok('ids are unique and prefixed so mirror and optimistic rows never collide')
  }

  console.log(`optimisticQueue.selfcheck: ${checks} assertions passed`)
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
