/**
 * Public read client for The Square's local government records in the
 * substrate (platform-api `api/docket.py`, mounted at `/api/docket`, and the
 * `LOCAL` lens of `GET /api/search/global`).
 *
 * The same public endpoints The Square app reads; no credential. Base URL is
 * `STATELEG_API_BASE`, like every other platform read.
 */
import { statelegBase } from './stateleg-api'

export class SquareApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message)
    this.name = 'SquareApiError'
  }
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${statelegBase()}${path}`, {
    headers: { accept: 'application/json' },
    signal,
    cache: 'no-store',
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let code: string | null = null
    let message: string | null = null
    try {
      const body = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown }
      const d = (typeof body.detail === 'object' && body.detail !== null ? body.detail : body) as Record<string, unknown>
      code = typeof d.error === 'string' ? d.error : null
      message = typeof d.message === 'string' ? d.message : typeof body.detail === 'string' ? body.detail : null
    } catch {
      // Not JSON; the status says enough.
    }
    throw new SquareApiError(res.status, code, message ?? `The Square's records answered ${res.status} for ${path.split('?')[0]}.`)
  }
  return (await res.json()) as T
}

export interface SquareSource {
  id: string
  kind: string | null
  title: string | null
  url: string | null
  publisher: string | null
  published_at: string | null
  retrieved_at: string | null
}

export interface SquareBody {
  id: string
  level: string
  kind: string
  name: string
  short_name: string | null
  jurisdiction_name?: string | null
  seat_count?: number | null
  schedule_text?: string | null
  website_url?: string | null
  coverage?: Record<string, unknown> | null
}

export interface SquareOutcome {
  status: string
  label: string | null
  vote_kind?: string | null
  yes?: number | null
  no?: number | null
  abstain?: number | null
  absent?: number | null
  decided_on?: string | null
  as_written?: string | null
  source_kind?: string | null
  source_id: string | null
  source_url: string | null
}

export interface SquareItemCard {
  id: string
  meeting_id: string
  body: { id: string; level: string; short_name: string | null }
  date: string
  kind: string
  number: string | null
  title: string
  title_as_posted: string
  plain_method: string
  money_total_cents: number | null
  outcome: SquareOutcome
}

/** The meeting card fields the MCP reads; the endpoint returns more. */
export interface SquareMeeting {
  id: string
  date?: string
  meeting_date?: string
  starts_at?: string | null
  status?: string
  title?: string | null
  body: SquareBody
  all_items?: Array<SquareItemCard>
  sources: Array<SquareSource>
  [key: string]: unknown
}

export interface SquareItemDetail {
  id: string
  meeting: Record<string, unknown>
  body: SquareBody
  kind: string
  number: string | null
  section: string | null
  title_as_posted: string
  text_as_posted: string | null
  plain: { title: string; summary: string | null; method: string; source_id: string | null }
  sponsor_as_written: string | null
  case_numbers: Array<string>
  money: Array<{ amount_cents: number; as_written: string; context: string | null }>
  outcome: SquareOutcome
  roll_call: { votes: Array<{ member_id: string | null; name: string; position: string }>; source_id: string | null } | null
  history: Array<Record<string, unknown>>
  sources: Array<SquareSource>
}

export interface SquarePlaces {
  places: Array<{ zip: string; name: string; county: string }>
}

export interface SquarePlace {
  zip: string
  name: string
  bodies: Array<SquareBody>
  sources: Array<SquareSource>
}

export interface SquareBodyDetail {
  zip: string
  today: string
  body: SquareBody
  members: Array<Record<string, unknown>>
  votes_note: string | null
  upcoming: Array<Record<string, unknown>>
  recent: Array<Record<string, unknown>>
  next_before: string | null
  sources: Array<SquareSource>
}

export interface SquareSearchHit {
  type: string
  id: string
  title: string | null
  snippet: string | null
  date: string | null
  matched?: string
  cite: {
    agenda_kind?: string
    local_item_id?: string
    local_meeting_id?: string
    meeting_date?: string
    body?: string
  } | null
}

export interface SquareSearch {
  query: string
  degraded: boolean
  degraded_reason: string | null
  hits: Array<SquareSearchHit>
}

const seg = encodeURIComponent

export function searchLocal(
  params: { q: string; date_from?: string; date_to?: string; limit?: number },
  signal?: AbortSignal,
): Promise<SquareSearch> {
  const qs = new URLSearchParams({ q: params.q, jurisdiction: 'LOCAL', types: 'agendas' })
  if (params.date_from) qs.set('date_from', params.date_from)
  if (params.date_to) qs.set('date_to', params.date_to)
  qs.set('limit', String(params.limit ?? 20))
  return get(`/api/search/global?${qs.toString()}`, signal)
}

export function listPlaces(signal?: AbortSignal): Promise<SquarePlaces> {
  return get('/api/docket/places', signal)
}

export function getPlace(zip: string, signal?: AbortSignal): Promise<SquarePlace> {
  return get(`/api/docket/places/${seg(zip)}`, signal)
}

export function getBody(
  bodyId: string,
  params: { zip: string; before?: string; limit?: number },
  signal?: AbortSignal,
): Promise<SquareBodyDetail> {
  const qs = new URLSearchParams({ zip: params.zip })
  if (params.before) qs.set('before', params.before)
  if (params.limit) qs.set('limit', String(params.limit))
  return get(`/api/docket/bodies/${seg(bodyId)}?${qs.toString()}`, signal)
}

export function getMeeting(meetingId: string, signal?: AbortSignal): Promise<SquareMeeting> {
  return get(`/api/docket/meetings/${seg(meetingId)}`, signal)
}

export function getItem(itemId: string, signal?: AbortSignal): Promise<SquareItemDetail> {
  return get(`/api/docket/items/${seg(itemId)}`, signal)
}
