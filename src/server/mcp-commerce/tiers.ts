/**
 * Link 3 of the MCP pipeline (AD-8): authenticate → resolve subscription →
 * **gate scope** → check rate limit → execute → meter.
 *
 * One place decides what a tier reaches. The tier itself is server-resolved
 * (`McpPrincipal.tier`, read from `mcp_subscriptions`) and never arrives from a
 * header, a tool argument, or any other client input.
 *
 * FAIL CLOSED is the whole posture: `scopesForTier` answers with an EMPTY set
 * for an absent, blank, or unrecognized tier. There is no default-allow and no
 * "unknown tier means free" — a subscription row carrying a typo must lock its
 * holder out, not silently hand them the free catalog.
 *
 * The grants below are frozen RECORDS, and nothing mutable ever leaves this
 * module: `Object.freeze` on a `Set` does not stop `.add()`, so handing out a
 * shared set would let one stray `.add()` anywhere in-process permanently widen
 * the paid catalog. `tierAllowsScope` reads the frozen record directly and
 * `scopesForTier` allocates a fresh Set per call, so a caller can only mutate
 * its own copy.
 *
 * KEEP THIS MODULE DEPENDENCY-FREE, same as `scopes.ts` and for the same
 * reason: `src/mcp/stateleg-tools.ts` imports it and is bundled by esbuild into
 * the standalone `stateleg-mcp` binary, while its siblings here pull in
 * drizzle, `node:crypto` and the DB client. Type-only imports are erased, so
 * `import type { McpScope }` is safe; a value import of `MCP_SCOPES` would not
 * be. That is why the builder grant is spelled out below instead of derived.
 */

import type { McpScope } from './scopes.js'

/**
 * The two tiers, and the only values `issue-mcp-credential.ts` writes (AD-7).
 * Frozen for the same reason `MCP_SCOPES` is: `as const` is erased at compile
 * time, and this list is the allowlist `isMcpTier` checks untyped values
 * against.
 */
export const MCP_TIERS = Object.freeze(['free', 'builder'] as const)

export type McpTier = (typeof MCP_TIERS)[number]

/** Narrowing guard for a tier that arrives untyped (a DB row, a bundle). */
export function isMcpTier(value: unknown): value is McpTier {
  return typeof value === 'string' && (MCP_TIERS as ReadonlyArray<string>).includes(value)
}

/**
 * The grants, as `Record`s keyed by scope rather than arrays.
 *
 * Builder is `Record<McpScope, true>` on purpose: adding a seventh scope to the
 * taxonomy stops compiling here until someone decides whether builder buys it.
 * Free is `Partial`, and its two members are fixed by AD-7.
 *
 * `transcripts` is granted WHOLE, not as a discovery affordance. The scope's
 * cheapest member (`list_recent_hearings`) is the only path to a transcript id,
 * so free would be unusable without it — but the same scope also carries
 * `search_transcripts` and `get_hearing_transcript`, so free reaches full
 * transcript search and the complete verbatim text of any recorded hearing.
 * That is the AD-7 position, stated plainly here because the giveaway is larger
 * than "discovery" implies; a narrower free tier means SPLITTING the scope, not
 * editing this record.
 *
 * What the scope no longer includes, as of server 3.0.0 (story 3.6): quotes
 * attributed to a member. `get_legislator_quotes` is retired to an explicit
 * refusal and transcript output carries no speaker identity, because attribution
 * is hearing-level and never turn-level. The grant did not change — free reaches
 * the same scope it always did — but the CAPABILITY behind it is narrower, so
 * this record must not keep pricing "quote extraction" that is not served.
 */
const BUILDER_GRANT: Readonly<Record<McpScope, true>> = Object.freeze({
  commodity: true,
  transcripts: true,
  calendars: true,
  changes: true,
  // `money` and `amendments` now have tools behind them (stories 3.2 and 3.3), so
  // these two lines went from a priced promise to a served one. No edit was needed
  // for that to happen — which is the point of granting a SCOPE rather than a tool
  // list: the grant is written once here, and a new tool that declares an
  // already-granted scope is reachable the moment it registers.
  money: true,
  amendments: true,
  // The firm workspace (Whip and Clip from chat, server 3.1.0). A firm's own
  // data, reached only with a credential tied to that firm.
  firm: true,
  // StateGov Clips from chat (server 3.7.0). Pro and Enterprise both resolve to
  // builder, so this is "Pro and up". clip-api checks the person's own grant too.
  clips: true,
})

const FREE_GRANT: Readonly<Partial<Record<McpScope, true>>> = Object.freeze({
  commodity: true,
  transcripts: true,
})

// Frozen record per tier, and a frozen array of its keys so `scopesForTier` can
// build a fresh Set without re-deriving the key list on every call. A record
// freeze actually holds (unlike a Set freeze), so this is the durable copy.
const TIER_GRANTS: Readonly<Record<McpTier, Readonly<Partial<Record<McpScope, true>>>>> =
  Object.freeze({
    free: FREE_GRANT,
    builder: BUILDER_GRANT,
  })

// Filtered on `=== true`, the SAME test `tierAllowsScope` applies, so the two
// answers cannot diverge: a grant key added with `undefined`/`false` (a partial
// edit, a merge artifact) must not show up in `scopesForTier` as a scope the
// gate would then deny.
function grantedScopes(
  grant: Readonly<Partial<Record<McpScope, true>>>,
): ReadonlyArray<McpScope> {
  return Object.freeze(
    (Object.keys(grant) as Array<McpScope>).filter((scope) => grant[scope] === true),
  )
}

const TIER_SCOPE_LISTS: Readonly<Record<McpTier, ReadonlyArray<McpScope>>> = Object.freeze({
  free: grantedScopes(FREE_GRANT),
  builder: grantedScopes(BUILDER_GRANT),
})

/**
 * The scopes a tier reaches. Anything not in `MCP_TIERS` — including
 * `undefined` and `''` — reaches nothing.
 *
 * A FRESH set every call, including the empty one: a shared instance could be
 * `.add()`ed to by any caller, and every later call would inherit the widening.
 */
export function scopesForTier(tier: string | undefined | null): ReadonlySet<McpScope> {
  return new Set<McpScope>(isMcpTier(tier) ? TIER_SCOPE_LISTS[tier] : [])
}

/**
 * The gate predicate. `scope` is the tool's DECLARED scope (AD-6), never one
 * inferred from a tool name.
 *
 * Reads the frozen grant record directly rather than going through
 * `scopesForTier`, so the hot path allocates nothing and cannot be influenced
 * by whatever a caller did to a set it was handed.
 */
export function tierAllowsScope(
  tier: string | undefined | null,
  scope: McpScope,
): boolean {
  if (!isMcpTier(tier)) return false
  return TIER_GRANTS[tier][scope] === true
}

/**
 * The commercial plan ladder (`free` / `pro` / `enterprise`) as the scope gate
 * sees it. Plans are a billing and app concept owned by the external entitlements
 * service; the MCP never receives a plan name on the wire. external resolves every
 * paid plan to the `builder` tier before it reaches `McpPrincipal.tier`:
 *
 *   - `pro` ($297/mo): a Pro Stripe price is in external's builder allowlist
 *     (`STRIPE_PRO_PRICE_IDS`), so the subscription mirrors as `builder`.
 *     Legacy Builder subscribers are Pro.
 *   - `enterprise`: a firm with an active org grant mints member credentials
 *     at tier `builder` (external `org-credentials.ts`).
 *   - `free`: tier `free`, the two AD-7 scopes and the daily call cap.
 *
 * So Pro and Enterprise reach every scope and are uncapped, through the same
 * `builder` grant and cap that existing customers already use. The raw strings
 * `pro` and `enterprise` are NOT tiers: arriving as `principal.tier` they fail
 * closed like any other unknown value, which keeps a mis-wired caller from
 * minting reach.
 */
export const MCP_TIER_FOR_PLAN: Readonly<Record<'free' | 'pro' | 'enterprise', McpTier>> = Object.freeze({
  free: 'free',
  pro: 'builder',
  enterprise: 'builder',
})
