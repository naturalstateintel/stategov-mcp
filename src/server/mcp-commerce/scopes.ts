/**
 * The scope taxonomy for the stateleg-mcp commercial path (AD-7).
 *
 * A scope is the unit a TIER buys: story 1.5 gates a call by asking whether
 * the caller's tier includes the scope its tool declares. This module is the
 * ONE source of truth for that vocabulary — the tools registry
 * (`src/mcp/stateleg-tools.ts`) imports it to declare, the 1.5 gate imports it
 * to check, and `mcp_usage.scope` (deliberately untyped `text` in SQL) is
 * validated against it here rather than in the database.
 *
 * The set is CLOSED. Every member now has at least one tool behind it: `money`
 * went live with story 3.2 (the six `*_money_*` tools over the Arkansas Watch
 * disclosure API) and `amendments` with story 3.3 (`get_bill_version_diff`), so
 * nothing here is reserved any more. The taxonomy was still defined in full while
 * they were pending, which is why a tier's pricing never had to change shape as
 * each one landed.
 *
 * A scope is DECLARED, never derived: nothing may infer one from a tool name,
 * prefix, description, or array position. That is what keeps a newly added
 * tool from silently shipping ungated.
 *
 * KEEP THIS MODULE DEPENDENCY-FREE. `src/mcp/stateleg-tools.ts` imports it and
 * is bundled by esbuild into the standalone `stateleg-mcp` binary. Its siblings
 * here pull in drizzle, `node:crypto` and the DB client; adding an import to
 * this file would drag the whole DB layer into that bundle, and the damage
 * would only show up at deploy time.
 */

/**
 * Closed set (AD-7). Nothing outside this list is a scope.
 *
 * `Object.freeze` is not redundant with `as const`: `as const` is erased at
 * compile time, and this list is the allowlist `isMcpScope` checks untyped
 * values against. In a bundle that skipped the typecheck, a runtime `push`
 * would widen the taxonomy and let an out-of-taxonomy scope validate.
 */
export const MCP_SCOPES = Object.freeze([
  /** The LegiScan-equivalent public record: bills, votes, members, committees. */
  'commodity',
  /**
   * Hearing speech — verbatim timestamped transcripts, keyword search over
   * them, and the discovery path to them.
   *
   * NOT quotes attributed to a member. Since server 3.0.0 (story 3.6) speaker
   * attribution is hearing-level, never turn-level: transcript output carries
   * no speaker identity, and the per-legislator quote tool is retired to an
   * explicit refusal. A pricing page written from this comment must not sell
   * "quotes by member" — the scope sells the record of what was said in a
   * hearing, not who said it.
   */
  'transcripts',
  /**
   * Forward-looking scheduled meetings, their published agendas, AND the
   * revisions to those agendas. An agenda differential is a calendar fact —
   * what an upcoming meeting's agenda says now versus what it said before —
   * so it is priced here rather than under `changes` (story 3.4).
   *
   * What "revisions" actually means today is narrower than the sentence above
   * reads, and a pricing page written from this comment must not overstate it:
   * revisions are served per COMMITTEE, over its UPCOMING meetings inside a
   * bounded forward window, as bills added/removed between the two most recent
   * snapshots. There is no jurisdiction-wide agenda-revision feed and no
   * reorder detection.
   */
  'calendars',
  /**
   * Differential/proactive feeds over the RECORD — what changed between
   * snapshots of bills and their activity. Agenda revisions are NOT here;
   * they belong to `calendars` (see above).
   */
  'changes',
  /**
   * Campaign finance — filers, contributions, donor identities and the
   * recovered-paper reconciliation, over the Arkansas Watch disclosure API (3.2).
   * Lobbying data is NOT in it today.
   */
  'money',
  /** Amendment-level analysis: version-to-version bill-text redlines (3.3). */
  'amendments',
  /**
   * The caller's FIRM workspace: its whip counts in The Whip and its people's
   * clips in The Clip, read and changed as the person whose credential calls.
   * Firm-private by construction, so it is never part of a free grant.
   */
  'firm',
  /**
   * StateGov Clips from chat (server 3.7.0, W106C): find a hearing moment, cut it
   * with the Studio's creative controls, render it and hand back a short-lived
   * signed MP4 link. Acts in clip-api as the person whose credential calls, for a
   * firm member or a solo Pro person on their own account. Split out of `firm`
   * because a solo Pro person has no firm, and `firm` also carries the whip.
   * Never part of a free grant: clip-api also checks the person's own Clips grant.
   */
  'clips',
] as const)

export type McpScope = (typeof MCP_SCOPES)[number]

/**
 * Narrowing guard for values that arrive untyped (bundled code that skipped
 * the typecheck, a DB row, a config file). Callers fail closed on `false`.
 */
export function isMcpScope(value: unknown): value is McpScope {
  return (
    typeof value === 'string' && (MCP_SCOPES as ReadonlyArray<string>).includes(value)
  )
}
