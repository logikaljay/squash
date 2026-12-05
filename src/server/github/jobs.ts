import { PermanentJobError, registerHandler } from '../jobs'
import { GitHubAppAuthError, GitHubAppNotConfiguredError } from './client'
import { syncInstallation } from './sync'

/** Registers `installation.sync` (architecture §7). Called by jobs/registry.ts at boot. */
export function registerGitHubJobs(): void {
  registerHandler('installation.sync', async ({ installationId }) => {
    try {
      await syncInstallation(installationId)
    } catch (error) {
      // Retrying cannot fix missing/wrong App credentials; a later webhook or "Resync" re-queues it.
      if (error instanceof GitHubAppNotConfiguredError || error instanceof GitHubAppAuthError) {
        throw new PermanentJobError(error.message)
      }
      throw error
    }
  })
}
