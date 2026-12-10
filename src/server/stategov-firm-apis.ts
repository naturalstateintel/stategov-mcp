/**
 * Server-only clients for the two FIRM workspace backends the MCP acts in:
 * whip-api (StateGov Count) and clip-api (StateGov Clips).
 *
 * Both APIs accept a service caller: a shared secret plus the acting Clerk user
 * and org. The API re-checks with Clerk that the user belongs to the org, then
 * runs the request exactly as if that person had made it in the app, so a write
 * lands under their name with the app's normal history. A call that names an
 * org but no user is an org reader and may only read (see each API's
 * DEVIATIONS.md, "Service actor").
 *
 * The acting ids passed here must come from the server-resolved MCP principal,
 * never from a header or a tool argument: they are the whole firm wall.
 *
 * Personal actor (clip-api only, W106B): a solo Pro person with no Clerk org is
 * named with `x-stategov-acting-personal: 1` plus the acting user and NO acting
 * org. clip-api then runs the call in that person's own tenant and always
 * checks their own Clips grant (fail closed). whip-api has no personal path, so
 * a personal actor is refused here before any request leaves for it.
 *
 * Secrets: `WHIP_SERVICE_TOKEN` and `CLIP_SERVICE_TOKEN`.
 * Never logged; an unset secret means that workspace is not turned on here.
 */

import { safeErrorCode } from './upstream-error-text'

export const SERVICE_TOKEN_HEADER = 'x-stategov-service-token'
export const ACTING_USER_HEADER = 'x-stategov-acting-user'
export const ACTING_ORG_HEADER = 'x-stategov-acting-org'
/** "1": act for the user's personal (solo) tenant. Sent only with a user and never with an org. */
export const ACTING_PERSONAL_HEADER = 'x-stategov-acting-personal'

export type FirmApp = 'whip' | 'clip'

/**
 * Who the call is made as. A firm actor names its org; `userId` null is an org
 * reader (reads only). A personal actor names a user and no org, and reaches
 * only that person's own tenant (clip-api only).
 */
export type FirmActor =
  | { orgId: string; userId: string | null; personal?: false }
  | { orgId: null; userId: string; personal: true }

const APPS: Record<FirmApp, { label: string; notEntitledMessage: string; baseEnv: string; defaultBase: string; tokenEnv: string }> = {
  whip: {
    label: 'StateGov Count',
    notEntitledMessage: 'Whip counts are not enabled on this StateGov plan yet. Ask your admin or StateGov to turn StateGov Count on.',
    baseEnv: 'STATEGOV_WHIP_API_URL',
    defaultBase: 'https://whip-api.stategov.io',
    tokenEnv: 'WHIP_SERVICE_TOKEN',
  },
  clip: {
    label: 'StateGov Clips',
    notEntitledMessage: 'Clips are not enabled on this StateGov plan yet. Ask your admin or StateGov to turn Clips on.',
    baseEnv: 'STATEGOV_CLIP_API_URL',
    defaultBase: 'https://clip-api.stategov.io',
    tokenEnv: 'CLIP_SERVICE_TOKEN',
  },
}

function token(app: FirmApp): string {
  return process.env[APPS[app].tokenEnv]?.trim() ?? ''
}

function base(app: FirmApp): string {
  return (process.env[APPS[app].baseEnv]?.trim() || APPS[app].defaultBase).replace(/\/+$/, '')
}

/** False when this process holds no service secret for that app. */
export function firmAppConfigured(app: FirmApp): boolean {
  return token(app).length > 0
}

/**
 * A refusal or failure from a firm API, with the status and the API's own
 * error code so a tool can turn it into words for the person.
 */
export class FirmApiError extends Error {
  constructor(
    readonly app: FirmApp,
    readonly status: number,
    readonly code: string | null,
    readonly body: Record<string, unknown> | null,
    message: string,
  ) {
    super(message)
    this.name = 'FirmApiError'
  }
}

/** What each status means to the person, in their words, not the API's. */
function failureSentence(app: FirmApp, status: number, code: string | null): string {
  const { label, notEntitledMessage } = APPS[app]
  if (status === 401) {
    return `${label} did not accept this server's service credentials. This is a StateGov setup problem, not yours; tell your StateGov contact.`
  }
  if (status === 403) {
    if (code === 'feature_not_entitled' || code === 'not_entitled') {
      return notEntitledMessage
    }
    return `${label} says this person or firm cannot do that (${code ?? 'not_available'}). They may not be a member of this firm in StateGov, or ${label} may not be turned on for the firm.`
  }
  if (status === 404) return `${label} has no such record for this firm.`
  if (status === 409 && code === 'render_not_done') return 'That clip is not finished yet. Check it again with clip_get in a minute.'
  if (status === 410) return 'That clip has expired or was deleted, so it can no longer be downloaded. Make it again with clip_create.'
  if (status === 429 && code === 'daily_render_cap') return `The ${label} daily clip limit is reached for this person. It resets at midnight UTC.`
  if (status === 429) return `${label} is busy for this person right now (${code ?? 'rate_limited'}); try again shortly.`
  if (status >= 500) return `${label} is not answering right now (${status}); try again shortly.`
  return `${label} refused the request (${status}${code ? `, ${code}` : ''}).`
}

/**
 * One call to a firm API as the actor. Returns the parsed JSON body on 2xx.
 * Every non-2xx is a `FirmApiError` carrying the API's error code and body, so
 * a tool can handle the statuses it expects (a 409 asking for confirmation,
 * say) and let the rest surface as a sentence.
 */
export async function firmFetch<T>(
  app: FirmApp,
  actor: FirmActor,
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const secret = token(app)
  if (!secret) {
    throw new FirmApiError(app, 0, 'not_configured', null, `${APPS[app].label} is not connected to this AI server yet. Tell your StateGov contact.`)
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    [SERVICE_TOKEN_HEADER]: secret,
  }
  if (actor.personal === true) {
    // Fail closed: only clip-api knows the personal path, and it needs a real
    // user. Never fall back to sending an org header or no identity at all.
    const userId = typeof actor.userId === 'string' ? actor.userId.trim() : ''
    if (app !== 'clip' || !userId || actor.orgId !== null) {
      throw new FirmApiError(app, 0, 'personal_not_supported', null, `${APPS[app].label} needs a firm for this. Ask your StateGov admin.`)
    }
    headers[ACTING_PERSONAL_HEADER] = '1'
    headers[ACTING_USER_HEADER] = userId
  } else {
    headers[ACTING_ORG_HEADER] = actor.orgId
    if (actor.userId) headers[ACTING_USER_HEADER] = actor.userId
  }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${base(app)}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal,
    cache: 'no-store',
    // A service-token call never follows a redirect: a 3xx would replay the
    // secret header against wherever the Location points.
    redirect: 'error',
  })
  const text = await res.text().catch(() => '')
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  const body = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  if (!res.ok) {
    // Only a code-shaped `error` reaches a sentence; anything else is upstream free text.
    const code = safeErrorCode(body?.error)
    throw new FirmApiError(app, res.status, code, body, failureSentence(app, res.status, code))
  }
  return parsed as T
}
