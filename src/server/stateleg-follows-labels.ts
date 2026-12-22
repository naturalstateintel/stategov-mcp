import { feedHeaders } from './stateleg-firm-feed'
import { statelegBase } from './stateleg-api'

export const WATCHLIST_LABELS_TIMEOUT_MS = 3_000

export async function listWatchlistLabels(
  tenantKey: string,
  ids: ReadonlyArray<string>,
  actor?: string,
): Promise<ReadonlyMap<string, string>> {
  const token = process.env.STATELEG_FEED_TOKEN?.trim() ?? ''
  if (!token || ids.length === 0) return new Map()
  const base = statelegBase()
  const url = new URL(`${base}/api/follows/labels`)
  url.searchParams.set('tenant', tenantKey)
  url.searchParams.set('ids', ids.join(','))
  const res = await fetch(url, {
    headers: feedHeaders(tenantKey, actor),
    signal: AbortSignal.timeout(WATCHLIST_LABELS_TIMEOUT_MS),
    cache: 'no-store',
    redirect: 'error',
  })
  if (!res.ok) throw new Error(`follows labels answered ${res.status}`)
  const body: unknown = await res.json()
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
