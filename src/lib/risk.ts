// The pull request risk score (1–10) in the three words people read at a glance, on GitHub and in
// squash. The number stays the stored value; the level is always derived from it here.

export const RISK_LEVELS = ['low', 'medium', 'high'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

export const RISK_LEVEL_LABELS: Record<RiskLevel, string> = {
  low: 'Low risk',
  medium: 'Medium risk',
  high: 'High risk',
}

/** A score as stored or as a model gave it, as a whole number from 1 to 10. */
export function clampRisk(score: number): number {
  return Math.min(10, Math.max(1, Math.round(score)))
}

/** 1–3 low, 4–6 medium, 7–10 high. */
export function riskLevel(score: number): RiskLevel {
  const s = clampRisk(score)
  if (s <= 3) return 'low'
  if (s <= 6) return 'medium'
  return 'high'
}
