/**
 * `get_today_pulse` (server 3.5.0): one fast snapshot of what is happening now,
 * for a chat that asks "what's happening today?" and for a Claude Desktop app
 * (a menu bar ticker, a notification monitor) that polls. One call instead of
 * four to six sequential ones.
 *
 * Four sections, read in parallel. Each one stands alone: a section the caller
 * may not see, or one whose upstream failed, is `{ available: false, reason }`
 * and never fails the others.
 *
 *   - upcoming_hearings: scheduled meetings in the next `hours_ahead` hours.
 *   - recent_hearings:   the latest recorded or provisional hearings.
 *   - recent_changes:    the firm change feed since `since`.
 *   - watch_lists:       the caller's own watch lists, names and bill counts.
 *
 * The tool is `commodity`, but it widens nothing: every section checks the
 * scope of the tool that already serves that data (`list_upcoming_hearings` is
 * `calendars`, `list_recent_hearings` is `transcripts`, `get_recent_changes` is
 * `changes`, `list_watch_lists` is `firm`) against the caller's server-resolved
 * tier, and a section outside the tier is absent with a reason. The firm feed is
 * keyed only by the server-resolved principal, by the same rule as
 * `get_recent_changes`, and the watch lists only by `ctx.clerkUserId`.
 *
 * Speech: nothing here carries transcript text or a speaker name. Recent
 * hearings are rows, not transcripts.
 *
 * This module imports `stateleg-tools.ts` for TYPES only, like
 * `member-tools.ts`, so the registry can import it without a cycle.
 */
import { z } from 'zod'

import { listHearings, type HearingSummary } from '../server/stateleg-api'
import {
  isLikelyNonOfficialHearing,
  listMediaHearings,
  transcriptReady,
  type IngestStatus,
  type MediaHearingSummary,
} from '../server/stateleg-media-api'
import { firmFeedConfigured, listFirmChanges, type FirmChange, type FirmWatching } from '../server/stateleg-firm-feed'
import { FollowsApiError, followsConfigured } from '../server/stateleg-follows'
import { hasActingOrg, isWatchListGroup, listScopeLabel, readAllFollowGroups, type ScopedFollowGroup } from './watch-lists'
import { readCacheTtlMs } from '../server/read-cache'
import { tierAllowsScope } from '../server/mcp-commerce/tiers.js'
import type { McpScope } from '../server/mcp-commerce/scopes.js'
import { cited, isAbsoluteHttpUrl, substratePath, unavailable, urlLocator, type McpProvenanceEntry } from './provenance'
import { APP_BASE } from './member-tools'
import type { StatelegToolContext, ToolDef } from './stateleg-tools'

export const PULSE_TOOL_NAME = 'get_today_pulse'

export const DEFAULT_HOURS_AHEAD = 24
export const DEFAULT_RECENT_HEARINGS = 5
export const DEFAULT_CHANGES_LIMIT = 20
export const DEFAULT_JURISDICTION = 'AR'
export const PULSE_JURISDICTIONS = Object.freeze(['AR', 'MS', 'ALL'] as const)
export type PulseJurisdiction = (typeof PULSE_JURISDICTIONS)[number]

function isPulseJurisdiction(value: string): boolean {
  return (PULSE_JURISDICTIONS as ReadonlyArray<string>).includes(value.trim().toUpperCase())
}

/** Each section gets this long before it reports itself unavailable. A poll must stay fast. */
export const PULSE_SECTION_TIMEOUT_MS = 8_000

/** Scheduled meetings read per call. The platform calendar spans about two weeks. */
const UPCOMING_PAGE = 200

/** Arkansas and Mississippi both post meeting times in Central time. */
const LEGISLATURE_TZ = 'America/Chicago'

export type Absent = { available: false; reason: string }

const absent = (reason: string): Absent => ({ available: false, reason })

/* ── Links ────────────────────────────────────────────────────────────────── */

const appHearing = (hearingId: string) => `${APP_BASE}/#/hearing/${encodeURIComponent(hearingId)}`
const appCalendar = (date: string) => `${APP_BASE}/#/calendar?date=${encodeURIComponent(date)}`
const appBill = (session: string, measure: string) => `${APP_BASE}/#/bill/${encodeURIComponent(`${session}:${measure}`)}`
const appList = (id: string) => `${APP_BASE}/#/list/${encodeURIComponent(id)}`

/* ── Time ─────────────────────────────────────────────────────────────────── */

const WALL_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: LEGISLATURE_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/** `YYYY-MM-DDTHH:MM:SS` on the Central wall clock. Sorts as a string. */
export function centralWallClock(at: Date): string {
  const parts: Record<string, string> = {}
  for (const p of WALL_FORMAT.formatToParts(at)) parts[p.type] = p.value
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const NAIVE_TIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/
const ZONED_TIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[zZ]|[+-]\d{2}:?\d{2})$/

/**
 * A meeting's start on the Central wall clock, read off `meeting_date` as the
 * platform posted it. A bare date means no time was posted. Null when the value
 * is not a date at all.
 */
export function meetingStart(raw: string | null | undefined): { date: string; wall: string | null } | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (DATE_ONLY_RE.test(v)) return { date: v, wall: null }
  const naive = NAIVE_TIME_RE.exec(v)
  if (naive) return { date: naive[1], wall: `${naive[1]}T${naive[2]}:${naive[3]}:${naive[4] ?? '00'}` }
  if (ZONED_TIME_RE.test(v)) {
    const at = new Date(v)
    if (Number.isNaN(at.getTime())) return null
    const wall = centralWallClock(at)
    return { date: wall.slice(0, 10), wall }
  }
  return null
}

/** True for `YYYY-MM-DD` or an ISO timestamp `new Date` can read. */
export function isSince(value: string): boolean {
  const v = value.trim()
  if (DATE_ONLY_RE.test(v)) return !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
  return /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v))
}

/* ── Sections ─────────────────────────────────────────────────────────────── */

type Section<T> = T | Absent

/** Run one section against its own timeout. Absent on any failure except the caller's own abort. */
async function section<T>(
  label: string,
  signal: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<Section<T>> {
  const timeout = AbortSignal.timeout(PULSE_SECTION_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    return await read(combined)
  } catch (err) {
    // A cancelled request is not a failed read: the abort propagates so the
    // pipeline settles it as cancelled, never as a cited answer.
    if (signal?.aborted) throw signal.reason ?? err
    if (timeout.aborted) {
      return absent(`StateGov ${label} did not answer within ${PULSE_SECTION_TIMEOUT_MS / 1000} seconds; try again shortly.`)
    }
    if (err instanceof FollowsApiError) return absent(err.message)
    return absent(`StateGov ${label} is not answering right now; try again shortly.`)
  }
}

function outOfTier(what: string, scope: McpScope): Absent {
  return absent(`${what} is not included in this credential's StateGov plan (it needs the ${scope} scope).`)
}

interface PulseArgs {
  hoursAhead: number
  jurisdiction: string
  recentLimit: number
  since: string | null
  cursor: string | null
  changesLimit: number
}

function readArgs(a: Record<string, unknown>): PulseArgs {
  const jurisdiction = typeof a.jurisdiction === 'string' && a.jurisdiction.trim() ? a.jurisdiction.trim().toUpperCase() : DEFAULT_JURISDICTION
  const since = typeof a.since === 'string' && a.since.trim() ? a.since.trim() : null
  const cursor = typeof a.cursor === 'string' && a.cursor.trim() ? a.cursor.trim() : null
  return {
    hoursAhead: (a.hours_ahead as number | undefined) ?? DEFAULT_HOURS_AHEAD,
    jurisdiction,
    recentLimit: (a.recent_hearings_limit as number | undefined) ?? DEFAULT_RECENT_HEARINGS,
    since,
    cursor,
    changesLimit: (a.changes_limit as number | undefined) ?? DEFAULT_CHANGES_LIMIT,
  }
}

/* (a) Upcoming hearings ─────────────────────────────────────────────────── */

function upcomingRow(h: HearingSummary, start: { date: string; wall: string | null }) {
  return {
    meeting_id: h.id,
    starts_at: h.meeting_date,
    date: start.date,
    time_posted: start.wall !== null,
    committee: h.committee ? { id: h.committee.id, name: h.committee.name, chamber: h.committee.chamber } : null,
    description: h.description ?? null,
    location: h.location ?? null,
    cancelled: h.is_cancelled === true,
    legislative: h.is_legislative === true,
    bills: (Array.isArray(h.bills) ? h.bills : []).map((b) => ({
      bill_id: b.bill_id,
      session_code: b.session_code ?? null,
      title: b.title ?? null,
      app_url: b.session_code ? appBill(b.session_code, b.bill_id) : null,
    })),
    app_url: appCalendar(start.date),
  }
}

async function readUpcoming(args: PulseArgs, now: Date, signal: AbortSignal) {
  const res = await listHearings({ upcoming: true, jurisdiction: args.jurisdiction, limit: UPCOMING_PAGE }, signal)
  const fromWall = centralWallClock(now)
  const toWall = centralWallClock(new Date(now.getTime() + args.hoursAhead * 3_600_000))
  const today = fromWall.slice(0, 10)
  const lastDay = toWall.slice(0, 10)
  const rows: Array<{ key: string; row: ReturnType<typeof upcomingRow> }> = []
  for (const h of Array.isArray(res?.hearings) ? res.hearings : []) {
    if (!h || typeof h.id !== 'string' || !h.id) continue
    const start = meetingStart(h.meeting_date)
    if (!start) continue
    if (start.wall === null) {
      // No posted time: in the window when its day is.
      if (start.date < today || start.date > lastDay) continue
    } else if (start.wall < fromWall || start.wall > toWall) {
      continue
    }
    // Untimed meetings sort after the timed ones on the same day.
    rows.push({ key: start.wall ?? `${start.date}T~`, row: upcomingRow(h, start) })
  }
  rows.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
  return rows.map((r) => r.row)
}

/* (b) Recent hearings ───────────────────────────────────────────────────── */

function recentRow(h: MediaHearingSummary) {
  const provisional = typeof h.transcript_provisional === 'boolean' ? h.transcript_provisional : undefined
  return {
    hearing_id: h.hearing_id,
    title: h.title,
    date: h.date,
    ingest_status: h.ingest_status,
    has_transcript: h.has_transcript === true,
    transcript_ready: h.has_transcript === true && transcriptReady(h.ingest_status, provisional),
    ...(provisional === undefined ? {} : { transcript_provisional: provisional }),
    platform_scheduled_meeting_id: h.platform_scheduled_meeting_id ?? null,
    official: !isLikelyNonOfficialHearing(h.title),
    app_url: appHearing(h.hearing_id),
  }
}

async function readRecent(args: PulseArgs, signal: AbortSignal) {
  if (args.recentLimit === 0) return []
  const res = await listMediaHearings({ limit: args.recentLimit, jurisdiction: args.jurisdiction }, signal)
  return (Array.isArray(res?.hearings) ? res.hearings : [])
    .filter((h) => h && typeof h.hearing_id === 'string' && h.hearing_id)
    .slice(0, args.recentLimit)
    .map(recentRow)
}

/* (c) Recent changes ────────────────────────────────────────────────────── */

const CHANGE_FEED_COVERAGE_NOTE =
  'These are the alerts fired for the bills, committees and topics on the watch ' +
  'list. Alerts can miss or mis-time a change; verify anything decision-critical ' +
  'against the cited source.'

/**
 * The firm whose feed this credential reads, by the rule `get_recent_changes`
 * uses: `ctx.firmKey`, which the transport sets from the principal (the legacy
 * tenant link, else `org:<clerk org id>`, see `firmKeyFor`). A context that
 * carries only the org gets the same `org:` key. Nothing from the tool's
 * arguments ever reaches it.
 */
export function pulseFirmKey(ctx: StatelegToolContext | undefined): string | null {
  if (ctx?.privateFeedDenied) return null
  const firmKey = ctx?.firmKey?.trim()
  if (firmKey) return firmKey
  const org = ctx?.clerkOrgId?.trim()
  return org ? `org:${org}` : null
}

/** One day before the watermark's UTC date, so the substrate's date filter can only over-include. */
function feedSinceDate(since: string): string {
  if (DATE_ONLY_RE.test(since)) return since
  const day = new Date(Date.parse(since) - 86_400_000)
  return day.toISOString().slice(0, 10)
}

function changeRow(e: FirmChange, names: ReadonlyMap<string, string>) {
  const bill = e.bill
  return {
    id: e.id,
    event_type: e.event_type,
    occurred_at: e.created_at,
    bill: bill
      ? {
          bill_id: bill.bill_id,
          session_code: bill.session_code,
          jurisdiction: bill.jurisdiction,
          title: bill.title,
          status: bill.status,
          disposition: bill.disposition,
          app_url: bill.session_code ? appBill(bill.session_code, bill.bill_id) : null,
        }
      : null,
    committee: e.committee ? { id: e.committee.id, name: e.committee.name, chamber: e.committee.chamber } : null,
    watch_list: e.watchlist_id ? (names.get(e.watchlist_id) ?? null) : null,
    details: e.payload,
    source: e.source_links,
  }
}

async function readChanges(
  tenantKey: string,
  args: PulseArgs,
  ctx: StatelegToolContext | undefined,
  signal: AbortSignal,
) {
  const res = await listFirmChanges(
    tenantKey,
    {
      limit: args.changesLimit,
      ...(args.since ? { since: feedSinceDate(args.since) } : {}),
      ...(args.cursor ? { cursor: args.cursor } : {}),
    },
    signal,
    ctx?.clerkUserId,
  )
  let events = Array.isArray(res?.events) ? res.events : []
  let hasMore = res?.has_more === true
  let nextCursor = res?.next_cursor ?? null
  if (args.since && !DATE_ONLY_RE.test(args.since)) {
    // A timestamp watermark: keep events strictly after it. The feed is newest
    // first, so once one event is at or before the watermark every older page is
    // too, and there is nothing more to page to.
    const after = Date.parse(args.since)
    const kept = events.filter((e) => Date.parse(e.created_at) > after)
    if (kept.length < events.length) {
      hasMore = false
      nextCursor = null
    }
    events = kept
  }
  // List names are a nicety: a failed lookup leaves them null, never fails the read.
  const listIds = [...new Set(events.map((e) => e.watchlist_id).filter((id): id is string => !!id))]
  let names: ReadonlyMap<string, string> = new Map()
  if (listIds.length > 0 && ctx?.watchlistNames && !signal.aborted) {
    try {
      // Bound list-name resolution to the section's own signal so a stalled
      // legacy DB lookup cannot hold the whole pulse past PULSE_SECTION_TIMEOUT_MS.
      let onAbort: (() => void) | undefined
      names = await Promise.race([
        ctx.watchlistNames(listIds),
        new Promise<ReadonlyMap<string, string>>((resolve) => {
          onAbort = () => resolve(new Map())
          signal.addEventListener('abort', onAbort, { once: true })
        }),
      ]).finally(() => {
        if (onAbort) signal.removeEventListener('abort', onAbort)
      })
    } catch {
      names = new Map()
    }
  }
  const watching: FirmWatching | null = res?.watching ?? null
  return {
    watching,
    count: events.length,
    events: events.map((e) => changeRow(e, names)),
    has_more: hasMore,
    next_cursor: nextCursor,
    coverage_note: CHANGE_FEED_COVERAGE_NOTE,
  }
}

/* (d) Watch lists ───────────────────────────────────────────────────────── */

async function readWatchLists(userId: string, orgId: string | null, signal: AbortSignal) {
  const groups = await readAllFollowGroups({ userId, orgId }, signal)
  const inOrg = hasActingOrg(orgId)
  const lists = groups
    .filter((g): g is ScopedFollowGroup => isWatchListGroup(g))
    .map((g) => {
      const scope = listScopeLabel(g, inOrg)
      return {
        id: g.id,
        name: g.label?.trim() || 'Untitled list',
        ...(scope ? { scope } : {}),
        bill_count: (Array.isArray(g.items) ? g.items : []).filter((i) => i.type === 'bill' && i.bill).length,
        app_url: appList(g.id),
      }
    })
  return { count: lists.length, lists, app_url: `${APP_BASE}/#/lists` }
}

/* ── Provenance ───────────────────────────────────────────────────────────── */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function rows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map(asRecord).filter((r): r is Record<string, unknown> => r !== null) : []
}

function str(rec: Record<string, unknown> | null, key: string): string | null {
  const v = rec?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

const platformHearing = (id: string) => substratePath('platform', `/api/hearings/${encodeURIComponent(id)}`)
const mediaTranscript = (id: string) => substratePath('media', `/api/modules/media/hearings/${encodeURIComponent(id)}/transcript`)

function platformBill(billId: string, bill: Record<string, unknown> | null) {
  const qs = new URLSearchParams()
  const session = str(bill, 'session_code')
  const jurisdiction = str(bill, 'jurisdiction')
  if (session) qs.set('session_code', session)
  if (jurisdiction) qs.set('jurisdiction', jurisdiction)
  const q = qs.toString()
  return substratePath('platform', `/api/bills/${encodeURIComponent(billId)}${q ? `?${q}` : ''}`)
}

/** A bill record path the outbox itself returned, when it is a plain platform path. */
function suppliedBillPath(value: string | null) {
  if (!value || !value.startsWith('/api/bills/') || value.startsWith('//')) return null
  return substratePath('platform', value)
}

function upcomingEntries(data: unknown): Array<McpProvenanceEntry> {
  return rows(data).map((h, i) => {
    const id = str(h, 'meeting_id')
    if (!id) return unavailable(`${PULSE_TOOL_NAME}:upcoming#${i}`, 'hearing', 'This meeting carries no id, so there is no source record to cite.')
    return cited(id, 'hearing', platformHearing(id))
  })
}

function recentEntries(data: unknown): Array<McpProvenanceEntry> {
  return rows(data).map((h, i) => {
    const id = str(h, 'hearing_id')
    if (!id) return unavailable(`${PULSE_TOOL_NAME}:recent#${i}`, 'hearing', 'This recording carries no hearing_id, so there is no source record to cite.')
    // Same rule as list_recent_hearings: only a ready transcript is an openable record.
    const status = str(h, 'ingest_status')
    if (h.has_transcript !== true || !status || !transcriptReady(status as IngestStatus, h.transcript_provisional === true)) {
      return unavailable(id, 'hearing', 'This recording has no ready transcript yet, so there is no transcript record to open for it.')
    }
    return cited(id, 'hearing', mediaTranscript(id))
  })
}

function changeEntries(data: unknown): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec || rec.available === false) return []
  return rows(rec.events).map((e, i) => {
    const bill = asRecord(e.bill)
    const billId = str(bill, 'bill_id')
    const committee = asRecord(e.committee)
    const committeeId = str(committee, 'id')
    const eventId = str(e, 'id')
    const subject = billId ?? (committeeId ? `committee:${committeeId}` : null)
    // The outbox row id when the feed carries one; the row index keeps ids
    // distinct either way.
    const sourceId = eventId
      ? `change:${eventId}#${i}`
      : subject
        ? `${subject}:${str(e, 'event_type') ?? 'event'}:${str(e, 'occurred_at') ?? 'unknown'}#${i}`
        : `${PULSE_TOOL_NAME}:change#${i}`
    const links = asRecord(e.source)
    const arklegUrl = str(links, 'arkleg_bill_url')
    if (isAbsoluteHttpUrl(arklegUrl)) return cited(sourceId, 'change_event', urlLocator(arklegUrl))
    const documentUrl = str(links, 'document_url')
    if (isAbsoluteHttpUrl(documentUrl)) return cited(sourceId, 'change_event', urlLocator(documentUrl))
    const supplied = suppliedBillPath(str(links, 'platform_bill_api'))
    if (supplied) return cited(sourceId, 'change_event', supplied)
    if (billId) return cited(sourceId, 'change_event', platformBill(billId, bill))
    return unavailable(
      sourceId,
      'change_event',
      'This event is committee- or watchlist-scoped and names no measure, so the outbox carries no source link for it.',
    )
  })
}

/**
 * Citations for everything the pulse returned, read off the result itself.
 * Watch lists cite nothing: the summary carries names and counts, not records
 * from a cited source, and the provenance taxonomy has no watch list type.
 */
export function pulseProvenance(data: unknown): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec) return []
  return [...upcomingEntries(rec.upcoming_hearings), ...recentEntries(rec.recent_hearings), ...changeEntries(rec.recent_changes)]
}

/* ── The tool ─────────────────────────────────────────────────────────────── */

async function runPulse(a: Record<string, unknown>, signal: AbortSignal | undefined, ctx: StatelegToolContext | undefined) {
  signal?.throwIfAborted()
  const args = readArgs(a)
  const startedAt = Date.now()
  const now = new Date(startedAt)
  const tier = ctx?.tier

  const validJurisdiction = isPulseJurisdiction(args.jurisdiction)
  const unsupportedJurisdiction = absent(
    `'${args.jurisdiction}' is not a jurisdiction StateGov scans. Supported values: ${PULSE_JURISDICTIONS.join(', ')}.`,
  )

  const upcoming = !tierAllowsScope(tier, 'calendars')
    ? Promise.resolve(outOfTier('The hearing calendar', 'calendars'))
    : !validJurisdiction
      ? Promise.resolve(unsupportedJurisdiction)
      : section('hearing calendar', signal, (s) => readUpcoming(args, now, s))

  const recent = !tierAllowsScope(tier, 'transcripts')
    ? Promise.resolve(outOfTier('Recorded hearings', 'transcripts'))
    : !validJurisdiction
      ? Promise.resolve(unsupportedJurisdiction)
      : section('recorded hearings', signal, (s) => readRecent(args, s))

  const tenantKey = pulseFirmKey(ctx)
  const changes = !tierAllowsScope(tier, 'changes')
    ? Promise.resolve(outOfTier('The change feed', 'changes'))
    : !tenantKey
      ? Promise.resolve(
          absent(
            'This credential is not linked to a firm account, so there is no watch list to report changes on. ' +
              'Ask your StateGov contact to link it.',
          ),
        )
      : !firmFeedConfigured()
        ? Promise.resolve(
            absent("Your firm's change feed is not turned on yet. Ask your StateGov contact to turn it on."),
          )
        : section('change feed', signal, (s) => readChanges(tenantKey, args, ctx, s))

  const userId = ctx?.clerkUserId?.trim()
  const lists = !tierAllowsScope(tier, 'firm')
    ? Promise.resolve(outOfTier('Watch lists', 'firm'))
    : !userId
      ? Promise.resolve(
          absent(
            'This key is not tied to a person, so it has no watch lists. ' +
              'Connect your AI from StateGov while signed in (Settings, Connect your AI) to use your own lists.',
          ),
        )
      : !followsConfigured()
        ? Promise.resolve(absent('Watch lists are not connected to this AI server yet. Tell your StateGov contact.'))
        : section('watch lists', signal, (s) => readWatchLists(userId, ctx?.clerkOrgId ?? null, s))

  const settled = await Promise.allSettled([upcoming, recent, changes, lists])
  // `section` only rejects on the caller's own abort; surface it as such.
  for (const s of settled) if (s.status === 'rejected') throw s.reason
  // A caller that walked away gets the abort, not a snapshot of absent sections.
  signal?.throwIfAborted()
  const [u, r, c, l] = settled.map((s) => (s as PromiseFulfilledResult<unknown>).value)

  return {
    // The watermark to pass back as `since`. It is set back by the firm read
    // cache's TTL, so a change the cached feed had not shown yet is still after
    // it on the next poll. Events carry `id` to drop the repeats that overlap.
    checked_at: new Date(startedAt - readCacheTtlMs('firm')).toISOString(),
    window: { hours_ahead: args.hoursAhead, since: args.since, jurisdiction: args.jurisdiction },
    upcoming_hearings: u,
    recent_hearings: r,
    recent_changes: c,
    watch_lists: l,
  }
}

export const PULSE_TOOL_DEF: ToolDef = {
  name: PULSE_TOOL_NAME,
  scope: 'commodity',
  title: "Today's pulse",
  description:
    'One snapshot of what is happening now, in a single call: scheduled hearings in the next hours_ahead hours ' +
    '(soonest first), the latest recorded hearings, what changed on the firm watch list since `since`, and the ' +
    "person's own watch lists with bill counts. Use it for \"what's happening today?\" and for polling. Each section " +
    'is separate: a section this credential cannot see, or one that did not answer, is { available: false, reason } ' +
    'and the rest still answer, so repeat the reason rather than calling the section empty. Every hearing, bill ' +
    'and list carries an app_url into StateGov. checked_at is a watermark: pass it back as `since` on the next ' +
    'poll to get only newer changes (events carry an `id`, so drop any you already have). If recent_changes.has_more ' +
    'is true during a burst, keep your previous `since` and page through older events with `cursor` (set to ' +
    'recent_changes.next_cursor) or get_recent_changes before advancing `since` to checked_at. Upcoming meeting ids are ' +
    'platform meeting ids for get_hearing_agenda; recent hearing ids are media hearing ids for get_hearing_transcript.',
  inputSchema: {
    hours_ahead: z.number().int().min(1).max(168).optional().describe(`Hours ahead to look for scheduled hearings (default ${DEFAULT_HOURS_AHEAD})`),
    jurisdiction: z
      .string()
      .refine(isPulseJurisdiction, "Supported jurisdictions are 'AR', 'MS', or 'ALL'")
      .optional()
      .describe(`Jurisdiction to scan: 'AR', 'MS', or 'ALL' (default '${DEFAULT_JURISDICTION}')`),
    recent_hearings_limit: z
      .number()
      .int()
      .min(0)
      .max(15)
      .optional()
      .describe(`Recorded hearings to include, 0 to skip (default ${DEFAULT_RECENT_HEARINGS})`),
    since: z
      .string()
      .max(40)
      .refine(isSince, 'YYYY-MM-DD or an ISO timestamp')
      .optional()
      .describe('Changes after this point: YYYY-MM-DD (on or after that day) or an ISO timestamp such as a prior checked_at (strictly after)'),
    cursor: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Opaque next_cursor from a prior recent_changes response to drain older pages before advancing since'),
    changes_limit: z.number().int().min(1).max(50).optional().describe(`Most changes to include (default ${DEFAULT_CHANGES_LIMIT})`),
  },
  run: (a, signal, ctx) => runPulse(a, signal, ctx),
  provenance: pulseProvenance,
}
