import { registerHandler, withRetryAfter } from '../jobs'
import { learnFromPullRequest } from './learn'

/** Registers `pr.learn` (architecture §7, §9). */
export function registerRulesJobs(): void {
  registerHandler('pr.learn', async ({ pullRequestId }, { signal }) => {
    const result = await learnFromPullRequest(pullRequestId, { signal }).catch((error: unknown) => {
      throw withRetryAfter(error) // a rate-limited provider's Retry-After beats the generic backoff
    })
    if (result.status === 'learned') {
      console.info(
        `[rules] pr.learn ${pullRequestId}: ${result.ruleIds.length} suggestion(s) from ${result.signals} signal(s)`,
      )
    }
  })
}
