// Rule size limits (architecture §9.4) — the one set, owned by the rules module and shared with the
// UI and the review pipeline. Client-safe constants only.
//
// - A rule (DB rule or rule file) is capped at MAX_RULE_CHARS; longer content is truncated with a
//   visible `[squash: rule truncated …]` marker (rules/load.ts). The editor refuses longer rules.
// - All rules of one review together are capped at MAX_TOTAL_RULE_CHARS, spent in apply order.
// - At most MAX_RULE_FILE_BYTES of one rule file is read (from the PR head, or the base branch for
//   fork PRs); a larger file counts as truncated. ≥ 4 bytes per character × the per-rule cap.
// Nothing downstream (prompt, workspace) may cut rules further.

export const MAX_RULE_CHARS = 30_000
export const MAX_TOTAL_RULE_CHARS = 100_000
export const MAX_RULE_FILE_BYTES = 256 * 1024
