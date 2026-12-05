import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

/** Copy text to the clipboard; `copied` is true for a moment afterwards. */
export function useCopy(resetMs = 1500) {
  const [copied, setCopied] = useState(false)
  const timeout = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timeout.current), [])
  const copy = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text)
        setCopied(true)
        clearTimeout(timeout.current)
        timeout.current = setTimeout(() => setCopied(false), resetMs)
      } catch {
        toast.error('Could not copy. Select the text and copy it by hand.')
      }
    },
    [resetMs],
  )
  return { copied, copy }
}
