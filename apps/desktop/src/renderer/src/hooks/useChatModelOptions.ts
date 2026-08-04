import { useState, useEffect, useCallback } from 'react'
import type { ModelOverride } from '../types/session'

export interface ChatModelOption {
  label: string
  value: string // `${providerId}::${modelId}`
  providerId: string
  modelId: string
}

function asResult<T>(raw: unknown): { ok: true; value: T } | { ok: false; message: string } {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const r = raw as { ok: boolean; value?: T; message?: string }
    if (r.ok) return { ok: true, value: r.value as T }
    return { ok: false, message: r.message ?? 'unknown error' }
  }
  return { ok: false, message: 'invalid response' }
}

export function parseModelValue(v: string): ModelOverride | null {
  const idx = v.indexOf('::')
  if (idx === -1) return null
  return { providerId: v.slice(0, idx), modelId: v.slice(idx + 2) }
}

export function modelValueFromOverride(o: ModelOverride | null | undefined): string | undefined {
  if (!o) return undefined
  return `${o.providerId}::${o.modelId}`
}

export function useChatModelOptions() {
  const [options, setOptions] = useState<ChatModelOption[]>([])
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [listRes, customRes, statusRes] = await Promise.all([
        asResult<{ models: Array<{ providerId: string; id: string; name?: string }> }>(
          await window.api.modelAuthListModels()
        ),
        asResult<{
          models: Array<{ id: string; name: string; modelId: string; hasKey: boolean }>
        }>(await window.api.modelAuthListCustomModels()),
        asResult<{ credentials: Array<{ providerId: string; configured: boolean }> }>(
          await window.api.modelAuthStatus()
        ),
      ])

      // Build set of providers with configured auth.
      // If status call fails, null means "don't filter" (safe fallback).
      let configuredProviders: Set<string> | null = null
      if (statusRes.ok && Array.isArray(statusRes.value.credentials)) {
        configuredProviders = new Set<string>()
        for (const c of statusRes.value.credentials) {
          if (c.configured) configuredProviders.add(c.providerId)
        }
      }

      const seen = new Set<string>()
      const opts: ChatModelOption[] = []

      // Custom models first (display name), then catalog models.
      // Skip catalog rows for custom_* — listCustomModels owns those labels.
      if (customRes.ok && Array.isArray(customRes.value.models)) {
        for (const m of customRes.value.models) {
          if (!m.hasKey) continue
          const value = `${m.id}::${m.modelId}`
          if (seen.has(value)) continue
          seen.add(value)
          opts.push({
            label: m.name || m.modelId,
            value,
            providerId: m.id,
            modelId: m.modelId,
          })
        }
      }

      if (listRes.ok && Array.isArray(listRes.value.models)) {
        for (const m of listRes.value.models) {
          if (m.providerId.startsWith('custom_')) continue
          // Only show models for providers with configured auth (skip filter if status unavailable)
          if (configuredProviders && !configuredProviders.has(m.providerId)) continue
          const value = `${m.providerId}::${m.id}`
          if (seen.has(value)) continue
          seen.add(value)
          opts.push({
            label: `${m.providerId} / ${m.name ?? m.id}`,
            value,
            providerId: m.providerId,
            modelId: m.id,
          })
        }
      }

      setOptions(opts)
    } catch {
      /* ignore — main not ready */
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    load()
    const unsub = window.api.onModelAuthEvent((payload: unknown) => {
      const t =
        payload && typeof payload === 'object' && 'type' in payload
          ? String((payload as { type?: unknown }).type ?? '')
          : ''
      if (t === 'custom_models_changed' || t === 'login_done') load()
    })
    return () => {
      unsub?.()
    }
  }, [load])

  return { options, loading, reload: load }
}
