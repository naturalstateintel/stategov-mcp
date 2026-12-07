/**
 * Authenticated platform-api client for /api/me/* endpoints (the user's
 * own tracked bills, alerts, diff-events). Every call needs a Clerk
 * session JWT — pass one in as the first argument; use the
 * useStatelegToken() hook on the client to obtain it.
 *
 * Mirrors the legacy StateClaw `web/lib/stateleg-api.ts` track helpers
 * but with the function signatures cleaned up (no extra opts wrapper).
 *
 * Cache invalidation: components that mutate the watchlist (track /
 * untrack / retag) dispatch TRACKED_BILLS_CHANGED_EVENT on `window` so
 * subscribed views (e.g. the rail's Watched bills list) refetch.
 */

export const TRACKED_BILLS_CHANGED_EVENT = 'stategov:tracked-bills-changed'

export function emitTrackedBillsChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(TRACKED_BILLS_CHANGED_EVENT))
  }
}

import { statelegBase } from './stateleg-api'

export type TrackedBillTag = 'watching' | 'priority' | 'monitoring' | 'archived'

export interface TrackedBill {
  bill_id: string
  title: string | null
  last_action_date: string | null
  status: string | null
  disposition: string
  session_code: string
  tracked_at: string
  tag: TrackedBillTag
}

async function authedGet<T>(path: string, token: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${statelegBase()}${path}`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`stateleg ${path} → ${res.status}: ${body.slice(0, 200) || res.statusText}`)
  }
  return res.json() as Promise<T>
}

async function authedSend<T>(
  path: string,
  token: string,
  init: { method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
): Promise<T | null> {
  const res = await fetch(`${statelegBase()}${path}`, {
    method: init.method,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  })
  if (res.status === 204) return null
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`stateleg ${path} → ${res.status}: ${body.slice(0, 200) || res.statusText}`)
  }
  return res.json() as Promise<T>
}

export function listTrackedBills(token: string): Promise<Array<TrackedBill>> {
  return authedGet<Array<TrackedBill>>('/api/me/tracked-bills', token)
}

export function trackBill(
  token: string,
  bill_id: string,
  opts: { session_code?: string; tag?: TrackedBillTag } = {},
): Promise<TrackedBill> {
  return authedSend<TrackedBill>('/api/me/tracked-bills', token, {
    method: 'POST',
    body: { bill_id, ...opts },
  }) as Promise<TrackedBill>
}

export function untrackBill(
  token: string,
  bill_id: string,
  session_code?: string,
): Promise<void> {
  const qs = session_code ? `?session_code=${encodeURIComponent(session_code)}` : ''
  return authedSend<void>(`/api/me/tracked-bills/${encodeURIComponent(bill_id)}${qs}`, token, {
    method: 'DELETE',
  }) as Promise<void>
}

/* ── Account preferences ──────────────────────────────────────────────────────
 * Per-account delivery settings, Clerk-authed like the tracked-bills calls.
 * `email_enabled` is the account-level opt-in for emailing the user about
 * changes to bills they track. In-app alerts always show regardless; email
 * is opt-in and defaults OFF server-side (post email-flood incident).
 */

export interface UserPreferences {
  email_enabled: boolean
}

/** Read the signed-in user's delivery preferences. */
export function getPreferences(token: string, signal?: AbortSignal): Promise<UserPreferences> {
  return authedGet<UserPreferences>('/api/me/preferences', token, signal)
}

/** Update the signed-in user's delivery preferences; returns the saved state. */
export function updatePreferences(
  token: string,
  prefs: { email_enabled: boolean },
): Promise<UserPreferences> {
  return authedSend<UserPreferences>('/api/me/preferences', token, {
    method: 'PATCH',
    body: { email_enabled: prefs.email_enabled },
  }) as Promise<UserPreferences>
}

/* ── Alerts: the canonical change outbox ──────────────────────────────────────
 * The substrate's alert pipeline (track a bill → ~11 change-detectors →
 * alert_events) is the single source of truth for "what moved on your watch
 * list." Two reads expose it, both Clerk-authed and per-user:
 *
 *   - GET /api/me/alerts       → recent fired events, newest first (the in-app
 *                                activity log). Baseline-suppression rows are
 *                                hidden server-side, so this is only real fires.
 *   - GET /api/me/diff-events  → the same outbox as an ascending, seq-cursor
 *                                agent feed with bill summary + source links
 *                                embedded on every event.
 *
 * Event types are bill- or committee-scoped only (no person/topic-mention
 * alerts exist server-side). Keep this union in sync with diff_events.py
 * ALLOWED_EVENT_TYPES.
 */

export type AlertEventType =
  | 'status_changed'
  | 'hearing_scheduled'
  | 'vote_recorded'
  | 'refile_detected'
  | 'agenda_posted'
  | 'action_added'
  | 'amendment_filed'
  | 'amendment_status_changed'
  | 'sponsor_changed'
  | 'version_added'
  | 'committee_referred'
  | 'agenda_changed'
  | 'topic_match'
  // Interim intelligence (tenant-keyed substrate emitters): a study/interim
  // agenda's text was first published / revised (committee-keyed, no bill),
  // and a watched bill was recommended for study in the interim (bill-keyed).
  | 'agenda_published'
  | 'agenda_revised'
  | 'recommended_for_study'

/** A fired alert event as returned by GET /api/me/alerts (api/me.py AlertOut).
 *  `bill_id` is the measure number (e.g. "HB1001"), not the internal UUID.
 *  Committee-keyed events (agenda_posted) carry committee_* and a null bill. */
export interface AlertEvent {
  id: string
  /** One of AlertEventType; typed open so a new server event_type never breaks the client. */
  event_type: AlertEventType | string
  bill_id: string | null
  title: string | null
  session_code: string | null
  committee_id: string | null
  committee_name: string | null
  committee_chamber: string | null
  /** Event-type-specific fields (new_disposition, meeting_date, yeas/nays, …). */
  payload: Record<string, unknown>
  created_at: string
  dispatched_at: string | null
  /** Tenant-keyed events only (watch subscriptions, via /api/stategov/alerts):
   *  which watchlist item / list fired it. Absent on legacy per-user events. */
  subscription_item_id?: string | null
  watchlist_id?: string | null
}

/** Recent fired alerts for the signed-in user, newest first (default 50). */
export function listAlerts(
  token: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<Array<AlertEvent>> {
  const qs = limit != null ? `?limit=${encodeURIComponent(String(limit))}` : ''
  return authedGet<Array<AlertEvent>>(`/api/me/alerts${qs}`, token, signal)
}

/** Bill summary embedded on a diff-event (api/diff_events.py BillSummary). */
export interface DiffEventBill {
  bill_id: string
  session_code: string
  title: string | null
  status: string | null
  disposition: string
  /** The user's tracking tag on this bill (for | against | monitor), or null. */
  tag: string | null
}

/** Public, user-facing source links the agent may cite directly. */
export interface DiffEventSourceLinks {
  arkleg_bill_url: string | null
  platform_bill_api: string
}

/** One event on the ascending agent feed (api/diff_events.py DiffEventOut). */
export interface DiffEvent {
  id: string
  /** Monotonic per-row sequence; the opaque cursor decodes to a seq. */
  seq: number
  event_type: AlertEventType | string
  bill: DiffEventBill | null
  payload: Record<string, unknown>
  created_at: string
  source_links: DiffEventSourceLinks
}

export interface DiffEventsResponse {
  events: Array<DiffEvent>
  /** Opaque cursor to pass back as `cursor` to read the next page. */
  next_cursor: string
  has_more: boolean
}

export interface DiffEventsParams {
  /** Opaque cursor from a prior response's next_cursor; omit for the first page. */
  cursor?: string
  /** Page size, 1..500 (server default 100). */
  limit?: number
  /** Restrict to these event types (must be valid AlertEventTypes). */
  types?: Array<AlertEventType | string>
  /** Include baseline-suppression rows (hidden by default). */
  include_baseline?: boolean
  /** Filter to a single bill by measure number (e.g. "HB1001"). */
  bill_id?: string
}

/** The canonical change outbox as an ascending, seq-cursor agent feed. */
export function listDiffEvents(
  token: string,
  params: DiffEventsParams = {},
  signal?: AbortSignal,
): Promise<DiffEventsResponse> {
  const qs = new URLSearchParams()
  if (params.cursor) qs.set('cursor', params.cursor)
  if (params.limit != null) qs.set('limit', String(params.limit))
  if (params.types && params.types.length > 0) qs.set('types', params.types.join(','))
  if (params.include_baseline) qs.set('include_baseline', 'true')
  if (params.bill_id) qs.set('bill_id', params.bill_id)
  const s = qs.toString()
  return authedGet<DiffEventsResponse>(`/api/me/diff-events${s ? `?${s}` : ''}`, token, signal)
}
