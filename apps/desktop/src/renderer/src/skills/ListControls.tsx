import { useState } from 'react'
import { Input, Pagination } from 'antd'
import { SearchOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { LIST_PAGE_SIZE, clampPage, filterByQuery, pageSlice } from './listQuery'

/** Row keys searched by the default extractor: the per-view "name + description"
 * (plus En variants for plugins, title for workshop). Slug/id are NOT searched
 * per the confirmed product spec. */
const SEARCHABLE_KEYS = new Set(['name', 'nameen', 'title', 'description', 'descriptionen'])

/** Default haystack extractor over the view row keys above; callers may pass
 * their own `fields` fn for a different contract. */
function defaultFields<T>(item: T): Array<string | undefined> {
  if (item === null || typeof item !== 'object') return []
  const out: Array<string | undefined> = []
  for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
    if (typeof value === 'string' && SEARCHABLE_KEYS.has(key.toLowerCase())) out.push(value)
  }
  return out
}

/**
 * Search + paging state for a small in-memory list.
 *
 * `q` seeds the hook-owned query state; `setQuery` writes it and resets the
 * page to 1. Deliberately NOT memoized: these lists cap out around 250 rows and
 * the filter is a cheap substring scan, so recomputing per render keeps the
 * `page` clamp deterministic.
 */
export function useListQuery<T>(
  items: T[],
  q: string,
  fields: (item: T) => Array<string | undefined> = defaultFields,
): {
  query: string
  setQuery: (v: string) => void
  page: number
  setPage: (p: number) => void
  pageItems: T[]
  filtered: T[]
  total: number
} {
  const [query, setQueryState] = useState(q)
  const [page, setPageState] = useState(1)
  const [prevQ, setPrevQ] = useState(q)

  // Adopt a caller-supplied query change (React's "adjust state during render"
  // pattern) and bounce back to page 1 so a fresh search never lands on a
  // now-empty page.
  if (prevQ !== q) {
    setPrevQ(q)
    setQueryState(q)
    setPageState(1)
  }

  const setQuery = (v: string): void => {
    setQueryState(v)
    setPageState(1)
  }

  const filtered = filterByQuery(items, query, fields)
  const total = filtered.length
  const safePage = clampPage(page, total)
  const pageItems = pageSlice(filtered, safePage)

  return { query, setQuery, page: safePage, setPage: setPageState, pageItems, filtered, total }
}

/** Search box used by every list view toolbar. */
export function ListSearch({
  value,
  onChange,
  locale,
  ariaLabel,
}: {
  value: string
  onChange: (v: string) => void
  locale: string
  ariaLabel?: string
}): JSX.Element {
  const placeholder = t(locale, 'common.search')
  return (
    <Input
      className="ft-list-toolbar"
      allowClear
      size="small"
      prefix={<SearchOutlined />}
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label={ariaLabel ?? placeholder}
    />
  )
}

/** Pager for every list view; hidden while a single page fits. */
export function ListPager({
  total,
  page,
  onChange,
}: {
  total: number
  page: number
  onChange: (p: number) => void
}): JSX.Element | null {
  if (total <= LIST_PAGE_SIZE) return null
  return (
    <Pagination
      className="ft-list-pager"
      size="small"
      showSizeChanger={false}
      pageSize={LIST_PAGE_SIZE}
      current={page}
      total={total}
      onChange={onChange}
    />
  )
}
