/** Private reads bypass the shared cache. Platform authorizes each request. */
import { statelegBase } from './stateleg-api'

export const FIRM_FEED_TOKEN_HEADER = 'x-stateleg-feed-token'

function feedToken(): string {
  return process.env.STATELEG_FEED_TOKEN?.trim() ?? ''
}

/** False when the feed secret is not provisioned on this process. */
export function firmFeedConfigured(): boolean {
  return feedToken().length > 0
}

/** What the firm watches, by item type (`tenant_watch_subscriptions`). */
export interface FirmWatching {
  bills: number
  committees: number
  topics: number
  hearings: number
  total: number
}

export interface FirmChange {
  id: string
  seq: number
  event_type: string
  bill: {
    bill_id: string
    session_code: string | null
    jurisdiction: string | null
    title: string | null
    status: string | null
    disposition: string | null
  } | null
  committee: { id: string; name: string | null; chamber: string | null } | null
  watchlist_id: string | null
  payload: Record<string, unknown>
  created_at: string
  source_links: {
    arkleg_bill_url: string | null
    document_url: string | null
    platform_bill_api: string | null
  }
}

export interface FirmChangesResponse {
  watching: FirmWatching
  /** Newest first. */
  events: Array<FirmChange>
  /** Pass back as `cursor` for the next, older page. Null when there is none. */
  next_cursor: string | null
  has_more: boolean
}

export interface FirmChangesParams {
  cursor?: string
  limit?: number
  types?: Array<string>
  bill_id?: string
  /** YYYY-MM-DD; events created on or after this date. */
  since?: string
}

export async function listFirmChanges(
  tenantKey: string,
  params: FirmChangesParams = {},
  signal?: AbortSignal,
  actor?: string,
): Promise<FirmChangesResponse> {
  const headers = feedHeaders(tenantKey, actor)
  const qs = new URLSearchParams()
  if (params.cursor) qs.set('cursor', params.cursor)
  if (params.limit != null) qs.set('limit', String(params.limit))
  if (params.types && params.types.length > 0) qs.set('types', params.types.join(','))
  if (params.bill_id) qs.set('bill_id', params.bill_id)
  if (params.since) qs.set('since', params.since)
  const s = qs.toString()
  const path = `/api/tenants/${encodeURIComponent(tenantKey)}/changes${s ? `?${s}` : ''}`
  const url = `${statelegBase()}${path}`
  const res = await fetch(url, { headers, signal, cache: 'no-store', redirect: 'error' })
  if (!res.ok) throw new Error(`firm feed answered ${res.status}`)
  return await res.json() as FirmChangesResponse
}

export function feedHeaders(tenantKey: string, actor?: string) {
  if (!tenantKey.startsWith('org:org_') || !actor?.startsWith('user_') || !feedToken()) {
    throw new Error('An individual organization credential is required')
  }
  return {
    accept: 'application/json',
    [FIRM_FEED_TOKEN_HEADER]: feedToken(),
    'x-stategov-acting-org': tenantKey.slice(4),
    'x-stategov-acting-user': actor,
  }
}
