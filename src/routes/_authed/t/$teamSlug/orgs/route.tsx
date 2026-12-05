import { createFileRoute } from '@tanstack/react-router'

// Groups the organisation and repository pages under one breadcrumb.
export const Route = createFileRoute('/_authed/t/$teamSlug/orgs')({
  staticData: { crumb: { label: 'Organisations' } },
})
