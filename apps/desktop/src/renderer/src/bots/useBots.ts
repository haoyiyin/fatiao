/**
 * #252 — the renderer's bot + group lists, loaded from the host registry.
 *
 * `refresh` is stable so `AppShell` can hand it to the `bots:changed` push
 * (#255) without re-subscribing on every render. Errors are swallowed into an
 * empty list plus a one-shot warn: the rail must never be the thing that breaks
 * boot because a pre-#248 data root has no `bots.json` yet (host seeds `default`
 * on first read anyway).
 */
import { useCallback, useEffect, useRef, useState } from 'react'

export interface BotsSnapshot {
  bots: BotRecord[]
  groups: GroupRecord[]
  loading: boolean
  refresh: () => void
}

function ok<T>(raw: unknown): T | null {
  if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true) {
    return ((raw as { value?: T }).value ?? null) as T | null
  }
  return null
}

export function useBots(): BotsSnapshot {
  const [bots, setBots] = useState<BotRecord[]>([])
  const [groups, setGroups] = useState<GroupRecord[]>([])
  const [loading, setLoading] = useState(true)
  // Late responses for a superseded refresh must not win.
  const seq = useRef(0)
  const alive = useRef(true)

  const refresh = useCallback(() => {
    const mine = ++seq.current
    void Promise.all([window.api.bots.list(), window.api.groups.list()])
      .then(([botsRaw, groupsRaw]) => {
        if (!alive.current || mine !== seq.current) return
        const nextBots = ok<BotRecord[]>(botsRaw)
        const nextGroups = ok<GroupRecord[]>(groupsRaw)
        if (nextBots) setBots(nextBots)
        if (nextGroups) setGroups(nextGroups)
      })
      .catch((err) => console.warn('[bots] list failed', err))
      .finally(() => {
        if (alive.current && mine === seq.current) setLoading(false)
      })
  }, [])

  useEffect(() => {
    alive.current = true
    refresh()
    return () => {
      alive.current = false
    }
  }, [refresh])

  return { bots, groups, loading, refresh }
}

export default useBots
