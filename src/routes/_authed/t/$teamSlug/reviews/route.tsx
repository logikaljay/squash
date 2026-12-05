import { createFileRoute } from '@tanstack/react-router'

// Groups the reviews pages under one breadcrumb.
export const Route = createFileRoute('/_authed/t/$teamSlug/reviews')({
  staticData: { crumb: { label: 'Reviews' } },
})
