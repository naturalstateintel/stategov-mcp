/**
 * Server-only client for the substrate's watch list label read
 * (`GET /api/follows/labels?tenant=<legacy tenant id>&ids=a,b`, platform-api).
 *
 * The firm change feed tags each event with the `watchlist_id` of the list
 * that caught it. The core kept every legacy watch list id as its follow-group
 * id, and maps the legacy tenant id to its Clerk owner, so this read turns
 * those ids into names without Postgres.
 *
 * Same secret and same isolation contract as `stateleg-firm-feed.ts`: the
 * read-only `STATELEG_FEED_TOKEN`, and a tenant key that comes from the
 * server-resolved MCP principal, never from a header or a tool argument. The
 * route answers only that owner's groups, so an id from another firm, or an
 * unknown tenant, resolves to nothing.
 */
import { cachedJsonRead, readCacheKey } from './read-cache'
import { FIRM_FEED_TOKEN_HEADER } from './stateleg-firm-feed'
import { statelegBase } from './stateleg-api'

export const WATCHLIST_LABELS_TIMEOUT_MS = 3_000

export async function listWatchlistLabels(
  tenantKey: string,
  ids: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, string>> {
  const token = process.env.STATELEG_FEED_TOKEN?.trim() ?? ''
  if (!token || ids.length === 0) return new Map()
  const base = statelegBase()
  const url = new URL(`${base}/api/follows/labels`)
  url.searchParams.set('tenant', tenantKey)
  url.searchParams.set('ids', ids.join(','))
  // Firm cache, keyed on the tenant and the sorted, de-duplicated ids, so the
  // same set asked in any order is one entry (the answer is filtered to `ids`
  // below either way). Never the token.
  const idSet = [...new Set(ids)].sort().join(',')
  const body = await cachedJsonRead<unknown>(
    'firm',
    readCacheKey('follows-labels', base, tenantKey, idSet),
    async (upstream) => {
      const timeout = AbortSignal.timeout(WATCHLIST_LABELS_TIMEOUT_MS)
      const res = await fetch(url, {
        headers: { [FIRM_FEED_TOKEN_HEADER]: token },
        signal: upstream ? AbortSignal.any([upstream, timeout]) : timeout,
      })
      if (!res.ok) throw new Error(`follows labels answered ${res.status}`)
      return res
    },
  )
  const record =
    body && typeof body === 'object' && 'labels' in body
      ? (body as { labels: unknown }).labels
      : body
  const names = new Map<string, string>()
  if (!record || typeof record !== 'object') return names
  const wanted = new Set(ids)
  for (const [id, label] of Object.entries(record as Record<string, unknown>)) {
    if (wanted.has(id) && typeof label === 'string') names.set(id, label)
  }
  return names
}
