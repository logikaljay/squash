// SQLite-backed job queue + in-process worker (architecture §7).
export { enqueue, enqueueSync, recoverStuckJobs } from './queue'
export type { EnqueueOptions, JobContext, JobHandler, JobKind, JobPayloads } from './types'
export { PermanentJobError, RetryJobError, withRetryAfter } from './types'
export { registerHandler, runDueJobs, startWorker, stopWorker, workerStatus } from './worker'
