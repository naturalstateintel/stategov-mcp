/**
 * A member's own StateGov, from chat (server 3.3.0).
 *
 *   - Watch lists: list them, make one with a goal and its first bills, add or
 *     remove bills, follow a committee.
 *   - What happened for me: the lines of a hearing's transcript and the items on
 *     its agenda that touch what the person follows, verbatim, with timestamps
 *     and StateGov links.
 *   - Clip suggestions: candidate moments to clip from one hearing. Read only:
 *     nothing is clipped, saved or posted.
 *
 * Watch lists and follows are the person's own, in platform-api's follow groups,
 * the same groups StateGov One keeps for a signed-in reader (one group
 * `my-<id>` per list, `sg1-follows` for Following). This server reaches them
 * through platform-api's service path as the person whose credential is calling
 * (`src/server/stateleg-follows.ts`). The person comes only from the
 * server-resolved principal (`ctx.clerkUserId`), never from a tool argument, so
 * one person's credential can never name another person's lists.
 *
 * Every write keeps the group's StateGov One copy (`app_state`) in step with its
 * follows, because One rewrites a group from that copy on its next sync: a bill
 * added here and missing there would be dropped by the reader's next edit.
 *
 * Speech: no line or moment here names its speaker (server 3.0.0: transcript
 * output carries no turn-level speaker identity). Voice matching makes guesses,
 * so every answer that shows speech says to check the speaker in StateGov.
 */
import { z } from 'zod'

import { getHearing, listHearings, resolveCommitteeAlias, type HearingDetail, type HearingSummary } from '../server/stateleg-api'
import { getVisibleBill } from './bill-visibility'
import {
  getHearingMoments,
  isLikelyNonOfficialHearing,
  listMediaHearings,
  resolveHearingTranscript,
  transcriptReady,
  type HearingMoment,
  type HearingTranscript,
  type TranscriptSegment,
} from '../server/stateleg-media-api'
import {
  FollowsApiError,
  followsFetch,
  type FollowGroup,
  type FollowInput,
  type FollowRow,
  type FollowsScope,
  type GroupWriteResult,
} from '../server/stateleg-follows'
import {
  FOLLOWING_GROUP,
  FOLLOWING_MAJOR_GROUP,
  hasActingOrg,
  isFollowingGroup,
  isWatchListGroup,
  listScopeLabel,
  readAllFollowGroups,
  type FollowsActor,
  type ScopedFollowGroup,
} from './watch-lists'
import { cited, citedTranscript, substratePath, unavailable, type McpLocator, type McpProvenanceEntry } from './provenance'
import type { StatelegToolContext, ToolDef } from './stateleg-tools'

/** A read that may fail without failing the answer: null on any error. */
async function attempt<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return (await read()) ?? null
  } catch {
    return null
  }
}

/* ── Identity ─────────────────────────────────────────────────────────────── */

export const NO_PERSON_MESSAGE =
  'This key is not tied to a person, so it has no watch lists. ' +
  'Connect your AI from StateGov while signed in (Settings, Connect your AI) to use your own lists.'

export { FOLLOWING_GROUP, FOLLOWING_MAJOR_GROUP }

/** The person the list tools act for, and their org when the principal has
 *  one (sent to platform-api as the acting org, SG-59). Principal only. */
function personId(ctx: StatelegToolContext | undefined): FollowsActor {
  const userId = ctx?.clerkUserId?.trim()
  if (!userId) throw new Error(NO_PERSON_MESSAGE)
  return { userId, orgId: ctx?.clerkOrgId ?? null }
}

/* ── Links and citations ──────────────────────────────────────────────────── */

/** StateGov One. Links built from ids go in `result` only, never in provenance. */
export const APP_BASE = 'https://app.stategov.io'

const appHearing = (hearingId: string, startMs?: number) =>
  `${APP_BASE}/#/hearing/${encodeURIComponent(hearingId)}${startMs === undefined ? '' : `?t=${Math.floor(startMs / 1000)}`}`
const appBill = (session: string, measure: string) => `${APP_BASE}/#/bill/${encodeURIComponent(`${session}:${measure}`)}`
const appList = (id: string) => `${APP_BASE}/#/list/${encodeURIComponent(id)}`

const mediaTranscript = (hearingId: string): McpLocator =>
  substratePath('media', `/api/modules/media/hearings/${encodeURIComponent(hearingId)}/transcript`)
const platformHearing = (meetingId: string): McpLocator =>
  substratePath('platform', `/api/hearings/${encodeURIComponent(meetingId)}`)
const platformBill = (measure: string, session: string | null): McpLocator =>
  substratePath(
    'platform',
    `/api/bills/${encodeURIComponent(measure)}${session ? `?session_code=${encodeURIComponent(session)}&jurisdiction=AR` : ''}`,
  )
const platformCommittee = (id: string): McpLocator =>
  substratePath('platform', `/api/committees/${encodeURIComponent(id)}/members`)

type BillCite = { measure: string; session: string | null }

function billCites(bills: ReadonlyArray<BillCite>): Array<McpProvenanceEntry> {
  const seen = new Set<string>()
  const out: Array<McpProvenanceEntry> = []
  for (const b of bills) {
    const key = `${b.session ?? ''}:${b.measure}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cited(b.session ? `${b.session}:${b.measure}` : b.measure, 'bill', platformBill(b.measure, b.session)))
  }
  return out
}

/** h:mm:ss, the way a person reads a hearing clock. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export const SPEAKER_CAVEAT =
  'These lines do not say who is speaking. Speaker names in StateGov come from voice matching unless a ' +
  'person confirmed them, and voice matching can be wrong, so check who is speaking in StateGov before ' +
  'you clip, quote or share a moment.'

/* ── Bills as people type them ────────────────────────────────────────────── */

const MEASURE = /^[A-Z]{1,4}\d{1,6}$/
const SESSION = /^[0-9]{4}[A-Z0-9]{1,4}$/
const SPOKEN_PREFIX: Record<string, string> = {
  'house bill': 'HB',
  'senate bill': 'SB',
  'house joint resolution': 'HJR',
  'senate joint resolution': 'SJR',
  'house concurrent resolution': 'HCR',
  'senate concurrent resolution': 'SCR',
  'house resolution': 'HR',
  'senate resolution': 'SR',
}

/** "HB 1001", "hb1001", "House Bill 1001" or "2025R:HB1001". Null when it is not a bill number. */
export function parseBillArg(raw: string): { measure: string; session: string | null } | null {
  let s = raw.trim()
  let session: string | null = null
  const colon = s.match(/^([0-9]{4}[A-Za-z0-9]{1,4})\s*:\s*(.+)$/)
  if (colon) {
    session = colon[1].toUpperCase()
    s = colon[2]
  }
  const spoken = s.toLowerCase().match(/^(house|senate)\s+(bill|joint resolution|concurrent resolution|resolution)\s+(?:no\.?\s*)?(\d{1,6})$/)
  const measure = spoken
    ? `${SPOKEN_PREFIX[`${spoken[1]} ${spoken[2]}`]}${Number(spoken[3])}`
    : s.toUpperCase().replace(/[\s.\-]/g, '')
  if (!MEASURE.test(measure)) return null
  if (session && !SESSION.test(session)) return null
  return { measure, session }
}

interface ResolvedBill {
  measure: string
  session: string
  title: string | null
}

/**
 * Check each bill exists before it goes on a list, and learn its session when
 * the person gave only a number. A bill the substrate cannot find is reported,
 * never added on faith.
 */
async function resolveBills(
  raws: ReadonlyArray<string>,
  sessionArg: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ ok: Array<ResolvedBill>; missed: Array<{ bill: string; reason: string }> }> {
  const ok: Array<ResolvedBill> = []
  const missed: Array<{ bill: string; reason: string }> = []
  for (const raw of raws) {
    const parsed = parseBillArg(raw)
    if (!parsed) {
      missed.push({ bill: raw, reason: 'That is not a bill number. Use the form HB1001 or SB12.' })
      continue
    }
    const wanted = parsed.session ?? sessionArg?.trim().toUpperCase() ?? null
    try {
      // An operator-hidden bill (W106E) is missed exactly like an unknown one.
      const detail = (await getVisibleBill(parsed.measure, wanted ?? undefined, signal, 'AR')) as unknown as Record<string, unknown>
      const session = (typeof detail.session_code === 'string' && detail.session_code) || wanted
      if (!session) {
        missed.push({ bill: raw, reason: 'StateGov could not tell which session that bill is in. Add the session, like 2025R:HB1001.' })
        continue
      }
      ok.push({ measure: parsed.measure, session, title: typeof detail.title === 'string' ? detail.title : null })
    } catch {
      missed.push({ bill: raw, reason: `StateGov has no ${parsed.measure}${wanted ? ` in session ${wanted}` : ''}.` })
    }
  }
  return { ok, missed }
}

/* ── Follow groups ────────────────────────────────────────────────────────── */

const isList = isWatchListGroup
const isFollowing = isFollowingGroup
const groupName = (g: FollowGroup) => (isFollowing(g) ? 'Following' : g.label?.trim() || 'Untitled list')

async function readFollows(actor: FollowsActor, signal?: AbortSignal): Promise<Array<ScopedFollowGroup>> {
  return readAllFollowGroups(actor, signal)
}

async function writeGroup(
  actor: FollowsActor,
  id: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  scope: FollowsScope = 'user',
): Promise<GroupWriteResult> {
  return followsFetch<GroupWriteResult>(actor.userId, `/groups/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body,
    signal,
    actingOrgId: actor.orgId,
    ...(scope === 'org' ? { scope: 'org' as const } : {}),
  })
}

/** A stored follow, as the write shape, so a whole-group write keeps it unchanged. */
function asInput(row: FollowRow): FollowInput {
  const out: Record<string, unknown> = { type: row.type, jurisdiction: row.jurisdiction || 'AR' }
  for (const k of ['label', 'bill', 'session_code', 'committee_id', 'meeting_id', 'terms', 'exclude_terms', 'legislator'] as const) {
    const v = row[k]
    if (v !== null && v !== undefined) out[k] = v
  }
  return out as unknown as FollowInput
}

const billKey = (session: string, measure: string) => `${session}:${measure}`

function billKeysOf(g: FollowGroup): Array<string> {
  return g.items.filter((i) => i.type === 'bill' && i.bill && i.session_code).map((i) => billKey(i.session_code as string, i.bill as string))
}

/** StateGov One's copy of a list, when the group carries one for itself (including promoted `list-*` copies). */
function listDoc(g: FollowGroup): { v: number; list: Record<string, unknown> } | null {
  const d = g.app_state as { v?: unknown; list?: Record<string, unknown> } | null | undefined
  return d && d.v === 1 && d.list && typeof d.list === 'object' && (d.list.id === g.id || /^list-/.test(g.id))
    ? (d as { v: number; list: Record<string, unknown> })
    : null
}

function goalsOf(g: FollowGroup): Array<string> {
  if (Array.isArray(g.goals) && g.goals.length) return g.goals
  const doc = listDoc(g)
  return Array.isArray(doc?.list.goals) ? (doc!.list.goals as Array<unknown>).filter((x): x is string => typeof x === 'string') : []
}

function findList(groups: ReadonlyArray<ScopedFollowGroup>, ref: string): ScopedFollowGroup {
  const lists = groups.filter((g): g is ScopedFollowGroup => isList(g))
  const want = ref.trim()
  const lower = want.toLowerCase()
  const byId = lists.find((g) => g.id === want)
  if (byId) return byId
  const exact = lists.filter((g) => groupName(g).toLowerCase() === lower)
  if (exact.length === 1) return exact[0]
  const partial = lists.filter((g) => groupName(g).toLowerCase().includes(lower))
  if (exact.length === 0 && partial.length === 1) return partial[0]
  const names = lists.map((g) => `"${groupName(g)}"`).join(', ')
  if (exact.length > 1 || partial.length > 1) {
    throw new Error(`More than one of your watch lists matches "${want}". Use the list's id from list_watch_lists. Your lists: ${names}.`)
  }
  throw new Error(lists.length ? `You have no watch list called "${want}". Your lists: ${names}.` : 'You have no watch lists yet. Make one with create_watch_list.')
}

/**
 * Write a list's bills: its other follows stay as they are, and One's own copy
 * of the list (when it has one) gets the same bills so One's next sync keeps them.
 */
async function writeListBills(
  actor: FollowsActor,
  g: ScopedFollowGroup,
  keys: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<GroupWriteResult> {
  const others = g.items.filter((i) => i.type !== 'bill').map(asInput)
  const bills: Array<FollowInput> = keys.map((k) => {
    const [session, measure] = k.split(':')
    return { type: 'bill', bill: measure, session_code: session, jurisdiction: 'AR' }
  })
  const body: Record<string, unknown> = { label: groupName(g), items: [...others, ...bills] }
  const doc = listDoc(g)
  if (doc) body.app_state = { ...doc, list: { ...doc.list, id: g.id, bills: [...keys], at: Date.now() } }
  return writeGroup(actor, g.id, body, signal, g.ownerScope)
}

function unresolvedMeasures(res: GroupWriteResult | null | undefined): Set<string> {
  return new Set((res?.unresolved ?? []).map((u) => String(u).replace(/^bill\//, '').toUpperCase()))
}

/* ── What a person follows ────────────────────────────────────────────────── */

interface Interests {
  bills: Map<string, { session: string | null; title: string | null; on: Set<string> }>
  committees: Map<string, { name: string | null; on: Set<string> }>
  topics: Array<{ term: string; exclude: Array<string>; label: string; on: Set<string> }>
  lists: Array<string>
}

function interestsOf(groups: ReadonlyArray<FollowGroup>): Interests {
  const out: Interests = { bills: new Map(), committees: new Map(), topics: [], lists: [] }
  for (const g of groups) {
    const name = groupName(g)
    if (isList(g)) out.lists.push(name)
    for (const i of g.items ?? []) {
      if (i.type === 'bill' && i.bill) {
        const m = i.bill.toUpperCase()
        const cur = out.bills.get(m) ?? { session: i.session_code ?? null, title: i.bill_title ?? null, on: new Set<string>() }
        cur.on.add(name)
        out.bills.set(m, cur)
      } else if (i.type === 'committee' && i.committee_id) {
        const cur = out.committees.get(i.committee_id) ?? { name: i.committee_name ?? i.label ?? null, on: new Set<string>() }
        cur.on.add(name)
        out.committees.set(i.committee_id, cur)
      } else if (i.type === 'topic') {
        const terms = (i.terms?.length ? i.terms : i.label ? [i.label] : []).map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 3)
        for (const term of terms) out.topics.push({ term, exclude: (i.exclude_terms ?? []).map((t) => t.toLowerCase()), label: i.label ?? term, on: new Set([name]) })
      }
    }
  }
  return out
}

const interestCount = (i: Interests) => i.bills.size + i.committees.size + i.topics.length

/* ── Finding words in a transcript ────────────────────────────────────────── */

/** A bill number as people say it and ASR writes it: "House Bill 1001", "HB 1001", "H.B. 1,001". */
const BILL_SAID =
  /\b(?:(house|senate)\s+(bill|joint\s+resolution|concurrent\s+resolution|resolution)|(h\.?\s?j\.?\s?r|s\.?\s?j\.?\s?r|h\.?\s?c\.?\s?r|s\.?\s?c\.?\s?r|h\.?\s?b|s\.?\s?b|h\.?\s?r|s\.?\s?r))\.?\s*(?:number\s+|no\.?\s*)?(\d{1,2},\d{3}|\d{1,4})\b/gi

export function billsSaid(text: string): Array<{ measure: string; index: number; length: number }> {
  const out: Array<{ measure: string; index: number; length: number }> = []
  for (const m of text.matchAll(BILL_SAID)) {
    const prefix = m[1] ? SPOKEN_PREFIX[`${m[1].toLowerCase()} ${m[2].toLowerCase().replace(/\s+/g, ' ')}`] : m[3].replace(/[.\s]/g, '').toUpperCase()
    if (!prefix) continue
    out.push({ measure: `${prefix}${Number(m[4].replace(',', ''))}`, index: m.index ?? 0, length: m[0].length })
  }
  return out
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Where each word of a segment sits in its text, so a character range maps to the clock. */
function wordOffsets(seg: TranscriptSegment): Array<{ at: number; end: number; startMs: number; endMs: number }> | null {
  if (!seg.words?.length) return null
  const out: Array<{ at: number; end: number; startMs: number; endMs: number }> = []
  let cursor = 0
  for (const w of seg.words) {
    const at = seg.text.indexOf(w.text, cursor)
    if (at < 0) return null
    out.push({ at, end: at + w.text.length, startMs: w.start_ms, endMs: w.end_ms })
    cursor = at + w.text.length
  }
  return out
}

/**
 * The sentence (or two) around a match, cut from the segment's own text so it
 * stays verbatim, with the clock time of its first and last word when the
 * transcript has word timing.
 */
export function excerpt(seg: TranscriptSegment, index: number, length: number): { quote: string; startMs: number; endMs: number } {
  const text = seg.text
  const ends = /[.?!]/
  let a = index
  while (a > 0 && index - a < 300 && !ends.test(text[a - 1])) a--
  if (index - a < 60) {
    let b = a - 1
    while (b > 0 && a - b < 240 && !ends.test(text[b - 1])) b--
    if (b >= 0 && b < a - 1) a = b
  }
  let z = index + length
  while (z < text.length && z - index < 300 && !ends.test(text[z])) z++
  if (z < text.length) z++
  while (a < z && /\s/.test(text[a])) a++
  while (z > a && /\s/.test(text[z - 1])) z--
  const words = wordOffsets(seg)
  let startMs = seg.start_ms
  let endMs = seg.end_ms
  if (words) {
    const first = words.find((w) => w.end > a)
    const last = [...words].reverse().find((w) => w.at < z)
    if (first) startMs = first.startMs
    if (last) endMs = last.endMs
  }
  return { quote: text.slice(a, z), startMs, endMs }
}

/* ── What happened for me ─────────────────────────────────────────────────── */

interface Moment {
  start_ms: number
  end_ms: number
  timestamp: string
  quote: string
  matched: Array<{ kind: 'bill'; bill: string; on: Array<string> } | { kind: 'topic'; term: string; on: Array<string> }>
  open_in_app: string
}

const MAX_MOMENTS_PER_HEARING = 25

function scanTranscript(t: HearingTranscript, interests: Interests): Array<Moment> {
  const out: Array<Moment> = []
  for (const seg of t.segments) {
    if (typeof seg.text !== 'string' || !Number.isInteger(seg.start_ms)) continue
    const hits: Array<{ index: number; length: number; match: Moment['matched'][number] }> = []
    for (const b of billsSaid(seg.text)) {
      const f = interests.bills.get(b.measure)
      if (f) hits.push({ index: b.index, length: b.length, match: { kind: 'bill', bill: b.measure, on: [...f.on] } })
    }
    const lower = seg.text.toLowerCase()
    for (const topic of interests.topics) {
      if (topic.exclude.some((x) => x && lower.includes(x))) continue
      const m = new RegExp(`\\b${escapeRe(topic.term)}\\b`, 'i').exec(seg.text)
      if (m) hits.push({ index: m.index, length: m[0].length, match: { kind: 'topic', term: topic.term, on: [...topic.on] } })
    }
    hits.sort((x, y) => x.index - y.index)
    for (const h of hits) {
      const e = excerpt(seg, h.index, h.length)
      const prev = out[out.length - 1]
      if (prev && prev.start_ms === e.startMs && prev.quote === e.quote) {
        const same = prev.matched.some((m) => JSON.stringify(m) === JSON.stringify(h.match))
        if (!same) prev.matched.push(h.match)
        continue
      }
      out.push({
        start_ms: e.startMs,
        end_ms: e.endMs,
        timestamp: clock(e.startMs),
        quote: e.quote,
        matched: [h.match],
        open_in_app: appHearing(t.hearing_id, e.startMs),
      })
      if (out.length >= MAX_MOMENTS_PER_HEARING) return out
    }
  }
  return out
}

function agendaMatches(detail: HearingDetail | null, interests: Interests) {
  if (!detail?.agenda) return []
  const out: Array<{ item: number; bill: string; session_code: string; title: string | null; on: Array<string>; open_in_app: string }> = []
  for (const a of detail.agenda) {
    const b = a.bill
    if (!b?.bill_id) continue
    const f = interests.bills.get(b.bill_id.toUpperCase())
    if (!f || (f.session && b.session_code && f.session !== b.session_code)) continue
    out.push({ item: a.item_order, bill: b.bill_id, session_code: b.session_code, title: b.title ?? null, on: [...f.on], open_in_app: appBill(b.session_code, b.bill_id) })
  }
  return out
}

function committeeMatch(detail: HearingDetail | HearingSummary | null, interests: Interests) {
  const c = detail?.committee
  if (!c?.id) return null
  const f = interests.committees.get(c.id)
  return { name: c.name, you_follow_it: !!f, on: f ? [...f.on] : [] }
}

/** Today in Arkansas, as YYYY-MM-DD. */
function todayCentral(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

const MAX_HEARINGS_PER_DAY = 8

async function recordedOn(date: string, signal?: AbortSignal) {
  const found: Array<{ hearing_id: string; title: string; ready: boolean }> = []
  for (let page = 0; page < 5; page++) {
    const res = await listMediaHearings({ limit: 100, offset: page * 100, jurisdiction: 'AR' }, signal)
    const rows = res?.hearings ?? []
    for (const h of rows) {
      if (h.date === date) found.push({ hearing_id: h.hearing_id, title: h.title, ready: h.has_transcript && transcriptReady(h.ingest_status, h.transcript_provisional) })
    }
    if (rows.length < 100 || rows.some((h) => h.date < date)) break
  }
  return found
}

interface HearingReport {
  hearing_id: string | null
  meeting_id: string | null
  title: string
  date: string
  official: boolean
  open_in_app: string | null
  committee: ReturnType<typeof committeeMatch>
  on_the_agenda: ReturnType<typeof agendaMatches>
  said: Array<Moment> | { available: false; reason: string }
}

async function reportFor(
  t: HearingTranscript | null,
  meeting: HearingDetail | null,
  interests: Interests,
  signal: AbortSignal | undefined,
): Promise<{ report: HearingReport; cite: Record<string, unknown> }> {
  let detail = meeting
  if (!detail && t?.platform_scheduled_meeting_id) {
    detail = await attempt(() => getHearing(t.platform_scheduled_meeting_id as string, signal))
  }
  const said: HearingReport['said'] = !t
    ? { available: false, reason: 'This meeting has no recorded transcript yet, so only its agenda was checked.' }
    : t.segments.length === 0
      ? { available: false, reason: 'This hearing is recorded but not transcribed yet, so only its agenda was checked.' }
      : scanTranscript(t, interests)
  const title = t?.title ?? detail?.committee?.name ?? detail?.description ?? 'Meeting'
  const report: HearingReport = {
    hearing_id: t?.hearing_id ?? null,
    meeting_id: detail?.id ?? null,
    title,
    date: t?.date ?? detail?.meeting_date?.slice(0, 10) ?? '',
    official: !isLikelyNonOfficialHearing(title),
    open_in_app: t ? appHearing(t.hearing_id) : null,
    committee: committeeMatch(detail, interests),
    on_the_agenda: agendaMatches(detail, interests),
    said,
  }
  return {
    report,
    cite: {
      hearing_id: t?.hearing_id ?? null,
      video_url: t?.video_url ?? null,
      meeting_id: detail?.id ?? null,
      agenda_pdf_url: detail?.agenda_pdf_url ?? null,
      moments: Array.isArray(said) ? said.map((m) => m.start_ms) : [],
    },
  }
}

const touches = (r: HearingReport) => (Array.isArray(r.said) && r.said.length > 0) || r.on_the_agenda.length > 0 || !!r.committee?.you_follow_it

/* ── Clip suggestions ─────────────────────────────────────────────────────── */

const PROCEDURAL =
  /\b(call (this|the) meeting to order|approv(e|al of) the minutes|pledge of allegiance|we('re| are) adjourned|stand (in|at) (recess|ease)|establish a quorum|we have a quorum|state your name( and)?|please identify yourself|silence your (cell )?phones)\b/i
const DECISION = /\b(do pass|motion (passes|carries|fails|failed|carried)|the bill (passes|fails|is reported)|all (those )?in favor|the ayes have it|without objection|roll call vote|second(ed)? (the|that) motion)\b/i
const STAKES = /\b(million|billion|percent|families|children|victims|safety|crisis|taxpayers?|cost)\b/i

interface Candidate {
  startMs: number
  endMs: number
  quote: string
  score: number
  why: Array<string>
  headline: string | null
  source: 'clip feed' | 'transcript'
}

function followReasons(text: string, interests: Interests | null): { score: number; why: Array<string> } {
  let score = 0
  const why: Array<string> = []
  if (!interests) return { score, why }
  for (const b of billsSaid(text)) {
    const f = interests.bills.get(b.measure)
    if (f && !why.some((w) => w.includes(b.measure))) {
      score += 3
      why.push(`Mentions ${b.measure}, on ${[...f.on].join(', ')}`)
    }
  }
  for (const t of interests.topics) {
    if (new RegExp(`\\b${escapeRe(t.term)}\\b`, 'i').test(text) && !t.exclude.some((x) => x && text.toLowerCase().includes(x))) {
      score += 2
      why.push(`Says "${t.term}", a topic on ${[...t.on].join(', ')}`)
      break
    }
  }
  return { score, why }
}

function scoreText(text: string, durationMs: number, interests: Interests | null): { score: number; why: Array<string> } {
  const words = text.split(/\s+/).filter(Boolean).length
  const f = followReasons(text, interests)
  let score = f.score
  const why = [...f.why]
  if (billsSaid(text).length && !f.why.length) {
    score += 1.5
    why.push('Names a bill')
  }
  if (DECISION.test(text)) {
    score += 2
    why.push('A motion or vote')
  }
  if (text.includes('?')) {
    score += 1
    why.push('A question and answer')
  }
  if (STAKES.test(text)) {
    score += 1
    why.push('Talks about what is at stake')
  }
  if (durationMs >= 20_000 && durationMs <= 60_000) score += 1
  if (PROCEDURAL.test(text)) score -= 4
  if (words < 15) score -= 3
  if (durationMs > 0 && words / (durationMs / 1000) < 1.2) score -= 2
  return { score, why }
}


/** Windows of 20 to 60 seconds, cut at sentence ends, from the transcript's own text. */
function transcriptCandidates(t: HearingTranscript, interests: Interests | null): Array<Candidate> {
  const out: Array<Candidate> = []
  for (const seg of t.segments) {
    if (typeof seg.text !== 'string' || !seg.text.trim() || !Number.isInteger(seg.start_ms)) continue
    const span = seg.end_ms - seg.start_ms
    const words = wordOffsets(seg)
    const pieces: Array<{ a: number; z: number; startMs: number; endMs: number }> = []
    if (!words || span <= 75_000) {
      if (span > 90_000 || span < 8_000) continue
      pieces.push({ a: 0, z: seg.text.length, startMs: seg.start_ms, endMs: seg.end_ms })
    } else {
      let first = 0
      for (let i = 0; i < words.length; i++) {
        const elapsed = words[i].endMs - words[first].startMs
        const sentenceEnd = /[.?!]$/.test(seg.text.slice(words[i].at, words[i].end))
        if ((elapsed >= 25_000 && sentenceEnd) || elapsed >= 60_000 || i === words.length - 1) {
          if (elapsed >= 8_000) pieces.push({ a: words[first].at, z: words[i].end, startMs: words[first].startMs, endMs: words[i].endMs })
          first = i + 1
          if (first >= words.length) break
        }
      }
    }
    for (const p of pieces) {
      const quote = seg.text.slice(p.a, p.z).trim()
      const s = scoreText(quote, p.endMs - p.startMs, interests)
      out.push({ startMs: p.startMs, endMs: p.endMs, quote, score: s.score, why: s.why, headline: null, source: 'transcript' })
    }
  }
  return out
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * Moments StateGov's clip feed already picked for this hearing, kept only when
 * the quote really is the transcript's text across the segments it names.
 */
function feedCandidates(t: HearingTranscript, moments: ReadonlyArray<HearingMoment>, interests: Interests | null): Array<Candidate> {
  const byIdx = new Map(t.segments.map((s) => [s.idx, s]))
  const out: Array<Candidate> = []
  for (const m of moments) {
    if (typeof m.quote !== 'string' || !m.quote.trim() || !(m.end_ms > m.start_ms)) continue
    const span: Array<string> = []
    for (let i = m.seg_start_idx; i <= m.seg_end_idx; i++) {
      const s = byIdx.get(i)
      if (s) span.push(s.text)
    }
    if (!squash(span.join(' ')).includes(squash(m.quote))) continue
    // Scored like any stretch of the transcript, plus a little for having been
    // picked by the clip feed and for the feed's own score (0 to 1).
    const s = scoreText(m.quote, m.end_ms - m.start_ms, interests)
    let score = s.score + 1 + Math.min(Math.max(Number.isFinite(m.score) ? m.score : 0, 0), 1) * 3
    const why = [...s.why]
    const bill = typeof m.bill === 'string' ? m.bill.toUpperCase() : null
    if (bill && !why.some((w) => w.includes(bill))) {
      const followed = interests?.bills.get(bill)
      if (followed) {
        score += 3
        why.unshift(`About ${bill}, on ${[...followed.on].join(', ')}`)
      } else {
        why.push(`About ${bill}`)
      }
    }
    if (m.disposition && !why.includes('A motion or vote')) why.push('A committee decision')
    if (m.kind === 'testimony') why.push('Testimony')
    out.push({
      startMs: m.start_ms,
      endMs: m.end_ms,
      quote: m.quote,
      score,
      why,
      headline: typeof m.title === 'string' && m.title.trim() ? m.title.trim() : null,
      source: 'clip feed',
    })
  }
  return out
}

function pickBest(cands: ReadonlyArray<Candidate>, count: number): Array<Candidate> {
  const picked: Array<Candidate> = []
  for (const c of [...cands].sort((a, b) => b.score - a.score || a.startMs - b.startMs)) {
    if (picked.length >= count) break
    if (c.score <= 0) break
    if (picked.some((p) => c.startMs < p.endMs && p.startMs < c.endMs)) continue
    picked.push(c)
  }
  return picked.sort((a, b) => a.startMs - b.startMs)
}

async function interestsFor(ctx: StatelegToolContext | undefined, signal?: AbortSignal): Promise<Interests | null> {
  const userId = ctx?.clerkUserId?.trim()
  if (!userId) return null
  try {
    return interestsOf(await readFollows({ userId, orgId: ctx?.clerkOrgId ?? null }, signal))
  } catch {
    return null
  }
}

/* ── Tools ────────────────────────────────────────────────────────────────── */

const billsArg = (about: string, min: number) => z.array(z.string().min(2).max(40)).min(min).max(100).describe(about)
const sessionArg = z
  .string()
  .regex(SESSION, 'a session code like 2025R')
  .optional()
  .describe('Session for bills given without one, like 2025R. Leave out to use the latest session that has that bill.')

type Cites = { bills?: Array<BillCite>; committees?: Array<string> }

function readCites(data: unknown): Cites {
  return ((data as { _cite?: Cites } | null)?._cite ?? {}) as Cites
}

function listOut(g: ScopedFollowGroup, inOrg: boolean) {
  const bills = g.items
    .filter((i) => i.type === 'bill' && i.bill)
    .map((i) => ({
      bill: i.bill as string,
      session_code: i.session_code ?? null,
      title: i.bill_title ?? null,
      open_in_app: i.session_code ? appBill(i.session_code, i.bill as string) : null,
    }))
  const scope = listScopeLabel(g, inOrg)
  return {
    id: g.id,
    name: groupName(g),
    ...(scope ? { scope } : {}),
    goals: goalsOf(g),
    bills,
    other_follows: g.items.length - bills.length,
    updated_at: g.updated_at ?? null,
    open_in_app: appList(g.id),
  }
}

export const MEMBER_TOOL_DEFS: ReadonlyArray<ToolDef> = [
  {
    name: 'list_watch_lists',
    scope: 'firm',
    title: 'List my watch lists',
    description:
      "The signed-in person's StateGov watch lists (their organization's Team lists and any Private lists, each with " +
      'its name, goals and bills) and what they follow (committees and bills on Following). These are the same lists ' +
      'StateGov shows them. Use the list id or name with add_to_watch_list and remove_from_watch_list. Each bill and ' +
      'list carries an open_in_app link.',
    inputSchema: {},
    run: async (_a, signal, ctx) => {
      const actor = personId(ctx)
      const inOrg = hasActingOrg(actor.orgId)
      const groups = await readFollows(actor, signal)
      const lists = groups.filter((g): g is ScopedFollowGroup => isList(g)).map((g) => listOut(g, inOrg))
      const following = groups.filter(isFollowing)
      const level = (g: FollowGroup) => (g.id === FOLLOWING_MAJOR_GROUP ? 'Major changes' : 'All changes')
      const committees = following.flatMap((g) =>
        g.items.filter((i) => i.type === 'committee' && i.committee_id).map((i) => ({ committee_id: i.committee_id as string, name: i.committee_name ?? i.label ?? null, alerts: level(g) })),
      )
      const bills = following.flatMap((g) =>
        g.items
          .filter((i) => i.type === 'bill' && i.bill)
          .map((i) => ({ bill: i.bill as string, session_code: i.session_code ?? null, title: i.bill_title ?? null, alerts: level(g) })),
      )
      const cites: Cites = {
        bills: [...lists.flatMap((l) => l.bills), ...bills].map((b) => ({ measure: b.bill, session: b.session_code })),
        committees: committees.map((c) => c.committee_id),
      }
      return {
        lists,
        following: { committees, bills },
        open_in_app: `${APP_BASE}/#/lists`,
        ...(lists.length === 0 ? { note: 'No watch lists yet. Make one with create_watch_list.' } : {}),
        _cite: cites,
      }
    },
    provenance: (data) => {
      const c = readCites(data)
      return [...billCites(c.bills ?? []), ...(c.committees ?? []).map((id) => cited(id, 'committee', platformCommittee(id)))]
    },
  },
  {
    name: 'create_watch_list',
    scope: 'firm',
    writes: true,
    title: 'Make a watch list',
    description:
      'THIS CREATES a new watch list in StateGov, with a name, an optional goal (one sentence on why the list exists) ' +
      'and optional first bills. In an organization, new lists default to "team" (shared with the organization) unless ' +
      'scope is set to "private". It shows up in StateGov on every device. Call it only when the person asked for a ' +
      'new list. Bills are checked first; any StateGov cannot find are left off and listed in not_added. To add bills ' +
      'to a list that exists, use add_to_watch_list.',
    inputSchema: {
      list_name: z.string().trim().min(1).max(200).describe('Name of the list, e.g. "School funding"'),
      goal: z.string().trim().max(280).optional().describe('Why the list exists, in one sentence'),
      bills: billsArg('Bills to put on it, like "HB1001" or "2025R:SB12"', 0).optional(),
      session_code: sessionArg,
      scope: z
        .enum(['team', 'private'])
        .optional()
        .describe('In an organization: "team" (shared, default) or "private" (only you). Leave out for personal accounts.'),
    },
    run: async (a, signal, ctx) => {
      const actor = personId(ctx)
      const inOrg = hasActingOrg(actor.orgId)
      const requestedScope = a.scope as 'team' | 'private' | undefined
      if (!inOrg && requestedScope === 'team') {
        throw new Error('You are not connected to a StateGov organization, so there are no team watch lists. Leave scope out or use "private".')
      }
      const targetScope: FollowsScope = inOrg && requestedScope !== 'private' ? 'org' : 'user'
      const name = String(a.list_name).trim()
      const groups = await readFollows(actor, signal)
      const clash = groups.filter(isList).find((g) => groupName(g).toLowerCase() === name.toLowerCase())
      if (clash) throw new Error(`You already have a watch list called "${groupName(clash)}". Add bills to it with add_to_watch_list.`)
      const { ok, missed } = await resolveBills((a.bills as Array<string> | undefined) ?? [], a.session_code as string | undefined, signal)
      const keys = [...new Set(ok.map((b) => billKey(b.session, b.measure)))]
      const goals = typeof a.goal === 'string' && a.goal.trim() ? [a.goal.trim()] : []
      const id = `${inOrg && targetScope === 'user' ? 'priv' : 'my'}-${Date.now().toString(36)}`
      let res: GroupWriteResult
      try {
        res = await writeGroup(
          actor,
          id,
          {
            label: name,
            items: keys.map((k) => ({ type: 'bill', bill: k.split(':')[1], session_code: k.split(':')[0], jurisdiction: 'AR' })),
            goals,
            app_state: { v: 1, list: { id, name, goals, bills: keys, dismissed: [], mute: [], at: Date.now() } },
          },
          signal,
          targetScope,
        )
      } catch (err) {
        if (err instanceof FollowsApiError && err.status === 403 && err.code === 'role' && targetScope === 'org') {
          throw new Error(`${err.message} To make a private watch list instead, pass scope: "private".`)
        }
        throw err
      }
      const lost = unresolvedMeasures(res)
      const added = ok.filter((b) => !lost.has(b.measure))
      return {
        created: true,
        list: {
          id,
          name,
          ...(inOrg ? { scope: targetScope === 'org' ? 'team' : 'private' } : {}),
          goals,
          bills: added.map((b) => ({ bill: b.measure, session_code: b.session, title: b.title, open_in_app: appBill(b.session, b.measure) })),
          open_in_app: appList(id),
        },
        not_added: [...missed, ...ok.filter((b) => lost.has(b.measure)).map((b) => ({ bill: b.measure, reason: 'StateGov could not follow that bill.' }))],
        _cite: { bills: added.map((b) => ({ measure: b.measure, session: b.session })) },
      }
    },
    provenance: (data) => billCites(readCites(data).bills ?? []),
  },
  {
    name: 'add_to_watch_list',
    scope: 'firm',
    writes: true,
    title: 'Add bills to a watch list',
    description:
      "THIS CHANGES one of the signed-in person's own watch lists: it adds bills to it. Name the list by its id or " +
      'name (from list_watch_lists). Bills are checked first; any StateGov cannot find are left off and listed in ' +
      'not_added. Call it only when the person asked to add these bills.',
    inputSchema: {
      list: z.string().trim().min(1).max(200).describe('The list id or its name (from list_watch_lists)'),
      bills: billsArg('Bills to add, like "HB1001" or "2025R:SB12"', 1),
      session_code: sessionArg,
    },
    run: async (a, signal, ctx) => {
      const actor = personId(ctx)
      const groups = await readFollows(actor, signal)
      const g = findList(groups, String(a.list))
      const { ok, missed } = await resolveBills(a.bills as Array<string>, a.session_code as string | undefined, signal)
      const before = billKeysOf(g)
      const already = ok.filter((b) => before.includes(billKey(b.session, b.measure)))
      const fresh = ok.filter((b) => !before.includes(billKey(b.session, b.measure)))
      let lost = new Set<string>()
      if (fresh.length) {
        const res = await writeListBills(actor, g, [...new Set([...before, ...fresh.map((b) => billKey(b.session, b.measure))])], signal)
        lost = unresolvedMeasures(res)
      }
      const added = fresh.filter((b) => !lost.has(b.measure))
      return {
        list: { id: g.id, name: groupName(g), open_in_app: appList(g.id) },
        added: added.map((b) => ({ bill: b.measure, session_code: b.session, title: b.title, open_in_app: appBill(b.session, b.measure) })),
        already_on_it: already.map((b) => b.measure),
        not_added: [...missed, ...fresh.filter((b) => lost.has(b.measure)).map((b) => ({ bill: b.measure, reason: 'StateGov could not follow that bill.' }))],
        _cite: { bills: [...added, ...already].map((b) => ({ measure: b.measure, session: b.session })) },
      }
    },
    provenance: (data) => billCites(readCites(data).bills ?? []),
  },
  {
    name: 'remove_from_watch_list',
    scope: 'firm',
    writes: true,
    destructive: true,
    title: 'Take bills off a watch list',
    description:
      "THIS CHANGES one of the signed-in person's own watch lists: it takes bills off it. Name the list by its id " +
      'or name (from list_watch_lists). Call it only when the person asked to remove these bills.',
    inputSchema: {
      list: z.string().trim().min(1).max(200).describe('The list id or its name (from list_watch_lists)'),
      bills: billsArg('Bills to take off, like "HB1001" or "2025R:SB12"', 1),
    },
    run: async (a, signal, ctx) => {
      const actor = personId(ctx)
      const groups = await readFollows(actor, signal)
      const g = findList(groups, String(a.list))
      const before = billKeysOf(g)
      const drop = new Set<string>()
      const notOn: Array<string> = []
      for (const raw of a.bills as Array<string>) {
        const p = parseBillArg(raw)
        const hits = p ? before.filter((k) => k.endsWith(`:${p.measure}`) && (!p.session || k.startsWith(`${p.session}:`))) : []
        if (hits.length) hits.forEach((k) => drop.add(k))
        else notOn.push(raw)
      }
      if (drop.size) await writeListBills(actor, g, before.filter((k) => !drop.has(k)), signal)
      const removed = [...drop].map((k) => ({ session: k.split(':')[0], measure: k.split(':')[1] }))
      return {
        list: { id: g.id, name: groupName(g), open_in_app: appList(g.id) },
        removed: removed.map((b) => ({ bill: b.measure, session_code: b.session })),
        not_on_it: notOn,
        _cite: { bills: removed },
      }
    },
    provenance: (data) => billCites(readCites(data).bills ?? []),
  },
  {
    name: 'follow_committee',
    scope: 'firm',
    writes: true,
    title: 'Follow a committee',
    description:
      'THIS CHANGES what the signed-in person follows: it adds a committee to Following in their own StateGov ' +
      'account, the same Following list StateGov One shows, and what_happened_for_me then checks its meetings. ' +
      'Give committee_name as the calendar shows it (e.g. "House Education"), or committee_id from ' +
      'resolve_committee. Call it only when the person asked to follow that committee.',
    inputSchema: {
      committee_name: z.string().trim().min(2).max(200).optional().describe('Committee name, e.g. "Senate Education"'),
      committee_id: z.string().trim().min(1).max(80).optional().describe('The committee_id from resolve_committee. Used instead of the name when given.'),
    },
    run: async (a, signal, ctx) => {
      const actor = personId(ctx)
      const givenId = typeof a.committee_id === 'string' ? a.committee_id.trim() : ''
      const ref = typeof a.committee_name === 'string' ? a.committee_name.trim() : ''
      if (!givenId && !ref) throw new Error('Name the committee to follow, like "House Education".')
      let id: string
      let name: string | null
      if (givenId) {
        id = givenId
        name = null
      } else {
        const found = await attempt(() => resolveCommitteeAlias(ref, signal))
        if (!found?.committee_id) throw new Error(`No committee matches "${ref}". Try its official name, like "House Education".`)
        id = found.committee_id
        name = found.canonical_name ?? null
      }
      const groups = await readFollows(actor, signal)
      const existing = groups.filter(isFollowing).flatMap((g) => g.items).find((i) => i.type === 'committee' && i.committee_id === id)
      if (existing) {
        return { following: true, already: true, committee: { committee_id: id, name: existing.committee_name ?? name }, _cite: { committees: [id] } }
      }
      const g: FollowGroup = groups.find((x) => x.id === FOLLOWING_GROUP) ?? { id: FOLLOWING_GROUP, label: 'Following', items: [] }
      const body: Record<string, unknown> = {
        label: g.label?.trim() || 'Following',
        items: [...g.items.map(asInput), { type: 'committee', committee_id: id, label: name, jurisdiction: 'AR' }],
      }
      const doc = g.app_state as { v?: unknown; follows?: Record<string, unknown> } | null | undefined
      if (doc && doc.v === 1 && doc.follows && typeof doc.follows === 'object') {
        body.app_state = { ...doc, follows: { ...doc.follows, [`committee:${id}`]: 'All' } }
      }
      const res = await writeGroup(actor, FOLLOWING_GROUP, body, signal)
      if ((res?.unresolved ?? []).length) {
        throw new Error('StateGov could not follow that committee. Check the name with resolve_committee and try again.')
      }
      return {
        following: true,
        already: false,
        committee: { committee_id: id, name },
        _cite: { committees: [id] },
      }
    },
    provenance: (data) => (readCites(data).committees ?? []).map((id) => cited(id, 'committee', platformCommittee(id))),
  },
  {
    name: 'what_happened_for_me',
    scope: 'firm',
    title: 'What happened that touches my bills',
    description:
      "What in one hearing, or in one day's hearings, touches what the signed-in person follows: their watch-list " +
      'bills, followed committees and topics. Returns the verbatim transcript lines that name a followed bill or ' +
      'topic, each with its timestamp and a StateGov link that opens the video at that moment, plus followed bills on ' +
      "the meeting's agenda and whether they follow its committee. Pass hearing_id (a media hearing id or a platform " +
      'meeting id) or date (YYYY-MM-DD, default today). Lines carry no speaker name: never say who said a line. ' +
      'Quote lines exactly as given. A hearing not recorded yet answers { available: false, reason }; say so plainly. ' +
      'Matching is by bill number and topic words, so a bill discussed without its number is missed.',
    inputSchema: {
      hearing_id: z.string().trim().min(1).max(120).optional().describe('A media hearing id or a platform meeting id'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
        .optional()
        .describe('A day, YYYY-MM-DD. Default today in Arkansas. Ignored when hearing_id is given.'),
    },
    run: async (a, signal, ctx) => {
      const actor = personId(ctx)
      const interests = interestsOf(await readFollows(actor, signal))
      const youFollow = {
        bills: interests.bills.size,
        committees: interests.committees.size,
        topics: interests.topics.length,
        lists: interests.lists,
      }
      const hearingId = typeof a.hearing_id === 'string' && a.hearing_id.trim() ? a.hearing_id.trim() : null
      const date = hearingId ? null : (a.date as string | undefined) ?? todayCentral()
      if (interestCount(interests) === 0) {
        return {
          looked_at: hearingId ? { hearing_id: hearingId } : { date },
          you_follow: youFollow,
          hearings: [],
          note: 'You do not follow any bills, committees or topics yet, so there is nothing to match. Make a watch list with create_watch_list or follow a committee with follow_committee.',
          _cite: { hearings: [] },
        }
      }
      const pairs: Array<{ report: HearingReport; cite: Record<string, unknown> }> = []
      if (hearingId) {
        const t = await attempt(() => resolveHearingTranscript(hearingId, signal))
        const meeting = t ? null : await attempt(() => getHearing(hearingId, signal))
        if (!t && !meeting) {
          return {
            looked_at: { hearing_id: hearingId },
            you_follow: youFollow,
            available: false,
            reason: 'StateGov has no recording or agenda for that hearing id. Tell the person plainly; do not guess what happened.',
            _cite: { hearings: [] },
          }
        }
        pairs.push(await reportFor(t, meeting, interests, signal))
      } else {
        const recorded = await recordedOn(date as string, signal)
        for (const h of recorded.slice(0, MAX_HEARINGS_PER_DAY)) {
          const t = h.ready ? await attempt(() => resolveHearingTranscript(h.hearing_id, signal)) : null
          if (t) pairs.push(await reportFor(t, null, interests, signal))
        }
        if ((date as string) >= todayCentral()) {
          const scheduled = await attempt(() => listHearings({ upcoming: true, legislative: true, limit: 200 }, signal))
          const seen = new Set(pairs.map((p) => p.report.meeting_id).filter(Boolean))
          for (const m of scheduled?.hearings ?? []) {
            if (!m.meeting_date?.startsWith(date as string) || m.is_cancelled || seen.has(m.id)) continue
            const detail = await attempt(() => getHearing(m.id, signal))
            if (detail) pairs.push(await reportFor(null, detail, interests, signal))
          }
        }
      }
      const hit = pairs.filter((p) => touches(p.report))
      const quiet = pairs.filter((p) => !touches(p.report))
      return {
        looked_at: hearingId ? { hearing_id: hearingId } : { date },
        you_follow: youFollow,
        hearings: hit.map((p) => p.report),
        checked_with_nothing_for_you: quiet.map((p) => ({ title: p.report.title, hearing_id: p.report.hearing_id, meeting_id: p.report.meeting_id, open_in_app: p.report.open_in_app })),
        speakers: SPEAKER_CAVEAT,
        ...(pairs.length === 0 ? { note: `StateGov has no recorded or scheduled hearings for ${date}.` } : {}),
        _cite: { hearings: pairs.map((p) => p.cite) },
      }
    },
    provenance: (data) => {
      const hearings = ((data as { _cite?: { hearings?: Array<Record<string, unknown>> } })._cite?.hearings ?? []) as Array<{
        hearing_id: string | null
        video_url: string | null
        meeting_id: string | null
        agenda_pdf_url: string | null
        moments: Array<number>
      }>
      const out: Array<McpProvenanceEntry> = []
      let row = 0
      for (const h of hearings) {
        if (h.hearing_id) {
          if (h.moments.length === 0) out.push(cited(h.hearing_id, 'hearing', mediaTranscript(h.hearing_id)))
          for (const ms of h.moments) out.push(citedTranscript(h.hearing_id, ms, mediaTranscript(h.hearing_id), row++))
        }
        if (h.meeting_id) out.push(cited(h.meeting_id, 'hearing', platformHearing(h.meeting_id)))
      }
      return out
    },
  },
  {
    name: 'suggest_clip_moments',
    scope: 'transcripts',
    title: 'Suggest moments to clip',
    description:
      'Suggests the best moments to clip from one recorded hearing: start and end time, the verbatim words, why ' +
      'each was picked, and a StateGov link that opens the video at that moment. Read only: it makes no clip, ' +
      "saves nothing and posts nothing. When the person follows bills or topics, moments that touch them rank " +
      'higher. Moments come from StateGov\'s clip feed when it has picked some for the hearing, else from the ' +
      'transcript. A `headline` is written by StateGov, not said in the hearing; label it that way. Moments carry no ' +
      'speaker name: never say who said one. Show the suggestions to the person; to make a clip they pick one and use clip_create or the link.',
    inputSchema: {
      hearing_id: z.string().trim().min(1).max(120).describe('A media hearing id or a platform meeting id'),
      count: z.number().int().min(1).max(10).optional().describe('How many moments (default 3)'),
    },
    run: async (a, signal, ctx) => {
      const id = String(a.hearing_id).trim()
      const count = (a.count as number | undefined) ?? 3
      let t: HearingTranscript
      try {
        t = await resolveHearingTranscript(id, signal)
      } catch {
        return {
          available: false,
          hearing_id: id,
          reason: 'This hearing is not in the recorded archive yet, so there is nothing to clip. Tell the person plainly.',
        }
      }
      if (!t.segments?.length) {
        return { available: false, hearing_id: t.hearing_id, title: t.title, reason: 'This hearing is recorded but not transcribed yet, so there is nothing to clip yet.' }
      }
      const interests = await interestsFor(ctx, signal)
      const feed = await attempt(() => getHearingMoments(t.hearing_id, signal))
      const fromFeed = feedCandidates(t, feed?.moments ?? [], interests)
      const picked = pickBest(fromFeed.length >= count ? fromFeed : [...fromFeed, ...transcriptCandidates(t, interests)], count)
      return {
        available: true,
        hearing_id: t.hearing_id,
        title: t.title,
        date: t.date,
        official: !isLikelyNonOfficialHearing(t.title),
        open_in_app: appHearing(t.hearing_id),
        moments: picked.map((c, i) => ({
          rank: i + 1,
          start_ms: c.startMs,
          end_ms: c.endMs,
          timestamp: clock(c.startMs),
          seconds: Math.round((c.endMs - c.startMs) / 1000),
          quote: c.quote,
          why: c.why.length ? c.why : ['A complete stretch of speech'],
          ...(c.headline ? { headline: { text: c.headline, written_by: 'StateGov, not said in the hearing' } } : {}),
          picked_from: c.source,
          open_in_app: appHearing(t.hearing_id, c.startMs),
        })),
        ...(picked.length === 0 ? { note: 'Nothing in this hearing stands out as a clip.' } : {}),
        speakers: SPEAKER_CAVEAT,
        nothing_was_clipped: 'These are suggestions only. Nothing was clipped, saved or posted.',
        _cite: { hearing_id: t.hearing_id, video_url: t.video_url ?? null, starts: picked.map((c) => c.startMs) },
      }
    },
    provenance: (data) => {
      const rec = data as { available?: boolean; hearing_id?: string; reason?: string; _cite?: { hearing_id: string; video_url: string | null; starts: Array<number> } }
      if (rec.available !== true || !rec._cite) {
        return [unavailable(rec.hearing_id || 'suggest_clip_moments#0', 'hearing', rec.reason ?? 'No transcript is available for this hearing.')]
      }
      const c = rec._cite
      if (c.starts.length === 0) return [cited(c.hearing_id, 'hearing', mediaTranscript(c.hearing_id))]
      return c.starts.map((ms, i) => citedTranscript(c.hearing_id, ms, mediaTranscript(c.hearing_id), i))
    },
  },
]
