import { describe, expect, test } from 'bun:test'
import type { TriggerMode } from '@/lib/settings'
import { decideReview, type PendingReview, type TriggerEvent, type TriggerInput } from './trigger'

const HEAD = 'b'.repeat(40)
const OLD = 'a'.repeat(40)

function input(over: {
  event?: TriggerEvent
  mode?: TriggerMode
  reviewDrafts?: boolean
  hasModel?: boolean
  state?: 'open' | 'closed' | 'merged'
  draft?: boolean
  lastReviewedSha?: string | null
  association?: string | null
  private?: boolean
  completed?: number
  pending?: PendingReview[]
  requestedBy?: string
}): TriggerInput {
  return {
    event: over.event ?? 'opened',
    settings: {
      triggerMode: over.mode ?? 'every_push',
      reviewDrafts: over.reviewDrafts ?? false,
      hasModel: over.hasModel ?? true,
    },
    pr: {
      state: over.state ?? 'open',
      draft: over.draft ?? false,
      headSha: HEAD,
      lastReviewedSha: over.lastReviewedSha ?? null,
      authorAssociation: over.association === undefined ? 'MEMBER' : over.association,
    },
    repo: { private: over.private ?? true },
    history: { completed: over.completed ?? 0, pending: over.pending ?? [] },
    requestedBy: over.requestedBy,
  }
}

const pending = (over: Partial<PendingReview> = {}): PendingReview => ({
  id: 'rev_old',
  status: 'queued',
  headSha: OLD,
  trigger: 'push',
  requestedBy: null,
  ...over,
})

describe('trigger matrix (architecture §5)', () => {
  test('every_push reviews opened, reopened, ready_for_review and synchronize', () => {
    expect(decideReview(input({ event: 'opened' }))).toMatchObject({ action: 'review', trigger: 'opened' })
    expect(decideReview(input({ event: 'reopened' }))).toMatchObject({ action: 'review', trigger: 'opened' })
    expect(decideReview(input({ event: 'ready_for_review' }))).toMatchObject({
      action: 'review',
      trigger: 'ready_for_review',
    })
    expect(decideReview(input({ event: 'synchronize', completed: 3, lastReviewedSha: OLD }))).toMatchObject({
      action: 'review',
      trigger: 'push',
    })
  })

  test('once_per_pr reviews only the first qualifying event', () => {
    expect(decideReview(input({ mode: 'once_per_pr', event: 'opened' })).action).toBe('review')
    expect(decideReview(input({ mode: 'once_per_pr', event: 'synchronize', completed: 1 }))).toEqual({
      action: 'skip',
      visible: false,
      reason: 'already_reviewed',
    })
    // drafted first, so nothing completed yet: ready_for_review is the first qualifying event
    expect(decideReview(input({ mode: 'once_per_pr', event: 'ready_for_review' })).action).toBe('review')
  })

  test('manual mode never reviews automatically', () => {
    for (const event of ['opened', 'reopened', 'synchronize', 'ready_for_review'] as const)
      expect(decideReview(input({ mode: 'manual', event }))).toEqual({
        action: 'skip',
        visible: false,
        reason: 'manual_mode',
      })
  })

  test('drafts are skipped unless reviewDrafts; ready_for_review then triggers', () => {
    expect(decideReview(input({ draft: true }))).toEqual({ action: 'skip', visible: false, reason: 'draft' })
    expect(decideReview(input({ draft: true, event: 'synchronize' }))).toMatchObject({ reason: 'draft' })
    expect(decideReview(input({ draft: true, reviewDrafts: true })).action).toBe('review')
    expect(decideReview(input({ draft: false, event: 'ready_for_review' })).action).toBe('review')
  })

  test('public repos auto-review only trusted authors', () => {
    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR'])
      expect(decideReview(input({ private: false, association })).action).toBe('review')
    for (const association of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE', 'MANNEQUIN', null])
      expect(decideReview(input({ private: false, association }))).toEqual({
        action: 'skip',
        visible: false,
        reason: 'untrusted_author',
      })
    // private repos: everyone who can open a PR there is already trusted
    expect(decideReview(input({ private: true, association: 'NONE' })).action).toBe('review')
  })

  test('@squash review always works: any mode, drafts, outside authors, already reviewed', () => {
    for (const mode of ['every_push', 'once_per_pr', 'manual'] as const) {
      const d = decideReview(
        input({
          event: 'manual',
          mode,
          draft: true,
          private: false,
          association: 'NONE',
          completed: 5,
          lastReviewedSha: HEAD,
          requestedBy: 'alice',
        }),
      )
      expect(d).toEqual({ action: 'review', trigger: 'manual', requestedBy: 'alice', supersede: [], alongside: [] })
    }
  })

  test('closed or merged PRs are never reviewed, not even manually', () => {
    for (const state of ['closed', 'merged'] as const)
      for (const event of ['opened', 'synchronize', 'manual'] as const)
        expect(decideReview(input({ state, event }))).toEqual({ action: 'skip', visible: false, reason: 'pr_not_open' })
  })

  test('every_push does not re-review a head it already reviewed (reopen at the same head)', () => {
    expect(decideReview(input({ event: 'reopened', lastReviewedSha: HEAD, completed: 1 }))).toMatchObject({
      reason: 'already_reviewed',
    })
  })

  test('no model is a visible skip, but only when a review would otherwise happen', () => {
    expect(decideReview(input({ hasModel: false }))).toEqual({
      action: 'skip',
      visible: true,
      reason: 'no_model',
      trigger: 'opened',
      requestedBy: null,
    })
    expect(decideReview(input({ hasModel: false, event: 'manual', requestedBy: 'bob' }))).toMatchObject({
      visible: true,
      requestedBy: 'bob',
    })
    // policy skips win: no row for a draft just because there is also no model
    expect(decideReview(input({ hasModel: false, draft: true }))).toMatchObject({ visible: false, reason: 'draft' })
    expect(decideReview(input({ hasModel: false, mode: 'manual' }))).toMatchObject({ visible: false })
  })
})

describe('pending reviews', () => {
  test('a pending review of the same head absorbs duplicates (including @squash review)', () => {
    const p = [pending({ headSha: HEAD, status: 'running' })]
    for (const event of ['opened', 'synchronize', 'ready_for_review'] as const)
      expect(decideReview(input({ event, pending: p }))).toEqual({
        action: 'skip',
        visible: false,
        reason: 'already_pending',
      })
    // an explicit request is absorbed by an explicit one…
    const manual = [pending({ headSha: HEAD, status: 'queued', trigger: 'manual', requestedBy: 'carol' })]
    expect(decideReview(input({ event: 'manual', requestedBy: 'dave', pending: manual }))).toEqual({
      action: 'skip',
      visible: false,
      reason: 'already_pending',
    })
  })

  test('@squash review makes a pending automatic review of the same head explicit (so a large PR is not held back)', () => {
    for (const status of ['queued', 'running'] as const)
      expect(
        decideReview(input({ event: 'manual', requestedBy: 'dave', pending: [pending({ headSha: HEAD, status })] })),
      ).toEqual({ action: 'upgrade', reviewId: 'rev_old', requestedBy: 'dave', supersede: [] })
    // …and still stops older pending reviews, a running large one included
    const p = [
      pending({ id: 'rev_same', headSha: HEAD, trigger: 'push' }),
      pending({ id: 'rev_large', status: 'running', large: true, trigger: 'manual' }),
    ]
    expect(decideReview(input({ event: 'manual', requestedBy: 'dave', pending: p }))).toEqual({
      action: 'upgrade',
      reviewId: 'rev_same',
      requestedBy: 'dave',
      supersede: ['rev_large'],
    })
  })

  test('a push never stops a running review in parts: it runs alongside, and the new one is a normal automatic review', () => {
    const large = pending({ id: 'rev_large', status: 'running', large: true, trigger: 'manual', requestedBy: 'carol' })
    const d = decideReview(input({ event: 'synchronize', lastReviewedSha: OLD, completed: 1, pending: [large] }))
    // not carried: the large review keeps its trigger and its commit; this one goes through the usual policy
    expect(d).toEqual({ action: 'review', trigger: 'push', requestedBy: null, supersede: [], alongside: ['rev_large'] })
    expect(decideReview(input({ event: 'synchronize', mode: 'manual', pending: [large] }))).toMatchObject({
      reason: 'manual_mode',
    })
    // a queued large review has spent nothing: it follows the head like any other
    const queued = pending({ id: 'rev_q', status: 'queued', trigger: 'manual', requestedBy: 'carol' })
    expect(decideReview(input({ event: 'synchronize', pending: [queued] }))).toEqual({
      action: 'review',
      trigger: 'manual',
      requestedBy: 'carol',
      supersede: ['rev_q'],
      alongside: [],
    })
    // a held-back review queued behind the large one is replaced; the large one is left alone
    const held = pending({ id: 'rev_h', status: 'queued', headSha: 'c'.repeat(40) })
    expect(decideReview(input({ event: 'synchronize', pending: [large, held] }))).toMatchObject({
      action: 'review',
      trigger: 'push',
      supersede: ['rev_h'],
      alongside: ['rev_large'],
    })
    // the same head as the running large review: a duplicate
    expect(decideReview(input({ event: 'synchronize', pending: [{ ...large, headSha: HEAD }] }))).toMatchObject({
      reason: 'already_pending',
    })
  })

  test('a newer push supersedes pending reviews of older heads', () => {
    const d = decideReview(
      input({ event: 'synchronize', pending: [pending({ id: 'rev_q' }), pending({ id: 'rev_r', status: 'running' })] }),
    )
    expect(d).toMatchObject({ action: 'review', supersede: ['rev_q', 'rev_r'] })
  })

  test('a pending manual/once-per-PR review follows the head whatever the mode', () => {
    const manualPending = [pending({ trigger: 'manual', requestedBy: 'carol' })]
    expect(decideReview(input({ event: 'synchronize', mode: 'manual', pending: manualPending }))).toEqual({
      action: 'review',
      trigger: 'manual',
      requestedBy: 'carol',
      supersede: ['rev_old'],
      alongside: [],
    })
    expect(
      decideReview(
        input({ event: 'synchronize', mode: 'once_per_pr', draft: true, pending: [pending({ trigger: 'opened' })] }),
      ),
    ).toMatchObject({ action: 'review', trigger: 'opened' })
  })

  test('manual on a moved head supersedes the stale pending review', () => {
    expect(decideReview(input({ event: 'manual', requestedBy: 'x', pending: [pending()] }))).toMatchObject({
      action: 'review',
      supersede: ['rev_old'],
    })
  })
})

describe('exhaustive invariants over the whole input space', () => {
  const events: TriggerEvent[] = ['opened', 'reopened', 'synchronize', 'ready_for_review', 'manual']
  const modes: TriggerMode[] = ['every_push', 'once_per_pr', 'manual']
  const bools = [false, true]
  const associations = ['OWNER', 'NONE']
  const states = ['open', 'closed', 'merged'] as const
  const pendings: PendingReview[][] = [
    [],
    [pending()],
    [pending({ headSha: HEAD })],
    [pending({ headSha: HEAD, trigger: 'manual' })],
    [pending({ status: 'running', large: true })],
  ]
  const lasts = [null, OLD, HEAD]

  test('matches the spec for every combination', () => {
    let n = 0
    for (const event of events)
      for (const mode of modes)
        for (const draft of bools)
          for (const reviewDrafts of bools)
            for (const priv of bools)
              for (const association of associations)
                for (const state of states)
                  for (const hasModel of bools)
                    for (const completed of [0, 1])
                      for (const p of pendings)
                        for (const last of lasts) {
                          n++
                          const i = input({
                            event,
                            mode,
                            draft,
                            reviewDrafts,
                            private: priv,
                            association,
                            state,
                            hasModel,
                            completed,
                            pending: p,
                            lastReviewedSha: last,
                          })
                          const d = decideReview(i)
                          const same = p.find((x) => x.headSha === HEAD)
                          const pinned = p.filter((x) => x.headSha !== HEAD && x.large)
                          const carried = event === 'synchronize' && p.some((x) => x.headSha !== HEAD && !x.large)
                          if (state === 'open' && event === 'manual' && same && same.trigger !== 'manual' && hasModel) {
                            expect(d).toEqual({
                              action: 'upgrade',
                              reviewId: same.id,
                              requestedBy: null,
                              supersede: [],
                            })
                            continue
                          }
                          let wants: boolean
                          if (state !== 'open' || same) wants = false
                          else if (event === 'manual' || carried) wants = true
                          else
                            wants =
                              mode !== 'manual' &&
                              (!draft || reviewDrafts) &&
                              (priv || association === 'OWNER') &&
                              !(mode === 'once_per_pr' && completed > 0) &&
                              last !== HEAD
                          if (wants && hasModel) expect(d.action).toBe('review')
                          else if (wants) expect(d).toMatchObject({ action: 'skip', visible: true, reason: 'no_model' })
                          else expect(d).toMatchObject({ action: 'skip', visible: false })
                          // supersede only ever lists pending reviews of other heads; a running review in
                          // parts is only ever stopped by an explicit request
                          if (d.action === 'review') {
                            const stoppable = p.filter((x) => x.headSha !== HEAD && (event === 'manual' || !x.large))
                            expect(d.supersede).toEqual(stoppable.map((x) => x.id))
                            expect(d.alongside).toEqual(event === 'manual' ? [] : pinned.map((x) => x.id))
                          }
                        }
    expect(n).toBe(5 * 3 * 2 * 2 * 2 * 2 * 3 * 2 * 2 * 5 * 3)
  })
})
