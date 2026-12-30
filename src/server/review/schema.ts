import { z } from 'zod'
import { SEVERITIES } from '@/lib/enums'

// The agent's final answer (architecture §9.5). Kept close to the documented shape; limits are
// generous enough never to reject a good answer but stop a runaway one.

export const reviewFindingSchema = z.object({
  path: z.string().min(1).max(1000).describe('File path exactly as in the diff header (the new path for renames).'),
  startLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('First line of a multi-line range (same side, same hunk). Omit for a single line.'),
  line: z.number().int().positive().describe('The line the comment attaches to (the last line of a range).'),
  side: z
    .enum(['LEFT', 'RIGHT'])
    .describe('RIGHT for new/context lines (R numbers), LEFT for deleted lines (L numbers).'),
  severity: z.enum(SEVERITIES),
  category: z
    .string()
    .min(1)
    .max(60)
    .describe('Short kebab-case kind of defect, e.g. null-dereference, race-condition, sql-injection.'),
  title: z.string().min(1).max(160).describe('One line stating the defect, not the fix.'),
  body: z
    .string()
    .min(1)
    .max(6000)
    .describe('Markdown. What goes wrong, under which input/state, and why; how the author can verify it.'),
  suggestion: z
    .string()
    .max(6000)
    .optional()
    .describe('Exact replacement text for lines startLine..line (RIGHT side only). Omit unless certain.'),
  ruleId: z.string().max(200).optional().describe('Id of the rule this violates, if any.'),
  confidence: z.number().min(0).max(1).describe('Probability that this is a real defect the author will fix.'),
})

const summaryField = z
  .string()
  .max(4000)
  .describe('2–5 sentences: what the PR changes and anything a reviewer should know.')
const riskField = z.object({
  score: z.number().int().min(1).max(10),
  rationale: z.string().max(1000),
})

export const reviewOutputSchema = z.object({
  summary: summaryField,
  risk: riskField,
  findings: z.array(reviewFindingSchema).max(50),
  resolved: z
    .array(z.object({ findingId: z.string().min(1).max(100), reason: z.string().max(500) }))
    .max(200)
    .describe('Previously reported findings (by id) that the changes in this diff fix.'),
})

/** A large review's parts combined (architecture §9.3a): one summary and risk for the whole PR. */
export const combinedSummarySchema = z.object({ summary: summaryField, risk: riskField })

/** The first look (architecture §9.3b): a summary and risk from the diff alone, before the review. */
export const firstLookSchema = z.object({ summary: summaryField, risk: riskField })

export type CombinedSummary = z.infer<typeof combinedSummarySchema>
export type FirstLookOutput = z.infer<typeof firstLookSchema>
export type ReviewFindingOutput = z.infer<typeof reviewFindingSchema>
export type ReviewOutput = z.infer<typeof reviewOutputSchema>
