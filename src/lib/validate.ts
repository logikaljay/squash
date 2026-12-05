import type { z } from 'zod'
import { AppError } from './errors'

/**
 * Server function input validator: `.validator(input(schema))`.
 *
 * Same as `.validator(schema)` for typing, but a failure becomes `AppError('BAD_REQUEST')` with a
 * readable message ("name: Use at least 2 characters.") instead of a raw ZodError whose message is
 * a JSON dump. Lives in lib/ because validators are part of the client-visible module.
 */
export function input<S extends z.ZodType>(schema: S): (data: z.input<S>) => z.output<S> {
  return (data) => {
    const result = schema.safeParse(data)
    if (result.success) return result.data
    const message = result.error.issues
      .slice(0, 3)
      .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
      .join('; ')
    throw new AppError('BAD_REQUEST', message || 'Invalid input.')
  }
}
