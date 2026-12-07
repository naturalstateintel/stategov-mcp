/**
 * Link 1 of the MCP pipeline (AD-8): authenticate → resolve subscription →
 * gate scope → check rate limit → execute → meter.
 *
 * This module owns the first two links. It takes a raw `Authorization` header
 * and returns either a PRINCIPAL (the identity every later link keys off) or a
 * rejection envelope. It is deliberately HTTP-free so the whole I/O matrix is
 * testable without a socket.
 *
 * Posture:
 *   - FAIL CLOSED. A DB that is unreachable, or a `DATABASE_URL` that is unset,
 *     produces `service_unavailable` — never a served request. There is no
 *     bypass flag, no allowlist, no dev mode; an env-gated "report only" switch
 *     would recreate the open endpoint one misconfiguration away.
 *   - NOTHING IS CACHED. Every request re-reads the credential and its
 *     subscription, so revocation and a lapse both take effect on the very next
 *     call.
 *   - The customer credential rides ONLY on `Authorization: Bearer`. The
 *     internal `x-stateleg-me-token` header is a per-tenant substrate concept
 *     and is never accepted as, nor upgraded to, a customer credential.
 *   - Logs carry `token_prefix` only. The plaintext token never leaves this
 *     function's locals, and never appears in a response.
 */

import { eq } from 'drizzle-orm'

import { getDb } from '../db/client.js'
import { mcpCredentials, mcpSubscriptions } from '../db/schema.js'
import {
  MCP_UNAVAILABLE_RETRY_SECONDS,
  mcpErrorEnvelope,
  mcpErrorStatus,
} from './errors.js'
import { looksLikeToken, sha256Hex, tokenPrefix } from './credentials.js'

import type { Db } from '../db/client.js'
import type { McpErrorCode, McpErrorEnvelope } from './errors.js'

/**
 * Subscription statuses that may serve traffic. Anything else has lapsed.
 *
 * An ALLOWLIST, not a denylist: `past_due`, `canceled`, `unpaid`, `paused`,
 * `incomplete` and every status Stripe adds in the future all lapse by default.
 * A denylist would serve any state we had not thought to enumerate.
 *
 * `trialing` serves because a trial IS the product working — a customer in a
 * Stripe trial has a live subscription and expects a live credential. Frozen
 * because `as const` is erased at compile time and this list is the allowlist.
 */
export const MCP_SERVING_STATUSES = Object.freeze(['active', 'trialing'] as const)

/**
 * How long past `current_period_end` an otherwise-serving row keeps serving.
 *
 * The fail-safe for a DROPPED webhook. AD-16 forbids an inline Stripe call, so
 * without this a lost `customer.subscription.deleted` plus a failing reconcile
 * would serve a canceled customer forever. 48h is deliberately TWO missed
 * 24-hour reconcile sweeps (`MCP_RECONCILE_INTERVAL_HOURS`), so ordinary
 * renewal lag can never lapse a paying customer — Stripe stamps the new period
 * end within seconds of a renewal, and the mirror has two full days to hear
 * about it before anyone is refused.
 *
 * A NULL `current_period_end` is never stale: hand-issued operator credentials
 * have no billing period, and treating "no period" as "expired period" would
 * lock out every interim credential the moment this shipped.
 *
 * It applies ONLY to Stripe-backed rows — see the call site.
 */
export const MCP_PERIOD_END_GRACE_MS = 48 * 60 * 60 * 1000

/**
 * Lapse warnings already emitted, so a lapsed credential in a retry loop logs
 * once instead of once per call and buries the `[mcp-auth]` lines around it.
 *
 * Same shape as `warnedTierKeys` in `stateleg-mcp-handler.ts` and
 * `warnedCapValues` in `rate-limit.ts`: bounded, cleared wholesale rather than
 * LRU-evicted, because this is a log damper and an eventual re-warn on a
 * long-lived process is a feature.
 */
const WARNED_PERIOD_END_KEYS_MAX = 500
const warnedPeriodEndKeys = new Set<string>()

/** Test seam: the damper is process-wide, so a suite must be able to reset it. */
export function resetPeriodEndWarningsForTesting(): void {
  warnedPeriodEndKeys.clear()
}

function shouldWarnOnPeriodEnd(
  subscriptionId: string,
  credentialPrefix: string,
  periodEnd: Date,
): boolean {
  // Keyed on the period end too, so a row that renews and lapses AGAIN warns
  // again rather than being damped forever by the first lapse.
  //
  // And on the TOKEN PREFIX, because the warning names one: several credentials
  // can hang off a single subscription (the ordinary shape for a team), and a
  // subscription-only key would log the first credential's prefix and then damp
  // every other one — pointing an operator at the wrong token with no hint that
  // others are failing too.
  const key = `${subscriptionId}::${credentialPrefix}::${periodEnd.getTime()}`
  if (warnedPeriodEndKeys.has(key)) return false
  if (warnedPeriodEndKeys.size >= WARNED_PERIOD_END_KEYS_MAX) warnedPeriodEndKeys.clear()
  warnedPeriodEndKeys.add(key)
  return true
}

/** Does this status serve? */
function statusServes(status: string): boolean {
  return (MCP_SERVING_STATUSES as ReadonlyArray<string>).includes(status)
}

/**
 * The identity later links consume. `tier` is carried here so story 1.5 gates
 * scope on it and 1.6 rate-limits by it, without re-reading the subscription.
 */
export type McpPrincipal = {
  credentialId: string
  subscriptionId: string
  /** Non-secret. This is the ONLY credential fragment safe to log. */
  tokenPrefix: string
  tier: string
  /**
   * The firm (app `tenants.id`) this credential's subscription is linked to,
   * or null for a standalone subscription. Server-resolved from the same
   * joined read as everything else here; it is the ONLY input that picks
   * whose change feed `get_recent_changes` reads.
   */
  tenantId: string | null
  /**
   * The firm (Clerk org) and the member (Clerk user) behind a per-person
   * credential, and the Clerk instance both ids belong to. Set by the
   * entitlements service for keys minted from an app dashboard or through
   * OAuth; null for the hand-issued keys, which belong to no firm member, and
   * always null on the legacy in-process path. Server-resolved, never taken
   * from the caller.
   */
  clerkOrgId: string | null
  clerkUserId: string | null
  clerkInstance: string | null
}

export type McpAuthResult =
  | {
      ok: true
      principal: McpPrincipal
      /**
       * Set ONLY by the entitlements service, and only as the literal `true`,
       * when it has already read this key's org AI policy (SG-59) and the
       * org allows AI connectors. The MCP then skips its own duplicate read.
       * Never set on the legacy path.
       */
      orgAiPolicyChecked?: true
    }
  | { ok: false; code: McpErrorCode; status: number; body: McpErrorEnvelope }

function reject(code: McpErrorCode): McpAuthResult {
  return {
    ok: false,
    code,
    status: mcpErrorStatus(code),
    // `service_unavailable` is the only code here a client should retry at all,
    // and the customer guide tells it to retry per `retry_after` — so the field
    // has to be there. The limiter's own 503s already carry the same number
    // (`rate-limit.ts`); an envelope without it invites a tight retry loop
    // against the dependency that is already failing.
    body: mcpErrorEnvelope(
      code,
      code === 'service_unavailable' ? { retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS } : {},
    ),
  }
}

/**
 * Extract the token from an `Authorization` header value.
 *
 * Anything that is not exactly the `Bearer` scheme (case-insensitive, per
 * RFC 7235) followed by a non-empty token is treated as ABSENT — a wrong
 * scheme is not a more informative failure than no header at all.
 */
export function parseBearerToken(
  authorizationHeader: string | Array<string> | null | undefined,
): string | null {
  const raw = Array.isArray(authorizationHeader)
    ? authorizationHeader[0]
    : authorizationHeader
  if (typeof raw !== 'string') return null
  const match = /^bearer[ \t]+(\S+)[ \t]*$/i.exec(raw.trim())
  return match ? match[1] : null
}

export type AuthenticateOptions = {
  /**
   * Stamp `last_used_at` on success. Default true. The MCP handler passes
   * false and stamps with `touchCredentialLastUsed` only once every later
   * pre-transport check (the org AI policy, SG-59) has let the call through,
   * so a refused call never reads as a use of the key.
   */
  touchLastUsed?: boolean
}

/**
 * Stamp a credential's `last_used_at`.
 *
 * Best effort ONLY: `last_used_at` is operational telemetry, so a failed
 * stamp must never turn an authorized request into a rejection. Awaited (not
 * fire-and-forget) by its callers so the write cannot outlive a short-lived
 * process.
 */
export async function touchCredentialLastUsed(
  credentialId: string,
  credentialPrefix: string,
  db?: Db,
): Promise<void> {
  try {
    const handle = db ?? getDb()
    await handle
      .update(mcpCredentials)
      .set({ lastUsedAt: new Date() })
      .where(eq(mcpCredentials.id, credentialId))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(
      `[mcp-auth] last_used_at stamp failed (prefix=${credentialPrefix}):`,
      message,
    )
  }
}

/**
 * Authenticate one request.
 *
 * Ordering is deliberate: a REVOKED credential is reported as revoked even if
 * its subscription has also lapsed, because revocation is the credential-level
 * fact its holder needs to act on. An unknown token and a missing header
 * return the identical code and message so a probe learns nothing.
 */
export async function authenticateMcpRequest(
  authorizationHeader: string | Array<string> | null | undefined,
  db?: Db,
  options: AuthenticateOptions = {},
): Promise<McpAuthResult> {
  const token = parseBearerToken(authorizationHeader)
  if (!token) return reject('unauthenticated')

  // Shape check BEFORE the database and before anything is logged. Two reasons,
  // both of which matter on a public endpoint with no rate limit yet (1.6):
  // anonymous garbage cannot be turned into unbounded Postgres lookups, and
  // a foreign secret sent here by mistake never reaches a log line as a
  // 14-character "prefix". Same code and message as an unknown token, so a
  // probe still learns nothing.
  if (!looksLikeToken(token)) return reject('unauthenticated')

  const prefix = tokenPrefix(token)

  let row:
    | {
        credentialId: string
        subscriptionId: string
        tokenPrefix: string
        revokedAt: Date | null
        tier: string
        status: string
        currentPeriodEnd: Date | null
        stripeSubscriptionId: string | null
        tenantId: string | null
      }
    | undefined
  try {
    const handle = db ?? getDb()
    // ONE joined read: credential + its subscription. Splitting this into two
    // round-trips would let a subscription flip between them.
    const rows = await handle
      .select({
        credentialId: mcpCredentials.id,
        subscriptionId: mcpCredentials.subscriptionId,
        tokenPrefix: mcpCredentials.tokenPrefix,
        revokedAt: mcpCredentials.revokedAt,
        tier: mcpSubscriptions.tier,
        status: mcpSubscriptions.status,
        // Selected in the SAME read, not a second round trip: the period-end
        // fail-safe below has to be free, because it runs on every call.
        currentPeriodEnd: mcpSubscriptions.currentPeriodEnd,
        // Same read again: the fail-safe needs to know whether Stripe has ever
        // heard of this row. See its call site.
        stripeSubscriptionId: mcpSubscriptions.stripeSubscriptionId,
        // Same read again: the firm link that scopes the change feed.
        tenantId: mcpSubscriptions.tenantId,
      })
      .from(mcpCredentials)
      .innerJoin(
        mcpSubscriptions,
        eq(mcpCredentials.subscriptionId, mcpSubscriptions.id),
      )
      .where(eq(mcpCredentials.tokenHash, sha256Hex(token)))
      .limit(1)
    row = rows.at(0)
  } catch (err) {
    // Never log the token. The prefix is enough to correlate with a row.
    const message = err instanceof Error ? err.message : String(err)
    console.error(
      `[mcp-auth] credential lookup failed (prefix=${prefix}):`,
      message,
    )
    return reject('service_unavailable')
  }

  if (!row) return reject('unauthenticated')
  if (row.revokedAt) return reject('credential_revoked')
  if (!statusServes(row.status)) return reject('subscription_lapsed')

  // The dropped-webhook fail-safe. A STRIPE-BACKED row can only sit at a
  // serving status with a long-past period end if Stripe told us something we
  // never heard, so the safe reading is that it lapsed. Same code and message
  // as any other lapse: the customer's action ("restore the subscription") is
  // identical, and the distinction is ours to see in the logs, not theirs to
  // debug.
  //
  // `stripe_subscription_id` is REQUIRED for this to fire. The fail-safe exists
  // to cover a dropped webhook, and a row Stripe has never heard of cannot have
  // dropped webhooks — nor can the reconcile sweep repair it (it skips exactly
  // these rows). Without this guard a hand-issued operator credential given any
  // period end is locked out PERMANENTLY, with nothing in the system able to
  // undo it.
  if (
    row.stripeSubscriptionId &&
    row.currentPeriodEnd &&
    row.currentPeriodEnd.getTime() + MCP_PERIOD_END_GRACE_MS < Date.now()
  ) {
    if (shouldWarnOnPeriodEnd(row.subscriptionId, row.tokenPrefix, row.currentPeriodEnd)) {
      console.warn(
        `[mcp-auth] lapsing ${row.subscriptionId} (prefix=${row.tokenPrefix}): status=${row.status} ` +
          `but current_period_end ${row.currentPeriodEnd.toISOString()} is past the ` +
          `${MCP_PERIOD_END_GRACE_MS / 3_600_000}h grace — a webhook was probably dropped.`,
      )
    }
    return reject('subscription_lapsed')
  }

  if (options.touchLastUsed !== false) {
    await touchCredentialLastUsed(row.credentialId, row.tokenPrefix, db)
  }

  return {
    ok: true,
    principal: {
      credentialId: row.credentialId,
      subscriptionId: row.subscriptionId,
      tokenPrefix: row.tokenPrefix,
      tier: row.tier,
      tenantId: row.tenantId ?? null,
      clerkOrgId: null,
      clerkUserId: null,
      clerkInstance: null,
    },
  }
}
