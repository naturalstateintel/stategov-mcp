/**
 * Org AI policy enforcement (SG-59, HECVAT 4.1.6 AIGN-02).
 *
 * An org administrator can turn AI connectors off in StateGov Settings. The
 * setting lives in platform-api; this server asks for it before it serves any
 * MCP call made with a credential that belongs to an org (or a legacy tenant
 * linked to one):
 *
 *   GET {base}/api/service/org-ai-policy/{tenant_key}
 *   x-stategov-service-token: <service token>
 *   200 {"tenant_key", "ai_connectors_enabled", "ai_summaries_enabled"}
 *   503 when platform-api cannot read its settings store
 *
 * Posture:
 *   - NO ALLOW CACHE. Every MCP request asks again, so an admin's "off" takes
 *     effect on the very next call made with a token issued before it.
 *   - FAIL CLOSED. A timeout, a network error, a non-200 or a body that does not
 *     say `ai_connectors_enabled: true` or `false` is `unavailable`, and the
 *     caller refuses the request. Only an explicit `true` serves.
 *   - NO REDIRECTS. A 3xx is a failed read (`redirect: 'error'`), so the token
 *     never follows a redirect to another origin and a redirected 200 never
 *     counts as an answer.
 *   - The service token is never logged, and neither is a fetch error's text.
 *
 * Env:
 *   ORG_AI_POLICY_API_BASE       base URL; falls back to STATELEG_API_BASE, then
 *                                the production platform-api.
 *   ORG_AI_POLICY_SERVICE_TOKEN  service token; falls back to
 *                                STATELEG_FOLLOWS_SERVICE_TOKEN. At least 32
 *                                characters, or it counts as unset.
 *   MCP_REQUIRE_ORG_AI_POLICY    `1`/`true`: enforcement is on even with no
 *                                token, so a missing token refuses every org
 *                                call (`unavailable`) instead of skipping.
 *
 * Enforcement is active whenever a usable token is configured, or when
 * `MCP_REQUIRE_ORG_AI_POLICY` is set.
 */

import { SERVICE_TOKEN_HEADER } from './stategov-firm-apis'

export const ORG_AI_POLICY_DEFAULT_BASE = 'http://localhost:3001'
export const ORG_AI_POLICY_TIMEOUT_MS = 2_000
export const ORG_AI_POLICY_MIN_TOKEN_LENGTH = 32

export const AI_CONNECTORS_BLOCKED_CODE = 'ai_connectors_blocked'
export const AI_CONNECTORS_BLOCKED_DESCRIPTION =
  'AI connectors are disabled by your organization administrator.'

/** The Cache-Control every policy refusal carries: one caller's refusal must
 *  never be replayed to another, or to the same caller after a re-enable. */
export const POLICY_CACHE_CONTROL = 'private, no-store'

export type OrgAiPolicyStatus = 'allowed' | 'blocked' | 'unavailable'
export type OrgAiPolicyDecision = { status: OrgAiPolicyStatus }

type PolicyConfig = {
  active: boolean
  baseUrl: string
  /** Null when no usable token is configured. */
  token: string | null
}

function flagOn(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase() ?? ''
  return v === '1' || v === 'true'
}

export function orgAiPolicyConfig(env: NodeJS.ProcessEnv = process.env): PolicyConfig {
  const baseUrl = (
    env.ORG_AI_POLICY_API_BASE?.trim() ||
    env.STATELEG_API_BASE?.trim() ||
    ORG_AI_POLICY_DEFAULT_BASE
  ).replace(/\/+$/, '')
  const raw = env.ORG_AI_POLICY_SERVICE_TOKEN?.trim() || env.STATELEG_FOLLOWS_SERVICE_TOKEN?.trim() || ''
  const token = raw.length >= ORG_AI_POLICY_MIN_TOKEN_LENGTH ? raw : null
  return { active: token !== null || flagOn(env.MCP_REQUIRE_ORG_AI_POLICY), baseUrl, token }
}

/** True when org AI policy is enforced on this process. */
export function orgAiPolicyEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return orgAiPolicyConfig(env).active
}

let warnedMissingToken = false

/** Test seam: the warning damper is process-wide. */
export function resetOrgAiPolicyWarningsForTesting(): void {
  warnedMissingToken = false
}

/**
 * One live read of the org's AI connector setting. Never cached. Resolves to
 * `allowed` only on a 200 whose body says `ai_connectors_enabled: true`.
 */
export async function checkOrgAiConnectorsPolicy(
  tenantKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrgAiPolicyDecision> {
  const config = orgAiPolicyConfig(env)
  if (!config.token) {
    if (!warnedMissingToken) {
      warnedMissingToken = true
      console.error(
        '[org-ai-policy] MCP_REQUIRE_ORG_AI_POLICY is set but no service token of at least ' +
          `${ORG_AI_POLICY_MIN_TOKEN_LENGTH} characters is configured; refusing org calls.`,
      )
    }
    return { status: 'unavailable' }
  }
  const key = tenantKey.trim()
  if (!key) return { status: 'unavailable' }
  try {
    const res = await fetch(
      `${config.baseUrl}/api/service/org-ai-policy/${encodeURIComponent(key)}`,
      {
        method: 'GET',
        headers: { accept: 'application/json', [SERVICE_TOKEN_HEADER]: config.token },
        cache: 'no-store',
        // Never follow a redirect: it could carry the service token to another
        // origin, and a redirected 200 is not platform-api's answer.
        redirect: 'error',
        signal: AbortSignal.timeout(ORG_AI_POLICY_TIMEOUT_MS),
      },
    )
    if (res.status !== 200) {
      // Drain so the socket is released; the body is not needed.
      await res.body?.cancel().catch(() => undefined)
      console.error(`[org-ai-policy] policy read answered ${res.status}; failing closed`)
      return { status: 'unavailable' }
    }
    let body: unknown
    try {
      body = await res.json()
    } catch {
      console.error('[org-ai-policy] policy read returned malformed JSON; failing closed')
      return { status: 'unavailable' }
    }
    const enabled =
      body !== null && typeof body === 'object'
        ? (body as { ai_connectors_enabled?: unknown }).ai_connectors_enabled
        : undefined
    if (enabled === true) return { status: 'allowed' }
    if (enabled === false) return { status: 'blocked' }
    console.error('[org-ai-policy] policy read had no boolean ai_connectors_enabled; failing closed')
    return { status: 'unavailable' }
  } catch {
    // A fixed line only. A fetch error's text can echo request header values
    // (an invalid header names its value), and one of them is the token.
    console.error('[org-ai-policy] policy read failed; failing closed')
    return { status: 'unavailable' }
  }
}

export type AiConnectorsBlockedBody = {
  code: typeof AI_CONNECTORS_BLOCKED_CODE
  error: typeof AI_CONNECTORS_BLOCKED_CODE
  error_description: string
}

export function aiConnectorsBlockedBody(): AiConnectorsBlockedBody {
  return {
    code: AI_CONNECTORS_BLOCKED_CODE,
    error: AI_CONNECTORS_BLOCKED_CODE,
    error_description: AI_CONNECTORS_BLOCKED_DESCRIPTION,
  }
}

/** The HTTP answer for a refused call: 403, private no-store, the shared body. */
export function aiConnectorsBlockedResponse(): {
  status: 403
  headers: Record<string, string>
  body: AiConnectorsBlockedBody
} {
  return {
    status: 403,
    headers: { 'content-type': 'application/json', 'cache-control': POLICY_CACHE_CONTROL },
    body: aiConnectorsBlockedBody(),
  }
}

/** True when an upstream answer body names the blocked code, as `code` or `error`. */
export function isAiConnectorsBlocked(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false
  const b = body as { code?: unknown; error?: unknown }
  if (b.code === AI_CONNECTORS_BLOCKED_CODE || b.error === AI_CONNECTORS_BLOCKED_CODE) return true
  // Also accept the MCP envelope shape (`{ error: { code } }`).
  const nested = b.error as { code?: unknown } | null | undefined
  return typeof nested === 'object' && nested !== null && nested.code === AI_CONNECTORS_BLOCKED_CODE
}
