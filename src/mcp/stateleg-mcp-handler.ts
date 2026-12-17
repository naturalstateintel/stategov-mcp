/**
 * StateLeg MCP server — request handler.
 *
 * Extracted from `stateleg-mcp.ts` so the served behaviour is testable: the
 * entrypoint calls `listen()` on import, which a test cannot do. This module
 * builds a plain node `http` request listener and owns CORS, `/health`, the
 * RFC 9728 protected-resource document, routing, AUTHENTICATION and the
 * per-request MCP transport. The entrypoint does nothing but assert its env
 * and bind a port.
 *
 * Pipeline order is fixed (AD-8): authenticate → resolve subscription → gate
 * scope → check rate limit → execute → meter. The first two run BEFORE an
 * `McpServer` or a transport is constructed, so an unauthenticated caller
 * cannot reach a tool, cannot enumerate the tool list, and cannot even complete
 * `initialize`. The scope gate itself lives one layer down, in the per-tool
 * callback (the SDK parses JSON-RPC internally, so no tool name is visible
 * here); this module supplies it the principal's tier and the usage sink.
 *
 * Stateless: a fresh McpServer + transport per request — no session state,
 * read-only. Tenant identity is RESOLVED PER REQUEST (see TENANT_TOKEN_HEADER)
 * and is a separate, INTERNAL concept from the customer credential: it is never
 * accepted in place of `Authorization: Bearer`.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { and, eq, inArray } from 'drizzle-orm'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

import { getDb } from '../server/db/client.js'
import { mcpCredentials, watchlists } from '../server/db/schema.js'
import {
  MCP_CREDENTIAL_HELP_URL,
  MCP_UNAVAILABLE_RETRY_SECONDS,
  mcpErrorEnvelope,
  mcpErrorStatus,
  mcpJsonRpcRejection,
} from '../server/mcp-commerce/errors.js'
import { MCP_SCOPES } from '../server/mcp-commerce/scopes.js'
import { isMcpTier } from '../server/mcp-commerce/tiers.js'
import { listWatchlistLabels } from '../server/stateleg-follows-labels.js'
import {
  AI_CONNECTORS_BLOCKED_DESCRIPTION,
  POLICY_CACHE_CONTROL,
  checkOrgAiConnectorsPolicy,
  orgAiPolicyEnforced,
} from '../server/org-ai-policy.js'
import {
  aiConnectorsBlockedAuth,
  callEntitlementsService,
  entitlementsMode,
  gateAuthenticate,
  gateConsume,
  gateTouchLastUsed,
  gateUsage,
  probeEntitlementsService,
} from './entitlements-gate'
import { demoPolicy } from './demo-policy'
import { handleOAuthRequest, isOAuthPath, oauthEnabled } from './oauth'
import { feedbackInstructions } from './quality'
import { registerStatelegPrompts } from './prompts'
import {
  SERVER_INFO,
  SERVER_INSTRUCTIONS,
  TOOL_DEFS,
  registerStatelegTools,
} from './stateleg-tools'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { McpAuthResult, McpPrincipal } from '../server/mcp-commerce/authenticate.js'
import type { StatelegToolContext } from './stateleg-tools'

export const DEFAULT_MCP_PORT = 8765
export const DEFAULT_MCP_PATH = '/mcp'

export function mcpPort(): number {
  return Number(process.env.STATELEG_MCP_PORT ?? DEFAULT_MCP_PORT)
}

export function mcpPath(): string {
  return process.env.STATELEG_MCP_PATH ?? DEFAULT_MCP_PATH
}

// The per-tenant token rides on its OWN header, not Authorization. Authorization
// now carries the CUSTOMER credential (story 1.3) — these two are distinct
// identities and this header is never upgraded into one.
export const TENANT_TOKEN_HEADER = 'x-stateleg-me-token'

// Read-only surface reached directly by browser-based MCP clients and by the
// app's Connect page status check, so a wildcard origin is the correct posture.
// Authorization is now a required request header, so it must stay in the
// allow-headers list or a preflighted browser client cannot send its credential.
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
  'access-control-allow-headers':
    `content-type, authorization, ${TENANT_TOKEN_HEADER}, mcp-protocol-version, mcp-session-id, last-event-id`,
  // `www-authenticate` is NOT a CORS-safelisted response header, so a browser
  // MCP client cannot read the `resource_metadata` challenge unless it is
  // exposed here — the whole RFC 9728 discovery chain would be invisible to
  // exactly the client class that has no docs page to fall back on.
  'access-control-expose-headers': 'mcp-session-id, www-authenticate, retry-after',
  'access-control-max-age': '86400',
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('strict-transport-security', 'max-age=63072000; includeSubDomains')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
}

function applyCors(res: ServerResponse): void {
  for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value)
}

// ---------------------------------------------------------------------------
// /health — liveness AND credential-store reachability (story 1.7)
// ---------------------------------------------------------------------------

/**
 * Why `/health` touches the database at all.
 *
 * Every `POST /mcp` authenticates against `mcp_credentials`, so a process that
 * cannot reach the credential store refuses 100% of real traffic. A liveness-
 * only health check answers 200 for that process forever: the platform never
 * restarts it, the Connect page shows a green dot, and the service is dead in
 * the only way that matters. The probe is the cheapest possible read of the
 * table the auth path actually uses — not `select 1`, which would stay green if
 * the schema were missing.
 *
 * Two dampers keep it honest without making it a hair trigger:
 *
 *  - a short CACHE, because Railway probes every 30s, the Docker HEALTHCHECK
 *    every 30s and the Connect page polls on its own schedule; without it the
 *    health route becomes its own load source.
 *  - a GRACE WINDOW, because a blip is not an outage. The status only flips to
 *    503 once the store has been unreachable continuously past the window; the
 *    body reports `db` state truthfully the whole time, so an operator reading
 *    it sees the degradation before the platform acts on it.
 *
 * The default grace (120s) is deliberately LARGER than `railway.json`'s
 * `healthcheckTimeout` (60s): a cold deploy that beats its own database must
 * pass its first healthcheck rather than fail the deploy it is part of.
 */
export const DEFAULT_MCP_HEALTH_PROBE_TTL_MS = 5_000
export const DEFAULT_MCP_HEALTH_DB_GRACE_MS = 120_000

/**
 * The probe's OWN deadline, independent of the pool's.
 *
 * An unreachable store fails fast; a SATURATED one hangs, and the query would
 * otherwise sit for `connectionTimeoutMillis` + `statement_timeout` (10s + 15s
 * by default). Every reader of this route gives up long before that — the
 * the `Dockerfile` HEALTHCHECK at 5s, the Connect page at 6s — so an unbounded
 * probe turns the honest `db:"unreachable"` answer into no answer at all. A
 * probe that cannot finish in 2s IS an unreachable store as far as a caller is
 * concerned, so treat it as one and answer within everyone's deadline.
 */
export const MCP_HEALTH_PROBE_TIMEOUT_MS = 2_000

const HEALTH_MS_LITERAL_RE = /^\d+$/

/** Zero is legal for both (probe every time / fail immediately); a non-numeric
 *  value falls back rather than becoming a `NaN` comparison that is false in
 *  every direction and would silently disable the grace window.
 *
 *  Warned, not silent: an operator widening the grace window mid-incident with
 *  `MCP_HEALTH_DB_GRACE_MS=5m` needs to learn that the unit is milliseconds
 *  from a log line, not from the window failing to widen. Matches the same
 *  posture in `poolOptionsFromEnv` and `freeDailyCallCap`. */
function healthMsEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const trimmed = raw.trim()
  if (!HEALTH_MS_LITERAL_RE.test(trimmed)) {
    console.warn(
      `[stateleg-mcp] ignoring invalid ${name}=${JSON.stringify(raw)} — expected whole ` +
        `milliseconds; using the default of ${fallback}.`,
    )
    return fallback
  }
  return Number(trimmed)
}

type HealthProbeResult = { at: number; ok: boolean }

let lastHealthProbe: HealthProbeResult | null = null
let inFlightHealthProbe: Promise<boolean> | null = null
let storeUnreachableSince: number | null = null
let loggedStoreUnreachable = false

/** Test seam — all four are module-level, so a suite that does not clear them
 *  inherits an earlier test's cached probe and asserts nothing. */
export function resetHealthProbeForTesting(): void {
  lastHealthProbe = null
  inFlightHealthProbe = null
  storeUnreachableSince = null
  loggedStoreUnreachable = false
}

/** One round trip to whatever store decides auth in this mode: the external
 *  entitlements service in `entitlements` mode, Postgres otherwise. */
function credentialStoreProbe(): Promise<unknown> {
  if (entitlementsMode() === 'entitlements') return probeEntitlementsService()
  // `limit(1)` on the table the auth path reads: an index-less scan is still
  // one row, and it proves connection AND schema in a single round trip.
  return getDb().select({ id: mcpCredentials.id }).from(mcpCredentials).limit(1)
}

async function runHealthProbe(): Promise<boolean> {
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const query = credentialStoreProbe()
    // The losing side of the race is NOT cancelled — node-postgres has no
    // cancellation seam here, so the query runs on and releases its connection
    // whenever it finishes. That is acceptable precisely because it is bounded
    // by `statement_timeout` and capped at one in-flight probe by the dedupe
    // below; what is not acceptable is making every caller wait for it.
    const timedOut = await Promise.race([
      query.then(() => false),
      new Promise<true>((resolve) => {
        deadline = setTimeout(() => resolve(true), MCP_HEALTH_PROBE_TIMEOUT_MS)
      }),
    ])
    if (!timedOut) return true
    throw new Error(`credential-store probe exceeded ${MCP_HEALTH_PROBE_TIMEOUT_MS}ms`)
  } catch (err) {
    // Logged ONCE per outage, not once per probe: an unreachable store is
    // probed every few seconds by three different callers, and a per-probe line
    // would bury the `[mcp-auth]` records an operator needs to diagnose it.
    if (!loggedStoreUnreachable) {
      loggedStoreUnreachable = true
      console.error(
        '[stateleg-mcp] credential store unreachable — /health reports db:"unreachable" ' +
          'and will fail the healthcheck if this persists:',
        err instanceof Error ? err.message : String(err),
      )
    }
    return false
  } finally {
    // Or a clean, fast probe still holds the event loop for the full timeout.
    clearTimeout(deadline)
  }
}

/**
 * Cached + deduped: concurrent probes share one round trip, so a burst of
 * health requests cannot multiply into a burst of queries against a store that
 * is already struggling.
 *
 * The TTL is clamped to the grace window. A cache that outlives the grace can
 * only produce one outcome, and it is the wrong one: a `false` cached longer
 * than the window keeps answering 503 for a store that has already come back,
 * so a healthy process gets restarted for a fault it no longer has.
 */
async function probeCredentialStore(now: number, graceMs: number): Promise<boolean> {
  const ttl = Math.min(
    healthMsEnv('MCP_HEALTH_PROBE_TTL_MS', DEFAULT_MCP_HEALTH_PROBE_TTL_MS),
    graceMs,
  )
  if (lastHealthProbe && now - lastHealthProbe.at < ttl) {
    return lastHealthProbe.ok
  }
  if (inFlightHealthProbe) return inFlightHealthProbe
  const probe = runHealthProbe().then((ok) => {
    lastHealthProbe = { at: Date.now(), ok }
    inFlightHealthProbe = null
    return ok
  })
  inFlightHealthProbe = probe
  return probe
}

export type McpHealthSnapshot = {
  status: number
  body: { ok: boolean; db: 'ok' | 'unreachable'; server: string }
}

/** The answer `/health` writes. Exported so the shape can be asserted without a
 *  socket, and so a future readiness route cannot drift from it. */
export async function mcpHealthSnapshot(): Promise<McpHealthSnapshot> {
  const graceMs = healthMsEnv('MCP_HEALTH_DB_GRACE_MS', DEFAULT_MCP_HEALTH_DB_GRACE_MS)
  const reachable = await probeCredentialStore(Date.now(), graceMs)
  if (reachable) {
    storeUnreachableSince = null
    loggedStoreUnreachable = false
    return { status: 200, body: { ok: true, db: 'ok', server: SERVER_INFO.name } }
  }
  // Read the clock AFTER the probe, not before. A slow probe would otherwise
  // charge its own latency to the grace window on both ends — starting the
  // window late and measuring it short — so a store down for minutes could keep
  // answering 200 because every measurement was taken before the wait.
  const settledAt = Date.now()
  if (storeUnreachableSince === null) storeUnreachableSince = settledAt
  const pastGrace = settledAt - storeUnreachableSince >= graceMs
  // Never a partial success shape: `ok` and the HTTP status always agree.
  return {
    status: pastGrace ? 503 : 200,
    body: { ok: !pastGrace, db: 'unreachable', server: SERVER_INFO.name },
  }
}

/**
 * Credentials already warned about, so the bad-tier signal below fires ONCE per
 * (credential, tier) instead of once per POST.
 *
 * It has to be throttled: the warning fires on every authenticated POST —
 * including `initialize` and `tools/list`, which gate nothing — and rate
 * limiting is story 1.6, so a single misconfigured credential polled by an MCP
 * client would otherwise bury the `[mcp-auth]` lines an operator needs. Keyed
 * on the tier too, so a value that changes to a DIFFERENT bad one still warns.
 *
 * Bounded and cleared wholesale rather than LRU-evicted: this is a log damper,
 * not a cache, and a periodic re-warn is a feature — a long-lived process
 * should surface a still-broken subscription again eventually.
 */
const WARNED_TIER_KEYS_MAX = 500
const warnedTierKeys = new Set<string>()

function shouldWarnOnTier(credentialId: string, tier: string | undefined | null): boolean {
  const key = `${credentialId}::${String(tier)}`
  if (warnedTierKeys.has(key)) return false
  if (warnedTierKeys.size >= WARNED_TIER_KEYS_MAX) warnedTierKeys.clear()
  warnedTierKeys.add(key)
  return true
}

/** Test seam: the damper is process-wide, so a suite must be able to reset it. */
export function resetTierWarningsForTesting(): void {
  warnedTierKeys.clear()
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// platform-api's follow-group id shape (`_GROUP_ID` in api/follows.py) and its
// per-read cap (`MAX_LABEL_IDS`).
const GROUP_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/
const MAX_LABEL_IDS = 200

/** Names of the firm's own watch lists, by id. Scoped to `tenantId`, so an id
 *  belonging to another firm resolves to nothing. An `org:` key reads the
 *  core's group labels for that org directly. */
export async function firmWatchlistNames(
  tenantId: string,
  ids: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, string>> {
  if (tenantId.startsWith('org:')) {
    const groupIds = ids.filter((id) => GROUP_ID_RE.test(id)).slice(0, MAX_LABEL_IDS)
    return groupIds.length === 0 ? new Map() : listWatchlistLabels(tenantId, groupIds)
  }
  // The substrate echoes list ids as free text; a non-uuid would fail the cast.
  const uuids = ids.filter((id) => UUID_RE.test(id))
  if (uuids.length === 0) return new Map()
  // Off Postgres: the core keeps each legacy list id as its follow-group id
  // and maps the legacy tenant to its Clerk owner.
  if (entitlementsMode() === 'entitlements') return listWatchlistLabels(tenantId, uuids)
  const rows = await getDb()
    .select({ id: watchlists.id, name: watchlists.name })
    .from(watchlists)
    .where(and(eq(watchlists.tenantId, tenantId), inArray(watchlists.id, uuids)))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** The core's tenant key for the principal's firm feed. A legacy tenant link
 *  wins; otherwise a credential issued to a Clerk org reads that org's shared
 *  follows (`org:<id>`, platform-api `api/follows.py`). Neither: no firm. */
export function firmKeyFor(principal: McpPrincipal): string | undefined {
  if (principal.clerkUserId && !principal.clerkOrgId) return undefined
  if (principal.tenantId) return principal.tenantId
  if (principal.clerkOrgId) return `org:${principal.clerkOrgId}`
  return undefined
}

/**
 * The key platform-api's org AI policy is read by (SG-59). An org credential
 * reads its own org (`org:<clerk org id>`); a legacy credential linked to a
 * tenant reads that tenant, which platform-api maps to its owning org. A
 * credential with neither belongs to no org, so no org policy applies.
 *
 * Org first, unlike `firmKeyFor`: the setting is the org admin's, and the
 * Clerk org is the most direct name for it.
 */
export function orgAiPolicyKeyFor(principal: McpPrincipal): string | undefined {
  if (principal.clerkOrgId) return `org:${principal.clerkOrgId}`
  if (principal.tenantId) return principal.tenantId
  return undefined
}

type McpRejection = Extract<McpAuthResult, { ok: false }>

/**
 * Link 1b (SG-59): the org's AI connector switch. Runs after authentication
 * and BEFORE any McpServer or transport exists, in every entitlements mode, so
 * a refused caller cannot run a tool, list tools or even initialize. A live
 * read every request (no allow cache), so an admin's "off" applies to a token
 * issued before it on the very next call. Null means serve.
 */
async function orgAiPolicyRefusal(principal: McpPrincipal): Promise<McpRejection | null> {
  if (!orgAiPolicyEnforced()) return null
  const key = orgAiPolicyKeyFor(principal)
  if (!key) return null
  const decision = await checkOrgAiConnectorsPolicy(key)
  if (decision.status === 'allowed') return null
  if (decision.status === 'blocked') {
    console.warn(
      `[stateleg-mcp] org AI connectors are off; refused (credential=${principal.credentialId}, ` +
        `prefix=${principal.tokenPrefix})`,
    )
    return aiConnectorsBlockedAuth()
  }
  // Fail closed: a policy we cannot read is not a policy that allows.
  return {
    ok: false,
    code: 'service_unavailable',
    status: mcpErrorStatus('service_unavailable'),
    body: mcpErrorEnvelope('service_unavailable', { retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS }),
  }
}

/** Resolve this request's tenant identity from its header (env is a fallback
 *  the authed tool applies itself, so single-tenant deploys still work), plus
 *  the scope-gate inputs the principal carries. The tier comes only from the
 *  server-resolved principal — never from a header or a tool argument. */
export function contextFromRequest(
  req: IncomingMessage,
  principal: McpPrincipal,
): StatelegToolContext {
  const policy = demoPolicy(principal)
  if (policy === 'deny') throw new Error('Inconsistent sample workspace identity')
  const demo = policy === 'restricted'
  const raw = req.headers[TENANT_TOKEN_HEADER]
  const value = Array.isArray(raw) ? raw[0] : raw
  const meToken = typeof value === 'string' && value.trim() ? value.trim() : undefined
  // `tier` is free text in `mcp_subscriptions`, so a typo or a tier a future
  // Stripe hook writes locks a PAYING customer out of every tool while the
  // client only ever sees "not included in your tier". The gate stays fail
  // closed either way — this line is the operator signal that the refusal is a
  // data problem, not a plan. Credential id and subscription id only (both
  // non-secret uuids, and the subscription is the row whose `tier` column has
  // to be edited), never a token. Damped to once per credential+tier: see
  // `shouldWarnOnTier`.
  if (!isMcpTier(principal.tier) && shouldWarnOnTier(principal.credentialId, principal.tier)) {
    console.warn(
      `[stateleg-mcp] unrecognized subscription tier ${JSON.stringify(principal.tier)} ` +
        `(credential=${principal.credentialId}, subscription=${principal.subscriptionId}) — ` +
        `every tool will be refused until it is fixed.`,
    )
  }
  const firmKey = firmKeyFor(principal)
  return {
    demo,
    meToken: demo ? undefined : meToken,
    // The firm whose change feed this credential reads. From the principal
    // only: the subscription's legacy tenant link, else the core's
    // `org:<clerk org id>` owner key for a per-person (OAuth) credential.
    firmKey,
    watchlistNames: firmKey ? (ids) => firmWatchlistNames(firmKey, ids) : undefined,
    // The firm and member the Whip and Clip tools act for. From the principal
    // only, never from tool args. Null on the old hand-issued keys, which then
    // get no firm data and no writes.
    clerkOrgId: principal.clerkOrgId ?? undefined,
    clerkUserId: principal.clerkUserId ?? undefined,
    tier: principal.tier,
    onFeedback: !demo && entitlementsMode() === 'entitlements' ? async (report) => {
      const response = await callEntitlementsService('POST', '/v1/mcp/feedback', {
        ...report, credentialId: principal.credentialId, subscriptionId: principal.subscriptionId,
      })
      const data = response?.body
      if (response?.status !== 200 || !data || typeof data !== 'object' ||
          !('recorded' in data) || typeof data.recorded !== 'boolean') throw new Error('Feedback unavailable')
      return data.recorded
    } : undefined,
    // The transport is the only layer that knows both the principal and the
    // DB, so the rejection's usage row (AD-8) is written from here.
    onScopeRejected: ({ tool, scope }) =>
      gateUsage({
        credentialId: principal.credentialId,
        subscriptionId: principal.subscriptionId,
        tool,
        scope,
        outcome: 'rejected',
        errorCode: 'scope_not_in_tier',
      }),
    // Link 4 (AD-8). Same injection reason as above: the tools module holds no
    // DB handle of its own, and this layer is the only one holding both the
    // principal and a database handle. The tier comes from the principal, so a
    // caller cannot buy itself out of its own cap.
    onCheckRateLimit: async ({ tool, scope }) => {
      const decision = await gateConsume(
        {
          credentialId: principal.credentialId,
          // Reuse the bounded UTC rate window without expanding tool scopes.
          tier: demo ? 'free' : principal.tier,
          scope,
        },
        principal.tokenPrefix,
      )
      // A rejection is metered like any other (AD-8), so a client that burns
      // its quota is visible in usage and cannot retry invisibly. NOT awaited:
      // metering must never change the answer, and the tools layer bounds this
      // callback — awaiting a stalled `mcp_usage` insert would turn a decided
      // `rate_limited` into a `service_unavailable` timeout and send the client
      // back in seconds instead of at the real reset. `gateUsage` already
      // swallows its own failures; the catch is belt-and-braces against an
      // unhandled rejection.
      if (!decision.allowed) {
        void gateUsage({
          credentialId: principal.credentialId,
          subscriptionId: principal.subscriptionId,
          tool,
          scope,
          outcome: 'rejected',
          errorCode: decision.code,
        }).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          console.error(`[stateleg-mcp] rate-limit rejection metering failed:`, redactSensitiveText(msg, mcpPath()))
        })
      }
      return decision
    },
    // Link 6 (AD-8), the settled path — the row for a call that actually ran.
    // Same injection reason again: this is the only layer holding both the
    // principal and a DB handle, and the tools module is the only one that
    // knows the tool name, so the two meet here. AWAITED (the tools layer bounds
    // it), unlike the rate-limit rejection above: there is no already-decided
    // refusal whose code a timeout could degrade, and awaiting keeps the row's
    // ordering honest relative to the response.
    // The outcome arrives as the same discriminated union `McpUsageEntry`
    // takes, so it is spread through rather than rebuilt — there is no branch
    // here that could pair an outcome with the wrong code, and no invented
    // fallback standing in for a code the caller forgot.
    onCallSettled: ({ tool, scope, ...outcome }) =>
      gateUsage({
        credentialId: principal.credentialId,
        subscriptionId: principal.subscriptionId,
        tool,
        scope,
        ...outcome,
      }),
  }
}

/**
 * SDK-side request limits (GHSA-46jr-4wx8-v453): the SDK default body cap is
 * 4 MiB and tool-input validation is otherwise unbounded. Real calls are under
 * 2 KB and no tool takes an array or record input, so both caps sit far above
 * legitimate use. Authentication still runs before the SDK sees anything.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 64 * 1024
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 1_000

function buildServer(ctx: StatelegToolContext): McpServer {
  // `instructions` is delivered once on `initialize`, so the AD-9 envelope is
  // stated in ONE place the calling model reads before any tool description,
  // instead of being restated (and drifting) across every tool description.
  const server = new McpServer(SERVER_INFO, {
    instructions: SERVER_INSTRUCTIONS + (ctx.onFeedback ? feedbackInstructions : ''),
    maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
  })
  registerStatelegTools(server, ctx)
  registerStatelegPrompts(server)
  return server
}

/**
 * RFC 9728 protected-resource metadata (story 1.8).
 *
 * The document a client fetches after a 401 to learn HOW this resource is
 * protected. `authorization_servers` is listed ONLY when this server runs
 * its own OAuth flow (`oauth.ts`: entitlements mode plus a Clerk publishable
 * key); then the issuer is this origin. Otherwise it is absent, because
 * advertising an issuer we do not operate would send every compliant client
 * into a discovery flow that dead-ends — a fabricated capability, which is
 * the one thing this product never ships. Either way the token goes in an
 * `Authorization` header (`bearer_methods_supported: ['header']`).
 */
export const OAUTH_PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource'

/**
 * Public origin of THIS request, for the absolute URLs RFC 9728 requires.
 *
 * Behind Railway's proxy the socket is plain HTTP on a private port, so
 * `x-forwarded-proto` is the only honest source of the scheme; falling back to
 * a hardcoded `https` would emit an unreachable `http://` resource URL in local
 * and test runs, and a hardcoded `http` would emit a downgraded one in prod.
 * Loopback hosts default to http, everything else to https.
 *
 * Both header values are ATTACKER-CONTROLLED on an endpoint anyone can POST to,
 * so neither is trusted raw: `MCP_PUBLIC_ORIGIN` wins when set (the honest
 * production answer, and its absence is warned about because header derivation
 * is a fallback, not a plan), only the LAST forwarding hop is read (the one our
 * own edge wrote, not the one the caller sent), a host that is not a plain
 * authority string is discarded rather than reflected — a `"` in it would otherwise break the quoting of the
 * `resource_metadata` parameter and hand a caller a challenge no client can
 * parse — and the scheme must be exactly `http` or `https`.
 *
 * EVERY origin runs the same validation, the configured one included: an env
 * value is operator input, not a proof of correctness, and a typo there (no
 * scheme, a stray quote, a trailing path) reaches exactly the same quoted
 * header parameter and the same `resource` URL as a forged header would.
 */
const HOST_PATTERN = /^[A-Za-z0-9.\-:[\]]{1,255}$/

/** `scheme://authority` if this parses as one we can publish, else undefined.
 *  `URL` does the authority validation a regex cannot (`::::` and `[[[[` match
 *  the character class but are not hosts), and any path/query/fragment is
 *  dropped — an origin is a scheme and an authority, nothing more. */
function normalizeOrigin(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (!HOST_PATTERN.test(url.host)) return undefined
  return `${url.protocol}//${url.host}`
}

/** Damped per VALUE, not per process: an operator who fixes one typo into a
 *  second typo has to see the second one. Keyed the same way the rate limiter
 *  damps its own bad-config warning. */
const warnedBadConfiguredOrigins = new Set<string>()
/** Fires at most once per process: the absence of config is one fact, and it
 *  would otherwise print on every request for the life of the service. */
let warnedMissingConfiguredOrigin = false

/** Test seam — this damping is module-level state, so a suite that does not
 *  clear it inherits an earlier test's suppression and asserts nothing. */
export function resetOriginWarningsForTesting(): void {
  warnedBadConfiguredOrigins.clear()
  warnedMissingConfiguredOrigin = false
}

/**
 * The hop closest to THIS service, which is the only one the caller could not
 * write.
 *
 * A proxy chain APPENDS as a request passes each hop, so the client-facing
 * value is FIRST and the value our own edge set is LAST. Taking the first
 * element hands an attacker the published `resource` URL whenever the proxy
 * appends rather than overwrites — and this endpoint is reachable by anyone.
 */
function lastHop(value: string | Array<string> | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[value.length - 1] : value
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const parts = raw.split(',')
  return parts[parts.length - 1].trim() || undefined
}

function requestOrigin(req: IncomingMessage): string {
  const configured = process.env.MCP_PUBLIC_ORIGIN?.trim()
  if (configured) {
    const valid = normalizeOrigin(configured)
    if (valid) return valid
    if (!warnedBadConfiguredOrigins.has(configured)) {
      warnedBadConfiguredOrigins.add(configured)
      console.warn(
        `[stateleg-mcp] ignoring invalid MCP_PUBLIC_ORIGIN=${JSON.stringify(configured)} — ` +
          `expected an absolute http(s) origin such as https://mcp.example.com; ` +
          `falling back to the request headers.`,
      )
    }
  } else if (!warnedMissingConfiguredOrigin) {
    warnedMissingConfiguredOrigin = true
    // The runbook sets this before the flip; nothing enforces that it was set,
    // and the failure is silent — discovery quietly starts publishing whatever
    // host the last proxy hop reports. Say so once, out loud.
    console.warn(
      `[stateleg-mcp] MCP_PUBLIC_ORIGIN is not set — RFC 9728 discovery URLs are ` +
        `derived from request headers. Set it to the public origin of this service.`,
    )
  }
  const forwardedProto = lastHop(req.headers['x-forwarded-proto'])
  // Ordered by trust, and each candidate is validated on its own: a malformed
  // forwarding header must not cost us the perfectly good `Host` behind it.
  for (const candidate of [lastHop(req.headers['x-forwarded-host']), lastHop(req.headers.host)]) {
    if (!candidate || !HOST_PATTERN.test(candidate)) continue
    const proto =
      forwardedProto === 'https' || forwardedProto === 'http'
        ? forwardedProto
        : /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(candidate)
          ? 'http'
          : 'https'
    const origin = normalizeOrigin(`${proto}://${candidate}`)
    if (origin) return origin
  }
  return 'http://localhost'
}

/**
 * Scopes this resource can actually serve TODAY.
 *
 * Derived from the tools that declare them, not from the taxonomy: `MCP_SCOPES`
 * still reserves `money` for epic 3, and advertising a scope with no tool behind
 * it is a fabricated capability — a client would reasonably conclude
 * campaign-finance tooling exists behind a tier. The list grows on its own the
 * day a tool declares one of them, which is how `amendments` started being
 * served the day story 3.3 landed `get_bill_version_diff`.
 */
function servedScopes(): Array<string> {
  const declared = new Set(TOOL_DEFS.map((def) => def.scope as string))
  return MCP_SCOPES.filter((scope) => declared.has(scope))
}

/** The metadata document. No tool names: it describes the RESOURCE, and the
 *  tool list stays behind the credential exactly as it was before 1.8. */
function protectedResourceMetadata(req: IncomingMessage, path: string) {
  const origin = requestOrigin(req)
  return {
    resource: `${origin}${path}`,
    ...(oauthEnabled() ? { authorization_servers: [origin] } : {}),
    resource_documentation: MCP_CREDENTIAL_HELP_URL,
    bearer_methods_supported: ['header'],
    scopes_supported: servedScopes(),
  }
}

/** Upper bound on waiting for a refused request's body to drain. */
export const REFUSAL_DRAIN_TIMEOUT_MS = 1_000

/** Upper bound on the bytes of a refused request's body read and discarded.
 *  The same as the SDK's own request cap: no legitimate MCP body is larger. */
export const REFUSAL_DRAIN_MAX_BYTES = 64 * 1024

/**
 * Read and discard the rest of a refused request's body before answering.
 * Answering first lets the server close a socket that still holds unread
 * bytes, which the kernel turns into a reset, and the caller sees ECONNRESET
 * instead of the refusal that explains the problem.
 *
 * Bounded twice, so a refused caller cannot make the server work for it: at
 * most `REFUSAL_DRAIN_MAX_BYTES` (counted, never buffered) and at most
 * `REFUSAL_DRAIN_TIMEOUT_MS`. `completed` is true only when the body ended
 * inside both bounds; otherwise the caller must close the connection.
 */
function drainRequest(req: IncomingMessage): Promise<{ completed: boolean }> {
  if (req.readableEnded) return Promise.resolve({ completed: true })
  if (req.destroyed) return Promise.resolve({ completed: false })
  return new Promise((resolve) => {
    let bytes = 0
    const finish = (completed: boolean) => {
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onAbort)
      req.off('close', onAbort)
      if (!completed && !req.destroyed) req.pause()
      resolve({ completed })
    }
    const onData = (chunk: Buffer | string) => {
      bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
      if (bytes > REFUSAL_DRAIN_MAX_BYTES) finish(false)
    }
    const onEnd = () => finish(true)
    const onAbort = () => finish(false)
    const timer = setTimeout(onAbort, REFUSAL_DRAIN_TIMEOUT_MS)
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onAbort)
    req.once('close', onAbort)
    req.resume()
  })
}

/**
 * Drain a refused request, then answer it. When the body did not end inside
 * the drain's bounds (too slow or too large), the connection cannot be reused:
 * the rest of the body is still coming. Stop reading, answer with
 * `Connection: close`, and destroy the socket once the answer is flushed, so
 * the caller still reads the refusal but cannot keep streaming bytes into a
 * keep-alive connection.
 */
async function refuseRequest(
  req: IncomingMessage,
  res: ServerResponse,
  rejection: Extract<McpAuthResult, { ok: false }>,
  options: { privateNoStore?: boolean } = {},
): Promise<void> {
  const { completed } = await drainRequest(req)
  if (!completed) {
    req.pause()
    res.once('finish', () => req.socket?.destroy())
  }
  writeRejection(res, req, rejection, { ...options, closeConnection: !completed })
}

/** Write a rejection envelope. One shape for the whole MCP path (AD-15). */
function writeRejection(
  res: ServerResponse,
  req: IncomingMessage,
  rejection: Extract<McpAuthResult, { ok: false }>,
  options: { privateNoStore?: boolean; closeConnection?: boolean } = {},
): void {
  const blocked = rejection.code === 'ai_connectors_blocked'
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.closeConnection) headers.connection = 'close'
  // A policy answer is about one org at one moment: no cache may keep it, or
  // replay it to anyone else (SG-59).
  if (blocked || options.privateNoStore) headers['cache-control'] = POLICY_CACHE_CONTROL
  // Tell a compliant client HOW to authenticate, without hinting at whether
  // any particular token exists. `resource_metadata` (RFC 9728) points at the
  // document above so a client can discover the scheme it needs; it is the
  // same URL for every caller, so it leaks nothing about this one.
  if (rejection.status === 401) {
    headers['www-authenticate'] =
      `Bearer resource_metadata="${requestOrigin(req)}${OAUTH_PROTECTED_RESOURCE_PATH}"`
  }
  // The envelope's own hint, in the header a generic HTTP client already knows
  // how to honour (only `service_unavailable` carries one here).
  const retryAfter = rejection.body.error.retry_after
  if (retryAfter !== undefined) headers['retry-after'] = String(retryAfter)
  res.writeHead(rejection.status, headers)
  // JSON-RPC framing, so the client SHOWS the message instead of reporting an
  // unparseable body. The envelope is intact under `error.data`. A blocked
  // org also gets the stable top-level `code` the OAuth routes and the app
  // use, so every surface can switch on the same string.
  const framed = mcpJsonRpcRejection(rejection.body)
  res.end(
    JSON.stringify(
      blocked
        ? { ...framed, code: 'ai_connectors_blocked', error_description: AI_CONNECTORS_BLOCKED_DESCRIPTION }
        : framed,
    ),
  )
}

async function handleMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  principal: McpPrincipal,
): Promise<void> {
  // Fresh server + transport per request: stateless mode avoids cross-request
  // session/request-id collisions on a shared transport, and lets each request
  // carry its own tenant context and its own caller's tier.
  const server = buildServer(contextFromRequest(req, principal))
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
  })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res)
}

export const URL_CREDENTIAL_HINT =
  'Pass API key in Authorization: Bearer header, not URL path'

/**
 * Scrub API keys, bearer headers, query keys, and `/mcp/<segment>` path values
 * before writing any diagnostic line to stderr/stdout.
 */
export function redactSensitiveText(
  input: string,
  routePath: string = DEFAULT_MCP_PATH,
): string {
  const normalized = routePath.replace(/\/+$/, '') || DEFAULT_MCP_PATH
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const pathSegRe = new RegExp(`(${escaped}/)[^/?#\\s\x27"` + "`" + "]+", "gi")
  return input
    .replace(/\bsg_(live|test|oauth)_[A-Za-z0-9_-]+/g, 'sg_$1_[REDACTED]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&\s#'"]+/gi, '$1[REDACTED]')
    .replace(pathSegRe, '$1[REDACTED]')
}

/**
 * Match the MCP endpoint path and flag any credential carried in the URL path
 * (`/mcp/<key>`) or query string (`?key=<key>`).
 *
 * URL-carried credentials leak into edge/proxy access logs, so callers passing
 * one are routed here only to receive a deterministic 401 instructing them to
 * send `Authorization: Bearer <token>` instead.
 *
 * Returns `null` when the request is not for the MCP route at all (so it can
 * 404).
 */
export function matchMcpRoute(
  url: URL,
  path: string,
): { urlCredential: string | null; hasUrlCredential: boolean } | null {
  let hasPathSegment = false
  let fromPath: string | null = null
  if (url.pathname !== path) {
    const prefix = `${path}/`
    if (!url.pathname.startsWith(prefix)) return null
    const rest = url.pathname.slice(prefix.length)
    // Exactly one non-empty segment: `/mcp/<key>`. Anything deeper is not ours.
    if (!rest || rest.includes('/')) return null
    hasPathSegment = true
    try {
      fromPath = decodeURIComponent(rest)
    } catch {
      // Malformed percent-encoding: still reject with the clear 401 hint.
      return { urlCredential: '', hasUrlCredential: true }
    }
  }
  const fromQuery = url.searchParams.get('key')
  const hasQueryKey = fromQuery !== null && fromQuery.trim().length > 0
  const credential = (fromPath ?? fromQuery ?? '').trim()
  return {
    urlCredential: credential || null,
    hasUrlCredential: hasPathSegment || hasQueryKey,
  }
}

/** The `Authorization` value to authenticate: the header if sent, else the URL credential. */
export function effectiveAuthorization(
  header: string | Array<string> | undefined,
  urlCredential: string | null,
): string | Array<string> | undefined {
  if (header !== undefined && header !== '') return header
  return urlCredential ? `Bearer ${urlCredential}` : undefined
}

export type McpHandlerOptions = {
  /** Route the MCP transport is served on. Defaults to `STATELEG_MCP_PATH`. */
  path?: string
  /** Only used to build a base URL for parsing `req.url`. */
  port?: number
}

/** Build the node `http` request listener for the stateleg MCP service. */
export function createStatelegMcpHandler(
  options: McpHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const path = options.path ?? mcpPath()
  const port = options.port ?? mcpPort()

  return (req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', `http://localhost:${port}`)
        applyCors(res)
        applySecurityHeaders(res)

        // Preflight carries no credential by definition — a browser sends the
        // Authorization header only on the actual request.
        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }

        // Liveness PLUS credential-store reachability (story 1.7) — no
        // substrate call, no tenant data, one cached one-row read. The app's
        // Connect page (src/screens/stategov/connect/connect-tools.ts) polls
        // this to show endpoint status, so it stays unauthenticated and cheap.
        if (req.method === 'GET' && url.pathname === '/health') {
          const health = await mcpHealthSnapshot()
          // `no-store`: a cached 200 in front of a service the platform is
          // supposed to restart is the exact failure this route now exists to
          // prevent. The in-process probe cache is the intended damper.
          res.writeHead(health.status, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(health.body))
          return
        }

        // RFC 9728 discovery, alongside `/health` and for the same reason: a
        // client fetches it precisely because it has NO credential, so gating
        // it would make the 401's own instructions unreachable. It carries no
        // tenant data, no tool names and nothing caller-specific. Both the
        // bare path and the RFC's path-inserted form (`…/oauth-protected-
        // resource/mcp`) are answered, because clients derive it either way, and
        // so is a trailing slash. A discovery probe that 404s tells a client
        // there is no metadata document at all.
        const wellKnown = url.pathname.replace(/\/+$/, '')
        if (
          wellKnown === OAUTH_PROTECTED_RESOURCE_PATH ||
          wellKnown === `${OAUTH_PROTECTED_RESOURCE_PATH}${path}`
        ) {
          // A discovery probe reads 404 as "no metadata document exists here",
          // which is a different and wrong conclusion from "wrong method".
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'content-type': 'application/json', allow: 'GET, HEAD' })
            res.end(JSON.stringify({ error: 'method not allowed' }))
            return
          }
          const body = JSON.stringify(protectedResourceMetadata(req, path))
          // HEAD carries the headers and no body, by definition — but the
          // headers have to be the ones GET would send, `content-length`
          // included, or a client probing the document's size learns nothing.
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
            // The document's absolute URLs derive from the forwarding headers
            // when `MCP_PUBLIC_ORIGIN` is unset, so it is NOT a shared-cacheable
            // artifact: one caller's derived origin must never be replayed to
            // another by a proxy or CDN sitting in front of this service.
            'cache-control': 'no-store',
            vary: 'x-forwarded-host, x-forwarded-proto',
          })
          res.end(req.method === 'HEAD' ? undefined : body)
          return
        }

        // OpenAI ChatGPT Apps domain verification challenge. Off (404) until
        // OPENAI_APPS_CHALLENGE_TOKEN is set on Railway during directory setup.
        if (wellKnown === '/.well-known/openai-apps-challenge') {
          const token = process.env.OPENAI_APPS_CHALLENGE_TOKEN?.trim()
          if (token) {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.writeHead(405, { 'content-type': 'application/json', allow: 'GET, HEAD' })
              res.end(JSON.stringify({ error: 'method not allowed' }))
              return
            }
            res.writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
              'content-length': String(Buffer.byteLength(token)),
              'cache-control': 'no-store',
            })
            res.end(req.method === 'HEAD' ? undefined : token)
            return
          }
        }

        // OAuth for clients that cannot send a pasted key (`oauth.ts`). Off
        // unless configured, in which case these paths fall through to 404.
        if (
          isOAuthPath(url.pathname) &&
          (await handleOAuthRequest(req, res, url, { origin: requestOrigin(req), resourcePath: path }))
        ) {
          return
        }

        const route = matchMcpRoute(url, path)
        if (!route) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'not found' }))
          return
        }

        // Reject credentials placed in the URL path (`/mcp/<key>`) or query
        // (`?key=<key>`) so secrets are never accepted over proxy-logged URLs.
        if (route.hasUrlCredential) {
          const refusal: McpRejection = {
            ok: false,
            code: 'unauthenticated',
            status: mcpErrorStatus('unauthenticated'),
            body: mcpErrorEnvelope('unauthenticated', { message: URL_CREDENTIAL_HINT }),
          }
          await refuseRequest(req, res, refusal, { privateNoStore: true })
          return
        }

        if (req.method === 'POST') {
          // FIRST pipeline link — ahead of any MCP construction, so no tool is
          // registered and no JSON-RPC method is answered for a caller we
          // cannot identify.
          // Routed by MCP_ENTITLEMENTS_MODE: Postgres (legacy, the
          // default), legacy plus a recorded shadow call, or the external
          // entitlements service. See `entitlements-gate.ts`.
          //
          // `deferLastUsed`: in legacy and shadow modes the key's
          // `last_used_at` is stamped below, only once the org AI policy has
          // let the call through, so a refused call never reads as a use.
          const auth = await gateAuthenticate(
            effectiveAuthorization(req.headers.authorization, null),
            { deferLastUsed: true },
          )
          if (!auth.ok) {
            // Drain the unread request body before answering. Responding to an
            // un-consumed large POST can reset the connection, and the caller
            // would see ECONNRESET instead of the 401 that explains the problem.
            await refuseRequest(req, res, auth)
            return
          }
          if (demoPolicy(auth.principal) === 'deny') {
            await refuseRequest(req, res, aiConnectorsBlockedAuth())
            return
          }
          // Org AI policy (SG-59), before any MCP construction: a refusal here
          // means no session, no tool list and no tool call. The entitlements
          // service may have read the policy already (literal
          // `orgAiPolicyChecked: true`, before it stamped the key's use); then
          // a second read here would only add latency. Any other answer, and
          // every legacy or shadow call, reads it here.
          const policyChecked =
            auth.orgAiPolicyChecked === true && entitlementsMode() === 'entitlements'
          const refusal = policyChecked ? null : await orgAiPolicyRefusal(auth.principal)
          if (refusal) {
            await refuseRequest(req, res, refusal, { privateNoStore: true })
            return
          }
          await gateTouchLastUsed(auth.principal)
          await handleMcpPost(req, res, auth.principal)
          return
        }

        // Stateless server: no standalone GET SSE stream, no DELETE session teardown.
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'method not allowed' }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[stateleg-mcp] request error:', redactSensitiveText(msg, path))
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal error' }))
        }
      }
    })()
  }
}
