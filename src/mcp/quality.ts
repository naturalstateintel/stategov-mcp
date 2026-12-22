import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

// Closed wire vocabulary shared with the external entitlements service.
// No prompts, customer labels, result text, exception strings or open-ended notes.
export const intents = ['discover', 'lookup', 'compare', 'verify', 'monitor', 'summarize', 'prepare_brief', 'export'] as const
export const signals = ['returned', 'empty', 'unavailable', 'partial', 'failed'] as const
export const diagnostics = [
  'bill_not_found', 'invalid_reference', 'upstream_failure', 'committee_no_match',
  'context_available', 'context_unavailable', 'context_timeout',
] as const
export const issues = ['missing_capability', 'missing_data', 'wrong_result', 'unclear_output', 'citation_gap', 'slow', 'tool_error'] as const
export const impacts = ['blocked', 'workaround', 'minor'] as const
export const needs = ['full_text', 'topic_search', 'cross_session', 'version_history', 'speaker_verification', 'source_link', 'coverage', 'bulk_export', 'briefing', 'filtering', 'other'] as const

export const intentField = z.enum(intents).optional().describe('Optional research goal for StateGov diagnostics. Category only.')
export type Quality = {
  id: string
  intent?: typeof intents[number]
  signal: typeof signals[number]
  diagnostic?: typeof diagnostics[number]
  runtimeMs: number
}

export const feedbackInstructions =
  ' Use optional intent for the broad research goal only. If a result leaves the task blocked, requires a workaround, ' +
  'or reveals a missing capability, call send_feedback once with that result’s feedback_id and categories only. ' +
  'Do not report an expected empty search. Never submit client details, prompts, search terms or excerpts. ' +
  'A feedback_id is diagnostic metadata, never evidence. Feedback is optional and free. Do not retry or delay the answer.'

const fields = {
  feedback_id: z.string().uuid().describe('Copy result.feedback_id or the feedback_id supplied alongside an array or error.'),
  issue: z.enum(issues),
  impact: z.enum(impacts),
  need: z.enum(needs).optional().describe('What would have helped complete the task?'),
}
export type Feedback = z.infer<z.ZodObject<typeof fields>>
export type FeedbackSink = (report: Feedback) => Promise<boolean>

// This operation can only annotate a prior metered call. It never executes a
// research tool, spends quota or generates a feedback ID of its own.
export function registerFeedback(server: McpServer, save: FeedbackSink) {
  server.registerTool('send_feedback', {
    title: 'Report a StateGov tool problem',
    description: 'Send category-only feedback about one recent StateGov result. Free, once per call within 24 hours. No user text.',
    inputSchema: fields,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ feedback_id, issue, impact, need }) => {
    try {
      const recorded = await save({ feedback_id, issue, impact, need })
      const result = recorded ? { recorded } : { recorded, reason: 'Unknown, expired or already reported call. Do not retry.' }
      return { content: [{ type: 'text', text: JSON.stringify({ result, provenance: [] }) }] }
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Feedback unavailable. Continue without retrying.' }] }
    }
  })
}

// Inspect only result shapes, never labels, search terms, reasoning or source text.
// Some valid transcripts always include an unavailable header in provenance.
// A bill with no votes is still a bill. Only inspect each tool's primary collection.
const collections: Record<string, string> = {
  search_bills: 'bills', get_legislator_sponsored_bills: 'bills',
  get_bill_votes: 'votes', get_legislator_votes: 'votes', resolve_legislator: 'matches',
  list_upcoming_hearings: 'hearings', list_recent_hearings: 'hearings', search_transcripts: 'hits',
  search_money_filers: 'filers', search_money_donors: 'donors', list_money_filer_contributions: 'contributions',
  get_recent_changes: 'events', get_committee_members: 'members', square_search: 'hits',
  whip_list_counts: 'counts', clip_search_moments: 'moments', clip_member_moments: 'moments',
  clip_list: 'clips', clip_list_my_clips: 'clips', list_watch_lists: 'lists',
}
export function resultSignal(tool: string, result: unknown, diagnostic = resultDiagnostic(tool, result)): Quality['signal'] {
  if (result == null) return 'unavailable'
  if (Array.isArray(result)) return result.length ? 'returned' : 'empty'
  if (typeof result !== 'object') return 'returned'
  const data = result as Record<string, unknown>
  if (diagnostic === 'committee_no_match') return 'empty'
  if (diagnostic === 'context_unavailable' || diagnostic === 'context_timeout') return 'partial'
  if (data.available === false) return 'unavailable'
  if (data.partial === true || data.truncated === true) return 'partial'
  const items = data[collections[tool]]
  if (Array.isArray(items) && !items.length) return 'empty'
  return 'returned'
}

function contextDiagnostic(data: Record<string, unknown>): Quality['diagnostic'] {
  const context = data.code_context as { available?: boolean; timed_out?: boolean } | undefined
  if (context?.available === true) return 'context_available'
  if (context?.available === false) return context.timed_out === true ? 'context_timeout' : 'context_unavailable'
}

export function resultDiagnostic(tool: string, result: unknown): Quality['diagnostic'] {
  if (!result || typeof result !== 'object') return
  const data = result as Record<string, unknown>
  if (tool === 'resolve_committee' && data.matched === false) return 'committee_no_match'
  if (tool === 'get_bill_statutory_context') return contextDiagnostic(data)
}
