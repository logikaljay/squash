import { createFileRoute, Link, redirect } from '@tanstack/react-router'
import { ArrowRightIcon, CircleCheckIcon, ClockIcon, TriangleAlertIcon } from 'lucide-react'
import { z } from 'zod'
import { GitHubIcon, SquashMark, Wordmark } from '@/components/brand'
import { DiffBlock } from '@/components/code'
import { FindingCard } from '@/components/finding-card'
import { InlineCode } from '@/components/inline-code'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { safeRedirectPath } from '@/lib/redirect'
import { getMe } from '@/server/fns/session'
import { getSetupStatus } from '@/server/fns/setup'

const searchSchema = z.object({
  /** Why sign-in (or another redirect back here) failed. */
  error: z.string().optional(),
  /** `done` after the GitHub App manifest flow finished. */
  setup: z.string().optional(),
  /** `request` when an install on GitHub is waiting for an organisation owner's approval. */
  pending: z.string().optional(),
  /** Where to go after signing in (a path on this instance). */
  redirect: z.string().optional(),
})

/** Human wording for `/?error=<code>` (codes from src/server/auth/signin.ts and friends). */
const ERRORS: Record<string, { title: string; body: string }> = {
  oauth_denied: {
    title: 'Sign-in cancelled',
    body: 'You cancelled on GitHub, so nothing changed. Sign in whenever you’re ready.',
  },
  oauth_state_invalid: {
    title: 'That sign-in link expired',
    body: 'It was older than ten minutes, or finished in a different browser from the one it started in. Start again from this page.',
  },
  oauth_failed: {
    title: 'GitHub didn’t finish signing you in',
    body: 'squash couldn’t complete the sign-in with GitHub. Try again in a moment; if it keeps happening, whoever runs this server will find the reason in its log.',
  },
  signup_closed: {
    title: 'You need an invite to sign in here',
    body: 'This squash instance is invite-only. Ask an admin of the team you want to join to invite your GitHub username on their Members page, then sign in again. Nothing to accept: you join the moment you sign in. Run this server yourself? Sign in with an account that is already on it and invite this one, or start squash with `SQUASH_SIGNUPS=open` to let anyone with a GitHub account in.',
  },
  first_user_token_required: {
    title: 'This squash instance has no users yet',
    body: 'The first account can only be created with the one-time sign-in link printed in the server log. If you run this server, open that link (restarting squash prints a new one). If you set squash up on its /setup page, sign in from the same browser.',
  },
  install_state_invalid: {
    title: 'That GitHub install link expired',
    body: 'It was over an hour old, or was started by a different squash user. Connect GitHub again from your team’s Organisations page.',
  },
  team_not_found: {
    title: 'That team isn’t available',
    body: 'It was deleted, or you are no longer a member, so GitHub wasn’t connected to it. Pick a team you belong to and connect GitHub from there.',
  },
  missing_installation: {
    title: 'GitHub didn’t say which installation',
    body: 'Nothing was connected. Start again from your team’s Organisations page.',
  },
}

function safePath(path: string | undefined): string | undefined {
  // Same validator as the server: rejects `/\host`, control characters, off-site and auth-loop targets.
  return path && safeRedirectPath(path, '') ? safeRedirectPath(path) : undefined
}

export const Route = createFileRoute('/')({
  validateSearch: searchSchema,
  beforeLoad: async ({ search }) => {
    const me = await getMe()
    // Messages are shown here even to signed-in users, so they are never lost to a redirect.
    const hasMessage = Boolean(search.error || search.setup || search.pending)
    if (me.user && !hasMessage) {
      const target = safePath(search.redirect)
      if (target) throw redirect({ href: target })
      const first = me.teams[0]
      if (first) throw redirect({ to: '/t/$teamSlug', params: { teamSlug: first.slug } })
      throw redirect({ to: '/onboarding' })
    }
    // With the dev sign-in bypass on, a GitHub App is optional: show the page (and the bypass)
    // instead of funnelling a developer into creating a real App they don't need yet.
    if (!me.githubConfigured && !me.user && !me.devAuth.enabled) throw redirect({ to: '/setup' })
    // After /setup (either path): who may sign in next decides the wording of the next step.
    const setup = search.setup === 'done' ? await getSetupStatus().catch(() => null) : null
    return { me, setup }
  },
  component: Landing,
})

const DEMO_DIFF = `@@ -41,7 +41,9 @@ applyCoupon(cart, code)
   const coupon = await coupons.find(code)
-  if (!coupon) return cart
+  if (!coupon || coupon.expired) return cart
+  const discount = cart.total * coupon.percent
+  cart.total -= discount
   await coupons.markUsed(coupon.id)
   return cart
 }`

function Landing() {
  const { me, setup } = Route.useRouteContext()
  const search = Route.useSearch()
  const error = search.error ? (ERRORS[search.error] ?? null) : null
  const signInHref = `/api/auth/github${safePath(search.redirect) ? `?redirect=${encodeURIComponent(search.redirect as string)}` : ''}`
  const continueTo = me.user ? me.teams[0] : undefined
  const redirectTo = safePath(search.redirect)
  // Dev only (SQUASH_DEV_AUTH=1, never in a build): existing users to sign in as, or `demo`.
  const devLogins = me.user || !me.devAuth.enabled ? [] : me.devAuth.logins.length ? me.devAuth.logins : ['demo']
  const devLoginHref = (login: string) =>
    `/api/auth/dev-login?login=${encodeURIComponent(login)}${redirectTo ? `&redirect=${encodeURIComponent(redirectTo)}` : ''}`

  return (
    <div className="flex min-h-svh flex-col">
      <header className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4 md:px-8">
        <Wordmark />
        {me.user ? null : me.githubConfigured ? (
          <Button variant="ghost" size="sm" asChild>
            <a href={signInHref}>Sign in</a>
          </Button>
        ) : (
          <Button variant="ghost" size="sm" asChild>
            <Link to="/setup">Set up GitHub</Link>
          </Button>
        )}
      </header>

      <main id="content" className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 md:px-8">
        {search.error || search.setup === 'done' || search.pending === 'request' ? (
          <div className="flex flex-col gap-3 pt-4">
            {search.setup === 'done' ? (
              <Alert className="max-w-2xl">
                <CircleCheckIcon className="text-success" />
                <AlertTitle>GitHub App connected. Next: sign in</AlertTitle>
                <AlertDescription className="flex flex-col *:mb-0! items-start gap-2">
                  <p>
                    {me.user
                      ? 'squash is connected to GitHub. Carry on to your team.'
                      : setup?.hasUsers
                        ? 'squash is connected to GitHub. Sign in with GitHub to carry on.'
                        : setup?.signups === 'open'
                          ? 'squash is connected to GitHub. Sign in with GitHub and create the first team; anyone with a GitHub account can sign in after you.'
                          : 'squash is connected to GitHub. Sign in with GitHub now, from this browser: you become this instance’s first user and create the first team. After that, people join when a team admin invites them.'}
                  </p>
                  {me.user ? null : (
                    <Button asChild className="mt-1 no-underline!">
                      <a href={signInHref}>
                        <GitHubIcon data-icon="inline-start" />
                        Sign in with GitHub
                      </a>
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            ) : null}
            {search.pending === 'request' ? (
              <Alert className="max-w-2xl">
                <ClockIcon className="text-info" />
                <AlertTitle>Waiting for an organisation owner</AlertTitle>
                <AlertDescription>
                  GitHub sent your install request to the organisation’s owners. Once one of them approves it, connect
                  the organisation from your team’s Organisations page.
                </AlertDescription>
              </Alert>
            ) : null}
            {search.error ? (
              <Alert className="max-w-2xl">
                <TriangleAlertIcon className="text-warning" />
                <AlertTitle>{error?.title ?? 'Something went wrong'}</AlertTitle>
                <AlertDescription>
                  {error ? (
                    <InlineCode text={error.body} />
                  ) : (
                    <>
                      That didn’t work (<code>{search.error}</code>). Try again; if it keeps happening, whoever runs
                      this server will find the reason in its log.
                    </>
                  )}
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        ) : null}

        <section className="grid items-center gap-12 py-12 md:py-20 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-16">
          <div className="flex flex-col items-start gap-6">
            <p className="font-mono text-eyebrow text-muted-foreground">self-hosted ai code review for github</p>
            <h1 className="text-[2.5rem] leading-[1.02] font-semibold tracking-[-0.04em] text-balance sm:text-display">
              Finds the bug.
              <br />
              <span className="text-muted-foreground">Skips the nit.</span>
            </h1>
            <p className="max-w-[34rem] text-base/relaxed text-pretty text-muted-foreground">
              squash reviews every pull request in a read-only checkout and comments only on real defects, ranked by
              severity. It runs on your inference: an API key, any OpenAI-compatible endpoint, or the Claude or ChatGPT
              subscription you already pay for.
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              {me.user && continueTo ? (
                <Button size="lg" asChild>
                  <Link to="/t/$teamSlug" params={{ teamSlug: continueTo.slug }}>
                    Continue to {continueTo.name}
                    <ArrowRightIcon data-icon="inline-end" />
                  </Link>
                </Button>
              ) : me.user ? (
                <Button size="lg" asChild>
                  <Link to="/onboarding">
                    Set up your team
                    <ArrowRightIcon data-icon="inline-end" />
                  </Link>
                </Button>
              ) : me.githubConfigured ? (
                <Button size="lg" asChild className="h-10 px-4">
                  <a href={signInHref}>
                    <GitHubIcon data-icon="inline-start" />
                    Sign in with GitHub
                  </a>
                </Button>
              ) : (
                <Button size="lg" asChild className="h-10 px-4">
                  <Link to="/setup">
                    <GitHubIcon data-icon="inline-start" />
                    Create the GitHub App
                  </Link>
                </Button>
              )}
            </div>
            {devLogins.length ? (
              <div className="flex w-full max-w-[34rem] flex-col gap-2.5 rounded-lg border border-dashed p-3.5">
                <p className="font-mono text-eyebrow text-muted-foreground">dev only</p>
                <p className="text-sm text-pretty text-muted-foreground">
                  <InlineCode
                    text={
                      me.devAuth.logins.length
                        ? 'Development sign-in is on (`SQUASH_DEV_AUTH=1`), so you can skip GitHub and sign in as an existing user:'
                        : 'Development sign-in is on (`SQUASH_DEV_AUTH=1`). There are no users yet; this creates one. Run `bun run seed` first if you want demo data.'
                    }
                  />
                </p>
                <div className="flex flex-wrap gap-2">
                  {devLogins.map((login) => (
                    <Button key={login} variant="outline" size="sm" asChild>
                      <a href={devLoginHref(login)} className="font-mono">
                        {login}
                      </a>
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            <p className="text-xs text-muted-foreground">Open source. Your code and keys stay on this server.</p>
          </div>

          <figure aria-label="Example: a squash finding on a pull request" className="relative min-w-0">
            <DiffBlock
              path="src/checkout/coupons.ts"
              meta="+3 −1"
              diff={DEMO_DIFF}
              className="shadow-[0_1px_0_0_var(--border),0_24px_48px_-24px_color-mix(in_oklch,var(--foreground)_25%,transparent)]"
              annotations={{
                R43: (
                  <FindingCard
                    severity="high"
                    category="correctness"
                    title="Discount treats a percentage as a fraction"
                    body={
                      <InlineCode text="`coupon.percent` is stored as a whole number (15 for 15%), so a 15% coupon subtracts fifteen times the cart total and checkout goes negative." />
                    }
                    suggestion="  const discount = cart.total * (coupon.percent / 100)"
                    className="shadow-none"
                  />
                ),
              }}
            />
          </figure>
        </section>

        <section
          aria-label="What squash does"
          className="grid gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3"
        >
          {[
            {
              title: 'Your models',
              body: 'Anthropic, OpenAI, OpenRouter, any OpenAI-compatible endpoint, or a Claude or ChatGPT subscription. Pick per team, org or repo.',
            },
            {
              title: 'Precision over volume',
              body: 'Real defects only: no style nits, no praise. Findings resolve themselves when the fix lands.',
            },
            {
              title: 'Drop-in for Bugbot',
              body: 'Your `.cursor/BUGBOT.md` rules work as they are. Add `.squash/rules.md` when you want more.',
            },
          ].map((f) => (
            <div key={f.title} className="flex flex-col gap-1.5 bg-background p-5">
              <h2 className="text-heading">{f.title}</h2>
              <p className="text-pretty text-muted-foreground">
                <InlineCode text={f.body} />
              </p>
            </div>
          ))}
        </section>
      </main>

      <footer className="mx-auto flex w-full max-w-6xl items-center gap-2 px-4 py-10 text-xs text-muted-foreground md:px-8">
        <SquashMark className="size-3.5 text-foreground" />
        <span>squash is, admittedly, a worse bugbot. But it’s yours.</span>
      </footer>
    </div>
  )
}
