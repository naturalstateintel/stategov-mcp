// TEST DATA. Every name, id and record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { assertProvenanceEntries } from '../provenance'
import { TOOL_DEFS, registerStatelegTools, type StatelegToolContext } from '../stateleg-tools'
import {
  AGENDA_CONCURRENCY,
  AGENDA_PAGE_SIZE,
  BILL_CONCURRENCY,
  EXCERPT_CHARS,
  STATUTORY_CONTEXT_TOOL_DEF,
  WATCHED_AGENDA_TOOL_DEF,
  WATCHLIST_AMENDMENTS_TOOL_DEF,
  WORKFLOW_TOOL_DEFS,
  listNotFound,
  normalizeMeasure,
  resolveOwnList,
} from '../workflow-tools'
import { NO_PERSON_MESSAGE } from '../member-tools'
import { resetReadCacheForTesting } from '../../server/read-cache'
import { resetHiddenBillRefsForTesting } from '../../server/stateleg-api'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { FollowGroup } from '../../server/stateleg-follows'

type Handler = (
  args: Record<string, unknown>,
  extra: { signal?: AbortSignal },
) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>

function capture(ctx: StatelegToolContext): Record<string, Handler> {
  const tools: Record<string, Handler> = {}
  const fake = {
    registerTool: (name: string, _config: unknown, cb: Handler) => {
      tools[name] = cb
    },
  } as unknown as McpServer
  registerStatelegTools(fake, ctx)
  return tools
}

async function call(tool: string, args: Record<string, unknown>, ctx: StatelegToolContext = BUILDER) {
  const res = await capture(ctx)[tool](args, {})
  expect(res.isError, res.content[0].text).toBeFalsy()
  const body = JSON.parse(res.content[0].text) as { result: any; provenance: Array<any> }
  // The registry already asserted this; asserting again keeps the contract visible here.
  assertProvenanceEntries(body.provenance, tool)
  return body
}

async function callError(tool: string, args: Record<string, unknown>, ctx: StatelegToolContext = BUILDER): Promise<string> {
  const res = await capture(ctx)[tool](args, {})
  expect(res.isError).toBe(true)
  return res.content[0].text
}

/* ── A tiny router standing in for platform-api ───────────────────────────── */

interface Seen {
  method: string
  url: URL
}

type Reply = { status?: number; json: unknown; delayMs?: number }

let routes: Array<(req: Seen) => Reply | undefined>
let seen: Array<Seen>
let inFlight: Record<string, number>
let maxInFlight: Record<string, number>

function route(pattern: RegExp, reply: (req: Seen, match: RegExpMatchArray) => Reply): void {
  routes.push((req) => {
    if (req.method !== 'GET') return undefined
    const m = `${req.url.origin}${req.url.pathname}`.match(pattern)
    return m ? reply(req, m) : undefined
  })
}

const FOLLOWS_TOKEN = 'svc-follows-test-token-0123456789abcdef01'
const P = 'https://platform.test'

/** 09:00 in Arkansas (CST, UTC-6) on a weekday. */
const NOW = new Date('2027-02-03T15:00:00Z')

const BUILDER: StatelegToolContext = { tier: 'builder', clerkOrgId: 'org_testfirm', clerkUserId: 'user_tester' }
const FREE: StatelegToolContext = { tier: 'free', clerkOrgId: 'org_testfirm', clerkUserId: 'user_tester' }

const paths = () => seen.map((s) => s.url.pathname)

function followsRoute(groups: Array<Record<string, unknown>>) {
  route(/^https:\/\/platform\.test\/api\/service\/follows$/, () => ({ json: { owner: 'user:user_tester', groups } }))
}

const bill = (measure: string, session: string | null, jurisdiction = 'AR') => ({
  id: `f-${measure}-${session}-${jurisdiction}`,
  type: 'bill',
  label: null,
  jurisdiction,
  bill: measure,
  session_code: session,
  bill_title: `Title of ${measure}`,
})

beforeEach(() => {
  routes = []
  seen = []
  inFlight = {}
  maxInFlight = {}
  resetReadCacheForTesting()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.stubEnv('STATELEG_API_BASE', P)
  vi.stubEnv('STATELEG_MEDIA_API_BASE', 'https://media.test')
  vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', FOLLOWS_TOKEN)
  vi.stubEnv('STATELEG_ME_TOKEN', '')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const req: Seen = { method: init.method ?? 'GET', url: new URL(String(input)) }
      seen.push(req)
      for (const r of routes) {
        const out = r(req)
        if (!out) continue
        if (out.delayMs) {
          const key = req.url.pathname.split('/').slice(0, 3).join('/')
          inFlight[key] = (inFlight[key] ?? 0) + 1
          maxInFlight[key] = Math.max(maxInFlight[key] ?? 0, inFlight[key])
          await new Promise((resolve) => setTimeout(resolve, out.delayMs))
          inFlight[key]--
        }
        return new Response(JSON.stringify(out.json), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ detail: 'not found' }), { status: 404 })
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

/* ── Registration and shared rules ───────────────────────────────────────── */

describe('workflow tools registration', () => {
  it('joins the registry read-only, under the agreed scopes', () => {
    for (const def of WORKFLOW_TOOL_DEFS) {
      expect(TOOL_DEFS).toContain(def)
      expect(def.writes).toBeUndefined()
      expect(def.destructive).toBeUndefined()
    }
    expect(WATCHED_AGENDA_TOOL_DEF.scope).toBe('firm')
    expect(WATCHLIST_AMENDMENTS_TOOL_DEF.scope).toBe('firm')
    expect(STATUTORY_CONTEXT_TOOL_DEF.scope).toBe('amendments')
    expect(TOOL_DEFS).toHaveLength(61)
    expect(TOOL_DEFS.filter((d) => d.writes)).toHaveLength(14)
  })

  it('names only the live app, and makes no uptime claim, in its descriptions', () => {
    for (const def of WORKFLOW_TOOL_DEFS) {
      expect(def.description).not.toMatch(/The Floor|The Gavel|floor[-.]today/i)
      expect(def.description).not.toMatch(/\d\s*%|uptime|\bSLA\b/i)
      expect(def.description.length).toBeLessThanOrEqual(1500)
    }
  })

  it('normalizes a measure and rejects what is not one', () => {
    expect(normalizeMeasure('hb 01001')).toBe('HB1001')
    expect(normalizeMeasure('H.B. 1001')).toBe('HB1001')
    expect(normalizeMeasure('SB2')).toBe('SB2')
    expect(normalizeMeasure('roads')).toBe(null)
    expect(normalizeMeasure(null)).toBe(null)
  })

  it('matches a list only by exact id or exact unique name, with one answer for missing and not-yours', () => {
    const groups = [
      { id: 'my-a', label: 'Roads', items: [] },
      { id: 'my-b', label: 'Schools', items: [] },
      { id: 'my-c', label: 'Schools', items: [] },
      { id: 'sg1-follows', label: 'Following', items: [] },
    ] as unknown as Array<FollowGroup>
    expect(resolveOwnList(groups, 'my-a').id).toBe('my-a')
    expect(resolveOwnList(groups, ' roads ').id).toBe('my-a')
    expect(() => resolveOwnList(groups, 'Road')).toThrow(listNotFound('Road'))
    expect(() => resolveOwnList(groups, 'my-someone-elses')).toThrow(listNotFound('my-someone-elses'))
    // The Following group is not a watch list.
    expect(() => resolveOwnList(groups, 'sg1-follows')).toThrow(listNotFound('sg1-follows'))
    expect(() => resolveOwnList(groups, 'Following')).toThrow(listNotFound('Following'))
    expect(() => resolveOwnList(groups, 'Schools')).toThrow(/More than one/)
  })
})

/* ═══ get_watched_agenda ═══════════════════════════════════════════════════ */

function hearing(id: string, meetingDate: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    arkleg_meeting_id: `ark-${id}`,
    jurisdiction: 'AR',
    meeting_date: meetingDate,
    committee: { id: `c-${id}`, name: `Committee ${id}`, chamber: 'H', arkleg_committee_id: '000' },
    location: `Room ${id}`,
    description: null,
    is_legislative: true,
    is_cancelled: false,
    bills: [],
    ...extra,
  }
}

const item = (order: number, measure: string | null, session: string | null) => ({
  item_order: order,
  bill_subtitle: null,
  bill: measure ? { id: `b-${measure}-${session}`, bill_id: measure, title: `Agenda title ${measure}`, session_code: session } : null,
})

const AGENDA_LIST = {
  id: 'my-roads',
  label: 'Roads',
  items: [bill('HB1001', '2027R'), bill('SB2', '2027R'), bill('HB7', null), bill('HB9', '2027R', 'MS')],
}

function agendaRoutes(details: Record<string, Reply>, list: Array<ReturnType<typeof hearing>>) {
  followsRoute([AGENDA_LIST, { id: 'sg1-follows', label: 'Following', items: [] }])
  route(/^https:\/\/platform\.test\/api\/hearings$/, () => ({ json: { total: list.length, limit: 200, offset: 0, hearings: list } }))
  route(/^https:\/\/platform\.test\/api\/hearings\/([^/]+)$/, (_req, m) => details[decodeURIComponent(m[1])] ?? { status: 404, json: {} })
}

function standardAgenda() {
  const list = [
    hearing('m-match', '2027-02-03T10:30:00'),
    hearing('m-cancel', '2027-02-04T08:00:00', { is_cancelled: true }),
    hearing('m-dateonly', '2027-02-04'),
    hearing('m-pdf', '2027-02-03T13:00:00'),
    hearing('m-none', '2027-02-05T09:00:00'),
    hearing('m-unread', '2027-02-04T09:00:00'),
    hearing('m-unresolved', '2027-02-04T10:00:00'),
    hearing('m-notposted', '2027-02-04T11:00:00'),
    // Never scanned: past, past the window, another state.
    hearing('m-past', '2027-02-02T09:00:00'),
    hearing('m-far', '2027-02-06T09:00:00'),
    hearing('m-ms', '2027-02-03T11:00:00', { jurisdiction: 'MS' }),
  ]
  agendaRoutes(
    {
      'm-match': {
        json: {
          ...list[0],
          agenda: [item(1, 'HB1001', '2025R'), item(2, 'SB2', '2027R'), item(3, 'hb 1001', '2027r'), item(4, null, null)],
          agenda_pdf_url: null,
        },
      },
      'm-cancel': { json: { ...list[1], agenda: [item(1, 'HB1001', '2027R')], agenda_pdf_url: 'https://arkleg.example/agendas/m-cancel.pdf' } },
      'm-dateonly': {
        json: { ...list[2], agenda: [], bills: [{ id: 'b-1', bill_id: 'HB1001', title: 'Attached title', session_code: '2027R' }], agenda_pdf_url: null },
      },
      'm-pdf': { json: { ...list[3], agenda: [], bills: [], has_agenda: true, agenda_pdf_url: 'https://arkleg.example/agendas/m-pdf.pdf' } },
      'm-none': { json: { ...list[4], agenda: [item(1, 'HB5', '2027R')], agenda_pdf_url: null } },
      'm-unread': { status: 500, json: { detail: 'boom' } },
      'm-unresolved': { json: { ...list[6], agenda: [item(1, 'HB1001', null)], agenda_pdf_url: null } },
      'm-notposted': { json: { ...list[7], agenda: [], bills: [], has_agenda: false, agenda_pdf_url: null } },
    },
    list,
  )
}

describe('get_watched_agenda for a builder with a list', () => {
  it('joins the window to the list on jurisdiction, session and measure, and keeps unreadable agendas visible', async () => {
    standardAgenda()
    const { result, provenance } = await call('get_watched_agenda', { watch_list_id: 'Roads' })

    expect(result.window).toEqual({ from: '2027-02-03', to: '2027-02-05', days_ahead: 2, timezone: 'America/Chicago' })
    expect(result.watch_list).toEqual({
      id: 'my-roads',
      name: 'Roads',
      bills_watched: 2,
      unresolved_watch_items: 1,
      other_jurisdiction_items: 1,
      app_url: 'https://app.stategov.io/#/list/my-roads',
    })
    expect(result.meetings_in_window).toBe(8)
    expect(result.meetings_scanned).toBe(8)
    expect(result.complete).toBe(true)
    expect(result.next_cursor).toBe(null)

    // Soonest first; the date-only meeting sorts after the timed ones that day.
    const matched = result.matched_meetings
    expect(matched.map((m: any) => m.meeting_id)).toEqual(['m-match', 'm-cancel', 'm-dateonly'])

    const first = matched[0]
    expect(first).toMatchObject({
      date: '2027-02-03',
      time_central: '10:30',
      time_posted: true,
      room: 'Room m-match',
      cancelled: false,
      agenda_status: 'itemized',
      matched_count: 2,
      matched_count_is_minimum: false,
      app_url: 'https://app.stategov.io/#/calendar?date=2027-02-03',
      committee: { id: 'c-m-match', name: 'Committee m-match', chamber: 'H' },
    })
    // The same number in 2025R never flags; agenda order is kept.
    expect(first.matched_bills).toEqual([
      { item_order: 2, bill_id: 'SB2', session_code: '2027R', title: 'Agenda title SB2', app_url: 'https://app.stategov.io/#/bill/2027R%3ASB2' },
      { item_order: 3, bill_id: 'HB1001', session_code: '2027R', title: 'Agenda title hb 1001', app_url: 'https://app.stategov.io/#/bill/2027R%3AHB1001' },
    ])

    // A cancelled meeting stays in the list, flagged.
    expect(matched[1]).toMatchObject({ cancelled: true, agenda_pdf_url: 'https://arkleg.example/agendas/m-cancel.pdf' })

    // Date-only: no invented time; bills attached without an itemized order.
    expect(matched[2]).toMatchObject({ time_central: null, time_posted: false, agenda_status: 'bills_attached', item_order_posted: false })
    expect(matched[2].matched_bills[0]).toMatchObject({ item_order: null, bill_id: 'HB1001', title: 'Attached title' })

    // PDF only, unreadable, unresolved and not posted are indeterminate, never zero.
    const indeterminate = Object.fromEntries(result.indeterminate_meetings.map((m: any) => [m.meeting_id, m]))
    expect(Object.keys(indeterminate).sort()).toEqual(['m-notposted', 'm-pdf', 'm-unread', 'm-unresolved'])
    for (const m of Object.values<any>(indeterminate)) {
      expect(m.matched_count).toEqual({ available: false, reason: expect.any(String) })
    }
    expect(indeterminate['m-pdf']).toMatchObject({ agenda_status: 'pdf_only', agenda_pdf_url: 'https://arkleg.example/agendas/m-pdf.pdf' })
    expect(indeterminate['m-unread'].agenda_status).toBe('unreadable')
    expect(indeterminate['m-unresolved'].reason).toMatch(/could not tie to a session/)
    expect(indeterminate['m-notposted'].agenda_status).toBe('not_posted')

    expect(result.checked_without_matches.map((m: any) => m.meeting_id)).toEqual(['m-none'])
    expect(result.checked_without_matches[0].matched_count).toBe(0)
    expect(result.coverage_note).toMatch(/indeterminate_meetings/)

    // Citations: the agenda PDF verbatim when posted, else the hearing record path; then each matched bill.
    const byId = Object.fromEntries(provenance.map((e) => [e.source_id, e]))
    expect(byId['m-pdf'].locator).toEqual({ kind: 'url', url: 'https://arkleg.example/agendas/m-pdf.pdf' })
    expect(byId['m-cancel'].locator).toEqual({ kind: 'url', url: 'https://arkleg.example/agendas/m-cancel.pdf' })
    expect(byId['m-match'].locator).toEqual({ kind: 'substrate_path', system: 'platform', path: '/api/hearings/m-match' })
    expect(byId['m-unread'].locator).toEqual({ kind: 'substrate_path', system: 'platform', path: '/api/hearings/m-unread' })
    expect(byId['2027R:HB1001']).toMatchObject({
      source_type: 'bill',
      locator: { kind: 'substrate_path', system: 'platform', path: '/api/bills/HB1001?session_code=2027R&jurisdiction=AR' },
    })
    expect(byId['2027R:SB2'].source_type).toBe('bill')
    expect(provenance.filter((e) => e.source_id === '2027R:HB1001')).toHaveLength(1)
    expect(JSON.stringify(provenance)).not.toContain('2025R')

    // One calendar read, Arkansas, legislative and upcoming; agendas read only for in-window meetings.
    const calendar = seen.find((s) => s.url.pathname === '/api/hearings')!
    expect(calendar.url.searchParams.get('jurisdiction')).toBe('AR')
    expect(calendar.url.searchParams.get('legislative')).toBe('true')
    expect(calendar.url.searchParams.get('upcoming')).toBe('true')
    for (const out of ['m-past', 'm-far', 'm-ms']) expect(paths()).not.toContain(`/api/hearings/${out}`)
  })

  it('counts a match as a minimum when other bill items could not be tied to a session', async () => {
    const list = [hearing('m-mixed', '2027-02-03T10:00:00')]
    agendaRoutes({ 'm-mixed': { json: { ...list[0], agenda: [item(1, 'HB1001', '2027R'), item(2, 'SB77', null)] } } }, list)
    const { result } = await call('get_watched_agenda', { watch_list_id: 'my-roads' })
    expect(result.matched_meetings[0]).toMatchObject({ matched_count: 1, matched_count_is_minimum: true, unresolved_items: 1 })
  })

  it('honours days_ahead on the Central calendar', async () => {
    standardAgenda()
    const { result } = await call('get_watched_agenda', { watch_list_id: 'my-roads', days_ahead: 1 })
    expect(result.window).toMatchObject({ from: '2027-02-03', to: '2027-02-04', days_ahead: 1 })
    expect(paths()).not.toContain('/api/hearings/m-none')
  })

  it('pages at most 20 meetings per call, at most 4 agenda reads at once, with a bound cursor', async () => {
    const list = Array.from({ length: 25 }, (_, i) => hearing(`m-${String(i).padStart(2, '0')}`, `2027-02-04T${String(8 + Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00`))
    const details = Object.fromEntries(list.map((h) => [h.id, { json: { ...h, agenda: [item(1, 'HB1001', '2027R')] }, delayMs: 5 }]))
    agendaRoutes(details, list)

    const page1 = (await call('get_watched_agenda', { watch_list_id: 'my-roads' })).result
    expect(page1.meetings_scanned).toBe(AGENDA_PAGE_SIZE)
    expect(page1.matched_meetings).toHaveLength(20)
    expect(page1.complete).toBe(false)
    expect(typeof page1.next_cursor).toBe('string')
    expect(maxInFlight['/api/hearings']).toBeLessThanOrEqual(AGENDA_CONCURRENCY)
    expect(maxInFlight['/api/hearings']).toBeGreaterThan(1)

    const page2 = (await call('get_watched_agenda', { watch_list_id: 'my-roads', cursor: page1.next_cursor })).result
    expect(page2.meetings_scanned).toBe(5)
    expect(page2.offset).toBe(20)
    expect(page2.complete).toBe(true)
    expect(page2.next_cursor).toBe(null)
    const ids = [...page1.matched_meetings, ...page2.matched_meetings].map((m: any) => m.meeting_id)
    expect(new Set(ids).size).toBe(25)

    // A cursor is bound to its list and window.
    expect(await callError('get_watched_agenda', { watch_list_id: 'my-roads', cursor: page1.next_cursor, days_ahead: 3 })).toMatch(/different list, day or window/)
    expect(await callError('get_watched_agenda', { watch_list_id: 'my-roads', cursor: 'not-a-cursor' })).toMatch(/not one this tool issued/)
  })

  it('reports an unfinished calendar as incomplete', async () => {
    followsRoute([AGENDA_LIST])
    let page = 0
    route(/^https:\/\/platform\.test\/api\/hearings$/, () => {
      page++
      if (page > 1) return { status: 503, json: {} }
      return {
        json: {
          total: 400,
          limit: 200,
          offset: 0,
          hearings: Array.from({ length: 200 }, (_, i) => hearing(`m-${i}`, '2027-02-01T09:00:00')),
        },
      }
    })
    const { result } = await call('get_watched_agenda', { watch_list_id: 'my-roads' })
    expect(result.meetings_in_window).toEqual({ available: false, reason: expect.stringMatching(/did not answer in full/) })
    expect(result.complete).toBe(false)
  })

  it('fails cleanly when the calendar cannot be read at all', async () => {
    followsRoute([AGENDA_LIST])
    route(/^https:\/\/platform\.test\/api\/hearings$/, () => ({ status: 503, json: {} }))
    expect(await callError('get_watched_agenda', { watch_list_id: 'my-roads' })).toMatch(/hearing calendar is not answering/)
  })

  it('reads no calendar for a list with no Arkansas bill that has a session', async () => {
    followsRoute([{ id: 'my-empty', label: 'Topics', items: [{ id: 't', type: 'topic', label: 'Tolls', jurisdiction: 'AR' }, bill('HB7', null)] }])
    const { result, provenance } = await call('get_watched_agenda', { watch_list_id: 'Topics' })
    expect(result.meetings_in_window).toEqual({ available: false, reason: expect.stringMatching(/nothing to match/) })
    expect(result.matched_meetings).toEqual([])
    expect(provenance).toEqual([])
    expect(paths()).toEqual(['/api/service/follows', '/api/service/follows'])
  })

  it('answers a missing list and another person\'s list the same way', async () => {
    standardAgenda()
    const missing = await callError('get_watched_agenda', { watch_list_id: 'my-nope' })
    const partial = await callError('get_watched_agenda', { watch_list_id: 'Road' })
    expect(missing).toContain(listNotFound('my-nope'))
    expect(partial).toContain(listNotFound('Road'))
    expect(paths()).not.toContain('/api/hearings')
  })
})

describe('get_watched_agenda widens no tier', () => {
  it('is refused to a free credential before any read', async () => {
    standardAgenda()
    const text = await callError('get_watched_agenda', { watch_list_id: 'my-roads' }, FREE)
    expect(JSON.parse(text).error).toMatchObject({ code: 'scope_not_in_tier', scope: 'firm' })
    expect(seen).toEqual([])
  })

  it('checks firm and calendars itself, before any read', async () => {
    standardAgenda()
    expect(await WATCHED_AGENDA_TOOL_DEF.run({ watch_list_id: 'my-roads' }, undefined, FREE)).toEqual({
      available: false,
      reason: expect.stringMatching(/firm scope/),
    })
    expect(await WATCHED_AGENDA_TOOL_DEF.run({ watch_list_id: 'my-roads' }, undefined, { tier: 'enterprise', clerkUserId: 'u' })).toEqual({
      available: false,
      reason: expect.stringMatching(/scope/),
    })
    expect(seen).toEqual([])
  })

  it('needs a person and connected lists', async () => {
    standardAgenda()
    const { result } = await call('get_watched_agenda', { watch_list_id: 'my-roads' }, { tier: 'builder', clerkOrgId: 'org_testfirm' })
    expect(result).toEqual({ available: false, reason: NO_PERSON_MESSAGE })
    vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', '')
    const off = await call('get_watched_agenda', { watch_list_id: 'my-roads' })
    expect(off.result).toEqual({ available: false, reason: expect.stringMatching(/not connected/) })
    expect(seen).toEqual([])
  })
})

/* ═══ get_watchlist_amendments ═════════════════════════════════════════════ */

const AMENDMENT_LIST = {
  id: 'my-campus',
  label: 'Campus bills',
  items: [
    bill('HB1001', '2027R'),
    bill('SB2', '2027R'),
    bill('HB3', '2027R'),
    bill('HB4', '2027R'),
    bill('HB5', '2027R'),
    bill('HB1001', '2027R'), // a duplicate follow reads once
    bill('HB1001', '2025R'),
    bill('HB9', '2027R', 'MS'),
    bill('HB7', null),
  ],
}

const version = (docId: number, label: string, filed: string, hasText: boolean) => ({
  doc_id: docId,
  version_label: label,
  filed_date: filed,
  has_text: hasText,
  pdf_url: `https://arkleg.example/${docId}.pdf`,
})

function billRecord(measure: string, extra: Record<string, unknown>) {
  return {
    bill_id: measure,
    session_code: '2027R',
    title: `An act ${measure}`,
    status: 'In committee',
    disposition: null,
    pdf_url: `https://arkleg.example/${measure}.pdf`,
    actions: [
      { action_date: '2027-01-20', chamber: 'H', action_code: 'x', action_description: 'Referred' },
      { action_date: '2027-02-02', chamber: 'H', action_code: 'y', action_description: 'Amendment H1 adopted' },
    ],
    amendments: [],
    versions: [],
    ...extra,
  }
}

const BILLS: Record<string, Reply> = {
  HB1001: {
    json: billRecord('HB1001', {
      amendments: [
        { amendment_number: 'S1', chamber: 'S', filed_date: '2027-02-02', status: 'withdrawn', pdf_url: 'https://arkleg.example/HB1001-S1.pdf' },
        { amendment_number: 'H2', chamber: 'H', filed_date: '2027-01-10', status: 'adopted', pdf_url: 'https://arkleg.example/HB1001-H2.pdf' },
        { amendment_number: 'H1', chamber: 'H', filed_date: '2027-02-01', status: 'adopted', pdf_url: 'https://arkleg.example/HB1001-H1.pdf' },
      ],
      versions: [version(12, 'Introduced', '2027-01-10', true), version(19, 'Engrossed', '2027-02-02', true)],
    }),
  },
  SB2: {
    json: billRecord('SB2', {
      amendments: [{ amendment_number: 'S1', chamber: 'S', filed_date: null, status: 'filed', pdf_url: 'https://arkleg.example/SB2-S1.pdf' }],
      versions: [version(30, 'Introduced', '2027-01-12', true)],
    }),
  },
  HB3: {
    json: billRecord('HB3', {
      amendments: [{ amendment_number: 'H1', chamber: 'H', filed_date: '2027-02-02', status: 'filed', pdf_url: null }],
      versions: [version(40, 'Introduced', '2027-01-12', true), version(41, 'Engrossed', '2027-02-02', false)],
    }),
  },
  HB4: { status: 500, json: { detail: 'boom' } },
  HB5: { json: billRecord('HB5', { amendments: [] }) },
}

function amendmentRoutes(list: Record<string, unknown> = AMENDMENT_LIST, bills: Record<string, Reply> = BILLS) {
  followsRoute([list, { id: 'sg1-follows', label: 'Following', items: [] }])
  route(/^https:\/\/platform\.test\/api\/bills\/([^/]+)$/, (_req, m) => bills[decodeURIComponent(m[1])] ?? { status: 404, json: {} })
}

const SCAN = { watch_list_id: 'my-campus', session_code: '2027R', since: '2027-02-01' }

describe('get_watchlist_amendments for a builder with a list', () => {
  it('finds filings on or after since, keeps undated and failed records visible, and never claims all clear', async () => {
    amendmentRoutes()
    const { result, provenance } = await call('get_watchlist_amendments', { ...SCAN, watch_list_id: 'Campus bills' })

    expect(result).toMatchObject({ as_of: NOW.toISOString(), session_code: '2027R', since: '2027-02-01', jurisdiction: 'AR' })
    expect(result.watch_list).toEqual({ id: 'my-campus', name: 'Campus bills', app_url: 'https://app.stategov.io/#/list/my-campus' })
    expect(result.scan).toEqual({
      bills_in_session: 5,
      offset: 0,
      scanned: 5,
      read: 4,
      failed: 1,
      remaining: 0,
      skipped_other_sessions: 1,
      skipped_without_session: 1,
      skipped_other_jurisdictions: 1,
    })
    expect(result.next_cursor).toBe(null)
    // A failed read means this page is not an all-clear.
    expect(result.complete).toBe(false)

    // Bill order is stable: HB3, HB1001 (HB4 failed, HB5 quiet, SB2 undated).
    expect(result.matches.map((m: any) => m.bill_id)).toEqual(['HB3', 'HB1001'])
    const hb1001 = result.matches[1]
    expect(hb1001).toMatchObject({
      session_code: '2027R',
      title: 'An act HB1001',
      status: 'In committee',
      app_url: 'https://app.stategov.io/#/bill/2027R%3AHB1001',
      last_action: { date: '2027-02-02', chamber: 'H', description: 'Amendment H1 adopted' },
      earlier_amendments: 1,
      diff_ready: true,
    })
    // The out-of-window filing is not new; the withdrawn one in the window is, with its status.
    expect(hb1001.new_amendments).toEqual([
      { amendment_number: 'H1', chamber: 'H', filed_date: '2027-02-01', status: 'adopted', pdf_url: 'https://arkleg.example/HB1001-H1.pdf' },
      { amendment_number: 'S1', chamber: 'S', filed_date: '2027-02-02', status: 'withdrawn', pdf_url: 'https://arkleg.example/HB1001-S1.pdf' },
    ])
    expect(hb1001.versions).toEqual([
      { doc_id: 12, version_label: 'Introduced', filed_date: '2027-01-10', has_text: true, pdf_url: 'https://arkleg.example/12.pdf' },
      { doc_id: 19, version_label: 'Engrossed', filed_date: '2027-02-02', has_text: true, pdf_url: 'https://arkleg.example/19.pdf' },
    ])
    expect(hb1001.diff_note).toBeUndefined()

    // A filing without new text: no redline yet, said out loud.
    const hb3 = result.matches[0]
    expect(hb3.diff_ready).toBe(false)
    expect(hb3.diff_note).toMatch(/no redline/)
    expect(hb3.new_amendments[0].pdf_url).toBe(null)

    expect(result.undated_amendments).toHaveLength(1)
    expect(result.undated_amendments[0]).toMatchObject({ bill_id: 'SB2', amendments: [{ amendment_number: 'S1', filed_date: null }] })
    expect(result.failed_bills).toEqual([
      expect.objectContaining({ bill_id: 'HB4', session_code: '2027R', reason: expect.stringMatching(/not answering/) }),
    ])
    expect(result.no_new_filings).toEqual([expect.objectContaining({ bill_id: 'HB5', amendments_on_record: 0, latest_filed_date: null })])
    expect(result.coverage_note).toMatch(/cannot detect an amendment filed before `since`/)
    expect(result.coverage_note).toMatch(/not an engrossed version/)

    // Each read is scoped to the session and Arkansas.
    // (The hidden-bill list is global and takes no scope.)
    for (const s of seen.filter((x) => x.url.pathname.startsWith('/api/bills/') && x.url.pathname !== '/api/bills/hidden')) {
      expect(s.url.searchParams.get('session_code')).toBe('2027R')
      expect(s.url.searchParams.get('jurisdiction')).toBe('AR')
    }
    expect(paths().filter((p) => p === '/api/bills/HB1001')).toHaveLength(1)
    expect(paths()).not.toContain('/api/bills/HB9')
    expect(paths()).not.toContain('/api/bills/HB7')

    const byId = Object.fromEntries(provenance.map((e) => [e.source_id, e]))
    expect(byId['2027R:HB1001'].locator).toEqual({ kind: 'url', url: 'https://arkleg.example/HB1001.pdf' })
    expect(byId['2027R:HB1001:amendment:H1'].locator).toEqual({ kind: 'url', url: 'https://arkleg.example/HB1001-H1.pdf' })
    expect(byId['2027R:HB1001:amendment:S1'].locator).toEqual({ kind: 'url', url: 'https://arkleg.example/HB1001-S1.pdf' })
    expect(byId['2027R:HB1001:amendment:H2']).toBeUndefined()
    expect(byId['2027R:HB3:amendment:H1']).toMatchObject({ provenance_status: 'unavailable', locator: null })
    expect(byId['2027R:SB2:amendment:S1'].locator).toEqual({ kind: 'url', url: 'https://arkleg.example/SB2-S1.pdf' })
    expect(byId['2027R:HB4']).toMatchObject({ provenance_status: 'unavailable', locator: null })
    expect(byId['2027R:HB5'].source_type).toBe('bill')
  })

  it('treats a record for another session or with no amendment list as unread', async () => {
    amendmentRoutes(
      { id: 'my-x', label: 'X', items: [bill('HB1', '2027R'), bill('HB2', '2027R')] },
      { HB1: { json: { ...billRecord('HB1', {}), session_code: '2025R' } }, HB2: { json: { bill_id: 'HB2', session_code: '2027R' } } },
    )
    const { result } = await call('get_watchlist_amendments', { ...SCAN, watch_list_id: 'my-x' })
    expect(result.matches).toEqual([])
    expect(result.failed_bills.map((b: any) => b.bill_id)).toEqual(['HB1', 'HB2'])
    expect(result.failed_bills[0].reason).toMatch(/not this bill/)
    expect(result.failed_bills[1].reason).toMatch(/did not include its amendment list/)
    expect(result.complete).toBe(false)
  })

  it('pages a list too large for one call on a stable, bound cursor', async () => {
    amendmentRoutes()
    const page1 = (await call('get_watchlist_amendments', { ...SCAN, limit: 2 })).result
    expect(page1.scan).toMatchObject({ scanned: 2, remaining: 3 })
    expect(page1.complete).toBe(false)
    expect([...page1.matches, ...page1.failed_bills].map((b: any) => b.bill_id).sort()).toEqual(['HB3', 'HB4'])

    const page2 = (await call('get_watchlist_amendments', { ...SCAN, limit: 2, cursor: page1.next_cursor })).result
    expect(page2.scan).toMatchObject({ offset: 2, scanned: 2, remaining: 1 })
    expect([...page2.matches, ...page2.no_new_filings].map((b: any) => b.bill_id).sort()).toEqual(['HB1001', 'HB5'])

    const page3 = (await call('get_watchlist_amendments', { ...SCAN, limit: 2, cursor: page2.next_cursor })).result
    expect(page3.undated_amendments.map((b: any) => b.bill_id)).toEqual(['SB2'])
    expect(page3.next_cursor).toBe(null)
    expect(page3.complete).toBe(true)

    // Bound to list, session and since.
    expect(await callError('get_watchlist_amendments', { ...SCAN, since: '2027-01-01', cursor: page1.next_cursor })).toMatch(/different list, session or since/)
    // Bound to the bills on the list as read.
    resetReadCacheForTesting()
    routes = []
    amendmentRoutes({ ...AMENDMENT_LIST, items: [...AMENDMENT_LIST.items, bill('HB6', '2027R')] })
    expect(await callError('get_watchlist_amendments', { ...SCAN, limit: 2, cursor: page1.next_cursor })).toMatch(/changed since that cursor/)
  })

  it('reads at most five bills at once', async () => {
    const items = Array.from({ length: 12 }, (_, i) => bill(`HB${100 + i}`, '2027R'))
    const bills = Object.fromEntries(items.map((x) => [x.bill, { json: billRecord(x.bill, {}), delayMs: 5 }]))
    amendmentRoutes({ id: 'my-big', label: 'Big', items }, bills)
    const { result } = await call('get_watchlist_amendments', { ...SCAN, watch_list_id: 'my-big', limit: 12 })
    expect(result.scan.read).toBe(12)
    expect(maxInFlight['/api/bills']).toBeLessThanOrEqual(BILL_CONCURRENCY)
    expect(maxInFlight['/api/bills']).toBeGreaterThan(1)
  })

  it('answers an inaccessible list as not found and reads no bill', async () => {
    amendmentRoutes()
    const text = await callError('get_watchlist_amendments', { ...SCAN, watch_list_id: 'my-someone-elses' })
    expect(text).toContain(listNotFound('my-someone-elses'))
    expect(paths().some((p) => p.startsWith('/api/bills/'))).toBe(false)
  })

  it('rejects a malformed since or session in run, too', async () => {
    amendmentRoutes()
    await expect(WATCHLIST_AMENDMENTS_TOOL_DEF.run({ ...SCAN, since: '2027-02-30' }, undefined, BUILDER)).rejects.toThrow(/YYYY-MM-DD/)
    await expect(WATCHLIST_AMENDMENTS_TOOL_DEF.run({ ...SCAN, session_code: 'spring' }, undefined, BUILDER)).rejects.toThrow(/session code/)
  })
})

describe('get_watchlist_amendments widens no tier', () => {
  it('is refused to a free credential before any read', async () => {
    amendmentRoutes()
    const text = await callError('get_watchlist_amendments', SCAN, FREE)
    expect(JSON.parse(text).error).toMatchObject({ code: 'scope_not_in_tier', scope: 'firm' })
    expect(seen).toEqual([])
  })

  it('checks its scopes, the person and connected lists itself, before any read', async () => {
    amendmentRoutes()
    expect(await WATCHLIST_AMENDMENTS_TOOL_DEF.run(SCAN, undefined, FREE)).toEqual({ available: false, reason: expect.stringMatching(/firm scope/) })
    expect(await WATCHLIST_AMENDMENTS_TOOL_DEF.run(SCAN, undefined, { tier: 'builder' })).toEqual({ available: false, reason: NO_PERSON_MESSAGE })
    vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', '')
    expect(await WATCHLIST_AMENDMENTS_TOOL_DEF.run(SCAN, undefined, BUILDER)).toEqual({ available: false, reason: expect.stringMatching(/not connected/) })
    expect(seen).toEqual([])
  })
})

/* ═══ get_bill_statutory_context ═══════════════════════════════════════════ */

function block(n: number, extra: Record<string, unknown>) {
  return {
    bill_section_no: n,
    citation: `Ark. Code Ann. § 6-${n}-101`,
    heading: null,
    subdivision: '(a)',
    operation: 'amend',
    ref_state: 'resolved',
    current_code_text: `current ${n}`,
    current_code_source: 'Arkansas Code (public edition)',
    bill_new_text: `proposed ${n}`,
    change_summary: `changes section ${n}`,
    diff: [{ op: 'insert', text: 'x' }],
    cite_token: `tok-${n}`,
    source_url: `https://law.example/6-${n}-101`,
    edition: '2025',
    note: null,
    ...extra,
  }
}

const STATUTE_BILL = billRecord('HB1001', {
  versions: [version(12, 'Introduced', '2027-01-10', true), version(19, 'Engrossed', '2027-02-02', true)],
})

function statuteRoutes(context: Reply, billReply: Reply = { json: STATUTE_BILL }) {
  route(/^https:\/\/platform\.test\/api\/bills\/HB1001$/, () => billReply)
  route(/^https:\/\/platform\.test\/api\/bills\/HB1001\/code-context$/, () => context)
}

const CONTEXT = {
  bill_id: 'HB1001',
  version_label: 'Engrossed',
  doc_id: 19,
  meta: {},
  blocks: [
    block(1, { operation: 'repeal', bill_new_text: null, change_summary: 'repeals the section' }),
    block(2, { operation: 'add_section', ref_state: 'creates_new', current_code_text: null, current_code_source: null, source_url: null }),
    block(3, { ref_state: 'unavailable', current_code_text: null, source_url: null, note: null, edition: '2024' }),
    block(4, { current_code_text: 'x'.repeat(EXCERPT_CHARS + 10), source_url: 'not a url' }),
  ],
}

const STATUTE = { bill_id: 'hb1001', session_code: '2027r' }

describe('get_bill_statutory_context', () => {
  it('sets current statute beside proposed text, block by block, and cites each source', async () => {
    statuteRoutes({ json: CONTEXT })
    const { result, provenance } = await call('get_bill_statutory_context', STATUTE)

    expect(result.bill).toEqual({
      bill_id: 'HB1001',
      session_code: '2027R',
      title: 'An act HB1001',
      status: 'In committee',
      pdf_url: 'https://arkleg.example/HB1001.pdf',
      app_url: 'https://app.stategov.io/#/bill/2027R%3AHB1001',
    })
    const ctx = result.code_context
    expect(ctx).toMatchObject({
      available: true,
      source_version: { version_label: 'Engrossed', doc_id: 19, check: { status: 'matches', note: null } },
      editions: ['2025', '2024'],
      total_blocks: 4,
      resolution_counts: { resolved: 2, creates_new: 1, unavailable: 1 },
      offset: 0,
      returned: 4,
      has_more: false,
      next_offset: null,
      truncated: true,
    })
    const [repeal, created, missing, long] = ctx.blocks
    expect(repeal).toMatchObject({ bill_section: 1, citation: 'Ark. Code Ann. § 6-1-101', operation: 'repeal', resolution: 'resolved', proposed_text_excerpt: null, change_summary: 'repeals the section' })
    expect(created).toMatchObject({ operation: 'add_section', resolution: 'creates_new', current_text_excerpt: null, source_url: null })
    expect(missing).toMatchObject({ resolution: 'unavailable', edition: '2024', source_url: null, note: expect.stringMatching(/official Arkansas Code/) })
    expect(long.current_text_excerpt).toHaveLength(EXCERPT_CHARS)
    expect(long.current_text_truncated).toBe(true)
    expect(long.source_url).toBe(null)
    // No opaque token or raw diff goes out as if it were a citation.
    expect(JSON.stringify(result)).not.toContain('tok-')
    expect(repeal).not.toHaveProperty('diff')
    expect(result.coverage_note).toMatch(/not legal advice/)

    const byId = Object.fromEntries(provenance.map((e) => [e.source_id, e]))
    expect(byId['2027R:HB1001'].locator).toEqual({ kind: 'url', url: 'https://arkleg.example/HB1001.pdf' })
    expect(byId['2027R:HB1001:code:Ark. Code Ann. § 6-1-101#0'].locator).toEqual({ kind: 'url', url: 'https://law.example/6-1-101' })
    const fallback = { kind: 'substrate_path', system: 'platform', path: '/api/bills/HB1001/code-context?session_code=2027R&jurisdiction=AR' }
    expect(byId['2027R:HB1001:code:Ark. Code Ann. § 6-2-101#1'].locator).toEqual(fallback)
    expect(byId['2027R:HB1001:code:Ark. Code Ann. § 6-4-101#3'].locator).toEqual(fallback)
    for (const e of provenance) expect(e.source_type).toBe('bill')

    for (const s of seen.filter((x) => x.url.pathname !== '/api/bills/hidden')) {
      expect(s.url.searchParams.get('session_code')).toBe('2027R')
      expect(s.url.searchParams.get('jurisdiction')).toBe('AR')
    }
  })

  it('pages long bills by offset', async () => {
    statuteRoutes({ json: CONTEXT })
    const first = (await call('get_bill_statutory_context', { ...STATUTE, limit: 3 })).result.code_context
    expect(first).toMatchObject({ returned: 3, has_more: true, next_offset: 3, truncated: false })
    const rest = await call('get_bill_statutory_context', { ...STATUTE, limit: 3, offset: 3 })
    expect(rest.result.code_context).toMatchObject({ offset: 3, returned: 1, has_more: false, next_offset: null, truncated: true })
    // Source ids carry the block's absolute position.
    expect(rest.provenance.map((e) => e.source_id)).toContain('2027R:HB1001:code:Ark. Code Ann. § 6-4-101#3')
  })

  it('flags version metadata that conflicts with the bill record', async () => {
    statuteRoutes({ json: { ...CONTEXT, doc_id: 12, version_label: 'Engrossed' } })
    const conflict = (await call('get_bill_statutory_context', STATUTE)).result.code_context.source_version.check
    expect(conflict).toEqual({ status: 'label_conflict', note: expect.stringMatching(/"Engrossed".*"Introduced"/) })

    resetReadCacheForTesting()
    routes = []
    statuteRoutes({ json: { ...CONTEXT, doc_id: 99 } })
    expect((await call('get_bill_statutory_context', STATUTE)).result.code_context.source_version.check.status).toBe('not_in_bill_versions')

    resetReadCacheForTesting()
    routes = []
    statuteRoutes({ json: { ...CONTEXT, doc_id: null } })
    expect((await call('get_bill_statutory_context', STATUTE)).result.code_context.source_version.check.status).toBe('unknown')
  })

  it('says so when there is no code reference or no context, and never that the bill changes no law', async () => {
    statuteRoutes({ json: { ...CONTEXT, blocks: [] } })
    const empty = await call('get_bill_statutory_context', STATUTE)
    expect(empty.result.code_context).toEqual({ available: false, reason: expect.stringMatching(/does not mean the bill changes no law/) })
    expect(empty.provenance.map((e) => e.source_id)).toEqual(['2027R:HB1001'])

    resetReadCacheForTesting()
    routes = []
    statuteRoutes({ status: 503, json: {} })
    expect((await call('get_bill_statutory_context', STATUTE)).result.code_context).toEqual({
      available: false,
      reason: expect.stringMatching(/Arkansas Code context is not answering/),
    })

    resetReadCacheForTesting()
    routes = []
    statuteRoutes({ json: { ...CONTEXT, bill_id: 'SB9' } })
    expect((await call('get_bill_statutory_context', STATUTE)).result.code_context.reason).toMatch(/answered for SB9/)
  })

  it('fails when the bill itself cannot be read or is another session', async () => {
    statuteRoutes({ json: CONTEXT }, { status: 404, json: {} })
    expect(await callError('get_bill_statutory_context', STATUTE)).toMatch(/could not read HB1001 of session 2027R/)

    resetReadCacheForTesting()
    routes = []
    statuteRoutes({ json: CONTEXT }, { json: { ...STATUTE_BILL, session_code: '2025R' } })
    expect(await callError('get_bill_statutory_context', STATUTE)).toMatch(/no HB1001 in session 2027R/)
  })

  it('cites the bill record path when the bill has no PDF', async () => {
    statuteRoutes({ json: CONTEXT }, { json: { ...STATUTE_BILL, pdf_url: null } })
    const { provenance } = await call('get_bill_statutory_context', STATUTE)
    expect(provenance[0]).toMatchObject({
      source_id: '2027R:HB1001',
      locator: { kind: 'substrate_path', system: 'platform', path: '/api/bills/HB1001?session_code=2027R&jurisdiction=AR' },
    })
  })

  it('is denied to a free credential with scope_not_in_tier, and checks its scopes itself', async () => {
    statuteRoutes({ json: CONTEXT })
    const text = await callError('get_bill_statutory_context', STATUTE, FREE)
    expect(JSON.parse(text).error).toMatchObject({ code: 'scope_not_in_tier', scope: 'amendments' })
    expect(await STATUTORY_CONTEXT_TOOL_DEF.run(STATUTE, undefined, FREE)).toEqual({ available: false, reason: expect.stringMatching(/amendments scope/) })
    expect(seen).toEqual([])
  })

  it('rejects a malformed bill or session before any read', async () => {
    statuteRoutes({ json: CONTEXT })
    await expect(STATUTORY_CONTEXT_TOOL_DEF.run({ bill_id: 'roads', session_code: '2027R' }, undefined, BUILDER)).rejects.toThrow(/bill number/)
    await expect(STATUTORY_CONTEXT_TOOL_DEF.run({ bill_id: 'HB1', session_code: 'x' }, undefined, BUILDER)).rejects.toThrow(/session code/)
    expect(seen).toEqual([])
  })
})

/* ═══ Security review (W106C) P1 #2: operator-hidden bills ═════════════════ */

describe('workflow tools never read an operator-hidden bill (W106C)', () => {
  beforeEach(() => {
    resetHiddenBillRefsForTesting()
    // Spelled differently from the watch list on purpose: the match is normalized.
    route(/^https:\/\/platform\.test\/api\/bills\/hidden$/, () => ({ json: { refs: ['AR:2027R:SB02', '2027R:HB-1001'] } }))
  })

  it('get_watchlist_amendments reads a hidden bill exactly like one platform-api cannot find', async () => {
    amendmentRoutes()
    const { result } = await call('get_watchlist_amendments', { ...SCAN, watch_list_id: 'my-campus' })
    const text = JSON.stringify(result)
    // Neither hidden bill's record reaches the answer.
    expect(text).not.toContain('SB2-S1.pdf')
    expect(text).not.toContain('An act SB2')
    expect(text).not.toContain('HB1001-H1.pdf')
    expect(text).not.toContain('An act HB1001')
    const failed = result.failed_bills.map((b: any) => b.bill_id).sort()
    expect(failed).toEqual(['HB1001', 'HB4', 'SB2'])
    // A hidden bill and an unknown one carry the same reason.
    const reasons = new Set(result.failed_bills.map((b: any) => b.reason))
    expect(reasons.size).toBe(1)
  })

  it('get_bill_statutory_context refuses a hidden bill and returns none of its code context', async () => {
    statuteRoutes({ json: CONTEXT })
    const hidden = await callError('get_bill_statutory_context', STATUTE)
    expect(hidden).toMatch(/could not read HB1001 of session 2027R/)
    expect(hidden).not.toContain('6-1-101')

    // Same answer as a bill platform-api does not have.
    resetReadCacheForTesting()
    resetHiddenBillRefsForTesting()
    routes = []
    statuteRoutes({ json: CONTEXT }, { status: 404, json: { detail: 'Bill HB1001 not found' } })
    expect(await callError('get_bill_statutory_context', STATUTE)).toBe(hidden)
  })
})


describe('workflow tools read team, private, promoted and carried-over UUID watch lists', () => {
  it('resolves team UUID and private priv- lists from scope=org and scope=user', async () => {
    const uuidId = '002eb290-c7bf-5c09-a123-000000000099'
    route(/^https:\/\/platform\.test\/api\/service\/follows$/, (req) => {
      if (req.url.searchParams.get('scope') === 'org') {
        return { json: { owner: 'org:org_testfirm', groups: [{ id: uuidId, label: 'Client UUID', items: [bill('HB1001', '2027R')] }] } }
      }
      return { json: { owner: 'user:user_tester', groups: [{ id: 'priv-local', label: 'My Private', items: [bill('SB2', '2027R')] }] } }
    })
    route(/^https:\/\/platform\.test\/api\/hearings$/, () => ({ json: { hearings: [] } }))

    const teamRes = await call('get_watched_agenda', { watch_list_id: uuidId })
    expect(teamRes.result.watch_list).toMatchObject({ id: uuidId, name: 'Client UUID', bills_watched: 1 })

    const privRes = await call('get_watched_agenda', { watch_list_id: 'My Private' })
    expect(privRes.result.watch_list).toMatchObject({ id: 'priv-local', name: 'My Private', bills_watched: 1 })
  })
})

describe('hosted research diagnostics through the platform adapter', () => {
  function tracked() {
    const settled = vi.fn()
    const ctx = { ...BUILDER, onFeedback: async () => true, onCallSettled: settled }
    return { ctx, settled, tools: capture(ctx) }
  }

  it('normalizes a measure and explicit session without rewriting UUIDs', async () => {
    route(/^https:\/\/platform\.test\/api\/bills\/HB1001$/, () => ({ json: STATUTE_BILL }))
    await call('get_bill', { bill_id: 'hb 01001', session_code: ' 2027r ' })
    expect(seen.map(s => s.url.href)).toContain(P + '/api/bills/HB1001?session_code=2027R')
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'
    await callError('get_bill', { bill_id: uuid })
    expect(paths()).toContain('/api/bills/' + uuid)
  })

  it('keeps missing and hidden HB9999 identical and separates invalid references and outages', async () => {
    const { ctx, settled } = tracked()
    const args = { bill_id: 'HB9999', session_code: '2027R', intent: 'monitor' }
    await callError('get_bill', { ...args, session_code: ' ' }, ctx)
    expect(seen).toHaveLength(0)
    let reply: Reply = { status: 404, json: { detail: 'Bill HB9999 not found' } }
    route(/^https:\/\/platform\.test\/api\/bills\/HB9999$/, () => reply)
    const error = async () => (await callError('get_bill', args, ctx)).split('\nfeedback_id:')[0]
    const missing = await error()
    reply = { json: billRecord('HB9999', { hidden: true }) }
    expect(await error()).toBe(missing)
    reply = { status: 422, json: { detail: 'invalid' } }
    await error()
    for (const status of [404, 503]) {
      reply = { status, json: { detail: 'unavailable' } }
      await error()
    }
    expect(settled.mock.calls.map(([entry]) => entry.quality.diagnostic))
      .toEqual(['invalid_reference', 'bill_not_found', 'bill_not_found', 'invalid_reference', 'upstream_failure', 'upstream_failure'])
    for (const [entry] of settled.mock.calls) {
      expect(entry).toMatchObject({ outcome: 'rejected', quality: { signal: 'failed', intent: 'monitor' } })
    }
    expect(JSON.stringify(settled.mock.calls)).not.toContain('HB9999')
  })

  it('recovers only an explicit alias miss and never invents a committee or citation', async () => {
    const { ctx, settled } = tracked()
    const args = { name: 'Synthetic Committee' }
    let reply: Reply = { status: 404, json: { detail: "no alias for 'Synthetic Committee'" } }
    route(/^https:\/\/platform\.test\/api\/committees\/resolve-alias$/, () => reply)
    const miss = await call('resolve_committee', args, ctx)
    expect(miss.result).toMatchObject({ matched: false, reason: expect.stringContaining('official committee name') })
    expect(miss.result).not.toHaveProperty('committee_id')
    expect(miss.provenance).toEqual([])
    reply = { json: { committee_id: 'abc', canonical_name: 'House Public Health' } }
    const match = await call('resolve_committee', { name: 'Public Health' }, ctx)
    expect(match.result.committee_id).toBe('abc')
    expect(match.provenance[0].source_id).toBe('abc')
    for (const status of [404, 503]) {
      reply = { status, json: { detail: 'Not Found' } }
      await callError('resolve_committee', args, ctx)
    }
    expect(settled.mock.calls.map(([entry]) => [entry.quality.signal, entry.quality.diagnostic])).toEqual([
      ['empty', 'committee_no_match'], ['returned', undefined],
      ['failed', 'upstream_failure'], ['failed', 'upstream_failure'],
    ])
    expect(JSON.stringify(settled.mock.calls)).not.toContain(args.name)
  })

  it('distinguishes available Code from a failed read without treating either as a timeout', async () => {
    const { ctx, settled } = tracked()
    const reply: Reply = { json: CONTEXT }
    statuteRoutes(reply)
    await call('get_bill_statutory_context', STATUTE, ctx)
    reply.status = 503
    const { result } = await call('get_bill_statutory_context', STATUTE, ctx)
    expect(result.code_context.available).toBe(false)
    expect(result.code_context).not.toHaveProperty('timed_out')
    expect(settled.mock.calls.map(([entry]) => [entry.quality.signal, entry.quality.diagnostic])).toEqual([
      ['returned', 'context_available'], ['partial', 'context_unavailable'],
    ])
  })

  it('aborts only the stalled Code lookup at four seconds and keeps the bill PDF', async () => {
    const { ctx, settled } = tracked()
    statuteRoutes({ json: CONTEXT })
    const fetchNormally = globalThis.fetch
    const deadline = new AbortController()
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      ms === 4000 ? deadline.signal : realTimeout(ms))
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
      if (!String(input).includes('/code-context')) return fetchNormally(input, init)
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        deadline.abort()
      })
    })
    try {
      const { result, provenance } = await call('get_bill_statutory_context', STATUTE, ctx)
      expect(result.code_context).toMatchObject({ available: false, timed_out: true, reason: expect.stringContaining('4 seconds') })
      expect(result.bill.bill_id).toBe('HB1001')
      expect(provenance).toHaveLength(1)
      expect(provenance[0]).toMatchObject({ source_id: '2027R:HB1001', locator: { url: STATUTE_BILL.pdf_url } })
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({
        outcome: 'ok', quality: expect.objectContaining({ signal: 'partial', diagnostic: 'context_timeout' }),
      }))
    } finally {
      timeout.mockRestore()
    }
  })
})
