/**
 * Server-only client for the substrate's FIRM change feed
 * (`GET /api/tenants/{tenant_key}/changes`, platform-api `api/tenant_changes.py`).
 *
 * A firm's watch list is shared by everyone in its Clerk org and lives in the
 * substrate under the app tenant id (`tenants.id`, the same key
 * `stategov-watch-sync.ts` pushes). The MCP reads it with a dedicated
 * READ-ONLY secret, `STATELEG_FEED_TOKEN` (the substrate's TENANT_FEED_TOKEN),
 * and never with the write-capable sync token.
 *
 * The secret does not name a tenant, so the CALLER owns isolation: the tenant
 * key passed here must come from the server-resolved MCP principal, never
 * from a header or a tool argument.
 */
import { cachedJsonRead, readCacheKey } from './read-cache'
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
): Promise<FirmChangesResponse> {
  const token = feedToken()
  if (!token) throw new Error('firm change feed is not configured (STATELEG_FEED_TOKEN)')
  const qs = new URLSearchParams()
  if (params.cursor) qs.set('cursor', params.cursor)
  if (params.limit != null) qs.set('limit', String(params.limit))
  if (params.types && params.types.length > 0) qs.set('types', params.types.join(','))
  if (params.bill_id) qs.set('bill_id', params.bill_id)
  if (params.since) qs.set('since', params.since)
  const s = qs.toString()
  const path = `/api/tenants/${encodeURIComponent(tenantKey)}/changes${s ? `?${s}` : ''}`
  const url = `${statelegBase()}${path}`
  // Firm cache, keyed on the tenant AND the full query (the URL carries both, and
  // the tenant is named again so the boundary is explicit). Never the token.
  return cachedJsonRead<FirmChangesResponse>(
    'firm',
    readCacheKey('firm-changes', tenantKey, url),
    async (upstream) => {
      const res = await fetch(url, {
        headers: { accept: 'application/json', [FIRM_FEED_TOKEN_HEADER]: token },
        cache: 'no-store',
        signal: upstream,
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        // The path carries only the tenant uuid, never the secret.
        throw new Error(`stateleg firm feed → ${res.status}: ${body.slice(0, 200) || res.statusText}`)
      }
      return res
    },
    signal,
  )
}
