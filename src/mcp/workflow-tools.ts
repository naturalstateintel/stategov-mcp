/**
 * Workflow tools (server 3.6.0): three read-only answers to questions buyers
 * asked nearly verbatim in discovery calls (`docs/ecosystem/prospect-intelligence.md`,
 * "Three engineering recommendations for Wave 2").
 *
 *   - get_watched_agenda:         "Where do I need to be tomorrow, and why?"
 *                                 Upcoming Arkansas meetings whose posted agenda
 *                                 carries a bill on one of the person's own lists,
 *                                 with unreadable agendas kept in a visible group.
 *   - get_watchlist_amendments:   "Which bills on my list had amendments filed
 *                                 since my last review, and which texts can I
 *                                 send back to my expert?"
 *   - get_bill_statutory_context: "This paragraph replaces a few words. What
 *                                 existing Arkansas Code would it change?"
 *
 * Scopes. Each tool declares one scope for the gate and then checks, inside
 * `run` and before any read, every other scope whose data it touches, against
 * the caller's server-resolved tier. Nothing here widens a tier:
 *
 *   - get_watched_agenda is `firm` (the person's own list) and also needs
 *     `calendars` (the meeting calendar and agendas).
 *   - get_watchlist_amendments is `firm` and also needs `commodity` (bill detail).
 *   - get_bill_statutory_context is `amendments` (a derived legal comparison,
 *     like get_bill_version_diff) and also needs `commodity` (bill detail).
 *
 * A missing grant, a key with no person, or watch lists that are not connected
 * answers `{ available: false, reason }` and makes no read at all.
 *
 * The person comes only from `ctx.clerkUserId`. A list is matched only inside
 * that person's own follow snapshot, and a list that does not exist and a list
 * that belongs to someone else get the same answer, because from here they are
 * the same: neither is in the snapshot.
 *
 * Arkansas only. A bill matches only on jurisdiction + session + normalized
 * measure, so HB1001 of 2025R never stands in for HB1001 of 2027R.
 *
 * Speech: nothing here carries transcript text or a speaker name.
 *
 * This module imports `stateleg-tools.ts` for TYPES only, like `pulse-tool.ts`,
 * so the registry can import it without a cycle.
 */
import { z } from 'zod'

import {
  getBillCodeContext,
  getHearing,
  listHearings,
  type BillCodeContext,
  type BillCodeContextBlock,
  type BillDetail,
  type HearingDetail,
  type HearingSummary,
} from '../server/stateleg-api'
import { followsConfigured, type FollowGroup } from '../server/stateleg-follows'
import { isWatchListGroup, readAllFollowGroups } from './watch-lists'
import { tierAllowsScope } from '../server/mcp-commerce/tiers.js'
import type { McpScope } from '../server/mcp-commerce/scopes.js'
import { cited, isAbsoluteHttpUrl, preferUrl, substratePath, unavailable, urlLocator, type McpLocator, type McpProvenanceEntry } from './provenance'
import { APP_BASE, NO_PERSON_MESSAGE } from './member-tools'
import { getVisibleBill } from './bill-visibility'
import { centralWallClock, meetingStart } from './pulse-tool'
import type { StatelegToolContext, ToolDef } from './stateleg-tools'

/* ── Limits ───────────────────────────────────────────────────────────────── */

export const WATCHED_AGENDA_TOOL = 'get_watched_agenda'
export const WATCHLIST_AMENDMENTS_TOOL = 'get_watchlist_amendments'
export const STATUTORY_CONTEXT_TOOL = 'get_bill_statutory_context'

export const DEFAULT_DAYS_AHEAD = 2
export const MAX_DAYS_AHEAD = 7
/** Meetings whose agenda is read per page of get_watched_agenda. */
export const AGENDA_PAGE_SIZE = 20
/** Agenda reads in flight at once. */
export const AGENDA_CONCURRENCY = 4
/** Calendar rows read per page, and pages read at most, per call. */
const CALENDAR_PAGE = 200
const CALENDAR_MAX_PAGES = 3

export const DEFAULT_AMENDMENT_LIMIT = 10
export const MAX_AMENDMENT_LIMIT = 25
/** Bill reads in flight at once. */
export const BILL_CONCURRENCY = 5

export const DEFAULT_BLOCK_LIMIT = 10
export const MAX_BLOCK_LIMIT = 25
/** Longest excerpt of current or proposed statutory text, in characters. */
export const EXCERPT_CHARS = 1500

/** Each upstream read gets this long before it is reported as not answering. */
export const WORKFLOW_READ_TIMEOUT_MS = 8_000
// The optional Code comparison should not hold up an otherwise complete bill.
export const CODE_CONTEXT_TIMEOUT_MS = 4_000

const LEGISLATURE_TZ = 'America/Chicago'
const JURISDICTION = 'AR'

/* ── Shared helpers ───────────────────────────────────────────────────────── */

export type Absent = { available: false; reason: string }
const absent = (reason: string): Absent => ({ available: false, reason })

function outOfTier(what: string, scope: McpScope): Absent {
  return absent(`${what} is not included in this credential's StateGov plan (it needs the ${scope} scope).`)
}

const LISTS_NOT_CONNECTED = 'Watch lists are not connected to this AI server yet. Tell your StateGov contact.'

const appBill = (session: string, measure: string) => `${APP_BASE}/#/bill/${encodeURIComponent(`${session}:${measure}`)}`
const appList = (id: string) => `${APP_BASE}/#/list/${encodeURIComponent(id)}`
const appCalendar = (date: string) => `${APP_BASE}/#/calendar?date=${encodeURIComponent(date)}`

const qualifier = (session: string) =>
  `?${new URLSearchParams({ session_code: session, jurisdiction: JURISDICTION }).toString()}`
const platformBill = (measure: string, session: string): McpLocator =>
  substratePath('platform', `/api/bills/${encodeURIComponent(measure)}${qualifier(session)}`)
const platformHearing = (id: string): McpLocator => substratePath('platform', `/api/hearings/${encodeURIComponent(id)}`)
const platformCodeContext = (measure: string, session: string): McpLocator =>
  substratePath('platform', `/api/bills/${encodeURIComponent(measure)}/code-context${qualifier(session)}`)

const SESSION_RE = /^[0-9]{4}[A-Z0-9]{1,4}$/
const MEASURE_RE = /^([A-Z]{1,4})0*(\d{1,6})$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** "hb 01001", "H.B. 1001" and "HB1001" are one measure: HB1001. Null when it is not one. */
export function normalizeMeasure(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const m = MEASURE_RE.exec(raw.trim().toUpperCase().replace(/[\s.\-]/g, ''))
  return m ? `${m[1]}${Number(m[2])}` : null
}

export function normalizeSession(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toUpperCase()
  return SESSION_RE.test(s) ? s : null
}

/** A real calendar date in YYYY-MM-DD. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

/** The leading YYYY-MM-DD of a substrate date or timestamp, when it is one. */
function datePart(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const d = value.trim().slice(0, 10)
  return isCalendarDate(d) ? d : null
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

const keyOf = (session: string, measure: string) => `${JURISDICTION}|${session}|${measure}`

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function records(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map(asRecord).filter((r): r is Record<string, unknown> => r !== null) : []
}

type Read<T> = { ok: true; value: T } | { ok: false; reason: string; timedOut?: true }

/**
 * One upstream read against its own timeout. A failure is a reason, never a
 * throw, so one slow record cannot fail the page. The caller's own abort still
 * propagates: a cancelled request is not a failed read.
 */
async function bounded<T>(label: string, signal: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>, timeoutMs = WORKFLOW_READ_TIMEOUT_MS): Promise<Read<T>> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    return { ok: true, value: await read(combined) }
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err
    if (timeout.aborted) {
      return { ok: false, timedOut: true, reason: `StateGov ${label} did not answer within ${timeoutMs / 1000} seconds; try again shortly.` }
    }
    return { ok: false, reason: `StateGov ${label} is not answering right now; try again shortly.` }
  }
}

/** Map with at most `limit` calls in flight, results in input order. */
export async function mapBounded<T, R>(items: ReadonlyArray<T>, limit: number, fn: (item: T, index: number) => Promise<R>): Promise<Array<R>> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/* ── The person's own list ────────────────────────────────────────────────── */

/** Identical for a list that does not exist and a list that is not this person's. */
export function listNotFound(ref: string): string {
  return `No watch list "${ref}" is among your own StateGov watch lists. Use a list id or exact list name from list_watch_lists.`
}

const isList = isWatchListGroup
const listName = (g: FollowGroup) => g.label?.trim() || 'Untitled list'

/**
 * A list by its `my-` id or its exact name (any case), from the person's own
 * snapshot only. No partial-name match: a near miss names nothing.
 */
export function resolveOwnList(groups: ReadonlyArray<FollowGroup>, ref: string): FollowGroup {
  const want = ref.trim()
  const lists = groups.filter(isList)
  const byId = lists.find((g) => g.id === want)
  if (byId) return byId
  const named = lists.filter((g) => listName(g).toLowerCase() === want.toLowerCase())
  if (named.length === 1) return named[0]
  if (named.length > 1) {
    throw new Error(`More than one of your watch lists is named "${want}". Use the list id from list_watch_lists.`)
  }
  throw new Error(listNotFound(want))
}

interface WatchedBill {
  key: string
  measure: string
  session: string
  title: string | null
}

interface WatchedBills {
  bills: Array<WatchedBill>
  /** Bill follows with no session: their identity is unresolved, so they never match. */
  missingSession: number
  otherJurisdiction: number
}

function watchedBills(g: FollowGroup): WatchedBills {
  const out: WatchedBills = { bills: [], missingSession: 0, otherJurisdiction: 0 }
  const seen = new Set<string>()
  for (const item of Array.isArray(g.items) ? g.items : []) {
    if (item?.type !== 'bill' || !item.bill) continue
    const jurisdiction = (item.jurisdiction || JURISDICTION).trim().toUpperCase()
    if (jurisdiction !== JURISDICTION) {
      out.otherJurisdiction++
      continue
    }
    const measure = normalizeMeasure(item.bill)
    const session = normalizeSession(item.session_code)
    if (!measure || !session) {
      out.missingSession++
      continue
    }
    const key = keyOf(session, measure)
    if (seen.has(key)) continue
    seen.add(key)
    out.bills.push({ key, measure, session, title: item.bill_title ?? null })
  }
  return out
}

/** The gates every list tool shares. Null when the caller may read; else why not. */
function listGate(ctx: StatelegToolContext | undefined, extra: { what: string; scope: McpScope }): Absent | null {
  if (!tierAllowsScope(ctx?.tier, 'firm')) return outOfTier('Watch lists', 'firm')
  if (!tierAllowsScope(ctx?.tier, extra.scope)) return outOfTier(extra.what, extra.scope)
  if (!ctx?.clerkUserId?.trim()) return absent(NO_PERSON_MESSAGE)
  if (!followsConfigured()) return absent(LISTS_NOT_CONNECTED)
  return null
}

async function ownList(
  userId: string,
  orgId: string | null,
  ref: string,
  signal: AbortSignal | undefined,
): Promise<FollowGroup> {
  const groups = await readAllFollowGroups({ userId, orgId }, signal)
  return resolveOwnList(groups, ref)
}

/* ── Cursors ──────────────────────────────────────────────────────────────── */

const BAD_CURSOR = 'That cursor is not one this tool issued. Call again without cursor to start from the top.'

function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new Error(BAD_CURSOR)
  }
  const rec = asRecord(parsed)
  if (!rec || rec.v !== 1 || typeof rec.o !== 'number' || !Number.isInteger(rec.o) || rec.o < 0) throw new Error(BAD_CURSOR)
  return rec
}

/** FNV-1a over the sorted keys: binds a continuation to the list as it was read. */
function fingerprint(keys: ReadonlyArray<string>): string {
  let h = 0x811c9dc5
  for (const ch of keys.join('\n')) {
    h ^= ch.codePointAt(0) ?? 0
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** Bill keys in reading order: chamber/type letters, then number. */
function compareBills(a: WatchedBill, b: WatchedBill): number {
  const [, pa, na] = MEASURE_RE.exec(a.measure) ?? []
  const [, pb, nb] = MEASURE_RE.exec(b.measure) ?? []
  if (pa !== pb) return (pa ?? '') < (pb ?? '') ? -1 : 1
  return Number(na) - Number(nb)
}

/* ═══ get_watched_agenda ═══════════════════════════════════════════════════ */

type AgendaStatus = 'itemized' | 'bills_attached' | 'pdf_only' | 'not_posted' | 'unknown' | 'unreadable'

interface MatchedBill {
  item_order: number | null
  bill_id: string
  session_code: string
  title: string | null
  app_url: string
}

interface MeetingRow {
  meeting_id: string
  committee: { id: string; name: string; chamber: string } | null
  description: string | null
  date: string
  /** HH:MM on the Central clock, or null when only a date was posted. */
  time_central: string | null
  time_posted: boolean
  starts_at: string
  room: string | null
  cancelled: boolean
  agenda_status: AgendaStatus
  agenda_pdf_url: string | null
  app_url: string
}

const AGENDA_COVERAGE_NOTE =
  'Matches use posted agenda items only, joined on jurisdiction, session and bill number. ' +
  'A meeting in indeterminate_meetings has an agenda StateGov could not read item by item, so it may still ' +
  'take up a tracked bill: open its agenda before deciding. Agendas change, sometimes the same day; ' +
  'check get_committee_agenda_changes and the posted agenda before you go.'

const INDETERMINATE_REASON: Record<Exclude<AgendaStatus, 'itemized' | 'bills_attached'>, string> = {
  pdf_only: 'The agenda is posted only as a document StateGov has not read item by item, so it is unknown whether it takes up a tracked bill. Open the agenda PDF.',
  not_posted: 'No agenda is posted for this meeting yet, so it is unknown whether it will take up a tracked bill.',
  unknown: 'StateGov cannot tell whether an agenda is posted for this meeting, so it is unknown whether it takes up a tracked bill.',
  unreadable: 'StateGov could not read this meeting record, so it is unknown whether it takes up a tracked bill.',
}

function meetingRow(h: HearingSummary | HearingDetail, start: { date: string; wall: string | null }, status: AgendaStatus): MeetingRow {
  const pdf = 'agenda_pdf_url' in h ? h.agenda_pdf_url : null
  return {
    meeting_id: h.id,
    committee: h.committee ? { id: h.committee.id, name: h.committee.name, chamber: h.committee.chamber } : null,
    description: h.description ?? null,
    date: start.date,
    time_central: start.wall ? start.wall.slice(11, 16) : null,
    time_posted: start.wall !== null,
    starts_at: h.meeting_date,
    room: h.location ?? null,
    cancelled: h.is_cancelled === true,
    agenda_status: status,
    // Verbatim off the record, or null. Never assembled.
    agenda_pdf_url: isAbsoluteHttpUrl(pdf) ? pdf : null,
    app_url: appCalendar(start.date),
  }
}

interface ScannedMeeting {
  kind: 'matched' | 'none' | 'indeterminate'
  row: Record<string, unknown>
}

function classifyMeeting(
  summary: HearingSummary,
  start: { date: string; wall: string | null },
  read: Read<HearingDetail>,
  watched: ReadonlyMap<string, WatchedBill>,
): ScannedMeeting {
  if (!read.ok || !asRecord(read.value)) {
    const row = meetingRow(summary, start, 'unreadable')
    return { kind: 'indeterminate', row: { ...row, matched_count: absent(read.ok ? INDETERMINATE_REASON.unreadable : read.reason), reason: INDETERMINATE_REASON.unreadable } }
  }
  const detail = { ...summary, ...read.value }
  const agenda = records(detail.agenda)
  const attached = records(detail.bills)
  const hasPdf = isAbsoluteHttpUrl(detail.agenda_pdf_url)
  const hasText = typeof detail.agenda_text === 'string' && detail.agenda_text.trim() !== ''

  let status: AgendaStatus
  let entries: Array<{ item_order: number | null; bill: Record<string, unknown> | null }>
  if (agenda.length > 0) {
    status = 'itemized'
    entries = agenda.map((a) => ({ item_order: Number.isInteger(a.item_order) ? (a.item_order as number) : null, bill: asRecord(a.bill) }))
  } else if (attached.length > 0) {
    status = 'bills_attached'
    entries = attached.map((b) => ({ item_order: null, bill: b }))
  } else {
    status = hasPdf || hasText || detail.has_agenda === true ? 'pdf_only' : detail.has_agenda === false ? 'not_posted' : 'unknown'
    const row = meetingRow(detail, start, status)
    return { kind: 'indeterminate', row: { ...row, matched_count: absent(INDETERMINATE_REASON[status]), reason: INDETERMINATE_REASON[status] } }
  }

  const matches: Array<MatchedBill> = []
  let unresolved = 0
  let billItems = 0
  for (const e of entries) {
    if (!e.bill) continue // a non-bill item: a presentation, a call to order
    billItems++
    const measure = normalizeMeasure(e.bill.bill_id)
    const session = normalizeSession(e.bill.session_code)
    if (!measure || !session) {
      unresolved++
      continue
    }
    const hit = watched.get(keyOf(session, measure))
    if (!hit) continue
    matches.push({
      item_order: e.item_order,
      bill_id: measure,
      session_code: session,
      title: str(e.bill.title) ?? hit.title,
      app_url: appBill(session, measure),
    })
  }
  matches.sort((a, b) => (a.item_order ?? Number.MAX_SAFE_INTEGER) - (b.item_order ?? Number.MAX_SAFE_INTEGER))
  const row = meetingRow(detail, start, status)
  const matchedCount = new Set(matches.map((m) => keyOf(m.session_code, m.bill_id))).size
  const base = {
    ...row,
    agenda_items: entries.length,
    bill_items: billItems,
    unresolved_items: unresolved,
    ...(status === 'bills_attached' ? { item_order_posted: false } : {}),
  }
  if (matches.length > 0) {
    return {
      kind: 'matched',
      row: {
        ...base,
        matched_count: matchedCount,
        // Items naming a bill StateGov could not tie to a session might be tracked bills too.
        matched_count_is_minimum: unresolved > 0,
        matched_bills: matches,
      },
    }
  }
  if (unresolved > 0) {
    const reason = `${unresolved} agenda item${unresolved === 1 ? ' names a bill' : 's name bills'} StateGov could not tie to a session, so it is unknown whether this meeting takes up a tracked bill.`
    return { kind: 'indeterminate', row: { ...base, matched_count: absent(reason), reason } }
  }
  return { kind: 'none', row: { ...base, matched_count: 0 } }
}

function startKey(start: { date: string; wall: string | null }) {
  // Untimed meetings sort after the timed ones on the same day.
  return start.wall ?? `${start.date}T~`
}

async function readCalendar(signal: AbortSignal | undefined): Promise<{ hearings: Array<HearingSummary>; complete: boolean }> {
  const hearings: Array<HearingSummary> = []
  for (let page = 0; page < CALENDAR_MAX_PAGES; page++) {
    const read = await bounded('hearing calendar', signal, (s) =>
      listHearings({ upcoming: true, legislative: true, jurisdiction: JURISDICTION, limit: CALENDAR_PAGE, offset: page * CALENDAR_PAGE }, s),
    )
    if (!read.ok) {
      if (page === 0) throw new Error(read.reason)
      return { hearings, complete: false }
    }
    const rows = Array.isArray(read.value?.hearings) ? read.value.hearings : []
    hearings.push(...rows)
    const total = typeof read.value?.total === 'number' ? read.value.total : null
    if (rows.length < CALENDAR_PAGE || (total !== null && hearings.length >= total)) return { hearings, complete: true }
  }
  return { hearings, complete: false }
}

async function runWatchedAgenda(a: Record<string, unknown>, signal: AbortSignal | undefined, ctx: StatelegToolContext | undefined) {
  signal?.throwIfAborted()
  // Every grant and the person are checked before any read.
  const gate = listGate(ctx, { what: 'The hearing calendar', scope: 'calendars' })
  if (gate) return gate
  const userId = ctx!.clerkUserId!.trim()
  const ref = String(a.watch_list_id ?? '').trim()
  if (!ref) throw new Error('Name the watch list: its id or exact name from list_watch_lists.')
  const days = typeof a.days_ahead === 'number' && Number.isInteger(a.days_ahead) ? Math.min(MAX_DAYS_AHEAD, Math.max(1, a.days_ahead)) : DEFAULT_DAYS_AHEAD

  const now = new Date()
  const today = centralWallClock(now).slice(0, 10)
  const lastDay = addDays(today, days)

  let offset = 0
  const cursorArg = typeof a.cursor === 'string' && a.cursor.trim() ? a.cursor.trim() : null

  const list = await ownList(userId, ctx?.clerkOrgId ?? null, ref, signal)
  if (cursorArg) {
    const c = decodeCursor(cursorArg)
    if (c.t !== 'agenda' || c.l !== list.id || c.from !== today || c.d !== days) {
      throw new Error('That cursor was issued for a different list, day or window. Call again without cursor to start from the top.')
    }
    offset = c.o as number
  }
  const watched = watchedBills(list)
  const listOut = {
    id: list.id,
    name: listName(list),
    bills_watched: watched.bills.length,
    unresolved_watch_items: watched.missingSession,
    other_jurisdiction_items: watched.otherJurisdiction,
    app_url: appList(list.id),
  }
  const window = { from: today, to: lastDay, days_ahead: days, timezone: LEGISLATURE_TZ }

  if (watched.bills.length === 0) {
    return {
      checked_at: now.toISOString(),
      jurisdiction: JURISDICTION,
      window,
      watch_list: listOut,
      meetings_in_window: absent('This list has no Arkansas bill with a session, so there is nothing to match and the calendar was not read.'),
      meetings_scanned: 0,
      next_cursor: null,
      complete: true,
      matched_meetings: [],
      indeterminate_meetings: [],
      checked_without_matches: [],
      coverage_note: AGENDA_COVERAGE_NOTE,
    }
  }

  const calendar = await readCalendar(signal)
  const inWindow: Array<{ h: HearingSummary; start: { date: string; wall: string | null } }> = []
  const seenIds = new Set<string>()
  for (const h of calendar.hearings) {
    if (!h || typeof h.id !== 'string' || !h.id || seenIds.has(h.id)) continue
    const jurisdiction = typeof h.jurisdiction === 'string' && h.jurisdiction ? h.jurisdiction.toUpperCase() : JURISDICTION
    if (jurisdiction !== JURISDICTION) continue
    const start = meetingStart(h.meeting_date)
    if (!start || start.date < today || start.date > lastDay) continue
    seenIds.add(h.id)
    inWindow.push({ h, start })
  }
  inWindow.sort((x, y) => {
    const kx = startKey(x.start)
    const ky = startKey(y.start)
    if (kx !== ky) return kx < ky ? -1 : 1
    return x.h.id < y.h.id ? -1 : x.h.id > y.h.id ? 1 : 0
  })

  const page = inWindow.slice(offset, offset + AGENDA_PAGE_SIZE)
  const byKey = new Map(watched.bills.map((b) => [b.key, b]))
  const scanned = await mapBounded(page, AGENDA_CONCURRENCY, async ({ h, start }) =>
    classifyMeeting(h, start, await bounded('meeting record', signal, (s) => getHearing(h.id, s)), byKey),
  )
  signal?.throwIfAborted()

  const end = offset + page.length
  const nextCursor = end < inWindow.length ? encodeCursor({ t: 'agenda', l: list.id, from: today, d: days, o: end }) : null
  return {
    checked_at: now.toISOString(),
    jurisdiction: JURISDICTION,
    window,
    watch_list: listOut,
    meetings_in_window: calendar.complete
      ? inWindow.length
      : absent('The hearing calendar did not answer in full, so meetings past the part StateGov read are missing from this scan.'),
    meetings_scanned: page.length,
    offset,
    next_cursor: nextCursor,
    complete: nextCursor === null && calendar.complete,
    matched_meetings: scanned.filter((m) => m.kind === 'matched').map((m) => m.row),
    indeterminate_meetings: scanned.filter((m) => m.kind === 'indeterminate').map((m) => m.row),
    checked_without_matches: scanned.filter((m) => m.kind === 'none').map((m) => m.row),
    coverage_note: AGENDA_COVERAGE_NOTE,
  }
}

/** Citations read off the result: each meeting's agenda PDF or its hearing path, then each matched bill. */
export function watchedAgendaProvenance(data: unknown): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec || rec.available === false) return []
  const out: Array<McpProvenanceEntry> = []
  const bills = new Map<string, McpProvenanceEntry>()
  const meetings = [...records(rec.matched_meetings), ...records(rec.indeterminate_meetings), ...records(rec.checked_without_matches)]
  meetings.forEach((m, i) => {
    const id = str(m.meeting_id)
    if (!id) {
      out.push(unavailable(`${WATCHED_AGENDA_TOOL}:meeting#${i}`, 'hearing', 'This meeting carries no id, so there is no source record to cite.'))
      return
    }
    out.push(cited(id, 'hearing', preferUrl(str(m.agenda_pdf_url), platformHearing(id))))
    for (const b of records(m.matched_bills)) {
      const measure = str(b.bill_id)
      const session = str(b.session_code)
      if (!measure || !session) continue
      const sourceId = `${session}:${measure}`
      if (!bills.has(sourceId)) bills.set(sourceId, cited(sourceId, 'bill', platformBill(measure, session)))
    }
  })
  return [...out, ...bills.values()]
}

export const WATCHED_AGENDA_TOOL_DEF: ToolDef = {
  name: WATCHED_AGENDA_TOOL,
  scope: 'firm',
  title: 'Where my watched bills are on the agenda',
  description:
    "Upcoming Arkansas committee meetings and floor sessions whose posted agenda takes up a bill on one of the person's " +
    'own watch lists, for "where do I need to be tomorrow, and why?". Pass watch_list_id (a list id or exact name from ' +
    'list_watch_lists) and days_ahead (today through that many days ahead, Central time, default 2). Bills match only on ' +
    'jurisdiction, session and bill number, so the same number in another session never matches. matched_meetings carry ' +
    'committee, Central time (or date only when no time is posted), room, cancelled flag, and each matched bill with its ' +
    'agenda item_order, title and app_url; compare meetings at the same time side by side. indeterminate_meetings have an ' +
    'agenda StateGov could not read item by item (PDF only, not posted, unreadable): matched_count is { available: false, ' +
    'reason } there, so never report them as having no tracked bills. checked_without_matches had readable agendas with ' +
    'no tracked bill. At most 20 meetings are read per call: when next_cursor is set, call again with cursor to continue, ' +
    'and say the scan is partial until complete is true. Requires a person-linked key and the calendars scope.',
  inputSchema: {
    watch_list_id: z.string().trim().min(1).max(200).describe('Watch list id or exact name, from list_watch_lists'),
    days_ahead: z
      .number()
      .int()
      .min(1)
      .max(MAX_DAYS_AHEAD)
      .optional()
      .describe(`Days past today to cover, Central time (default ${DEFAULT_DAYS_AHEAD})`),
    cursor: z.string().trim().min(1).max(400).optional().describe('next_cursor from the previous page of this same list and window'),
  },
  run: (a, signal, ctx) => runWatchedAgenda(a, signal, ctx),
  provenance: watchedAgendaProvenance,
}

/* ═══ get_watchlist_amendments ═════════════════════════════════════════════ */

export const AMENDMENT_COVERAGE_NOTE =
  'This scan finds amendments FILED on or after `since`, from the official bill records. A filing-date filter ' +
  'cannot detect an amendment filed before `since` that was adopted, rejected or withdrawn since; check status ' +
  'and last_action for that. A filed amendment is not an engrossed version: compare published text only with ' +
  'get_bill_version_diff on two versions that have has_text true, and never tie an amendment to a version by date alone. ' +
  'A bill in failed_bills was not read, and a page with failed bills or a next_cursor is not an all-clear.'

const DIFF_NOT_READY =
  'Fewer than two published versions of this bill have extracted text, so there is no redline to send yet. ' +
  'Send the amendment PDF instead.'

interface AmendmentOut {
  amendment_number: string | null
  chamber: string | null
  filed_date: string | null
  status: string | null
  pdf_url: string | null
}

function amendmentOut(a: Record<string, unknown>): AmendmentOut {
  const pdf = str(a.pdf_url)
  return {
    amendment_number: str(a.amendment_number),
    chamber: str(a.chamber),
    filed_date: datePart(a.filed_date),
    status: str(a.status),
    pdf_url: isAbsoluteHttpUrl(pdf) ? pdf : null,
  }
}

function lastAction(actions: unknown): Record<string, unknown> | Absent {
  let best: Record<string, unknown> | null = null
  let bestDate = ''
  for (const act of records(actions)) {
    const d = datePart(act.action_date)
    if (d && d >= bestDate) {
      best = act
      bestDate = d
    }
  }
  if (!best) return absent('The bill record carries no dated action.')
  return { date: bestDate, chamber: str(best.chamber), description: str(best.action_description) }
}

function versionsOut(versions: unknown) {
  return records(versions).map((v) => {
    const pdf = str(v.pdf_url)
    return {
      doc_id: typeof v.doc_id === 'number' && Number.isInteger(v.doc_id) ? v.doc_id : null,
      version_label: str(v.version_label),
      filed_date: datePart(v.filed_date),
      has_text: v.has_text === true,
      pdf_url: isAbsoluteHttpUrl(pdf) ? pdf : null,
    }
  })
}

type BillScan =
  | { kind: 'failed'; row: Record<string, unknown> }
  | { kind: 'read'; match: Record<string, unknown> | null; undated: Record<string, unknown> | null; quiet: Record<string, unknown> | null }

function scanBill(bill: WatchedBill, read: Read<BillDetail>, since: string): BillScan {
  const base = { bill_id: bill.measure, session_code: bill.session, app_url: appBill(bill.session, bill.measure) }
  if (!read.ok) return { kind: 'failed', row: { ...base, title: bill.title, reason: read.reason } }
  const detail = asRecord(read.value)
  if (!detail) return { kind: 'failed', row: { ...base, title: bill.title, reason: 'StateGov returned no record for this bill.' } }
  const returnedSession = normalizeSession(detail.session_code)
  const returnedMeasure = normalizeMeasure(detail.bill_id)
  if ((returnedSession && returnedSession !== bill.session) || (returnedMeasure && returnedMeasure !== bill.measure)) {
    return {
      kind: 'failed',
      row: { ...base, title: bill.title, reason: `StateGov answered with ${returnedMeasure ?? 'a bill'} of ${returnedSession ?? 'another session'}, not this bill, so it was not used.` },
    }
  }
  if (!Array.isArray(detail.amendments)) {
    return { kind: 'failed', row: { ...base, title: str(detail.title) ?? bill.title, reason: 'The bill record did not include its amendment list, so new filings cannot be ruled out.' } }
  }
  const amendments = records(detail.amendments).map(amendmentOut)
  const byDate = (x: AmendmentOut, y: AmendmentOut) =>
    (x.filed_date ?? '') < (y.filed_date ?? '') ? -1 : (x.filed_date ?? '') > (y.filed_date ?? '') ? 1 : (x.amendment_number ?? '').localeCompare(y.amendment_number ?? '', 'en', { numeric: true })
  const fresh = amendments.filter((x) => x.filed_date !== null && x.filed_date >= since).sort(byDate)
  const undated = amendments.filter((x) => x.filed_date === null)
  const earlier = amendments.filter((x) => x.filed_date !== null && x.filed_date < since)
  const pdf = str(detail.pdf_url)
  const record = {
    ...base,
    title: str(detail.title) ?? bill.title,
    status: str(detail.status),
    disposition: str(detail.disposition),
    pdf_url: isAbsoluteHttpUrl(pdf) ? pdf : null,
  }
  const versions = versionsOut(detail.versions)
  const diffable = versions.filter((v) => v.has_text && v.doc_id !== null)
  const match = fresh.length
    ? {
        ...record,
        last_action: lastAction(detail.actions),
        new_amendments: fresh,
        earlier_amendments: earlier.length,
        versions,
        diff_ready: diffable.length >= 2,
        ...(diffable.length >= 2 ? {} : { diff_note: DIFF_NOT_READY }),
      }
    : null
  const undatedRow = undated.length ? { ...record, amendments: undated, note: 'These amendments carry no filing date, so the since filter cannot place them. Check each one.' } : null
  const latest = earlier.reduce<string | null>((m, x) => (x.filed_date && (!m || x.filed_date > m) ? x.filed_date : m), null)
  const quiet = !fresh.length && !undated.length ? { ...record, amendments_on_record: amendments.length, latest_filed_date: latest } : null
  return { kind: 'read', match, undated: undatedRow, quiet }
}

async function runWatchlistAmendments(a: Record<string, unknown>, signal: AbortSignal | undefined, ctx: StatelegToolContext | undefined) {
  signal?.throwIfAborted()
  const gate = listGate(ctx, { what: 'Bill detail', scope: 'commodity' })
  if (gate) return gate
  const userId = ctx!.clerkUserId!.trim()
  const ref = String(a.watch_list_id ?? '').trim()
  if (!ref) throw new Error('Name the watch list: its id or exact name from list_watch_lists.')
  const session = normalizeSession(a.session_code)
  if (!session) throw new Error('session_code must be a session code like 2027R.')
  const since = typeof a.since === 'string' ? a.since.trim() : ''
  if (!isCalendarDate(since)) throw new Error('since must be a date in the form YYYY-MM-DD.')
  const limit = typeof a.limit === 'number' && Number.isInteger(a.limit) ? Math.min(MAX_AMENDMENT_LIMIT, Math.max(1, a.limit)) : DEFAULT_AMENDMENT_LIMIT
  const cursorArg = typeof a.cursor === 'string' && a.cursor.trim() ? a.cursor.trim() : null

  const list = await ownList(userId, ctx?.clerkOrgId ?? null, ref, signal)
  const watched = watchedBills(list)
  const inSession = watched.bills.filter((b) => b.session === session).sort(compareBills)
  const print = fingerprint(inSession.map((b) => b.key))
  let offset = 0
  if (cursorArg) {
    const c = decodeCursor(cursorArg)
    if (c.t !== 'amendments' || c.l !== list.id || c.s !== session || c.since !== since) {
      throw new Error('That cursor was issued for a different list, session or since date. Call again without cursor to start from the top.')
    }
    if (c.f !== print) {
      throw new Error('The bills on this list changed since that cursor was issued. Call again without cursor to rescan the list.')
    }
    offset = c.o as number
  }

  const page = inSession.slice(offset, offset + limit)
  const scans = await mapBounded(page, BILL_CONCURRENCY, async (b) =>
    // getVisibleBill: an operator-hidden bill (W106E) reads exactly like one platform-api cannot find.
    scanBill(b, await bounded('bill record', signal, (s) => getVisibleBill(b.measure, b.session, s, JURISDICTION)), since),
  )
  signal?.throwIfAborted()

  const end = offset + page.length
  const nextCursor = end < inSession.length ? encodeCursor({ t: 'amendments', l: list.id, s: session, since, f: print, o: end }) : null
  const read = scans.filter((s): s is Extract<BillScan, { kind: 'read' }> => s.kind === 'read')
  const failed = scans.filter((s): s is Extract<BillScan, { kind: 'failed' }> => s.kind === 'failed').map((s) => s.row)
  return {
    as_of: new Date().toISOString(),
    jurisdiction: JURISDICTION,
    session_code: session,
    since,
    watch_list: { id: list.id, name: listName(list), app_url: appList(list.id) },
    scan: {
      bills_in_session: inSession.length,
      offset,
      scanned: page.length,
      read: read.length,
      failed: failed.length,
      remaining: inSession.length - end,
      skipped_other_sessions: watched.bills.length - inSession.length,
      skipped_without_session: watched.missingSession,
      skipped_other_jurisdictions: watched.otherJurisdiction,
    },
    next_cursor: nextCursor,
    complete: nextCursor === null && failed.length === 0,
    matches: read.map((s) => s.match).filter((x): x is Record<string, unknown> => x !== null),
    undated_amendments: read.map((s) => s.undated).filter((x): x is Record<string, unknown> => x !== null),
    failed_bills: failed,
    no_new_filings: read.map((s) => s.quiet).filter((x): x is Record<string, unknown> => x !== null),
    coverage_note: AMENDMENT_COVERAGE_NOTE,
  }
}

function amendmentEntry(session: string, measure: string, amd: Record<string, unknown>, i: number): McpProvenanceEntry {
  const number = str(amd.amendment_number) ?? `#${i}`
  const sourceId = `${session}:${measure}:amendment:${number}`
  const pdf = str(amd.pdf_url)
  if (isAbsoluteHttpUrl(pdf)) return cited(sourceId, 'bill', urlLocator(pdf))
  return unavailable(sourceId, 'bill', 'The bill record lists this amendment without a PDF link, so the amendment text has no source to cite; the bill record is cited instead.')
}

/** Citations read off the result: each bill record, each amendment PDF, and each failed read said out loud. */
export function watchlistAmendmentsProvenance(data: unknown): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec || rec.available === false) return []
  const out: Array<McpProvenanceEntry> = []
  const seen = new Set<string>()
  const push = (e: McpProvenanceEntry) => {
    if (seen.has(e.source_id)) return
    seen.add(e.source_id)
    out.push(e)
  }
  const billEntry = (row: Record<string, unknown>) => {
    const measure = str(row.bill_id)
    const session = str(row.session_code)
    if (!measure || !session) return null
    push(cited(`${session}:${measure}`, 'bill', preferUrl(str(row.pdf_url), platformBill(measure, session))))
    return { measure, session }
  }
  for (const row of records(rec.matches)) {
    const id = billEntry(row)
    if (id) records(row.new_amendments).forEach((amd, i) => push(amendmentEntry(id.session, id.measure, amd, i)))
  }
  for (const row of records(rec.undated_amendments)) {
    const id = billEntry(row)
    if (id) records(row.amendments).forEach((amd, i) => push(amendmentEntry(id.session, id.measure, amd, i)))
  }
  for (const row of records(rec.no_new_filings)) billEntry(row)
  for (const row of records(rec.failed_bills)) {
    const measure = str(row.bill_id)
    const session = str(row.session_code)
    if (!measure || !session) continue
    push(unavailable(`${session}:${measure}`, 'bill', 'StateGov could not read this bill record during the scan, so there is no record to cite.'))
  }
  return out
}

export const WATCHLIST_AMENDMENTS_TOOL_DEF: ToolDef = {
  name: WATCHLIST_AMENDMENTS_TOOL,
  scope: 'firm',
  title: 'New amendments on my watched bills',
  description:
    "Which Arkansas bills on one of the person's own watch lists had amendments filed on or after `since`, read from " +
    'the official bill records, for "what was amended since my last review, and what can I send my expert?". Pass ' +
    'watch_list_id (id or exact name from list_watch_lists), session_code (e.g. 2027R) and since (YYYY-MM-DD, ' +
    'inclusive filing date). matches carry each new amendment (number, chamber, filed_date, status, official pdf_url), ' +
    'bill status, last_action, and the published versions with doc_id, filed_date, has_text; diff_ready is true only ' +
    'when two versions have text for get_bill_version_diff. A filed amendment is NOT an engrossed version. ' +
    'undated_amendments have no filing date and must be checked by hand; failed_bills were not read. Up to `limit` ' +
    'bills (default 10, max 25) are read per call: when next_cursor is set, call again with cursor. Never call the ' +
    'list all clear unless complete is true. coverage_note states what a filing-date filter cannot see; repeat it.',
  inputSchema: {
    watch_list_id: z.string().trim().min(1).max(200).describe('Watch list id or exact name, from list_watch_lists'),
    session_code: z.string().trim().regex(/^[0-9]{4}[A-Za-z0-9]{1,4}$/, 'a session code like 2027R').describe("ArkLeg session code, e.g. '2027R'"),
    since: z.string().trim().refine(isCalendarDate, 'a date in the form YYYY-MM-DD').describe('Inclusive Arkansas filing date, YYYY-MM-DD'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_AMENDMENT_LIMIT)
      .optional()
      .describe(`Watched bills to read this call (default ${DEFAULT_AMENDMENT_LIMIT})`),
    cursor: z.string().trim().min(1).max(400).optional().describe('next_cursor from the previous page of this same list, session and since'),
  },
  run: (a, signal, ctx) => runWatchlistAmendments(a, signal, ctx),
  provenance: watchlistAmendmentsProvenance,
}

/* ═══ get_bill_statutory_context ═══════════════════════════════════════════ */

export const STATUTORY_COVERAGE_NOTE =
  'Each block is one Arkansas Code reference the bill text makes, matched to the current statute in the edition ' +
  'StateGov holds. resolution is resolved (current text found), creates_new (the bill adds new law) or unavailable ' +
  '(StateGov could not supply the current section; the note says why). This is not a list of every cross-reference ' +
  'and not legal advice. A proposed change takes effect only as the enacted record supports.'

const KNOWN_RESOLUTIONS = new Set(['resolved', 'creates_new', 'unavailable'])

function excerpt(text: unknown): { text: string | null; truncated: boolean } {
  if (typeof text !== 'string' || text.trim() === '') return { text: null, truncated: false }
  return text.length > EXCERPT_CHARS ? { text: text.slice(0, EXCERPT_CHARS), truncated: true } : { text, truncated: false }
}

function blockOut(b: Record<string, unknown>) {
  const raw = str(b.ref_state)
  const resolution = raw && KNOWN_RESOLUTIONS.has(raw) ? raw : 'unavailable'
  const current = excerpt(b.current_code_text)
  const proposed = excerpt(b.bill_new_text)
  const source = str(b.source_url)
  const note =
    str(b.note) ??
    (resolution === 'unavailable'
      ? 'StateGov could not supply the current text of this section from the edition it holds. Check the official Arkansas Code.'
      : null)
  return {
    bill_section: typeof b.bill_section_no === 'number' ? b.bill_section_no : null,
    citation: str(b.citation),
    heading: str(b.heading),
    subdivision: str(b.subdivision),
    operation: str(b.operation),
    resolution,
    ...(raw && raw !== resolution ? { substrate_ref_state: raw } : {}),
    current_text_excerpt: current.text,
    current_text_truncated: current.truncated,
    proposed_text_excerpt: proposed.text,
    proposed_text_truncated: proposed.truncated,
    change_summary: str(b.change_summary),
    current_code_source: str(b.current_code_source),
    // Verbatim off the block, or null. Never assembled from the citation.
    source_url: isAbsoluteHttpUrl(source) ? source : null,
    edition: str(b.edition),
    note,
  }
}

function versionCheck(context: BillCodeContext, bill: BillDetail) {
  const docId = typeof context.doc_id === 'number' ? context.doc_id : null
  const label = str(context.version_label)
  if (docId === null) {
    return { status: 'unknown', note: 'The code context does not say which version of the bill it read.' }
  }
  const versions = records(bill.versions)
  const match = versions.find((v) => v.doc_id === docId)
  if (!match) {
    return {
      status: 'not_in_bill_versions',
      note: `The code context was read from doc_id ${docId}, which the bill record does not list among its published versions. Treat it as unverified.`,
    }
  }
  const billLabel = str(match.version_label)
  if (label && billLabel && label.toLowerCase() !== billLabel.toLowerCase()) {
    return {
      status: 'label_conflict',
      note: `The code context calls doc_id ${docId} "${label}" but the bill record calls it "${billLabel}". Check which version you are reading.`,
    }
  }
  return { status: 'matches', note: null }
}

async function runStatutoryContext(a: Record<string, unknown>, signal: AbortSignal | undefined, ctx: StatelegToolContext | undefined) {
  signal?.throwIfAborted()
  // The gate checked `amendments`; bill detail is `commodity`, checked before any read.
  if (!tierAllowsScope(ctx?.tier, 'amendments')) return outOfTier('Statutory context', 'amendments')
  if (!tierAllowsScope(ctx?.tier, 'commodity')) return outOfTier('Bill detail', 'commodity')
  const measure = normalizeMeasure(a.bill_id)
  if (!measure) throw new Error('bill_id must be a bill number like HB1001.')
  const session = normalizeSession(a.session_code)
  if (!session) throw new Error('session_code must be a session code like 2027R.')
  const limit = typeof a.limit === 'number' && Number.isInteger(a.limit) ? Math.min(MAX_BLOCK_LIMIT, Math.max(1, a.limit)) : DEFAULT_BLOCK_LIMIT
  const offset = typeof a.offset === 'number' && Number.isInteger(a.offset) && a.offset >= 0 ? a.offset : 0

  const [billRead, contextRead] = await Promise.all([
    // getVisibleBill: a hidden bill fails this read, so its code context is never returned either.
    bounded('bill record', signal, (s) => getVisibleBill(measure, session, s, JURISDICTION)),
    bounded('Arkansas Code context', signal, (s) => getBillCodeContext(measure, session, s, JURISDICTION), CODE_CONTEXT_TIMEOUT_MS),
  ])
  signal?.throwIfAborted()
  if (!billRead.ok) throw new Error(`StateGov could not read ${measure} of session ${session}. ${billRead.reason}`)
  const bill = asRecord(billRead.value) as BillDetail | null
  if (!bill) throw new Error(`StateGov has no ${measure} in session ${session}.`)
  const returnedSession = normalizeSession(bill.session_code)
  const returnedMeasure = normalizeMeasure(bill.bill_id)
  if ((returnedSession && returnedSession !== session) || (returnedMeasure && returnedMeasure !== measure)) {
    throw new Error(`StateGov has no ${measure} in session ${session}.`)
  }
  const pdf = str(bill.pdf_url)
  const billOut = {
    bill_id: measure,
    session_code: session,
    title: str(bill.title),
    status: str(bill.status),
    pdf_url: isAbsoluteHttpUrl(pdf) ? pdf : null,
    app_url: appBill(session, measure),
  }
  const answer = (codeContext: unknown) => ({ jurisdiction: JURISDICTION, bill: billOut, code_context: codeContext, coverage_note: STATUTORY_COVERAGE_NOTE })

  if (!contextRead.ok) {
    return answer({ ...absent(contextRead.reason), ...(contextRead.timedOut && { timed_out: true }) })
  }
  const context = asRecord(contextRead.value) as BillCodeContext | null
  if (!context || !Array.isArray(context.blocks)) {
    return answer(absent('StateGov holds no Arkansas Code context for this bill yet.'))
  }
  const contextMeasure = normalizeMeasure(context.bill_id)
  if (contextMeasure && contextMeasure !== measure) {
    return answer(absent(`StateGov's code context answered for ${contextMeasure}, not ${measure}, so it was not used.`))
  }
  const blocks = records(context.blocks) as unknown as Array<BillCodeContextBlock>
  if (blocks.length === 0) {
    return answer(
      absent(
        'StateGov found no Arkansas Code section references in the version of this bill it holds. That does not mean ' +
          'the bill changes no law; read the bill text.',
      ),
    )
  }
  const page = blocks.slice(offset, offset + limit).map((b) => blockOut(b as unknown as Record<string, unknown>))
  const end = offset + page.length
  const counts: Record<string, number> = { resolved: 0, creates_new: 0, unavailable: 0 }
  for (const b of blocks) {
    const s = str((b as unknown as Record<string, unknown>).ref_state)
    counts[s && KNOWN_RESOLUTIONS.has(s) ? s : 'unavailable']++
  }
  const editions = [...new Set(blocks.map((b) => str((b as unknown as Record<string, unknown>).edition)).filter((e): e is string => e !== null))]
  return answer({
    available: true,
    source_version: {
      version_label: str(context.version_label),
      doc_id: typeof context.doc_id === 'number' ? context.doc_id : null,
      check: versionCheck(context, bill),
    },
    editions,
    total_blocks: blocks.length,
    resolution_counts: counts,
    offset,
    limit,
    returned: page.length,
    has_more: end < blocks.length,
    next_offset: end < blocks.length ? end : null,
    truncated: page.some((b) => b.current_text_truncated || b.proposed_text_truncated),
    ...(offset >= blocks.length ? { note: `offset ${offset} is past the last block (${blocks.length}).` } : {}),
    blocks: page,
  })
}

/** Citations read off the result: the bill, then each block's statutory source or its code-context path. */
export function statutoryContextProvenance(data: unknown): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec || rec.available === false) return []
  const bill = asRecord(rec.bill)
  const measure = str(bill?.bill_id)
  const session = str(bill?.session_code)
  if (!bill || !measure || !session) return []
  const out: Array<McpProvenanceEntry> = [cited(`${session}:${measure}`, 'bill', preferUrl(str(bill.pdf_url), platformBill(measure, session)))]
  const context = asRecord(rec.code_context)
  if (!context || context.available === false) return out
  const offset = typeof context.offset === 'number' ? context.offset : 0
  records(context.blocks).forEach((b, i) => {
    const sourceId = `${session}:${measure}:code:${str(b.citation) ?? 'unknown'}#${offset + i}`
    out.push(cited(sourceId, 'bill', preferUrl(str(b.source_url), platformCodeContext(measure, session))))
  })
  return out
}

export const STATUTORY_CONTEXT_TOOL_DEF: ToolDef = {
  name: STATUTORY_CONTEXT_TOOL,
  scope: 'amendments',
  title: 'Existing Arkansas Code a bill would change',
  description:
    'For one Arkansas bill, each Arkansas Code section its text amends, repeals or adds, with the current statute ' +
    'beside the proposed text, for "this paragraph replaces a few words; what would it change in existing law?". ' +
    'Pass bill_id (e.g. HB1001) and session_code (e.g. 2027R); page long bills with limit (default 10, max 25) and ' +
    'offset (next_offset). Each block carries bill_section, citation, subdivision, operation, resolution ' +
    '(resolved / creates_new / unavailable), current and proposed excerpts, change_summary, source_url and note. ' +
    'source_version names the bill version read; its check says when that conflicts with the bill record. This is ' +
    'current statute vs proposed text, not version vs version (that is get_bill_version_diff). When code_context is ' +
    '{ available: false, reason }, repeat the reason and never say the bill changes no law. Not legal advice and not ' +
    'every cross-reference. Requires the paid amendments scope: a free credential gets scope_not_in_tier.',
  inputSchema: {
    bill_id: z.string().trim().min(2).max(40).describe('Bill number like "HB1001"'),
    session_code: z.string().trim().regex(/^[0-9]{4}[A-Za-z0-9]{1,4}$/, 'a session code like 2027R').describe("ArkLeg session code, e.g. '2027R'"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_BLOCK_LIMIT)
      .optional()
      .describe(`Code references to return (default ${DEFAULT_BLOCK_LIMIT})`),
    offset: z.number().int().min(0).max(10_000).optional().describe('Code references to skip, from next_offset (default 0)'),
  },
  run: (a, signal, ctx) => runStatutoryContext(a, signal, ctx),
  provenance: statutoryContextProvenance,
}

export const WORKFLOW_TOOL_DEFS: ReadonlyArray<ToolDef> = [
  WATCHED_AGENDA_TOOL_DEF,
  WATCHLIST_AMENDMENTS_TOOL_DEF,
  STATUTORY_CONTEXT_TOOL_DEF,
]
