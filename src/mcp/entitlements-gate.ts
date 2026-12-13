/**
 * The MCP's three commercial links (authenticate, rate limit, meter), routed
 * either to the in-repo `mcp-commerce` modules on Postgres or to the external
 * entitlements service, by `MCP_ENTITLEMENTS_MODE`:
 *
 *   legacy        (default) Postgres decides. Nothing else is called.
 *   shadow        Postgres still decides. The service is asked the same
 *                 question in the background and both answers are recorded in
 *                 its `shadow_decisions` ledger, so the cutover is judged on
 *                 real traffic. The service's call never delays or changes the
 *                 legacy answer. Usage is NOT dual-written (the cutover copy
 *                 brings `mcp_usage` across by id, so a second write would
 *                 double count); rate windows are, and the copy overwrites them.
 *   entitlements  The service decides. A failed or slow call fails CLOSED with
 *                 `service_unavailable`, the same posture the in-repo limiter
 *                 takes when Postgres is down.
 *
 * An unrecognised mode reads as `legacy`, logged once, so a typo cannot move
 * paying traffic onto a path nobody chose.
 *
 * Env: `ENTITLEMENTS_API_URL` (base URL, no trailing path) and
 * `ENTITLEMENTS_SERVICE_TOKEN`. Either unset in shadow mode means no shadow
 * call; in entitlements mode it means every call is refused.
 */
import {
  authenticateMcpRequest,
  touchCredentialLastUsed,
} from '../server/mcp-commerce/authenticate.js'
import {
  MCP_ERROR_MESSAGES,
  MCP_UNAVAILABLE_RETRY_SECONDS,
  mcpErrorEnvelope,
  mcpErrorStatus,
} from '../server/mcp-commerce/errors.js'
import { consumeMcpRateWindow } from '../server/mcp-commerce/rate-limit.js'
import { recordMcpUsage } from '../server/mcp-commerce/usage.js'
import { isAiConnectorsBlocked } from '../server/org-ai-policy.js'

import type { McpAuthResult, McpPrincipal } from '../server/mcp-commerce/authenticate.js'
import type {
  McpRateLimitDecision,
  McpRateLimitInput,
} from '../server/mcp-commerce/rate-limit.js'
import type { Quality } from './quality.js'
import type { McpUsageEntry } from '../server/mcp-commerce/usage.js'

export type EntitlementsMode = 'legacy' | 'shadow' | 'entitlements'

/** Bound on one call to the service. Well under the tools layer's own bound,
 *  so a stall there surfaces as our `service_unavailable`, not a timeout. */
export const ENTITLEMENTS_CALL_TIMEOUT_MS = 2_000

let warnedMode: string | null = null

export function entitlementsMode(env: NodeJS.ProcessEnv = process.env): EntitlementsMode {
  const raw = env.MCP_ENTITLEMENTS_MODE?.trim().toLowerCase() ?? ''
  if (raw === '' || raw === 'legacy') return 'legacy'
  if (raw === 'shadow' || raw === 'entitlements') return raw
  if (warnedMode !== raw) {
    warnedMode = raw
    console.warn(
      `[entitlements] unknown MCP_ENTITLEMENTS_MODE=${JSON.stringify(raw)}, using legacy`,
    )
  }
  return 'legacy'
}

/**
 * Self-hosted unlimited mode (`MCP_SELF_HOSTED_UNLIMITED=1` or `true`).
 *
 * For people running this AGPLv3 server against their own Postgres: every
 * valid, unrevoked, serving credential is treated as `builder` (all scopes, no
 * daily cap), whatever tier its subscription row carries. Usage is still
 * metered and the window row still counts, so nothing about the audit trail
 * changes.
 *
 * Honoured ONLY when `MCP_ENTITLEMENTS_MODE` is explicitly `legacy` or unset.
 * `entitlements` and `shadow` ignore it completely, and so does an
 * unrecognised mode value: a typo must not turn the hosted service's billing
 * off just because the flag happens to be set too.
 */
export function selfHostedUnlimited(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.MCP_ENTITLEMENTS_MODE?.trim().toLowerCase() ?? ''
  if (mode !== '' && mode !== 'legacy') return false
  const flag = env.MCP_SELF_HOSTED_UNLIMITED?.trim().toLowerCase() ?? ''
  return flag === '1' || flag === 'true'
}

/** The tier every authenticated principal carries in self-hosted unlimited mode. */
export const SELF_HOSTED_UNLIMITED_TIER = 'builder'

let warnedSelfHosted = false

function applySelfHostedUnlimited(result: McpAuthResult): McpAuthResult {
  if (!result.ok || !selfHostedUnlimited()) return result
  if (!warnedSelfHosted) {
    warnedSelfHosted = true
    console.warn(
      '[entitlements] MCP_SELF_HOSTED_UNLIMITED is on (legacy mode): every valid credential ' +
        'is served as builder with no daily cap.',
    )
  }
  return { ok: true, principal: { ...result.principal, tier: SELF_HOSTED_UNLIMITED_TIER } }
}

type ServiceConfig = { baseUrl: string; token: string }

function serviceConfig(env: NodeJS.ProcessEnv = process.env): ServiceConfig | null {
  const baseUrl = env.ENTITLEMENTS_API_URL?.trim().replace(/\/+$/, '') ?? ''
  const token = env.ENTITLEMENTS_SERVICE_TOKEN?.trim() ?? ''
  if (!baseUrl || !token) return null
  return { baseUrl, token }
}

function postService(config: ServiceConfig, path: string, body: unknown): Promise<Response> {
  return fetch(`${config.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(ENTITLEMENTS_CALL_TIMEOUT_MS),
  })
}

/** One JSON call to the service. Throws on transport failure, timeout or a
 *  non-2xx, so every caller decides its own failure posture. */
async function callService<T>(
  config: ServiceConfig,
  path: string,
  body: unknown,
): Promise<T | null> {
  const res = await postService(config, path, body)
  if (!res.ok) throw new Error(`entitlements ${path} answered ${res.status}`)
  if (res.status === 204) return null
  return (await res.json()) as T
}

/** One call whose status the caller needs (the OAuth routes pass the
 *  service's RFC 6749 answers through). Null when the service is not
 *  configured; throws on transport failure or timeout. */
export async function callEntitlementsService(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown } | null> {
  const config = serviceConfig()
  if (!config) return null
  const res = await fetch(`${config.baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(ENTITLEMENTS_CALL_TIMEOUT_MS * 2),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

/** The `/health` probe's read in `entitlements` mode. Resolves when the
 *  service and its database answer; throws otherwise. The caller owns the
 *  deadline. */
export async function probeEntitlementsService(): Promise<void> {
  const config = serviceConfig()
  if (!config) throw new Error('entitlements service not configured')
  const res = await fetch(`${config.baseUrl}/health`)
  const body = (await res.json().catch(() => null)) as { ok?: unknown } | null
  if (!res.ok || body?.ok !== true) throw new Error(`entitlements /health answered ${res.status}`)
}

/** True when `entitlements` mode has what it needs to serve. */
export function entitlementsServiceConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return serviceConfig(env) !== null
}

/** The org's administrator turned AI connectors off (SG-59). A distinct,
 *  non-retryable 403: not a credential problem (401) and not an outage (503). */
export function aiConnectorsBlockedAuth(): Extract<McpAuthResult, { ok: false }> {
  return {
    ok: false,
    code: 'ai_connectors_blocked',
    status: mcpErrorStatus('ai_connectors_blocked'),
    body: mcpErrorEnvelope('ai_connectors_blocked'),
  }
}

function unavailableAuth(): McpAuthResult {
  return {
    ok: false,
    code: 'service_unavailable',
    status: mcpErrorStatus('service_unavailable'),
    body: mcpErrorEnvelope('service_unavailable', {
      retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS,
    }),
  }
}

/** A comparable, secret-free summary of an auth decision. */
export function describeAuth(result: McpAuthResult): string {
  if (!result.ok) return `reject:${result.code}`
  const p = result.principal
  return `ok:${p.credentialId}:${p.subscriptionId}:${p.tier}:${p.tenantId ?? '-'}`
}

/** A comparable summary of a rate decision. */
export function describeRate(decision: McpRateLimitDecision): string {
  return decision.allowed ? 'allow' : `deny:${decision.code}`
}

/** The shape a Clerk org id takes (`org_` then Clerk's id alphabet). */
export const CLERK_ORG_ID_RE = /^org_[A-Za-z0-9_-]+$/

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

/** An optional identity field: absent, null, or a non-empty trimmed string. */
function optionalIdentity(value: unknown, pattern?: RegExp): boolean {
  if (value === undefined || value === null) return true
  return nonEmptyString(value) && (pattern === undefined || pattern.test(value))
}

/**
 * The identity fields pick which org's AI policy applies (SG-59) and whose
 * firm data a tool reads. A value of the wrong type is a malformed answer, not
 * a missing one: coercing it to null would let the call skip the org policy.
 * So the whole answer is refused (fail closed) instead.
 */
function isPrincipal(value: unknown): value is McpPrincipal {
  if (value === null || typeof value !== 'object') return false
  const p = value as Record<string, unknown>
  return (
    nonEmptyString(p.credentialId) &&
    nonEmptyString(p.subscriptionId) &&
    nonEmptyString(p.tokenPrefix) &&
    nonEmptyString(p.tier) &&
    optionalIdentity(p.tenantId) &&
    optionalIdentity(p.clerkOrgId, CLERK_ORG_ID_RE) &&
    optionalIdentity(p.clerkUserId) &&
    optionalIdentity(p.clerkInstance)
  )
}

function isAuthResult(value: unknown): value is McpAuthResult {
  if (value === null || typeof value !== 'object') return false
  const v = value as { ok?: unknown; principal?: unknown; code?: unknown }
  if (v.ok === true) return isPrincipal(v.principal)
  return v.ok === false && typeof v.code === 'string'
}

function isRateDecision(value: unknown): value is McpRateLimitDecision {
  if (value === null || typeof value !== 'object') return false
  const v = value as { allowed?: unknown; code?: unknown }
  return v.allowed === true || (v.allowed === false && typeof v.code === 'string')
}

async function remoteAuthenticate(
  config: ServiceConfig,
  authorization: string | null,
): Promise<McpAuthResult> {
  const res = await postService(config, '/v1/mcp/authenticate', { authorization })
  // SG-59: the service refuses a key whose org turned AI connectors off with a
  // 403 naming `ai_connectors_blocked`. That is a decided answer, not an
  // outage, so it must not collapse into `service_unavailable` below. Any
  // other 403 is still a failed call (fail closed).
  if (res.status === 403) {
    const body: unknown = await res.json().catch(() => null)
    if (isAiConnectorsBlocked(body)) return aiConnectorsBlockedAuth()
    throw new Error('entitlements /v1/mcp/authenticate answered 403')
  }
  if (!res.ok) throw new Error(`entitlements /v1/mcp/authenticate answered ${res.status}`)
  const result: unknown = await res.json()
  if (!isAuthResult(result)) throw new Error('entitlements authenticate: malformed answer')
  if (!result.ok && isAiConnectorsBlocked({ code: result.code })) return aiConnectorsBlockedAuth()
  return withLocalMessage(withFirmFields(result, result as { orgAiPolicyChecked?: unknown }))
}

/** A service that predates migration 0004 sends no firm fields. Missing means
 *  null (a key with no firm member), never undefined, so tools can test them
 *  with `=== null`. `isPrincipal` has already refused any present value that
 *  is not a usable string, so nothing is coerced here. Only the known fields
 *  are copied, and `orgAiPolicyChecked` survives only as the literal `true`. */
function withFirmFields(
  result: McpAuthResult,
  raw: { orgAiPolicyChecked?: unknown },
): McpAuthResult {
  if (!result.ok) return result
  const p = result.principal
  const field = (value: string | null | undefined) => value ?? null
  return {
    ok: true,
    principal: {
      credentialId: p.credentialId,
      subscriptionId: p.subscriptionId,
      tokenPrefix: p.tokenPrefix,
      tier: p.tier,
      tenantId: field(p.tenantId),
      clerkOrgId: field(p.clerkOrgId),
      clerkUserId: field(p.clerkUserId),
      clerkInstance: field(p.clerkInstance),
    },
    ...(raw.orgAiPolicyChecked === true ? { orgAiPolicyChecked: true as const } : {}),
  }
}

/** The service decides; the caller-facing words are this server's. A rejection
 *  is re-worded from this repo's `MCP_ERROR_MESSAGES` (keeping the code, status
 *  and any retry or scope hint), so the text a client reads cannot point at a
 *  page that no longer exists just because the service's copy is older. */
function withLocalMessage(result: McpAuthResult): McpAuthResult {
  if (result.ok || !(result.code in MCP_ERROR_MESSAGES)) return result
  const prior = (result.body as { error?: { retry_after?: unknown; scope?: unknown } } | null)
    ?.error
  return {
    ...result,
    body: mcpErrorEnvelope(result.code, {
      retryAfter: typeof prior?.retry_after === 'number' ? prior.retry_after : undefined,
      scope: typeof prior?.scope === 'string' ? prior.scope : undefined,
    }),
  }
}

async function remoteConsume(
  config: ServiceConfig,
  input: McpRateLimitInput,
): Promise<McpRateLimitDecision> {
  const result = await callService<unknown>(config, '/v1/mcp/consume', {
    credentialId: input.credentialId,
    tier: input.tier,
    scope: input.scope,
  })
  if (!isRateDecision(result)) throw new Error('entitlements consume: malformed answer')
  return result
}

function recordShadow(
  config: ServiceConfig,
  entry: {
    kind: 'authenticate' | 'rate_limit'
    credentialId: string | null
    tokenPrefix: string | null
    legacy: string
    candidate: string
  },
): Promise<void> {
  return callService(config, '/v1/shadow', entry).then(() => undefined)
}

function errorLabel(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return `error:${message.slice(0, 80)}`
}

/** Shadow work is fire-and-forget: it must never delay the legacy answer or
 *  surface as an unhandled rejection. */
function inBackground(label: string, work: () => Promise<void>): void {
  void work().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[entitlements] shadow ${label} failed:`, message)
  })
}

function headerValue(authorization: string | Array<string> | null | undefined): string | null {
  const raw = Array.isArray(authorization) ? authorization[0] : authorization
  return typeof raw === 'string' ? raw : null
}

export type GateAuthenticateOptions = {
  /**
   * Legacy and shadow modes only: do not stamp `last_used_at` while
   * authenticating. The caller stamps it with `gateTouchLastUsed` once its own
   * later checks (the org AI policy, SG-59) have let the call through, so a
   * refused call never reads as a use of the key. In `entitlements` mode the
   * service owns the stamp and this has no effect.
   */
  deferLastUsed?: boolean
}

export async function gateAuthenticate(
  authorization: string | Array<string> | null | undefined,
  options: GateAuthenticateOptions = {},
): Promise<McpAuthResult> {
  const mode = entitlementsMode()
  if (mode === 'entitlements') {
    const config = serviceConfig()
    if (!config) {
      console.error('[entitlements] mode=entitlements but the service is not configured')
      return unavailableAuth()
    }
    try {
      return await remoteAuthenticate(config, headerValue(authorization))
    } catch (err) {
      console.error('[entitlements] authenticate failed:', errorLabel(err))
      return unavailableAuth()
    }
  }

  const authOptions = { touchLastUsed: options.deferLastUsed !== true }
  const legacy =
    mode === 'legacy'
      ? applySelfHostedUnlimited(await authenticateMcpRequest(authorization, undefined, authOptions))
      : await authenticateMcpRequest(authorization, undefined, authOptions)
  const config = mode === 'shadow' ? serviceConfig() : null
  if (config) {
    inBackground('authenticate', async () => {
      let candidate: string
      try {
        candidate = describeAuth(await remoteAuthenticate(config, headerValue(authorization)))
      } catch (err) {
        candidate = errorLabel(err)
      }
      await recordShadow(config, {
        kind: 'authenticate',
        credentialId: legacy.ok ? legacy.principal.credentialId : null,
        tokenPrefix: legacy.ok ? legacy.principal.tokenPrefix : null,
        legacy: describeAuth(legacy),
        candidate,
      })
    })
  }
  return legacy
}

/**
 * Stamp `last_used_at` for a call authenticated with `deferLastUsed`, once
 * every pre-transport check has let it through. Legacy and shadow modes only
 * (Postgres owns the credential row there); in `entitlements` mode the
 * service stamps its own row and this does nothing. Best effort: resolves even
 * when the write fails.
 */
export async function gateTouchLastUsed(principal: McpPrincipal): Promise<void> {
  if (entitlementsMode() === 'entitlements') return
  await touchCredentialLastUsed(principal.credentialId, principal.tokenPrefix)
}

export async function gateConsume(
  input: McpRateLimitInput,
  tokenPrefix: string | null = null,
): Promise<McpRateLimitDecision> {
  const mode = entitlementsMode()
  if (mode === 'entitlements') {
    const config = serviceConfig()
    try {
      if (!config) throw new Error('service not configured')
      return await remoteConsume(config, input)
    } catch (err) {
      console.error(
        `[entitlements] consume failed (credential=${input.credentialId}):`,
        errorLabel(err),
      )
      return {
        allowed: false,
        code: 'service_unavailable',
        retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS,
        scope: input.scope,
      }
    }
  }

  const legacy = await consumeMcpRateWindow(input)
  const config = mode === 'shadow' ? serviceConfig() : null
  if (config) {
    inBackground('consume', async () => {
      let candidate: string
      try {
        candidate = describeRate(await remoteConsume(config, input))
      } catch (err) {
        candidate = errorLabel(err)
      }
      await recordShadow(config, {
        kind: 'rate_limit',
        credentialId: input.credentialId,
        tokenPrefix,
        legacy: describeRate(legacy),
        candidate,
      })
    })
  }
  return legacy
}

/** Meter one call. Resolves even when the write fails, like `recordMcpUsage`. */
export async function gateUsage(entry: McpUsageEntry & { quality?: Quality }): Promise<void> {
  if (entitlementsMode() !== 'entitlements') {
    await recordMcpUsage(entry)
    return
  }
  const config = serviceConfig()
  try {
    if (!config) throw new Error('service not configured')
    await callService(config, '/v1/mcp/usage', entry)
  } catch (err) {
    // Same shape as `recordMcpUsage`'s failure line: during an outage this is
    // the only record the lost row ever had.
    console.error(
      `[mcp-usage] usage write to entitlements failed (credential=${entry.credentialId}, ` +
        `subscription=${entry.subscriptionId}, tool=${entry.tool}, scope=${entry.scope}, ` +
        `outcome=${entry.outcome}${entry.errorCode ? `, error=${entry.errorCode}` : ''}):`,
      errorLabel(err),
    )
  }
}
