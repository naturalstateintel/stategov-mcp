/**
 * Server-only client for a person's OWN follow groups in platform-api: their
 * watch lists and what they follow in StateGov One.
 *
 * platform-api's `/follows` routes take a Clerk session, which this server never
 * holds. They have a service twin, `/api/service/follows` (platform-api
 * `api/follows_service.py`), that runs the same handlers for the user named in
 * `x-stategov-acting-user`, in that user's own scope only: never a firm's
 * follows, never alert settings. It is the same trust model as the Whip and
 * Clip service paths (`stategov-firm-apis.ts`): a shared secret proves the
 * caller is this server, and the acting user comes only from the
 * server-resolved MCP principal (`ctx.clerkUserId`), never from a tool argument.
 *
 * When the principal also carries a Clerk org (`ctx.clerkOrgId`), it rides in
 * `x-stategov-acting-org` so platform-api can apply that org's AI policy
 * (SG-59) to the call. Same source rule: the principal only.
 *
 * Secret: `STATELEG_FOLLOWS_SERVICE_TOKEN`, equal to
 * platform-api's `FOLLOWS_SERVICE_TOKEN`. Unset here
 * means watch lists are not connected; unset there closes the path (401).
 * Never logged.
 */
import {
  AI_CONNECTORS_BLOCKED_CODE,
  AI_CONNECTORS_BLOCKED_DESCRIPTION,
  isAiConnectorsBlocked,
} from './org-ai-policy'
import { statelegBase } from './stateleg-api'

import { ACTING_ORG_HEADER, ACTING_USER_HEADER, SERVICE_TOKEN_HEADER } from './stategov-firm-apis'

export const FOLLOWS_TOKEN_ENV = 'STATELEG_FOLLOWS_SERVICE_TOKEN'

/** One follow as platform-api returns it (`FollowOut`). */
export interface FollowRow {
  id: string
  type: 'bill' | 'committee' | 'hearing' | 'topic' | 'legislator' | string
  label: string | null
  jurisdiction: string
  bill?: string | null
  session_code?: string | null
  bill_title?: string | null
  committee_id?: string | null
  committee_name?: string | null
  meeting_id?: string | null
  terms?: Array<string> | null
  exclude_terms?: Array<string> | null
  legislator?: string | null
  created_at?: string
}

/** One follow group (`GroupOut`). The goal fields arrive with lane sync's migration; older deploys omit them. */
export interface FollowGroup {
  id: string
  label: string | null
  items: Array<FollowRow>
  goals?: Array<string>
  dismissed?: Array<string>
  muted_terms?: Array<string>
  app_state?: unknown
  updated_at?: string | null
}

export interface FollowsSnapshot {
  owner: string
  groups: Array<FollowGroup>
}

/** One follow as platform-api accepts it (`FollowIn`). */
export interface FollowInput {
  type: 'bill' | 'committee' | 'hearing' | 'topic' | 'legislator'
  label?: string | null
  jurisdiction?: string
  bill?: string | null
  session_code?: string | null
  committee_id?: string | null
  meeting_id?: string | null
  terms?: Array<string> | null
  exclude_terms?: Array<string> | null
  legislator?: string | null
}

/** A whole group as written (`GroupIn`). Absent goal fields leave the stored ones alone. */
export interface GroupInput {
  label: string
  items: Array<FollowInput>
  goals?: Array<string>
  app_state?: unknown
}

export interface GroupWriteResult {
  accepted: number
  removed: number
  unresolved: Array<string>
}

export class FollowsApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message)
    this.name = 'FollowsApiError'
  }
}

/** A Clerk org id: `org_` then Clerk's id alphabet. */
const CLERK_ORG_ID_RE = /^org_[A-Za-z0-9_-]+$/
const INVALID_ORG = Symbol('invalid acting org')

/**
 * The `x-stategov-acting-org` value for a principal's org: the bare Clerk org
 * id (a leading `org:` tenant-key prefix is stripped). Null when there is no
 * org; `INVALID_ORG` when the value is present but is not a Clerk org id.
 */
function actingOrgHeaderValue(raw: string | null | undefined): string | null | typeof INVALID_ORG {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') return INVALID_ORG
  let value = raw.trim()
  if (!value) return INVALID_ORG
  if (value.startsWith('org:')) value = value.slice('org:'.length)
  return CLERK_ORG_ID_RE.test(value) ? value : INVALID_ORG
}

function token(): string {
  return process.env[FOLLOWS_TOKEN_ENV]?.trim() ?? ''
}

/** False when this process holds no follows service secret. */
export function followsConfigured(): boolean {
  return token().length > 0
}

function failureSentence(status: number, detail: string | null): string {
  if (status === 401) {
    return 'StateGov did not accept this AI server for watch lists. This is a StateGov setup problem, not yours; tell your StateGov contact.'
  }
  if (status === 413) return detail ? `StateGov refused: ${detail}.` : 'That is more than a watch list can hold.'
  if (status === 400 || status === 422) return detail ? `StateGov refused that change: ${detail}.` : 'StateGov refused that change.'
  if (status >= 500) return `StateGov watch lists are not answering right now (${status}); try again shortly.`
  return `StateGov watch lists refused the request (${status}).`
}

/**
 * One call to the follows service path as the person. Returns parsed JSON on
 * 2xx; anything else is a `FollowsApiError` whose message is a sentence for them.
 */
export async function followsFetch<T>(
  userId: string,
  path: '' | `/groups/${string}`,
  init: {
    method?: 'GET' | 'PUT' | 'DELETE'
    body?: unknown
    signal?: AbortSignal
    /** The principal's Clerk org, when it has one. Never from a tool argument. */
    actingOrgId?: string | null
  } = {},
): Promise<T> {
  const secret = token()
  if (!secret) {
    throw new FollowsApiError(0, 'not_configured', 'Watch lists are not connected to this AI server yet. Tell your StateGov contact.')
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    [SERVICE_TOKEN_HEADER]: secret,
    [ACTING_USER_HEADER]: userId,
  }
  const orgId = actingOrgHeaderValue(init.actingOrgId)
  if (orgId === INVALID_ORG) {
    // Fail closed: sending the call without the org would skip that org's AI
    // policy (SG-59) at platform-api, and sending raw text is never right.
    throw new FollowsApiError(0, 'invalid_acting_org', 'StateGov could not confirm your organization for this request. Tell your StateGov contact.')
  }
  if (orgId) headers[ACTING_ORG_HEADER] = orgId
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${statelegBase()}/api/service/follows${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal,
    cache: 'no-store',
  })
  const text = await res.text().catch(() => '')
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!res.ok) {
    const body = parsed as { code?: unknown; detail?: unknown } | null
    // The org's administrator turned AI connectors off (SG-59). platform-api
    // names it as a top-level `code`, or inside FastAPI's `detail` object.
    if (res.status === 403 && (isAiConnectorsBlocked(body) || isAiConnectorsBlocked(body?.detail))) {
      throw new FollowsApiError(403, AI_CONNECTORS_BLOCKED_CODE, AI_CONNECTORS_BLOCKED_DESCRIPTION)
    }
    const detail = typeof body?.detail === 'string' ? body.detail : null
    const code = typeof body?.code === 'string' ? body.code : detail
    throw new FollowsApiError(res.status, code, failureSentence(res.status, detail))
  }
  return parsed as T
}
