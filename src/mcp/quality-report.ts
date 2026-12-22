import { z } from 'zod'
import { diagnostics, impacts, intents, issues, needs, signals } from './quality'

const group = z.object({
  traffic: z.enum(['publisher', 'staff', 'other']),
  tool: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/), intent: z.enum(intents).nullable(),
  diagnostic: z.enum(diagnostics).nullish(),
  signal: z.enum(signals), issue: z.enum(issues).nullable(), impact: z.enum(impacts).nullable(),
  need: z.enum(needs).nullable(), calls: z.number().int().positive(), subscriptions: z.number().int().positive(),
  p95Ms: z.number().int().nonnegative(),
})
const summary = z.object({ start: z.string().datetime(), end: z.string().datetime(), groups: z.array(group) })

// Keep observed signals separate from agent judgments. Empty can be correct.
// Distinct subscriptions are meaningful per group only, never add them across groups.
export function qualityReport(input: unknown) {
  const { start, end, groups } = summary.parse(input)
  const other = summarize(groups.filter(g => g.traffic === 'other'))
  const publisher = summarize(groups.filter(g => g.traffic === 'publisher'))
  const staff = summarize(groups.filter(g => g.traffic === 'staff'))
  return {
    start, end, calls: other.calls + publisher.calls + staff.calls,
    feedback: other.feedback + publisher.feedback + staff.feedback,
    other, internal: { publisher, staff },
  }
}

function summarize(groups: z.infer<typeof group>[]) {
  const impact = { blocked: 5, workaround: 3, minor: 1 }
  const count = (rows: typeof groups) => rows.reduce((n, g) => n + g.calls, 0)
  const reports = groups.filter(g => g.issue).map(g => ({
    ...g, score: g.calls * impact[g.impact ?? 'minor'],
  })).sort((a, b) => b.score - a.score || b.subscriptions - a.subscriptions || a.tool.localeCompare(b.tool))
  const observations = groups.filter(g => !g.issue && (g.signal !== 'returned' || g.p95Ms >= 2000))
    .sort((a, b) => b.calls - a.calls || b.p95Ms - a.p95Ms)
  return {
    calls: count(groups), feedback: count(reports),
    bySignal: Object.fromEntries(signals.map(key => [key, count(groups.filter(g => g.signal === key))])),
    byDiagnostic: Object.fromEntries(diagnostics.map(key => [key, count(groups.filter(g => g.diagnostic === key))])),
    byIntent: Object.fromEntries([...intents, null].map(key => [key ?? 'unspecified', count(groups.filter(g => g.intent === key))])),
    reports, observations,
  }
}
