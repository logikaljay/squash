import { type ReactNode, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { errorMessage } from '@/lib/errors'

/**
 * Ask before doing something destructive. `onConfirm` may be async: the dialog shows a spinner,
 * closes when it resolves, and stays open with an error toast when it throws.
 *
 *   <ConfirmDialog
 *     trigger={<Button variant="destructive">Remove provider</Button>}
 *     title="Remove Anthropic?" description="Repos using it will have no model until you pick another."
 *     confirmLabel="Remove provider" onConfirm={() => remove.run({ data: { id } })}
 *   />
 */
export function ConfirmDialog({
  trigger,
  title,
  description,
  confirmLabel,
  destructive = true,
  confirmText,
  onConfirm,
  open: openProp,
  onOpenChange,
  children,
}: {
  /** The element that opens the dialog (omit when controlling `open`). */
  trigger?: ReactNode
  title: ReactNode
  description?: ReactNode
  /** Repeat the action verb: "Delete team", not "OK". */
  confirmLabel: string
  destructive?: boolean
  /** Require typing this text (e.g. the team slug) before the button enables. */
  confirmText?: string
  onConfirm: () => unknown | Promise<unknown>
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** More than a sentence (e.g. a list of consequences), shown under the description. */
  children?: ReactNode
}) {
  const [innerOpen, setInnerOpen] = useState(false)
  const open = openProp ?? innerOpen
  const setOpen = (v: boolean) => {
    if (openProp === undefined) setInnerOpen(v)
    onOpenChange?.(v)
    if (!v) setTyped('')
  }
  const [pending, setPending] = useState(false)
  const [typed, setTyped] = useState('')
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const blocked = confirmText !== undefined && typed.trim() !== confirmText

  async function confirm() {
    setPending(true)
    try {
      await onConfirm()
      setOpen(false)
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setPending(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={(v) => !pending && setOpen(v)}>
      {trigger ? <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger> : null}
      <AlertDialogContent
        // Room for a sentence or two plus an identifier; never wider than the phone it is on.
        className="data-[size=default]:max-w-[calc(100vw-2rem)] data-[size=default]:sm:max-w-md"
        // When the action needs typing, start in the box (Cancel otherwise, the safe default).
        onOpenAutoFocus={(e) => {
          if (confirmText === undefined) return
          e.preventDefault()
          inputRef.current?.focus()
        }}
      >
        {/* Left-aligned at every width: these dialogs carry real sentences, which read badly centred. */}
        <AlertDialogHeader className="place-items-start text-left">
          {/* Titles and descriptions often carry identifiers (slugs, logins) that have no break points. */}
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{title}</AlertDialogTitle>
          {description ? (
            <AlertDialogDescription className="text-pretty [overflow-wrap:anywhere]">
              {description}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {children ? <div className="min-w-0 text-sm text-pretty text-muted-foreground">{children}</div> : null}
        {confirmText !== undefined ? (
          <Field className="min-w-0">
            {/* Running text, not FieldLabel's flex row. A long login (GitHub allows 39 characters)
                moves to a line of its own before it is broken, and a broken chip keeps its padding
                on both lines. */}
            <FieldLabel htmlFor={inputId} className="block w-full leading-relaxed font-normal text-muted-foreground">
              Type{' '}
              <code className="font-mono text-foreground select-all [box-decoration-break:clone] [overflow-wrap:anywhere]">
                {confirmText}
              </code>{' '}
              to confirm
            </FieldLabel>
            <Input
              ref={inputRef}
              id={inputId}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !blocked && !pending) {
                  e.preventDefault()
                  void confirm()
                }
              }}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
            />
          </Field>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <Button variant={destructive ? 'destructive' : 'default'} onClick={confirm} disabled={pending || blocked}>
            {pending ? <Spinner data-icon="inline-start" /> : null}
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
