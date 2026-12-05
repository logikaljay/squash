import { useCallback, useEffect, useRef, useState } from 'react'
import { useAction } from '@/hooks/use-action'
import type { ReviewSettings, SettingKey } from '@/lib/settings'
import { updateSettings } from '@/server/fns/settings'
import type { SettingsTarget } from '@/server/settings/service'

type Patch = { [K in SettingKey]?: ReviewSettings[K] | null }

/**
 * Save one setting at a time without a Save button: the control shows the new value at once
 * (optimistic), the row shows "Saving" then "Saved" for a moment, and a failure toasts the
 * server's message and puts the old value back. Loaders refetch after each save.
 */
export function useSettingsSave(target: SettingsTarget) {
  const [optimistic, setOptimistic] = useState<Patch>({})
  const [saving, setSaving] = useState<Partial<Record<SettingKey, boolean>>>({})
  const [saved, setSaved] = useState<SettingKey | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const action = useAction(updateSettings)
  const { run } = action

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  const save = useCallback(
    async <K extends SettingKey>(key: K, value: ReviewSettings[K] | null) => {
      setOptimistic((o) => ({ ...o, [key]: value }))
      setSaving((s) => ({ ...s, [key]: true }))
      const result = await run({ data: { ...target, patch: { [key]: value } } })
      setOptimistic((o) => {
        const next = { ...o }
        delete next[key]
        return next
      })
      setSaving((s) => ({ ...s, [key]: false }))
      if (result) {
        setSaved(key)
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => setSaved(null), 2500)
      }
      return result
    },
    [run, target],
  )

  return {
    save,
    /** The value being saved for `key`, if any (`null` = being reset). */
    pendingValue: <K extends SettingKey>(key: K): ReviewSettings[K] | null | undefined =>
      optimistic[key] as ReviewSettings[K] | null | undefined,
    isSaving: (key: SettingKey) => !!saving[key],
    isSaved: (key: SettingKey) => saved === key,
  }
}
