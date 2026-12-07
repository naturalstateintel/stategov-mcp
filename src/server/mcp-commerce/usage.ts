/**
 * Link 6 of the MCP pipeline (AD-8) — the usage row.
 *
 * Metering is ATTEMPTED unconditionally by design: a REJECTED call is recorded
 * too, so out-of-tier probing normally leaves a trail and usage reports show why
 * traffic was refused. It is best-effort, not an audit guarantee — the insert
 * below is swallowed on failure (and the caller bounds how long it waits), so a
 * DB outage means a probe that IS invisible. All three terminal paths now write
 * through here — scope rejection (1.5), rate-limit rejection (1.6), and the
 * settled execution (2.3) — and they are mutually exclusive, so an
 * authenticated tool call produces exactly one row.
 *
 * WRITE ONLY. Nothing here increments a counter or maintains a total; totals
 * are derived at read time in `usage-report.ts` (AD-20).
 *
 * Metering NEVER changes an outcome. The insert is best-effort: a failure is
 * logged and swallowed, because turning a served rejection into a 500 would
 * hand the caller a worse answer than the one the gate already decided on.
 * Logs carry the credential id (a non-secret uuid) only — never a token.
 */

import { getDb } from '../db/client.js'
import { mcpUsage } from '../db/schema.js'

import type { Db } from '../db/client.js'
import type { McpErrorCode } from './errors.js'
import type { McpScope } from './scopes.js'

/**
 * Mirrors the `mcp_usage_outcome_ck` check constraint in the type system: a
 * rejection must name its code, a success must not carry one. The DB is still
 * the enforcer, but a violation should fail to compile rather than fail on
 * insert, where it would be swallowed.
 */
export type McpUsageEntry = {
  credentialId: string
  subscriptionId: string
  tool: string
  scope: McpScope
} & (
  | { outcome: 'ok'; errorCode?: never }
  | { outcome: 'rejected'; errorCode: McpErrorCode }
)

/** Insert one usage row. Resolves even when the write fails. */
export async function recordMcpUsage(entry: McpUsageEntry, db?: Db): Promise<void> {
  try {
    const handle = db ?? getDb()
    await handle.insert(mcpUsage).values({
      credentialId: entry.credentialId,
      subscriptionId: entry.subscriptionId,
      tool: entry.tool,
      scope: entry.scope,
      outcome: entry.outcome,
      errorCode: entry.errorCode ?? null,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Carry the whole row's identifying fields (all non-secret: two uuids, a
    // tool name, a scope, an outcome). During an outage this log line is the
    // ONLY record the lost row ever had, so it has to be enough to reconstruct
    // who was refused and for what — the credential id alone is not.
    console.error(
      `[mcp-usage] usage insert failed (credential=${entry.credentialId}, ` +
        `subscription=${entry.subscriptionId}, tool=${entry.tool}, scope=${entry.scope}, ` +
        `outcome=${entry.outcome}${entry.errorCode ? `, error=${entry.errorCode}` : ''}):`,
      message,
    )
  }
}
