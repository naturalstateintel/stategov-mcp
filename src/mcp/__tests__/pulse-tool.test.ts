// TEST DATA. Every name, id and record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { assertProvenanceEntries } from '../provenance'
import { PULSE_TOOL_DEF, centralWallClock, isSince, meetingStart, pulseFirmKey } from '../pulse-tool'
import { TOOL_DEFS, registerStatelegTools, type StatelegToolContext } from '../stateleg-tools'
import { resetReadCacheForTesting } from '../../server/read-cache'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

type Handler = (
  args: Record<string, unknown>,
  extra: { signal?: AbortSignal },
) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>

interface Registered {
  handler: Handler
  config: { annotations?: Record<string, unknown> }
}

function capture(ctx: StatelegToolContext): Record<string, Registered> {
  const tools: Record<string, Registered> = {}
  const fake = {
    registerTool: (name: string, config: Registered['config'], cb: Handler) => {
      tools[name] = { handler: cb, config }
    },
  } as unknown as McpServer
  registerStatelegTools(fake, ctx)
  return tools
}

async function pulse(ctx: StatelegToolContext, args: Record<string, unknown> = {}) {
  const res = await capture(ctx).get_today_pulse.handler(args, {})
  expect(res.isError, res.content[0].text).toBeFalsy()
  return JSON.parse(res.content[0].text) as { result: any; provenance: Array<any> }
}

/* ── A tiny router standing in for platform-api and media-api ──────────────── */

interface Seen {
  method: string
  url: URL
  headers: Record<string, string>
}

type Reply = { status?: number; json: unknown }

let routes: Array<(req: Seen) => Reply | undefined>
let seen: Array<Seen>

function route(pattern: RegExp, reply: (req: Seen) => Reply): void {
  routes.push((req) => (req.method === 'GET' && `${req.url.origin}${req.url.pathname}`.match(pattern) ? reply(req) : undefined))
}

const FEED_TOKEN = 'feed-token-for-tests-0123456789abcdef0123'
const FOLLOWS_TOKEN = 'svc-follows-test-token-0123456789abcdef01'

/** 09:00 in Arkansas (CST, UTC-6) on a weekday. */
const NOW = new Date('2027-02-03T15:00:00Z')

const BUILDER: StatelegToolContext = {
  tier: 'builder',
  clerkOrgId: 'org_testfirm',
  clerkUserId: 'user_tester',
  watchlistNames: async (ids) => new Map(ids.map((id) => [id, `List ${id}`])),
}

function meeting(id: string, meetingDate: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    arkleg_meeting_id: `ark-${id}`,
    jurisdiction: 'AR',
    meeting_date: meetingDate,
    committee: { id: `c-${id}`, name: `Committee ${id}`, chamber: 'H', arkleg_committee_id: '000' },
    location: 'Room 1',
    description: null,
    is_legislative: true,
    is_cancelled: false,
    bills: [{ id: `b-${id}`, bill_id: 'HB1001', title: 'An act for testing', session_code: '2027R' }],
    ...extra,
  }
}

function standardRoutes() {
  route(/^https:\/\/platform\.test\/api\/hearings$/, () => ({
    json: {
      total: 6,
      limit: 200,
      offset: 0,
      hearings: [
        meeting('m-late', '2027-02-04T08:00:00'),
        meeting('m-past', '2027-02-03T08:00:00'),
        meeting('m-untimed', '2027-02-04'),
        meeting('m-far', '2027-02-05T09:00:00'),
        meeting('m-zoned', '2027-02-03T18:00:00Z'),
        meeting('m-soon', '2027-02-03T10:30:00', { is_cancelled: true }),
      ],
    },
  }))
  route(/^https:\/\/media\.test\/api\/modules\/media\/hearings$/, () => ({
    json: {
      total: 2,
      hearings: [
        {
          hearing_id: 'h-live',
          arkleg_hearing_id: 'a-live',
          title: 'House Testing Committee',
          date: '2027-02-03',
          ingest_status: 'provisional',
          duration_ms: 1000,
          segment_count: 3,
          has_transcript: true,
          transcript_provisional: true,
          summary: 'A recap that must never reach the wire',
        },
        {
          hearing_id: 'h-pending',
          arkleg_hearing_id: 'a-pending',
          title: 'Senate Testing Committee',
          date: '2027-02-02',
          ingest_status: 'pending',
          duration_ms: 1000,
          segment_count: 0,
          has_transcript: false,
        },
      ],
    },
  }))
  route(/^https:\/\/platform\.test\/api\/tenants\/[^/]+\/changes$/, () => ({
    json: {
      watching: { bills: 2, committees: 1, topics: 0, hearings: 0, total: 3 },
      events: [
        {
          id: 'evt-new',
          seq: 2,
          event_type: 'status_changed',
          bill: { bill_id: 'HB1001', session_code: '2027R', jurisdiction: 'AR', title: 'An act for testing', status: 'In committee', disposition: null },
          committee: null,
          watchlist_id: 'my-abc',
          payload: { new_status: 'In committee' },
          created_at: '2027-02-03T14:00:00Z',
          source_links: { arkleg_bill_url: 'https://arkleg.example/HB1001', document_url: null, platform_bill_api: null },
        },
        {
          id: 'evt-old',
          seq: 1,
          event_type: 'agenda_published',
          bill: null,
          committee: { id: 'c-1', name: 'House Testing', chamber: 'H' },
          watchlist_id: null,
          payload: {},
          created_at: '2027-02-02T10:00:00Z',
          source_links: { arkleg_bill_url: null, document_url: null, platform_bill_api: null },
        },
      ],
      next_cursor: 'cursor-older',
      has_more: true,
    },
  }))
  route(/^https:\/\/platform\.test\/api\/service\/follows$/, () => ({
    json: {
      owner: 'user_tester',
      groups: [
        {
          id: 'my-abc',
          label: 'Roads',
          items: [
            { id: 'f-1', type: 'bill', label: null, jurisdiction: 'AR', bill: 'HB1001', session_code: '2027R' },
            { id: 'f-2', type: 'bill', label: null, jurisdiction: 'AR', bill: 'SB2', session_code: '2027R' },
            { id: 'f-3', type: 'topic', label: 'Tolls', jurisdiction: 'AR', terms: ['tolls'] },
          ],
        },
        { id: 'sg1-follows', label: 'Following', items: [{ id: 'f-4', type: 'committee', label: 'x', jurisdiction: 'AR', committee_id: 'c-1' }] },
      ],
    },
  }))
}

const paths = () => seen.map((s) => s.url.pathname)

beforeEach(() => {
  routes = []
  seen = []
  resetReadCacheForTesting()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.stubEnv('STATELEG_API_BASE', 'https://platform.test')
  vi.stubEnv('STATELEG_MEDIA_API_BASE', 'https://media.test')
  vi.stubEnv('STATELEG_FEED_TOKEN', FEED_TOKEN)
  vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', FOLLOWS_TOKEN)
  vi.stubEnv('STATELEG_ME_TOKEN', '')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const req: Seen = {
        method: init.method ?? 'GET',
        url: new URL(String(input)),
        headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      }
      seen.push(req)
      for (const r of routes) {
        const out = r(req)
        if (out) return new Response(JSON.stringify(out.json), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } })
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

describe('get_today_pulse registration', () => {
  it('is in the registry under commodity', () => {
    const def = TOOL_DEFS.find((d) => d.name === 'get_today_pulse')
    expect(def).toBe(PULSE_TOOL_DEF)
    expect(def?.scope).toBe('commodity')
    expect(def?.writes).toBeUndefined()
  })

  it('announces every read-only tool as safe and idempotent, and marks destructive writes truthfully', () => {
    const tools = capture({ tier: 'builder' })
    for (const def of TOOL_DEFS) {
      const annotations = tools[def.name].config.annotations
      if (def.writes) {
        expect(annotations, def.name).toEqual({
          readOnlyHint: false,
          destructiveHint: Boolean(def.destructive),
          openWorldHint: true,
        })
      } else {
        expect(annotations, def.name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true })
      }
    }
    expect(tools.remove_from_watch_list.config.annotations?.destructiveHint).toBe(true)
  })
})

describe('get_today_pulse for a builder in a firm', () => {
  it('answers all four sections in one call, with links and citations', async () => {
    standardRoutes()
    const { result, provenance } = await pulse(BUILDER, { since: '2027-02-03T12:00:00Z' })

    expect(result.checked_at).toBe(NOW.toISOString())
    expect(result.window).toEqual({ hours_ahead: 24, since: '2027-02-03T12:00:00Z', jurisdiction: 'AR' })

    // Soonest first; past and out-of-window meetings left out; untimed last on its day.
    expect(result.upcoming_hearings.map((h: any) => h.meeting_id)).toEqual(['m-soon', 'm-zoned', 'm-late', 'm-untimed'])
    const soon = result.upcoming_hearings[0]
    expect(soon).toMatchObject({
      starts_at: '2027-02-03T10:30:00',
      date: '2027-02-03',
      time_posted: true,
      cancelled: true,
      app_url: 'https://app.stategov.io/#/calendar?date=2027-02-03',
      committee: { id: 'c-m-soon', name: 'Committee m-soon', chamber: 'H' },
    })
    expect(soon.bills[0]).toEqual({
      bill_id: 'HB1001',
      session_code: '2027R',
      title: 'An act for testing',
      app_url: 'https://app.stategov.io/#/bill/2027R%3AHB1001',
    })
    expect(result.upcoming_hearings[3]).toMatchObject({ time_posted: false, date: '2027-02-04' })

    // Recent hearings keep transcript_provisional and carry no recap.
    expect(result.recent_hearings).toEqual([
      {
        hearing_id: 'h-live',
        title: 'House Testing Committee',
        date: '2027-02-03',
        ingest_status: 'provisional',
        has_transcript: true,
        transcript_ready: true,
        transcript_provisional: true,
        platform_scheduled_meeting_id: null,
        official: true,
        app_url: 'https://app.stategov.io/#/hearing/h-live',
      },
      {
        hearing_id: 'h-pending',
        title: 'Senate Testing Committee',
        date: '2027-02-02',
        ingest_status: 'pending',
        has_transcript: false,
        transcript_ready: false,
        platform_scheduled_meeting_id: null,
        official: true,
        app_url: 'https://app.stategov.io/#/hearing/h-pending',
      },
    ])
    expect(JSON.stringify(result)).not.toContain('A recap that must never reach the wire')

    // Only the change after the watermark; nothing older to page to.
    expect(result.recent_changes).toMatchObject({
      watching: { total: 3 },
      count: 1,
      has_more: false,
      next_cursor: null,
    })
    expect(result.recent_changes.events[0]).toMatchObject({
      id: 'evt-new',
      event_type: 'status_changed',
      watch_list: 'List my-abc',
      bill: { bill_id: 'HB1001', app_url: 'https://app.stategov.io/#/bill/2027R%3AHB1001' },
    })

    // Watch lists: lists only, not Following, carrying team/private scope for org members.
    expect(result.watch_lists).toEqual({
      count: 1,
      lists: [{ id: 'my-abc', name: 'Roads', scope: 'team', bill_count: 2, app_url: 'https://app.stategov.io/#/list/my-abc' }],
      app_url: 'https://app.stategov.io/#/lists',
    })

    // Real AD-9 provenance for every record returned.
    assertProvenanceEntries(provenance, 'get_today_pulse')
    expect(provenance).toEqual([
      { source_id: 'm-soon', source_type: 'hearing', locator: { kind: 'substrate_path', system: 'platform', path: '/api/hearings/m-soon' } },
      { source_id: 'm-zoned', source_type: 'hearing', locator: { kind: 'substrate_path', system: 'platform', path: '/api/hearings/m-zoned' } },
      { source_id: 'm-late', source_type: 'hearing', locator: { kind: 'substrate_path', system: 'platform', path: '/api/hearings/m-late' } },
      { source_id: 'm-untimed', source_type: 'hearing', locator: { kind: 'substrate_path', system: 'platform', path: '/api/hearings/m-untimed' } },
      {
        source_id: 'h-live',
        source_type: 'hearing',
        locator: { kind: 'substrate_path', system: 'media', path: '/api/modules/media/hearings/h-live/transcript' },
      },
      { source_id: 'h-pending', source_type: 'hearing', locator: null, provenance_status: 'unavailable', reason: expect.any(String) },
      { source_id: 'change:evt-new#0', source_type: 'change_event', locator: { kind: 'url', url: 'https://arkleg.example/HB1001' } },
    ])

    // The feed was read for the principal's org with the feed token; the date
    // sent is a day before the watermark, so it can only over-include.
    const feed = seen.find((s) => s.url.pathname.includes('/api/tenants/'))!
    expect(feed.url.pathname).toBe('/api/tenants/org%3Aorg_testfirm/changes')
    expect(feed.url.searchParams.get('since')).toBe('2027-02-02')
    expect(feed.url.searchParams.get('limit')).toBe('20')
    expect(feed.headers['x-stateleg-feed-token']).toBe(FEED_TOKEN)
    // Watch lists were read as the person, from the principal.
    const follows = seen.find((s) => s.url.pathname === '/api/service/follows')!
    expect(follows.headers['x-stategov-acting-user']).toBe('user_tester')
    // The jurisdiction reached both hearing reads.
    expect(seen.find((s) => s.url.pathname === '/api/hearings')!.url.searchParams.get('jurisdiction')).toBe('AR')
    expect(seen.find((s) => s.url.pathname === '/api/modules/media/hearings')!.url.searchParams.get('jurisdiction')).toBe('AR')
  })

  it('passes a date-only since straight through and keeps the feed paging', async () => {
    standardRoutes()
    const { result } = await pulse(BUILDER, { since: '2027-02-01', changes_limit: 5, hours_ahead: 2, jurisdiction: 'ms' })
    const feed = seen.find((s) => s.url.pathname.includes('/api/tenants/'))!
    expect(feed.url.searchParams.get('since')).toBe('2027-02-01')
    expect(feed.url.searchParams.get('limit')).toBe('5')
    expect(result.recent_changes).toMatchObject({ count: 2, has_more: true, next_cursor: 'cursor-older' })
    expect(result.window).toEqual({ hours_ahead: 2, since: '2027-02-01', jurisdiction: 'MS' })
    // 09:00 to 11:00: only the 10:30 meeting.
    expect(result.upcoming_hearings.map((h: any) => h.meeting_id)).toEqual(['m-soon'])
  })

  it('reads the firm key from the principal, never from the arguments', async () => {
    standardRoutes()
    await pulse({ ...BUILDER, firmKey: '33333333-3333-4333-8333-333333333333' }, { tenant_key: 'org:someone_else', firmKey: 'org:someone_else' })
    const feeds = seen.filter((s) => s.url.pathname.includes('/api/tenants/'))
    expect(feeds.map((s) => s.url.pathname)).toEqual(['/api/tenants/33333333-3333-4333-8333-333333333333/changes'])
    expect(seen.every((s) => !s.url.href.includes('someone_else'))).toBe(true)
  })

  it('skips the media read when recent_hearings_limit is 0', async () => {
    standardRoutes()
    const { result } = await pulse(BUILDER, { recent_hearings_limit: 0 })
    expect(result.recent_hearings).toEqual([])
    expect(paths()).not.toContain('/api/modules/media/hearings')
  })

  it('reports one failed upstream as absent and still answers the rest', async () => {
    route(/^https:\/\/platform\.test\/api\/hearings$/, () => ({ status: 500, json: { detail: 'secret internal detail' } }))
    standardRoutes()
    const { result, provenance } = await pulse(BUILDER)
    expect(result.upcoming_hearings).toEqual({ available: false, reason: expect.stringMatching(/hearing calendar is not answering/) })
    expect(JSON.stringify(result)).not.toContain('secret internal detail')
    expect(Array.isArray(result.recent_hearings)).toBe(true)
    expect(result.recent_changes.count).toBe(2)
    expect(result.watch_lists.count).toBe(1)
    assertProvenanceEntries(provenance, 'get_today_pulse')
  })

  it("relays a watch list failure in the follows service's own words", async () => {
    route(/^https:\/\/platform\.test\/api\/service\/follows$/, () => ({ status: 401, json: { detail: 'no' } }))
    standardRoutes()
    const { result } = await pulse(BUILDER)
    expect(result.watch_lists).toEqual({ available: false, reason: expect.stringMatching(/did not accept this AI server/) })
  })

  it('says the change feed is off when the feed token is not set, and reads nothing', async () => {
    vi.stubEnv('STATELEG_FEED_TOKEN', '')
    standardRoutes()
    const { result } = await pulse(BUILDER)
    expect(result.recent_changes).toEqual({ available: false, reason: expect.stringMatching(/not turned on/) })
    expect(paths().some((p) => p.includes('/api/tenants/'))).toBe(false)
  })

  it('says watch lists are not connected when the follows token is not set', async () => {
    vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', '')
    standardRoutes()
    const { result } = await pulse(BUILDER)
    expect(result.watch_lists).toEqual({ available: false, reason: expect.stringMatching(/not connected/) })
    expect(paths()).not.toContain('/api/service/follows')
  })
})

describe('get_today_pulse widens no tier', () => {
  it('gives a free credential only what its own tools already give it', async () => {
    standardRoutes()
    const { result, provenance } = await pulse({ ...BUILDER, tier: 'free' })
    expect(result.upcoming_hearings).toEqual({ available: false, reason: expect.stringMatching(/calendars scope/) })
    expect(result.recent_changes).toEqual({ available: false, reason: expect.stringMatching(/changes scope/) })
    expect(result.watch_lists).toEqual({ available: false, reason: expect.stringMatching(/firm scope/) })
    expect(Array.isArray(result.recent_hearings)).toBe(true)
    expect(paths()).toEqual(['/api/modules/media/hearings'])
    assertProvenanceEntries(provenance, 'get_today_pulse')
    expect(provenance.every((p) => p.source_type === 'hearing')).toBe(true)
  })

  it('reads no firm feed and no lists for a builder credential with no firm or person', async () => {
    standardRoutes()
    vi.stubEnv('STATELEG_ME_TOKEN', 'must-never-be-used-for-the-pulse')
    const { result } = await pulse({ tier: 'builder', meToken: 'also-never-used' })
    expect(result.recent_changes).toEqual({ available: false, reason: expect.stringMatching(/not linked to a firm/) })
    expect(result.watch_lists).toEqual({ available: false, reason: expect.stringMatching(/not tied to a person/) })
    expect(paths().some((p) => p.includes('/api/tenants/') || p.includes('/me/') || p.includes('/api/service/follows'))).toBe(false)
  })

  it('is refused outright with no tier, like every tool', async () => {
    standardRoutes()
    const res = await capture({}).get_today_pulse.handler({}, {})
    expect(res.isError).toBe(true)
    expect(JSON.parse(res.content[0].text).error.code).toBe('scope_not_in_tier')
    expect(seen).toEqual([])
  })
})

describe('get_today_pulse cancellation', () => {
  it('propagates the caller abort instead of answering with absent sections', async () => {
    standardRoutes()
    await expect(PULSE_TOOL_DEF.run({}, AbortSignal.abort(), BUILDER)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('get_today_pulse jurisdiction and cursor', () => {
  it('refuses unknown jurisdictions rather than returning empty hearings', async () => {
    standardRoutes()
    const { result } = await pulse(BUILDER, { jurisdiction: 'TX' })
    expect(result.upcoming_hearings).toEqual({ available: false, reason: expect.stringMatching(/TX.*not a jurisdiction/i) })
    expect(result.recent_hearings).toEqual({ available: false, reason: expect.stringMatching(/TX.*not a jurisdiction/i) })
    expect(paths().some((p) => p === '/api/hearings' || p === '/api/modules/media/hearings')).toBe(false)
    // Schema rejects TX and accepts AR, MS, ALL case-insensitively.
    const jurisdictionSchema = PULSE_TOOL_DEF.inputSchema.jurisdiction as unknown as { safeParse: (v: unknown) => { success: boolean } }
    expect(jurisdictionSchema.safeParse('TX').success).toBe(false)
    expect(jurisdictionSchema.safeParse('ar').success).toBe(true)
    expect(jurisdictionSchema.safeParse('MS').success).toBe(true)
    expect(jurisdictionSchema.safeParse('all').success).toBe(true)
  })

  it('passes cursor through to the firm change feed for draining bursts', async () => {
    standardRoutes()
    await pulse(BUILDER, { since: '2027-02-03T12:00:00Z', cursor: 'cursor-older' })
    const feedReq = seen.find((s) => s.url.pathname.includes('/changes'))
    expect(feedReq?.url.searchParams.get('cursor')).toBe('cursor-older')
  })
})

describe('pulse helpers', () => {
  it('reads meeting times as the platform posted them', () => {
    expect(meetingStart('2027-02-03T10:30:00')).toEqual({ date: '2027-02-03', wall: '2027-02-03T10:30:00' })
    expect(meetingStart('2027-02-03 10:30')).toEqual({ date: '2027-02-03', wall: '2027-02-03T10:30:00' })
    expect(meetingStart('2027-02-04')).toEqual({ date: '2027-02-04', wall: null })
    expect(meetingStart('2027-02-03T18:00:00Z')).toEqual({ date: '2027-02-03', wall: '2027-02-03T12:00:00' })
    expect(meetingStart('2027-02-04T03:00:00+00:00')).toEqual({ date: '2027-02-03', wall: '2027-02-03T21:00:00' })
    expect(meetingStart('soon')).toBeNull()
    expect(meetingStart(null)).toBeNull()
  })

  it('formats the Central wall clock across daylight saving', () => {
    expect(centralWallClock(new Date('2027-07-01T15:00:00Z'))).toBe('2027-07-01T10:00:00')
    expect(centralWallClock(new Date('2027-01-01T05:59:59Z'))).toBe('2026-12-31T23:59:59')
  })

  it('accepts a date or an ISO timestamp for since, and nothing else', () => {
    for (const ok of ['2027-02-03', '2027-02-03T12:00:00Z', '2027-02-03T12:00:00.123-06:00']) expect(isSince(ok), ok).toBe(true)
    for (const bad of ['yesterday', '2027-13-45', '1700000000', '2027-02-03Tnope']) expect(isSince(bad), bad).toBe(false)
  })

  it('keys the firm feed exactly as get_recent_changes does', () => {
    expect(pulseFirmKey({ firmKey: 'tenant-uuid', clerkOrgId: 'org_x' })).toBe('tenant-uuid')
    expect(pulseFirmKey({ clerkOrgId: 'org_x' })).toBe('org:org_x')
    expect(pulseFirmKey({ clerkUserId: 'user_x' })).toBeNull()
    expect(pulseFirmKey(undefined)).toBeNull()
  })
})
