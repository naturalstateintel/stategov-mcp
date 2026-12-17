// TEST DATA. Every name, id and record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { registerStatelegTools, type StatelegToolContext } from '../stateleg-tools'
import { NO_PERSON_MESSAGE, SPEAKER_CAVEAT, billsSaid, clock, excerpt, parseBillArg } from '../member-tools'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { resetHiddenBillRefsForTesting } from '../../server/stateleg-api'

type Handler = (
  args: Record<string, unknown>,
  extra: { signal?: AbortSignal },
) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>

function capture(ctx: StatelegToolContext = {}): Record<string, Handler> {
  const tools: Record<string, Handler> = {}
  const fake = {
    registerTool: (name: string, _config: unknown, cb: Handler) => {
      tools[name] = cb
    },
  } as unknown as McpServer
  registerStatelegTools(fake, { tier: 'builder', ...ctx })
  return tools
}

async function call(ctx: StatelegToolContext, name: string, args: Record<string, unknown> = {}) {
  return capture(ctx)[name](args, {})
}

function body(res: { content: Array<{ text: string }> }): { result: any; provenance: Array<any> } {
  return JSON.parse(res.content[0].text)
}

/* ── A tiny router standing in for platform-api and media-api ──────────────── */

interface Seen {
  method: string
  url: URL
  headers: Record<string, string>
  body: any
}

type Route = (req: Seen) => { status?: number; json: unknown } | undefined

let routes: Array<Route>
let seen: Array<Seen>

function route(method: string, pattern: RegExp, reply: (req: Seen, m: RegExpMatchArray) => { status?: number; json: unknown }): void {
  routes.push((req) => {
    if (req.method !== method) return undefined
    const m = `${req.url.origin}${req.url.pathname}`.match(pattern)
    return m ? reply(req, m) : undefined
  })
}

const SERVICE_TOKEN = 'svc-follows-test-token-0123456789abcdef01'

beforeEach(() => {
  routes = []
  seen = []
  vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', SERVICE_TOKEN)
  vi.stubEnv('STATELEG_API_BASE', 'https://platform.test')
  vi.stubEnv('STATELEG_MEDIA_API_BASE', 'https://media.test')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const req: Seen = {
        method: init.method ?? 'GET',
        url: new URL(input),
        headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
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
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const PERSON: StatelegToolContext = { clerkOrgId: 'org_testoffice', clerkUserId: 'user_tester' }
const NO_PERSON: StatelegToolContext = { clerkOrgId: 'org_testoffice' }

/* ── Fixtures ─────────────────────────────────────────────────────────────── */

function listGroup() {
  return {
    id: 'my-abc123',
    label: 'Roads',
    goals: ['Bills that change highway funding'],
    items: [
      { id: 'f-1', type: 'bill', label: null, jurisdiction: 'AR', bill: 'HB1001', session_code: '2027R', bill_title: 'An act for testing' },
      { id: 'f-2', type: 'topic', label: 'Good time', jurisdiction: 'AR', terms: ['good time'], exclude_terms: [] },
    ],
    app_state: {
      v: 1,
      list: { id: 'my-abc123', name: 'Roads', goals: ['Bills that change highway funding'], bills: ['2027R:HB1001'], dismissed: ['x'], mute: [], at: 1 },
    },
    updated_at: '2027-01-01T00:00:00Z',
  }
}

function followingGroup() {
  return {
    id: 'sg1-follows',
    label: 'Following',
    items: [{ id: 'f-3', type: 'committee', label: 'Senate Testing', jurisdiction: 'AR', committee_id: 'c-sen', committee_name: 'Senate Testing' }],
    app_state: { v: 1, follows: { 'committee:c-sen': 'All' }, level: 'All' },
  }
}

let groups: Array<any>
let writes: Array<{ id: string; body: any }>

function followsRoutes(initial: Array<any> = [listGroup(), followingGroup()]) {
  groups = initial
  writes = []
  route('GET', /^https:\/\/platform\.test\/api\/service\/follows$/, () => ({ json: { owner: 'user:user_tester', groups } }))
  route('PUT', /^https:\/\/platform\.test\/api\/service\/follows\/groups\/([^/]+)$/, (req, m) => {
    writes.push({ id: decodeURIComponent(m[1]), body: req.body })
    return { json: { accepted: req.body.items.length, removed: 0, unresolved: [] } }
  })
}

function billRoutes() {
  route('GET', /^https:\/\/platform\.test\/api\/bills\/([A-Z]+\d+)$/, (_req, m) => {
    if (m[1] === 'SB99') return { status: 404, json: { detail: 'not found' } }
    return { json: { bill_id: m[1], session_code: '2027R', title: `Title of ${m[1]}` } }
  })
}

const H = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'

/** Words with timings spread evenly across a segment, split the way AssemblyAI splits. */
function words(text: string, startMs: number, endMs: number) {
  const parts = text.split(' ')
  const step = (endMs - startMs) / parts.length
  return parts.map((w, i) => ({ text: w, start_ms: Math.round(startMs + i * step), end_ms: Math.round(startMs + (i + 1) * step) }))
}

const SEG1 =
  'Next up is House Bill 1,001 by the gentleman from Pulaski. This bill would change how inmates earn good time credit in our prisons. ' +
  'It costs the state about four million dollars a year, and families of victims asked us to look at it closely. ' +
  'Can you tell the committee why the department supports it?'
const SEG2 =
  'Yes. The department supports the bill because it reduces crowding in county jails and keeps people safe, and we have seen the numbers.'
const SEG3 =
  'The motion is do pass. All those in favor say aye. The ayes have it and the motion carries, so House Bill 1001 is reported out of committee today.'

function transcript() {
  return {
    hearing_id: H,
    arkleg_hearing_id: 'a-1',
    platform_scheduled_meeting_id: 'meet-1',
    jurisdiction: 'AR',
    title: 'House Testing Committee',
    date: '2027-02-03',
    video_url: 'https://video.test/h.mp4',
    audio_url: null,
    duration_ms: 200000,
    ingest_status: 'matched',
    segment_count: 4,
    segments: [
      { idx: 0, start_ms: 0, end_ms: 5000, text: 'Good morning, I call this meeting to order.', diarization_label: 'A', speaker: null, words: null },
      { idx: 1, start_ms: 60000, end_ms: 100000, text: SEG1, diarization_label: 'A', speaker: null, words: words(SEG1, 60000, 100000) },
      { idx: 2, start_ms: 100000, end_ms: 120000, text: SEG2, diarization_label: 'B', speaker: { name: 'Dana Testwitness', legislator_id: null, verified: true }, words: words(SEG2, 100000, 120000) },
      { idx: 3, start_ms: 130000, end_ms: 150000, text: SEG3, diarization_label: 'C', speaker: { name: 'Guessed Name', legislator_id: 'leg-9', verified: false }, words: words(SEG3, 130000, 150000) },
    ],
  }
}

function mediaRoutes(moments: Array<any> = []) {
  route('GET', new RegExp(`^https://media\\.test/api/modules/media/hearings/${H}/transcript$`), () => ({ json: transcript() }))
  route('GET', new RegExp(`^https://media\\.test/api/modules/media/hearings/${H}/moments$`), () => ({ json: { hearing_id: H, moments } }))
  route('GET', /^https:\/\/platform\.test\/api\/hearings\/meet-1$/, () => ({
    json: {
      id: 'meet-1',
      meeting_date: '2027-02-03T09:00:00',
      committee: { id: 'c-house', name: 'House Testing Committee', chamber: 'H', arkleg_committee_id: '1' },
      description: null,
      is_legislative: true,
      is_cancelled: false,
      bills: [],
      agenda: [
        { item_order: 1, bill_subtitle: null, bill: { id: 'b-1', bill_id: 'HB1001', title: 'An act for testing', session_code: '2027R' } },
        { item_order: 2, bill_subtitle: null, bill: { id: 'b-2', bill_id: 'HB2002', title: 'Another act', session_code: '2027R' } },
      ],
      agenda_pdf_url: null,
    },
  }))
}

/* ── Pure helpers ─────────────────────────────────────────────────────────── */

describe('reading bills the way people write and say them', () => {
  it('parses bill arguments', () => {
    expect(parseBillArg('HB1001')).toEqual({ measure: 'HB1001', session: null })
    expect(parseBillArg('hb 1001')).toEqual({ measure: 'HB1001', session: null })
    expect(parseBillArg('2025R:SB12')).toEqual({ measure: 'SB12', session: '2025R' })
    expect(parseBillArg('House Bill 1001')).toEqual({ measure: 'HB1001', session: null })
    expect(parseBillArg('Senate Joint Resolution 3')).toEqual({ measure: 'SJR3', session: null })
    expect(parseBillArg('school funding')).toBeNull()
  })

  it('finds bill numbers in transcript text', () => {
    expect(billsSaid('Next up is House Bill 1,001 and then SB 12.').map((b) => b.measure)).toEqual(['HB1001', 'SB12'])
    expect(billsSaid('house joint resolution 5 passed').map((b) => b.measure)).toEqual(['HJR5'])
    expect(billsSaid('We spent 1,001 dollars.')).toEqual([])
  })

  it('cuts a verbatim excerpt with word-level times', () => {
    const seg = transcript().segments[1] as any
    const at = SEG1.indexOf('good time')
    const e = excerpt(seg, at, 'good time'.length)
    expect(SEG1).toContain(e.quote)
    expect(e.quote).toContain('good time')
    expect(e.startMs).toBeGreaterThanOrEqual(60000)
    expect(e.endMs).toBeLessThanOrEqual(100000)
    expect(clock(3723000)).toBe('1:02:03')
  })
})

/* ── Identity ─────────────────────────────────────────────────────────────── */

describe('whose lists', () => {
  it('a key with no person behind it gets a plain sentence and reaches nothing', async () => {
    followsRoutes()
    for (const [name, args] of [
      ['list_watch_lists', {}],
      ['create_watch_list', { list_name: 'School funding' }],
      ['add_to_watch_list', { list: 'Roads', bills: ['HB1'] }],
      ['remove_from_watch_list', { list: 'Roads', bills: ['HB1'] }],
      ['follow_committee', { committee_name: 'House Education' }],
      ['what_happened_for_me', { hearing_id: H }],
    ] as const) {
      const res = await call(NO_PERSON, name, args)
      expect(res.isError, name).toBe(true)
      expect(res.content[0].text, name).toContain(NO_PERSON_MESSAGE)
    }
    expect(seen).toEqual([])
  })

  it('acts as the signed-in person, through the service path, with the service token', async () => {
    followsRoutes()
    const res = await call(PERSON, 'list_watch_lists')
    expect(res.isError).toBeFalsy()
    // Org members read both personal (Following + private lists) and org (Team lists).
    expect(seen).toHaveLength(2)
    expect(seen.map((s) => `${s.url.pathname}${s.url.search}`).sort()).toEqual([
      '/api/service/follows',
      '/api/service/follows?scope=org',
    ])
    for (const req of seen) {
      expect(req.headers['x-stategov-acting-user']).toBe('user_tester')
      expect(req.headers['x-stategov-service-token']).toBe(SERVICE_TOKEN)
      // SG-59: the principal's org rides along so platform-api can apply that
      // org's AI policy. It comes from the principal, never a tool argument.
      expect(req.headers['x-stategov-acting-org']).toBe(PERSON.clerkOrgId)
    }
  })

  it('no tool takes a user, org or tenant argument', () => {
    const names = ['list_watch_lists', 'create_watch_list', 'add_to_watch_list', 'remove_from_watch_list', 'follow_committee', 'what_happened_for_me', 'suggest_clip_moments']
    const tools = capture(PERSON)
    for (const n of names) expect(tools[n], n).toBeDefined()
    // The schema keys are what a model can set.
    return import('../member-tools').then(({ MEMBER_TOOL_DEFS }) => {
      for (const def of MEMBER_TOOL_DEFS) {
        const words = Object.keys(def.inputSchema).flatMap((k) => k.split('_'))
        expect(words.some((w) => ['org', 'user', 'tenant', 'firm', 'actor', 'owner'].includes(w)), def.name).toBe(false)
      }
    })
  })

  it('says plainly when watch lists are not connected on this server', async () => {
    vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', '')
    followsRoutes()
    const res = await call(PERSON, 'list_watch_lists')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Watch lists are not connected to this AI server yet.')
    expect(seen).toEqual([])
  })

  it('turns a refused service path into a sentence', async () => {
    route('GET', /\/api\/service\/follows$/, () => ({ status: 401, json: { detail: 'service token rejected' } }))
    const res = await call(PERSON, 'list_watch_lists')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('This is a StateGov setup problem, not yours')
  })
})

/* ── Watch lists ──────────────────────────────────────────────────────────── */

describe('watch lists', () => {
  it('lists the person\'s lists with goals, bills and app links', async () => {
    followsRoutes()
    const { result, provenance } = body(await call(PERSON, 'list_watch_lists'))
    expect(result.lists).toHaveLength(1)
    expect(result.lists[0]).toMatchObject({
      id: 'my-abc123',
      name: 'Roads',
      goals: ['Bills that change highway funding'],
      bills: [{ bill: 'HB1001', session_code: '2027R', open_in_app: 'https://app.stategov.io/#/bill/2027R%3AHB1001' }],
      other_follows: 1,
      open_in_app: 'https://app.stategov.io/#/list/my-abc123',
    })
    expect(result.following.committees).toEqual([{ committee_id: 'c-sen', name: 'Senate Testing', alerts: 'All changes' }])
    expect(provenance.map((p) => p.source_id)).toEqual(['2027R:HB1001', 'c-sen'])
    expect(JSON.stringify(provenance)).not.toContain('app.stategov.io')
  })

  it('creates a list with its goal and first bills, and writes StateGov One\'s copy too', async () => {
    followsRoutes()
    billRoutes()
    const { result } = body(
      await call(PERSON, 'create_watch_list', { list_name: 'School funding', goal: 'Bills that touch school funding', bills: ['House Bill 1001', 'SB99', 'nonsense'] }),
    )
    expect(writes).toHaveLength(1)
    const w = writes[0]
    expect(w.id).toMatch(/^my-[0-9a-z]+$/)
    expect(w.body.label).toBe('School funding')
    expect(w.body.goals).toEqual(['Bills that touch school funding'])
    expect(w.body.items).toEqual([{ type: 'bill', bill: 'HB1001', session_code: '2027R', jurisdiction: 'AR' }])
    expect(w.body.app_state).toMatchObject({
      v: 1,
      list: { id: w.id, name: 'School funding', goals: ['Bills that touch school funding'], bills: ['2027R:HB1001'], dismissed: [], mute: [] },
    })
    expect(result.created).toBe(true)
    expect(result.list.open_in_app).toBe(`https://app.stategov.io/#/list/${w.id}`)
    expect(result.not_added.map((n: any) => n.bill)).toEqual(['SB99', 'nonsense'])
  })

  it('will not make a second list with the same name', async () => {
    followsRoutes()
    const res = await call(PERSON, 'create_watch_list', { list_name: 'roads' })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('You already have a watch list called "Roads"')
    expect(writes).toEqual([])
  })

  it('adds bills, keeping the list\'s other follows, goals and One\'s copy', async () => {
    followsRoutes()
    billRoutes()
    const { result } = body(await call(PERSON, 'add_to_watch_list', { list: 'roads', bills: ['SB12', 'HB1001'] }))
    expect(writes).toHaveLength(1)
    const w = writes[0]
    expect(w.id).toBe('my-abc123')
    expect(w.body.label).toBe('Roads')
    expect('goals' in w.body).toBe(false)
    expect(w.body.items).toEqual([
      { type: 'topic', label: 'Good time', jurisdiction: 'AR', terms: ['good time'], exclude_terms: [] },
      { type: 'bill', bill: 'HB1001', session_code: '2027R', jurisdiction: 'AR' },
      { type: 'bill', bill: 'SB12', session_code: '2027R', jurisdiction: 'AR' },
    ])
    expect(w.body.app_state.list.bills).toEqual(['2027R:HB1001', '2027R:SB12'])
    expect(w.body.app_state.list.dismissed).toEqual(['x'])
    expect(result.added.map((a: any) => a.bill)).toEqual(['SB12'])
    expect(result.already_on_it).toEqual(['HB1001'])
  })

  it('removes bills the same way', async () => {
    followsRoutes()
    const { result } = body(await call(PERSON, 'remove_from_watch_list', { list: 'my-abc123', bills: ['HB 1001', 'SB5'] }))
    expect(writes).toHaveLength(1)
    expect(writes[0].body.items).toEqual([{ type: 'topic', label: 'Good time', jurisdiction: 'AR', terms: ['good time'], exclude_terms: [] }])
    expect(writes[0].body.app_state.list.bills).toEqual([])
    expect(result.removed).toEqual([{ bill: 'HB1001', session_code: '2027R' }])
    expect(result.not_on_it).toEqual(['SB5'])
  })

  it('leaves a group with no One copy without one', async () => {
    const plain = { ...listGroup(), app_state: null }
    followsRoutes([plain])
    billRoutes()
    await call(PERSON, 'add_to_watch_list', { list: 'Roads', bills: ['SB12'] })
    expect('app_state' in writes[0].body).toBe(false)
  })

  it('names the lists when the one asked for is not there', async () => {
    followsRoutes()
    const res = await call(PERSON, 'add_to_watch_list', { list: 'Schools', bills: ['HB1'] })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('You have no watch list called "Schools". Your lists: "Roads".')
  })

  it('follows a committee by name and keeps One\'s follow map in step', async () => {
    followsRoutes()
    route('GET', /\/api\/committees\/resolve-alias$/, (req) => {
      expect(req.url.searchParams.get('name')).toBe('House Education')
      return { json: { committee_id: 'c-edu', canonical_name: 'HOUSE EDUCATION' } }
    })
    const { result, provenance } = body(await call(PERSON, 'follow_committee', { committee_name: 'House Education' }))
    expect(writes).toHaveLength(1)
    expect(writes[0].id).toBe('sg1-follows')
    expect(writes[0].body.items).toEqual([
      { type: 'committee', label: 'Senate Testing', jurisdiction: 'AR', committee_id: 'c-sen' },
      { type: 'committee', committee_id: 'c-edu', label: 'HOUSE EDUCATION', jurisdiction: 'AR' },
    ])
    expect(writes[0].body.app_state.follows).toEqual({ 'committee:c-sen': 'All', 'committee:c-edu': 'All' })
    expect(result).toMatchObject({ following: true, already: false, committee: { committee_id: 'c-edu' } })
    expect(provenance[0].source_id).toBe('c-edu')
  })

  it('does not write when the committee is already followed', async () => {
    const id = '00000000-0000-4000-8000-000000000000'
    followsRoutes([{ ...followingGroup(), items: [{ id: 'f-9', type: 'committee', label: null, jurisdiction: 'AR', committee_id: id, committee_name: 'House Testing' }] }])
    const { result } = body(await call(PERSON, 'follow_committee', { committee_id: id }))
    expect(result).toMatchObject({ following: true, already: true, committee: { committee_id: id, name: 'House Testing' } })
    expect(writes).toEqual([])
  })
})

/* ── What happened for me ─────────────────────────────────────────────────── */

describe('what_happened_for_me', () => {
  it('returns verbatim lines that touch what the person follows, with times and links, and no speaker', async () => {
    followsRoutes()
    mediaRoutes()
    const { result, provenance } = body(await call(PERSON, 'what_happened_for_me', { hearing_id: H }))
    expect(result.hearings).toHaveLength(1)
    const h = result.hearings[0]
    expect(h.hearing_id).toBe(H)
    expect(h.open_in_app).toBe(`https://app.stategov.io/#/hearing/${H}`)
    const said = h.said as Array<any>
    expect(said.length).toBeGreaterThanOrEqual(3)
    const all = [SEG1, SEG2, SEG3]
    for (const m of said) {
      expect(all.some((s) => s.includes(m.quote)), m.quote).toBe(true)
      expect(m.open_in_app).toBe(`https://app.stategov.io/#/hearing/${H}?t=${Math.floor(m.start_ms / 1000)}`)
      expect(m.timestamp).toBe(clock(m.start_ms))
      expect(m).not.toHaveProperty('speaker')
    }
    expect(said[0].matched).toEqual([{ kind: 'bill', bill: 'HB1001', on: ['Roads'] }])
    expect(said.some((m) => m.matched.some((x: any) => x.kind === 'topic' && x.term === 'good time'))).toBe(true)
    expect(said.some((m) => m.quote.includes('House Bill 1001 is reported'))).toBe(true)
    expect(h.on_the_agenda.map((a: any) => a.bill)).toEqual(['HB1001'])
    expect(h.committee).toEqual({ name: 'House Testing Committee', you_follow_it: false, on: [] })
    const text = JSON.stringify(result)
    expect(text).not.toContain('Dana Testwitness')
    expect(text).not.toContain('Guessed Name')
    // Citations: one per moment, anchored on the transcript, plus the agenda record.
    const moments = provenance.filter((p) => p.source_type === 'transcript')
    expect(moments).toHaveLength(said.length)
    expect(moments[0]).toMatchObject({ hearing_id: H, start_ms: said[0].start_ms, locator: { kind: 'substrate_path', system: 'media' } })
    expect(provenance.some((p) => p.source_id === 'meet-1')).toBe(true)
    expect(JSON.stringify(provenance)).not.toContain('app.stategov.io')
  })

  it('says so when the person follows nothing, without reading any hearing', async () => {
    followsRoutes([])
    mediaRoutes()
    const { result } = body(await call(PERSON, 'what_happened_for_me', { hearing_id: H }))
    expect(result.hearings).toEqual([])
    expect(result.note).toMatch(/do not follow any bills, committees or topics yet/)
    expect(seen.every((s) => s.url.host === 'platform.test')).toBe(true)
  })

  it('answers unavailable for a hearing StateGov does not have, instead of guessing', async () => {
    followsRoutes()
    route('GET', /^https:\/\/media\.test\/api\/modules\/media\/hearings$/, () => ({ json: { total: 0, hearings: [] } }))
    const { result } = body(await call(PERSON, 'what_happened_for_me', { hearing_id: 'no-such-hearing' }))
    expect(result.available).toBe(false)
    expect(result.reason).toMatch(/no recording or agenda/)
  })

  it('checks a day of recorded hearings', async () => {
    followsRoutes()
    mediaRoutes()
    route('GET', /^https:\/\/media\.test\/api\/modules\/media\/hearings$/, () => ({
      json: {
        total: 2,
        hearings: [
          { hearing_id: H, arkleg_hearing_id: 'a-1', title: 'House Testing Committee', date: '2027-02-03', ingest_status: 'matched', has_transcript: true, duration_ms: 1, segment_count: 4 },
          { hearing_id: 'other', arkleg_hearing_id: 'a-2', title: 'Other', date: '2027-02-02', ingest_status: 'matched', has_transcript: true, duration_ms: 1, segment_count: 1 },
        ],
      },
    }))
    const { result } = body(await call(PERSON, 'what_happened_for_me', { date: '2027-02-03' }))
    expect(result.looked_at).toEqual({ date: '2027-02-03' })
    expect(result.hearings.map((h: any) => h.hearing_id)).toEqual([H])
  })
})

/* ── Clip suggestions ─────────────────────────────────────────────────────── */

describe('suggest_clip_moments', () => {
  const feed = [
    {
      idx: 0,
      start_ms: 130000,
      end_ms: 150000,
      seg_start_idx: 3,
      seg_end_idx: 3,
      title: 'Committee sends the good time bill on',
      kind: 'committee',
      bill: 'HB1001',
      disposition: 'do_pass',
      quote: SEG3,
      legislator_id: 'leg-9',
      legislator_name: 'Guessed Name',
      external_speaker_id: null,
      speaker_display_name: 'Guessed Name',
      speaker_confidence: 0.7,
      source_method: 'voice_match',
      score: 0.9,
      model: 'm',
      generated_at: null,
    },
    {
      // A quote the transcript does not contain: it must never be suggested.
      idx: 1,
      start_ms: 60000,
      end_ms: 70000,
      seg_start_idx: 1,
      seg_end_idx: 1,
      title: 'Invented',
      kind: 'committee',
      bill: null,
      disposition: null,
      quote: 'Words nobody said in this hearing at all.',
      legislator_id: null,
      legislator_name: null,
      external_speaker_id: null,
      speaker_display_name: null,
      speaker_confidence: null,
      source_method: 'unknown',
      score: 1,
      model: 'm',
      generated_at: null,
    },
  ]

  it('suggests moments without making, saving or posting anything', async () => {
    followsRoutes()
    mediaRoutes(feed)
    const { result, provenance } = body(await call(PERSON, 'suggest_clip_moments', { hearing_id: H }))
    expect(result.available).toBe(true)
    expect(result.moments.length).toBeGreaterThan(0)
    expect(result.moments.length).toBeLessThanOrEqual(3)
    expect(result.nothing_was_clipped).toMatch(/Nothing was clipped, saved or posted/)
    expect(result.speakers).toBe(SPEAKER_CAVEAT)
    expect(seen.every((s) => s.method === 'GET')).toBe(true)
    const all = [SEG1, SEG2, SEG3]
    for (const m of result.moments) {
      expect(all.some((s) => s.replace(/\s+/g, ' ').includes(m.quote.replace(/\s+/g, ' '))), m.quote).toBe(true)
      expect(m.end_ms).toBeGreaterThan(m.start_ms)
      expect(m.open_in_app).toBe(`https://app.stategov.io/#/hearing/${H}?t=${Math.floor(m.start_ms / 1000)}`)
      expect(m.why.length).toBeGreaterThan(0)
      expect(m).not.toHaveProperty('speaker')
    }
    const text = JSON.stringify(result)
    expect(text).not.toContain('Words nobody said')
    expect(text).not.toContain('Guessed Name')
    expect(text).not.toContain('Dana Testwitness')
    // The clip feed's headline is labeled as written by StateGov.
    const fromFeed = result.moments.find((m: any) => m.picked_from === 'clip feed')
    expect(fromFeed.headline).toEqual({ text: 'Committee sends the good time bill on', written_by: 'StateGov, not said in the hearing' })
    // The followed bill's moment ranks in.
    expect(result.moments.some((m: any) => m.why.some((w: string) => w.includes('HB1001')))).toBe(true)
    expect(provenance.every((p) => p.source_type === 'transcript' && p.hearing_id === H)).toBe(true)
    expect(JSON.stringify(provenance)).not.toContain('http')
  })

  it('works for a key with no person, ranking without follows', async () => {
    mediaRoutes()
    const res = await call(NO_PERSON, 'suggest_clip_moments', { hearing_id: H, count: 2 })
    expect(res.isError).toBeFalsy()
    const { result } = body(res)
    expect(result.moments.length).toBeLessThanOrEqual(2)
    expect(seen.some((s) => s.url.pathname.includes('/service/follows'))).toBe(false)
  })

  it('answers unavailable for a hearing that is not recorded', async () => {
    route('GET', /^https:\/\/media\.test\/api\/modules\/media\/hearings$/, () => ({ json: { total: 0, hearings: [] } }))
    const { result, provenance } = body(await call(PERSON, 'suggest_clip_moments', { hearing_id: 'nope' }))
    expect(result.available).toBe(false)
    expect(provenance[0]).toMatchObject({ provenance_status: 'unavailable', locator: null })
  })
})

/* ── Security review (W106C) P1 #2: operator-hidden bills ─────────────────── */

describe('watch list bill checks treat an operator-hidden bill as unknown (W106C)', () => {
  beforeEach(() => {
    resetHiddenBillRefsForTesting()
    route('GET', /^https:\/\/platform\.test\/api\/bills\/hidden$/, () => ({ json: { refs: ['2027R:HB0002'] } }))
  })

  it('create_watch_list leaves a hidden bill off with the unknown-bill reason, and writes nothing about it', async () => {
    followsRoutes()
    billRoutes()
    const { result } = body(
      await call(PERSON, 'create_watch_list', { list_name: 'Hidden check', goal: 'Test', bills: ['HB1001', 'HB2', 'SB99'] }),
    )
    expect(writes).toHaveLength(1)
    expect(writes[0].body.items).toEqual([{ type: 'bill', bill: 'HB1001', session_code: '2027R', jurisdiction: 'AR' }])
    expect(JSON.stringify(writes[0].body)).not.toContain('HB2')
    const notAdded = Object.fromEntries(result.not_added.map((n: any) => [n.bill, n.reason]))
    expect(Object.keys(notAdded).sort()).toEqual(['HB2', 'SB99'])
    expect(notAdded.HB2).toBe('StateGov has no HB2.')
    expect(notAdded.SB99).toBe('StateGov has no SB99.')
    expect(JSON.stringify(result)).not.toContain('Title of HB2')
  })
})


describe('organization team & private watch lists and all StateGov list id shapes', () => {
  const UUID_LIST = '002eb290-c7bf-5c09-a123-000000000001'
  const SOLO: StatelegToolContext = { tier: 'builder', clerkUserId: 'user_solo' }

  function scopedFollowsRoutes(orgGroups: Array<any>, userGroups: Array<any>) {
    const putCalls: Array<{ id: string; scope: string | null; body: any }> = []
    route('GET', /^https:\/\/platform\.test\/api\/service\/follows$/, (req) => {
      const isOrg = req.url.searchParams.get('scope') === 'org'
      return {
        json: isOrg
          ? { owner: 'org:org_testfirm', groups: orgGroups }
          : { owner: 'user:user_tester', groups: userGroups },
      }
    })
    route('PUT', /^https:\/\/platform\.test\/api\/service\/follows\/groups\/([^/]+)$/, (req, m) => {
      putCalls.push({ id: decodeURIComponent(m[1]), scope: req.url.searchParams.get('scope'), body: req.body })
      return { json: { accepted: req.body.items?.length ?? 0, removed: 0, unresolved: [] } }
    })
    return putCalls
  }

  it('merges team (my-, list-, UUID) and private (priv-) lists, dedupes with team winning, and excludes sg1-* system groups', async () => {
    scopedFollowsRoutes(
      [
        { id: 'my-team', label: 'Team AI', items: [{ id: 'b1', type: 'bill', label: null, jurisdiction: 'AR', bill: 'HB1001', session_code: '2027R', bill_title: 'AI Act' }] },
        { id: 'list-promoted', label: 'Promoted Health', items: [], app_state: { v: 1, list: { id: 'priv-old', name: 'Promoted Health', goals: ['Medicaid'], bills: [] } } },
        { id: UUID_LIST, label: 'Lobby AR Client', items: [{ id: 'b2', type: 'bill', label: null, jurisdiction: 'AR', bill: 'SB5', session_code: '2027R', bill_title: 'Tax' }] },
        { id: 'my-dup', label: 'Team Copy', items: [] },
        { id: 'first-watch-list', label: 'Ignored placeholder', items: [] },
      ],
      [
        { id: 'priv-personal', label: 'Private Notes', items: [] },
        { id: 'my-dup', label: 'Stale Private Copy', items: [] },
        { id: 'sg1-alert-marks', label: 'Alerts opened', items: [] },
        { id: 'sg1-feedback', label: 'Expert feedback', items: [] },
        { id: 'sg1-rpt-abc', label: 'Saved report', items: [] },
        followingGroup(),
      ],
    )

    const { result } = body(await call(PERSON, 'list_watch_lists'))
    expect(result.lists.map((l: any) => ({ id: l.id, name: l.name, scope: l.scope }))).toEqual([
      { id: 'my-team', name: 'Team AI', scope: 'team' },
      { id: 'list-promoted', name: 'Promoted Health', scope: 'team' },
      { id: UUID_LIST, name: 'Lobby AR Client', scope: 'team' },
      { id: 'my-dup', name: 'Team Copy', scope: 'team' },
      { id: 'priv-personal', name: 'Private Notes', scope: 'private' },
    ])
    expect(result.lists[1].goals).toEqual(['Medicaid'])
    expect(result.following.committees).toHaveLength(1)
  })

  it('solo account reads only scope=user, omits scope label, and rejects scope=team on create', async () => {
    const putCalls = scopedFollowsRoutes([], [listGroup(), followingGroup()])
    const { result } = body(await call(SOLO, 'list_watch_lists'))
    expect(seen).toHaveLength(1)
    expect(seen[0].url.search).toBe('')
    expect(result.lists[0]).not.toHaveProperty('scope')

    const err = await call(SOLO, 'create_watch_list', { list_name: 'Nope', scope: 'team' })
    expect(err.isError).toBe(true)
    expect(err.content[0].text).toMatch(/not connected to a StateGov organization/i)
    expect(putCalls).toEqual([])
  })

  it('creates team lists by default in an org (my- -> scope=org) and private lists when scope=private (priv- -> scope=user)', async () => {
    const putCalls = scopedFollowsRoutes([], [followingGroup()])
    billRoutes()

    const teamRes = body(await call(PERSON, 'create_watch_list', { list_name: 'Higher Ed', bills: ['HB1001'] }))
    expect(teamRes.result.list.scope).toBe('team')
    expect(teamRes.result.list.id).toMatch(/^my-/)
    expect(putCalls[0].scope).toBe('org')

    const privRes = body(await call(PERSON, 'create_watch_list', { list_name: 'My Scratch', scope: 'private' }))
    expect(privRes.result.list.scope).toBe('private')
    expect(privRes.result.list.id).toMatch(/^priv-/)
    expect(putCalls[1].scope).toBeNull()
  })

  it('tells viewers who cannot create team lists to use scope: "private"', async () => {
    route('GET', /^https:\/\/platform\.test\/api\/service\/follows$/, (req) => ({
      json: req.url.searchParams.get('scope') === 'org'
        ? { owner: 'org:org_testfirm', groups: [] }
        : { owner: 'user:user_tester', groups: [followingGroup()] },
    }))
    route('PUT', /^https:\/\/platform\.test\/api\/service\/follows\/groups\/[^/]+$/, () => ({
      status: 403,
      json: { detail: { code: 'role', message: 'Your role in this organization (viewer) cannot make this change.' } },
    }))
    const err = await call(PERSON, 'create_watch_list', { list_name: 'Blocked Team' })
    expect(err.isError).toBe(true)
    expect(err.content[0].text).toMatch(/viewer/)
    expect(err.content[0].text).toMatch(/scope: "private"/)
  })

  it('routes add_to_watch_list edits to scope=org for team/UUID/promoted lists and scope=user for private lists', async () => {
    const putCalls = scopedFollowsRoutes(
      [
        { id: UUID_LIST, label: 'Lobby AR Client', items: [] },
        { id: 'list-prom1', label: 'Promoted', items: [], app_state: { v: 1, list: { id: 'priv-src', name: 'Promoted', bills: [] } } },
      ],
      [{ id: 'priv-mine', label: 'Private One', items: [] }],
    )
    billRoutes()

    await call(PERSON, 'add_to_watch_list', { list: UUID_LIST, bills: ['HB1001'] })
    await call(PERSON, 'add_to_watch_list', { list: 'Promoted', bills: ['HB1001'] })
    await call(PERSON, 'add_to_watch_list', { list: 'Private One', bills: ['HB1001'] })

    expect(putCalls.map((w) => ({ id: w.id, scope: w.scope }))).toEqual([
      { id: UUID_LIST, scope: 'org' },
      { id: 'list-prom1', scope: 'org' },
      { id: 'priv-mine', scope: null },
    ])
    // Promoted list keeps its app_state synced with its new list-* id.
    expect(putCalls[1].body.app_state.list.id).toBe('list-prom1')
    expect(putCalls[1].body.app_state.list.bills).toEqual(['2027R:HB1001'])
  })
})
