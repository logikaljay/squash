import { registerGitHubJobs } from '../github/jobs'
import { registerReviewJobs } from '../review/jobs'
import { registerRulesJobs } from '../rules/jobs'

/**
 * Called once by boot(). Each owner registers its own kinds from its own module, so this file
 * never needs to change when a handler is implemented.
 */
export function registerAllHandlers(): void {
  registerReviewJobs()
  registerGitHubJobs()
  registerRulesJobs()
}
