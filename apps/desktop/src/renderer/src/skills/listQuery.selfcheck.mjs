#!/usr/bin/env node
/**
 * listQuery selfcheck — run from worktree root:
 *   node --import tsx apps/desktop/src/renderer/src/skills/listQuery.selfcheck.mjs
 *
 * Pure logic check: imports the REAL listQuery.ts (no React, no electron) and
 * asserts the search/paging contract shared by all four list views.
 */
import {
  LIST_PAGE_SIZE,
  matchesQuery,
  filterByQuery,
  clampPage,
  pageSlice,
} from './listQuery.ts'

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failed++
    console.log(`FAIL  ${label}`)
  }
}

// ── matchesQuery ──
check(matchesQuery(['alpha'], '') === true, 'empty query matches anything')
check(matchesQuery(['alpha'], '   ') === true, 'whitespace-only query matches (trim)')
check(matchesQuery(['Alpha Beta'], 'alpha') === true, 'case-insensitive match')
check(matchesQuery(['alpha'], '  ALPHA ') === true, 'trims the needle before matching')
check(matchesQuery(['none', 'target'], 'target') === true, 'matches against a non-first haystack')
check(matchesQuery([undefined, 'ok'], 'ok') === true, 'undefined haystack entries are ignored')
check(matchesQuery([undefined, undefined], 'x') === false, 'all-undefined haystacks never match')
check(matchesQuery(['alpha', 'beta'], 'gamma') === false, 'no match when absent')

// ── filterByQuery ──
{
  const rows = [
    { name: 'Alpha', description: 'first' },
    { name: 'Beta', description: 'second' },
    { name: 'Gamma', description: undefined },
  ]
  const fields = (r) => [r.name, r.description]
  check(filterByQuery(rows, '', fields).length === 3, 'filter empty query keeps all rows')
  check(filterByQuery(rows, 'alph', fields).length === 1, 'filter matches name')
  check(filterByQuery(rows, 'second', fields).length === 1, 'filter matches description')
  check(filterByQuery(rows, 'gamma', fields).length === 1, 'filter ignores undefined field')
  check(filterByQuery(rows, 'zzz', fields).length === 0, 'filter no match -> empty')
}

// ── clampPage ──
check(clampPage(0, 100) === 1, 'clamp below 1 -> 1')
check(clampPage(-5, 100) === 1, 'clamp negative -> 1')
check(clampPage(99, 100) === LIST_PAGE_SIZE, 'clamp past last page')
check(clampPage(3, 0) === 1, 'clamp empty list -> 1')
check(clampPage(10, 100) === 10, 'clamp exact last page')

// ── pageSlice ──
{
  const items = Array.from({ length: 95 }, (_, i) => i)
  check(LIST_PAGE_SIZE === 10, 'default page size is 10')
  check(pageSlice(items, 1).join(',') === '0,1,2,3,4,5,6,7,8,9', 'pageSlice page 1 -> first 10')
  check(pageSlice(items, 2).join(',') === '10,11,12,13,14,15,16,17,18,19', 'pageSlice page 2 -> second 10')
  check(pageSlice(items, 10).join(',') === '90,91,92,93,94', 'pageSlice last partial page')
  check(pageSlice(items, 999).length === 5, 'pageSlice out-of-range clamps to last page')
  check(pageSlice(items, 1, 25).length === 25, 'pageSlice custom pageSize')
  check(pageSlice([], 5).length === 0, 'pageSlice empty list')
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
