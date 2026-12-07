/**
 * Link 4 of the MCP pipeline (AD-8): authenticate → resolve subscription →
 * gate scope → **check rate limit** → execute → meter.
 *
 * Durable, per-credential, fixed UTC calendar-day windows in `mcp_rate_windows`
 * (AD-14). NOT `src/server/rate-limit.ts` — that limiter is in-memory, so it
 * resets on every deploy and counts differently in every replica. Nothing on
 * the MCP path may import it (a static test in `__tests__/rate-limit.test.ts`
 * enforces that).
 *
 * Posture:
 *   - ONE STATEMENT tests and increments (AD-18). The cap lives in the
 *     `DO UPDATE … WHERE call_count < $cap` predicate, so two concurrent calls
 *     at `cap - 1` serialize on the row lock and exactly one gets a `RETURNING`
 *     row. Zero rows back means "at cap". Never read-then-write, and never a
 *     confirming `SELECT` afterwards — either reintroduces the race.
 *   - FIXED WINDOW, never rolling: the key is a UTC calendar date, so a client
 *     can predict its own reset instant instead of guessing at a sliding one.
 *   - NO REFUND. The call is consumed at admission; an execution that throws
 *     afterwards stays counted. A refund path would be a second write that can
 *     itself fail, and a failed refund is indistinguishable from abuse.
 *   - FAIL CLOSED. A DB error refuses the call with `service_unavailable`. An
 *     admit-on-failure would make "break the database" the way past the cap.
 *   - UNCAPPED IS STILL METERED. Builder has no cap, but its window row is
 *     still incremented, so usage is visible before billing exists (epic 2).
 */

import { sql } from 'drizzle-orm'

import { getDb } from '../db/client.js'
import { mcpRateWindows } from '../db/schema.js'
import { MCP_UNAVAILABLE_RETRY_SECONDS } from './errors.js'
import { isMcpTier } from './tiers.js'

import type { Db } from '../db/client.js'
import type { McpErrorCode } from './errors.js'
import type { McpScope } from './scopes.js'
import type { McpTier } from './tiers.js'

/**
 * The free tier's daily call cap.
 *
 * A pricing call, not an engineering one, so it is env-overridable
 * (`MCP_FREE_DAILY_CALL_CAP`) and can be changed without a deploy of this
 * module. This constant is the DEFAULT; `dailyCapForTier` re-reads the env on
 * every call so a change takes effect without a restart.
 */
export const MCP_FREE_DAILY_CALL_CAP = 250

/**
 * `call_count` is `integer` (int4), so a cap above this would make the SQL
 * parameter itself out of range and 503 the whole free tier on every call. A
 * fat-fingered override is clamped, never passed through.
 */
const MAX_CAP = 2_147_483_647

/**
 * Accepted override shapes: plain decimal digits, optionally fractional.
 *
 * `Number()` alone would silently honour `0x10` as 16 and `1e3` as 1000 — a
 * fat-fingered or shell-mangled value that reads as a legitimate cap and
 * throttles the free tier by an order of magnitude with no warning. Anything
 * outside this shape is treated as a broken config and warned about.
 */
const CAP_LITERAL_RE = /^\d+(\.\d+)?$/

/** Env values already warned about, so a bad value logs once, not per call. */
const WARNED_CAP_VALUES_MAX = 20
const warnedCapValues = new Set<string>()

/** Test seam: the damper is process-wide, so a suite has to be able to clear it. */
export function resetCapWarningsForTesting(): void {
  warnedCapValues.clear()
}

/**
 * Resolve the configured free cap.
 *
 * An unparseable or non-positive override falls back to the default rather
 * than being honoured: `MCP_FREE_DAILY_CALL_CAP=0` (or `''`, or `abc`) most
 * likely means a broken deploy config, and treating it literally would either
 * lock every free credential out or — worse, if it were read as "no cap" —
 * silently hand out the paid tier. A fractional value is floored.
 */
export function freeDailyCallCap(): number {
  const raw = process.env.MCP_FREE_DAILY_CALL_CAP
  if (raw === undefined || raw.trim() === '') return MCP_FREE_DAILY_CALL_CAP
  const trimmed = raw.trim()
  const parsed = CAP_LITERAL_RE.test(trimmed) ? Number(trimmed) : Number.NaN
  if (!Number.isFinite(parsed) || parsed < 1) {
    if (!warnedCapValues.has(raw)) {
      if (warnedCapValues.size >= WARNED_CAP_VALUES_MAX) warnedCapValues.clear()
      warnedCapValues.add(raw)
      console.warn(
        `[mcp-rate-limit] ignoring invalid MCP_FREE_DAILY_CALL_CAP=${JSON.stringify(raw)} — ` +
          `using the default of ${MCP_FREE_DAILY_CALL_CAP}.`,
      )
    }
    return MCP_FREE_DAILY_CALL_CAP
  }
  return Math.min(Math.floor(parsed), MAX_CAP)
}

/**
 * The cap per KNOWN tier, as a resolver (the free cap is env-derived, so it
 * cannot be a frozen literal).
 *
 * `Record<McpTier, …>` on purpose, mirroring `BUILDER_GRANT` in `tiers.ts`:
 * adding a third tier to `MCP_TIERS` stops compiling here until someone decides
 * what it costs. Without it a future paid tier would silently inherit the free
 * cap and throttle a paying customer at a volume they never bought.
 */
const TIER_CAPS: Readonly<Record<McpTier, () => number | null>> = Object.freeze({
  free: freeDailyCallCap,
  builder: () => null,
})

/**
 * The cap for a tier: a number, or `null` for uncapped.
 *
 * An UNRECOGNIZED tier gets the free cap, not `null`. It never reaches here in
 * practice — the 1.5 scope gate already refuses every tool for a tier outside
 * `MCP_TIERS` — but if that ever changes, the safe wrong answer is "capped
 * like free", never "uncapped like the paid tier".
 */
export function dailyCapForTier(tier: string | undefined | null): number | null {
  return isMcpTier(tier) ? TIER_CAPS[tier]() : freeDailyCallCap()
}

/** The window key: a UTC calendar date, `YYYY-MM-DD` (AD-14). */
export function utcWindowDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/**
 * The reset instant: 00:00:00Z of the day AFTER the one `now` falls in.
 *
 * Derived from the calendar date, not from `now + 24h`, because the window key
 * is the calendar date — a caller told to wait 24h from a 23:59Z rejection
 * would come back a whole day after its window actually reset.
 */
export function nextUtcMidnight(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
  )
}

export type McpRateLimitDecision =
  | { allowed: true }
  | {
      allowed: false
      code: Extract<McpErrorCode, 'rate_limited' | 'service_unavailable'>
      message?: string
      retryAfter?: number
      scope?: McpScope
    }

export type McpRateLimitInput = {
  credentialId: string
  /** The SERVER-RESOLVED tier (`McpPrincipal.tier`), never client input. */
  tier: string | undefined | null
  /** The refused tool's declared scope, echoed back in the envelope (AD-15). */
  scope: McpScope
  /** Injectable clock, so the window/reset math is testable at a boundary. */
  now?: Date
}

/**
 * Consume one call from this credential's window.
 *
 * The capped and uncapped paths differ ONLY by the `setWhere` predicate, so
 * builder traffic runs the exact same durable counter free traffic does.
 */
export async function consumeMcpRateWindow(
  input: McpRateLimitInput,
  db?: Db,
): Promise<McpRateLimitDecision> {
  const now = input.now ?? new Date()
  // An Invalid Date would make `utcWindowDate` throw a RangeError out of this
  // function instead of answering. Every other failure here is a DECISION, and
  // a limiter that cannot answer refuses — so this one is too.
  if (Number.isNaN(now.getTime())) {
    console.error(
      `[mcp-rate-limit] invalid clock for the window key ` +
        `(credential=${input.credentialId}) — refusing the call.`,
    )
    return {
      allowed: false,
      code: 'service_unavailable',
      retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS,
      scope: input.scope,
    }
  }
  const windowDate = utcWindowDate(now)
  const cap = dailyCapForTier(input.tier)

  let admitted: boolean
  try {
    const handle = db ?? getDb()
    // INSERT … VALUES ($credentialId, $windowDate, 1, now())
    // ON CONFLICT (credential_id, window_date)
    // DO UPDATE SET call_count = mcp_rate_windows.call_count + 1, updated_at = now()
    //   [WHERE mcp_rate_windows.call_count < $cap]
    // RETURNING call_count;
    //
    // The qualified `mcp_rate_windows.call_count` on the right of the SET and
    // in the WHERE is the EXISTING row (Postgres `ON CONFLICT` semantics) —
    // that is what makes the test and the increment one statement.
    const rows = await handle
      .insert(mcpRateWindows)
      .values({ credentialId: input.credentialId, windowDate, callCount: 1 })
      .onConflictDoUpdate({
        target: [mcpRateWindows.credentialId, mcpRateWindows.windowDate],
        set: {
          callCount: sql`${mcpRateWindows.callCount} + 1`,
          updatedAt: sql`now()`,
        },
        ...(cap === null ? {} : { setWhere: sql`${mcpRateWindows.callCount} < ${cap}` }),
      })
      // Unprojected: the `Db` union (node-postgres | pglite) collapses
      // `.returning()` to its no-argument overload, and the decision reads the
      // ROW COUNT, not the value — zero rows back is the refusal. Widening the
      // projection changes nothing about that.
      .returning()
    admitted = rows.length > 0
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Credential id only (a non-secret uuid) — never a token. Fail closed:
    // a limiter that cannot answer refuses, it does not admit.
    console.error(
      `[mcp-rate-limit] window consume failed (credential=${input.credentialId}, ` +
        `window=${windowDate}):`,
      message,
    )
    return {
      allowed: false,
      code: 'service_unavailable',
      retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS,
      scope: input.scope,
    }
  }

  // `cap === null` is belt-and-braces: the uncapped statement has no predicate
  // to fail, so it always returns a row. Keeping the check here means a future
  // change to that statement can never produce an "uncapped, but refused"
  // answer whose message names a cap that does not exist.
  if (admitted || cap === null) return { allowed: true }

  const reset = nextUtcMidnight(now)
  const retryAfter = Math.max(1, Math.ceil((reset.getTime() - now.getTime()) / 1000))
  return {
    allowed: false,
    code: 'rate_limited',
    // Names the limit AND the reset instant, so an agent backs off until a real
    // moment instead of retrying blindly (AD-15).
    message:
      `Daily call limit of ${cap} reached for this credential. ` +
      `Resets ${reset.toISOString()} (UTC).`,
    retryAfter,
    scope: input.scope,
  }
}
