import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'
import type { RuleView } from '@/server/rules/service'
import { RuleSheet, type RuleSheetState } from './rule-editor'

interface RuleSheetApi {
  open: (state: RuleSheetState) => void
  /** Edit for admins, read-only details for everyone else. */
  openRule: (rule: RuleView) => void
  close: () => void
}

const Ctx = createContext<RuleSheetApi | null>(null)

/** Hosts one rule sheet for a page; children open it with `useRuleSheet()`. */
export function RuleSheetProvider({
  teamSlug,
  canEdit,
  children,
}: {
  teamSlug: string
  canEdit: boolean
  children: ReactNode
}) {
  const [state, setState] = useState<RuleSheetState | null>(null)
  const close = useCallback(() => setState(null), [])
  const api = useMemo<RuleSheetApi>(
    () => ({
      open: setState,
      openRule: (rule) => setState({ mode: canEdit ? 'edit' : 'view', rule }),
      close,
    }),
    [canEdit, close],
  )
  return (
    <Ctx.Provider value={api}>
      {children}
      <RuleSheet teamSlug={teamSlug} state={state} onClose={close} />
    </Ctx.Provider>
  )
}

export function useRuleSheet(): RuleSheetApi {
  const api = useContext(Ctx)
  if (!api) throw new Error('useRuleSheet() needs a <RuleSheetProvider> above it')
  return api
}
