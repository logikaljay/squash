import { createFileRoute, redirect } from '@tanstack/react-router'
import { getMe } from '@/server/fns/session'

/**
 * Pathless layout for every signed-in page. Loads the viewer once per navigation and puts it in
 * route context as `context.me` (with a non-null `user`). Signed-out visitors go to `/`, which
 * offers sign-in and brings them back afterwards.
 */
export const Route = createFileRoute('/_authed')({
  beforeLoad: async ({ location }) => {
    const me = await getMe()
    if (!me.user) throw redirect({ to: '/', search: { redirect: location.href } })
    return { me: { ...me, user: me.user } }
  },
})
