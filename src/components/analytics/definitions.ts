// What each Overview number means, in the UI's words. Keep in step with docs/architecture.md
// ("Analytics definitions") and src/server/analytics/queries.ts.

export const DEFINITIONS = {
  prsReviewed: 'Pull requests with at least one completed review started in this period.',
  findingsFound: 'Findings squash raised in this period, whatever happened to them since.',
  findingsResolved:
    'Findings resolved in this period: fixed in a later commit or their thread resolved on GitHub, whenever they were raised. Dismissed findings don’t count.',
  resolutionRate:
    'Of the findings on pull requests merged in this period, the share that were resolved. Findings dismissed as wrong (👎) and findings still open at merge count against it. Pull requests that are still open, or were closed without merging, are left out until they merge.',
  timeToResolve: 'Median time from a finding being raised to it being resolved, for findings resolved in this period.',
  reviewDuration: 'Median wall-clock time of completed reviews, from start to posting.',
  cost: 'Cost is shown only where the provider reported a price with the response (OpenRouter does). Subscriptions and other API keys report tokens only, so their cost isn’t guessed.',
} as const
