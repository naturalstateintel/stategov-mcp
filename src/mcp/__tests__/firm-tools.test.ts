// TEST DATA. Every name, id and record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TOOL_DEFS, registerStatelegTools, type StatelegToolContext } from '../stateleg-tools'
import { NO_FIRM_MESSAGE, WRITE_NEEDS_PERSON_MESSAGE, resolveCommittee, resolveRosterMember, resolveTeammate } from '../firm-tools'
import { NO_CLIP_IDENTITY_MESSAGE } from '../clip-tools'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

type Handler = (
  args: Record<string, unknown>,
  extra: { signal?: AbortSignal },
) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>

interface Registered {
  handler: Handler
  annotations: Record<string, unknown>
}

function capture(ctx: StatelegToolContext = {}): Record<string, Registered> {
  const tools: Record<string, Registered> = {}
  const fake = {
    registerTool: (name: string, config: { annotations: Record<string, unknown> }, cb: Handler) => {
      tools[name] = { handler: cb, annotations: config.annotations }
    },
  } as unknown as McpServer
  registerStatelegTools(fake, { tier: 'builder', ...ctx })
  return tools
}

async function call(ctx: StatelegToolContext, name: string, args: Record<string, unknown> = {}) {
  return capture(ctx)[name].handler(args, {})
}

function body(res: { content: Array<{ text: string }> }): { result: any; provenance: Array<any> } {
  return JSON.parse(res.content[0].text)
}

/* ── A tiny router standing in for whip-api, clip-api and the substrate ──── */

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

beforeEach(() => {
  routes = []
  seen = []
  vi.stubEnv('WHIP_SERVICE_TOKEN', 'svc-whip-test-token-0123456789abcdef0123')
  vi.stubEnv('CLIP_SERVICE_TOKEN', 'svc-clip-test-token-0123456789abcdef0123')
  vi.stubEnv('STATEGOV_WHIP_API_URL', 'https://whip.test')
  vi.stubEnv('STATEGOV_CLIP_API_URL', 'https://clip.test')
  vi.stubEnv('STATELEG_API_BASE', 'https://platform.test')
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
      return new Response(JSON.stringify({ error: 'no_route' }), { status: 404 })
    }),
  )
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const PERSON: StatelegToolContext = { clerkOrgId: 'org_testfirm', clerkUserId: 'user_tester' }
const FIRM_ONLY: StatelegToolContext = { clerkOrgId: 'org_testfirm' }
const NO_ORG: StatelegToolContext = {}

const COUNT = '11111111-1111-4111-8111-111111111111'
const LEG_A = '22222222-2222-4222-8222-222222222222'
const LEG_B = '33333333-3333-4333-8333-333333333333'
const LEG_C = '44444444-4444-4444-8444-444444444444'

const tally = { yes: 1, maybe: 0, no: 0, not_asked: 2, need: 2, roster_size: 3, short: 1, has_votes: false }

const tracker = {
  id: COUNT,
  jurisdiction: 'AR',
  session_code: '2027R',
  bill_substrate_id: 'b-1',
  bill_number: 'HB1001',
  bill_title: 'An act for testing',
  bill_nickname: 'Test bill',
  kind: 'committee',
  chamber: 'H',
  committee_name: 'Test Committee',
  threshold_kind: 'simple_majority',
  tally,
  created_by: 'user_tester',
  updated_at: '2027-01-10T00:00:00Z',
  last_change_at: '2027-01-10T00:00:00Z',
  archived_at: null,
}

const leg = (id: string, full_name: string) => ({ id, full_name, chamber: 'H', party: 'X', district: '1' })

const roster = [
  { legislator_id: LEG_A, legislator: leg(LEG_A, 'Pat Fakename'), position: 'yes', set_by: 'user_tester', set_at: '2027-01-10T00:00:00Z', assigned_user_id: null, last_note: null, note_count: 0 },
  { legislator_id: LEG_B, legislator: leg(LEG_B, 'Sam Fakename'), position: 'not_asked', set_by: null, set_at: null, assigned_user_id: 'user_other', last_note: null, note_count: 0 },
  { legislator_id: LEG_C, legislator: leg(LEG_C, 'Jo Testperson'), position: 'not_asked', set_by: null, set_at: null, assigned_user_id: null, last_note: null, note_count: 0 },
]

const team = {
  members: [
    { user_id: 'user_tester', name: 'Tess', email: 'tess@example.test', role: 'admin', is_you: true },
    { user_id: 'user_other', name: 'Olly', email: 'olly@example.test', role: 'member', is_you: false },
  ],
  invitations: [],
}

function whipRoutes(): void {
  route('GET', /^https:\/\/whip\.test\/v1\/trackers$/, () => ({ json: { trackers: [tracker], substrate_ok: true } }))
  route('GET', new RegExp(`^https://whip\\.test/v1/trackers/${COUNT}$`), () => ({ json: { tracker, roster, substrate_ok: true } }))
  route('GET', /^https:\/\/whip\.test\/v1\/team$/, () => ({ json: team }))
  route('GET', /^https:\/\/whip\.test\/v1\/notes$/, () => ({ json: { notes: [] } }))
}

describe('firm identity', () => {
  it('a key with no org gets no firm data and makes no call', async () => {
    whipRoutes()
    for (const name of ['whip_list_counts', 'clip_search_moments']) {
      const res = await call(NO_ORG, name, name === 'clip_search_moments' ? { query: 'water' } : {})
      expect(res.isError).toBe(true)
      // A clip needs a person or a firm (solo Pro clips on their own account); the whip needs a firm.
      expect(res.content[0].text).toContain(name === 'clip_search_moments' ? NO_CLIP_IDENTITY_MESSAGE : NO_FIRM_MESSAGE)
    }
    expect(seen).toEqual([])
  })

  it('a firm-only key reads as an org reader, with no acting-user header', async () => {
    whipRoutes()
    const res = await call(FIRM_ONLY, 'whip_list_counts')
    expect(res.isError).toBeUndefined()
    expect(body(res).result.counts[0]).toMatchObject({ count_id: COUNT, bill: 'HB1001', tally: { short_by: 1 } })
    expect(seen[0].headers['x-stategov-acting-org']).toBe('org_testfirm')
    expect(seen[0].headers['x-stategov-acting-user']).toBeUndefined()
    expect(seen[0].headers['x-stategov-service-token']).toBe('svc-whip-test-token-0123456789abcdef0123')
  })

  it('a firm-only key cannot write, and says so in the agreed words', async () => {
    whipRoutes()
    for (const [name, args] of [
      ['whip_record_position', { count_id: COUNT, legislator: 'Pat Fakename', position: 'no' }],
      ['whip_add_note', { count_id: COUNT, legislator: 'Pat Fakename', note: 'x' }],
      ['whip_assign_legislator', { count_id: COUNT, legislator: 'Pat Fakename', teammate: 'Olly' }],
    ] as const) {
      const res = await call(FIRM_ONLY, name, args)
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain(WRITE_NEEDS_PERSON_MESSAGE)
    }
    expect(seen).toEqual([])
  })

  it('writes are announced as not read-only; reads stay read-only', () => {
    const tools = capture(PERSON)
    const writes = TOOL_DEFS.filter((d) => d.writes).map((d) => d.name).sort()
    expect(writes).toEqual([
      'add_to_watch_list',
      'alerts_settings_update',
      'clip_create',
      'clip_delete',
      'clip_moment_verdict',
      'clip_moments_settings',
      'clip_publish',
      'create_watch_list',
      'follow_committee',
      'remove_from_watch_list',
      'whip_add_note',
      'whip_assign_legislator',
      'whip_create_count',
      'whip_record_position',
    ])
    for (const name of writes) {
      expect(tools[name].annotations.readOnlyHint).toBe(false)
      expect(TOOL_DEFS.find((d) => d.name === name)!.description).toMatch(/^THIS (CHANGES|CREATES|DELETES|RECORDS)/)
    }
    expect(tools.whip_list_counts.annotations.readOnlyHint).toBe(true)
    expect(tools.square_search.annotations.readOnlyHint).toBe(true)
  })

  it('the firm comes only from the principal: no tool takes an org or user argument', () => {
    for (const def of TOOL_DEFS.filter((d) => /^(whip|clip)_/.test(d.name))) {
      const keys = Object.keys(def.inputSchema)
      const words = keys.flatMap((k) => k.split('_'))
      expect(words.some((w) => ['org', 'user', 'tenant', 'firm', 'actor'].includes(w)), def.name).toBe(false)
    }
  })
})

describe('the whip', () => {
  it('reads one count with names for the team and cites it', async () => {
    whipRoutes()
    const res = body(await call(FIRM_ONLY, 'whip_get_count', { count_id: COUNT }))
    expect(res.result.roster.map((r: any) => r.name)).toEqual(['Jo Testperson', 'Pat Fakename', 'Sam Fakename'])
    expect(res.result.roster.find((r: any) => r.name === 'Sam Fakename').assigned_to).toBe('Olly')
    expect(res.result).not.toHaveProperty('_cite')
    expect(res.provenance[0]).toMatchObject({ source_id: COUNT, source_type: 'whip_count' })
    expect(res.provenance[1]).toMatchObject({ source_type: 'bill' })
  })

  it('records a position as the person, by last name', async () => {
    whipRoutes()
    route('PUT', /^https:\/\/whip\.test\/v1\/positions$/, (req) => ({
      json: {
        result: { status: 'applied', current: { position: req.body.position, set_by: 'user_tester', set_at: '2027-01-11T00:00:00Z' } },
        tracker: { id: COUNT, version: 2, tally: { ...tally, yes: 1, no: 1, not_asked: 1 } },
      },
    }))
    const res = body(await call(PERSON, 'whip_record_position', { count_id: COUNT, legislator: 'Testperson', position: 'no' }))
    expect(res.result).toMatchObject({ recorded: true, legislator: 'Jo Testperson', previous_position: 'not_asked', position: 'no' })
    const put = seen.find((s) => s.method === 'PUT')!
    expect(put.headers['x-stategov-acting-user']).toBe('user_tester')
    expect(put.body).toMatchObject({ tracker_id: COUNT, legislator_id: LEG_C, position: 'no' })
    expect(put.body.client_mutation_id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('refuses an ambiguous legislator and lists the candidates', async () => {
    whipRoutes()
    const res = await call(PERSON, 'whip_record_position', { count_id: COUNT, legislator: 'Fakename', position: 'no' })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Pat Fakename')
    expect(res.content[0].text).toContain('Sam Fakename')
    expect(seen.some((s) => s.method === 'PUT')).toBe(false)
  })

  it('adds a note and assigns a teammate by first name', async () => {
    whipRoutes()
    route('POST', /^https:\/\/whip\.test\/v1\/notes$/, (req) => ({
      json: {
        note: { id: 'n-1', legislator_id: req.body.legislator_id, legislator: null, tracker_id: COUNT, bill_number: 'HB1001', author_user_id: 'user_tester', author_name: 'Tess', body: req.body.body, created_at: '2027-01-11T00:00:00Z', edited_at: null },
        duplicate: false,
      },
    }))
    route('PATCH', new RegExp(`^https://whip\\.test/v1/trackers/${COUNT}/roster/${LEG_A}$`), () => ({ json: { ok: true } }))
    const note = body(await call(PERSON, 'whip_add_note', { count_id: COUNT, legislator: 'Pat Fakename', note: 'Leaning yes' }))
    expect(note.result.note).toMatchObject({ author: 'Tess', body: 'Leaning yes', legislator_id: LEG_A })
    expect(note.provenance[0]).toMatchObject({ source_id: 'n-1', source_type: 'whip_note' })

    const assign = body(await call(PERSON, 'whip_assign_legislator', { count_id: COUNT, legislator: LEG_A, teammate: 'olly' }))
    expect(assign.result.assigned_to).toEqual({ name: 'Olly', email: 'olly@example.test' })
    expect(seen.find((s) => s.method === 'PATCH')!.body).toEqual({ assigned_user_id: 'user_other' })
  })

  it('resolves teammates: me, nobody, email, unknown', () => {
    expect(resolveTeammate(team.members, 'me')!.user_id).toBe('user_tester')
    expect(resolveTeammate(team.members, 'nobody')).toBeNull()
    expect(resolveTeammate(team.members, 'olly@example.test')!.user_id).toBe('user_other')
    expect(() => resolveTeammate(team.members, 'Zed')).toThrow(/No one on this firm's team/)
  })

  it('resolves roster members by id, full name, unique last name', () => {
    expect(resolveRosterMember(roster as any, LEG_B).legislator_id).toBe(LEG_B)
    expect(resolveRosterMember(roster as any, 'Rep. Pat Fakename').legislator_id).toBe(LEG_A)
    expect(() => resolveRosterMember(roster as any, 'Nobody Here')).toThrow(/No legislator/)
  })

  it('a whip-api 403 feature_not_entitled surfaces a crisp plan message', async () => {
    route('GET', /^https:\/\/whip\.test\/v1\/trackers$/, () => ({ status: 403, json: { ok: false, error: 'feature_not_entitled' } }))
    const res = await call(FIRM_ONLY, 'whip_list_counts')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Whip counts are not enabled on this StateGov plan yet.')
    expect(res.content[0].text).not.toContain('feature_not_entitled')
  })

  it('a whip-api 403 not_available keeps the firm-access message', async () => {
    route('GET', /^https:\/\/whip\.test\/v1\/trackers$/, () => ({ status: 403, json: { ok: false, error: 'not_available' } }))
    const res = await call(FIRM_ONLY, 'whip_list_counts')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('member of this firm')
  })

  it('an unset service secret says the app is not connected', async () => {
    vi.stubEnv('WHIP_SERVICE_TOKEN', '')
    const res = await call(PERSON, 'whip_list_counts')
    expect(res.content[0].text).toContain('StateGov Count is not connected')
    expect(seen).toEqual([])
  })
})

/* ── The Clip ─────────────────────────────────────────────────────────────── */

const HEARING = '55555555-5555-4555-8555-555555555555'
const CLIP_ID = '66666666-6666-4666-8666-666666666666'

const segment = (idx: number, status: 'confirmed' | 'unverified', name: string | null) => ({
  idx,
  startMs: 1000 * idx,
  endMs: 1000 * idx + 900,
  text: `words ${idx}`,
  speaker: { legislatorId: name ? LEG_A : null, name, status },
  words: [],
  timing: 'exact',
})

const render = (title: string) => ({
  id: CLIP_ID,
  status: 'queued',
  progress: 0,
  fileUrl: null,
  shareText: '',
  hearingId: HEARING,
  startMs: 1000,
  endMs: 3000,
  legislatorId: LEG_A,
  layout: '9x16',
  roomVideo: true,
  createdAt: '2027-01-11T00:00:00Z',
  error: null,
  hearingTitle: 'Test Committee',
  hearingDate: '2027-01-10',
  speakerName: 'Pat Fakename',
  durationMs: 2000,
  quote: 'words 1 words 2',
  title,
})

describe('the clip', () => {
  it('search names a speaker only when a person confirmed it', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/search$/, () => ({
      json: {
        members: [],
        searchedBy: 'keyword',
        moments: [
          { id: 'm1', hearingId: HEARING, hearingTitle: 'T', hearingDate: '2027-01-10', kind: 'committee', startMs: 1000, endMs: 2000, quote: 'q', title: null, speaker: { legislatorId: LEG_A, name: 'Pat Fakename', status: 'confirmed' } },
          { id: 'm2', hearingId: HEARING, hearingTitle: 'T', hearingDate: '2027-01-10', kind: 'committee', startMs: 3000, endMs: 4000, quote: 'q', title: null, speaker: { legislatorId: LEG_B, name: 'Sam Fakename', status: 'unverified' } },
        ],
      },
    }))
    const res = body(await call(FIRM_ONLY, 'clip_search_moments', { query: 'water' }))
    expect(res.result.moments[0].speaker).toEqual({ status: 'confirmed', legislator_id: LEG_A, name: 'Pat Fakename' })
    expect(res.result.moments[1].speaker).toEqual({ status: 'unverified', legislator_id: null, name: null })
    expect(res.provenance[0]).toMatchObject({ source_type: 'transcript' })
  })

  it('listing clips needs a person', async () => {
    const res = await call(FIRM_ONLY, 'clip_list_my_clips')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('personal key')
  })

  const reviewToken = 'v1.123456.original-review-proof'
  const reviewArgs = { review_token: reviewToken, review_segment_idxs: [1, 2] }
  const clipArgs = { hearing_id: HEARING, start_ms: 1000, end_ms: 3000, title: '[TEST] clip' }
  const windowResponse = (status: 'confirmed' | 'unverified' = 'unverified') => ({
    hearingId: HEARING, hearingTitle: 'Test Committee', hearingDate: '2027-01-10', kind: 'committee', videoUrl: '',
    segments: [segment(1, status, 'Pat Fakename'), segment(2, status, 'Pat Fakename')],
    review: { token: reviewToken, startMs: 1000, endMs: 3000, segmentIdxs: [1, 2], quote: 'exact reviewed words' },
  })

  it('requires passage review even when upstream speaker labels are confirmed', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/hearings/${HEARING}/window$`), () => ({ json: windowResponse('confirmed') }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, (req) => ({ status: 202, json: render(req.body.title) }))
    const res = body(await call(PERSON, 'clip_create', clipArgs))
    expect(res.result).toMatchObject({ created: false, speaker_review_required: true,
      quote: 'exact reviewed words', start_ms: 1000, end_ms: 3000,
      review_token: reviewToken, review_segment_idxs: [1, 2] })
    expect(res.result.segments[0]).toMatchObject({
      speaker: { status: 'review_required', name: null },
      clip_suggestion_unconfirmed: { name: 'Pat Fakename' },
    })
    expect(seen.some((s) => s.method === 'POST')).toBe(false)
  })

  it('returns the exact review quote and suggestions without saving anything', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/hearings/${HEARING}/window$`), () => ({ json: windowResponse() }))
    const res = body(await call(PERSON, 'clip_create', clipArgs))
    expect(res.result).toMatchObject({ created: false, quote: 'exact reviewed words',
      review_token: reviewToken, review_segment_idxs: [1, 2], speaker_review_required: true })
    expect(res.result.segments[0]).toMatchObject({
      speaker: { status: 'review_required', name: null },
      clip_suggestion_unconfirmed: { name: 'Pat Fakename' },
    })
    expect(seen.some((s) => s.method === 'POST')).toBe(false)
    expect(res.provenance[0]).toMatchObject({ source_type: 'transcript' })
  })

  it('refuses approval without retained review proof before making any request', async () => {
    const res = await call(PERSON, 'clip_create', { ...clipArgs, speaker_legislator_id: LEG_A, confirm_speaker: true })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('review_token')
    expect(seen).toEqual([])
  })

  it('passes retained review proof unchanged to confirmation and render without a fresh window read', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, (req) => ({ status: 202, json: render(req.body.title) }))
    const res = body(await call(PERSON, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_legislator_id: LEG_A, confirm_speaker: true }))
    expect(res.result).toMatchObject({ created: true, speaker_confirmed_now: true,
      clip: { clip_id: CLIP_ID, title: '[TEST] clip', status: 'queued' } })
    expect(res.result.clip).not.toHaveProperty('file_url')
    expect(seen.map((s) => s.url.pathname)).toEqual(['/v1/confirmations', '/v1/renders'])
    expect(seen[0].body).toEqual({ hearingId: HEARING, segmentIdxs: [1, 2], legislatorId: LEG_A,
      startMs: 1000, endMs: 3000, reviewToken })
    expect(seen[1].body).toMatchObject({ hearingId: HEARING, startMs: 1000, endMs: 3000,
      legislatorId: LEG_A, reviewToken, layout: '9x16', roomVideo: true, title: '[TEST] clip' })
    for (const request of seen) expect(request.headers['x-stategov-acting-user']).toBe('user_tester')
    expect(res.provenance[0]).toMatchObject({ source_id: CLIP_ID, source_type: 'clip' })
  })

  it('passes an explicit nonlegislator confirmation as null', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, () => ({ status: 202, json: { ...render('t'), legislatorId: null } }))
    const res = body(await call(PERSON, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_not_a_legislator: true, confirm_speaker: true }))
    expect(res.result.created).toBe(true)
    expect(seen.every((request) => request.body.legislatorId === null)).toBe(true)
  })

  it('does not infer a speaker from a new window in the approval path', async () => {
    const res = await call(PERSON, 'clip_create', { ...clipArgs, ...reviewArgs, confirm_speaker: true })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('must name the speaker')
    expect(seen).toEqual([])
  })

  it('stops on changed review without rendering, fetching a new token or reconfirming', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ status: 409, json: { error: 'review_changed' } }))
    const res = await call(PERSON, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_legislator_id: LEG_A, confirm_speaker: true })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Do not reuse the previous approval')
    expect(seen.map((s) => s.url.pathname)).toEqual(['/v1/confirmations'])
    expect(seen[0].body.reviewToken).toBe(reviewToken)
  })

  it.each(['review_changed', 'speaker_not_confirmed'])('does not retry after rendering refuses %s', async (error) => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, () => ({ status: 409, json: { error, segmentIdxs: [2] } }))
    const res = await call(PERSON, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_legislator_id: LEG_A, confirm_speaker: true })
    expect(res.isError).toBe(true)
    expect(seen.map((s) => s.url.pathname)).toEqual(['/v1/confirmations', '/v1/renders'])
  })

  it.each(['missing', 'wrong-range', 'wrong-segments'])('rejects an invalid window review: %s', async (problem) => {
    const window = windowResponse() as any
    if (problem === 'missing') delete window.review
    if (problem === 'wrong-range') window.review.endMs = 4000
    if (problem === 'wrong-segments') window.review.segmentIdxs = [1, 99]
    route('GET', new RegExp(`^https://clip\\.test/v1/hearings/${HEARING}/window$`), () => ({ json: window }))
    const res = await call(PERSON, 'clip_create', clipArgs)
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('valid review')
    expect(seen.some((s) => s.method === 'POST')).toBe(false)
  })

  it('refuses a clip over 90 seconds before calling anything', async () => {
    const res = await call(PERSON, 'clip_create', { hearing_id: HEARING, start_ms: 0, end_ms: 90_001, title: 't' })
    expect(res.content[0].text).toContain('at most 90 seconds')
    expect(seen).toEqual([])
  })

  it('words clip-api refusals plainly', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, () => ({ status: 429, json: { error: 'too_many_renders' } }))
    const res = await call(PERSON, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_legislator_id: LEG_A, confirm_speaker: true })
    expect(res.content[0].text).toContain('You already have 3 clips being made')
  })

  it('forwards Pro Clip Studio options (16x9, broadcast, captions:false, sg1-slate, branding) and returns studio metadata', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, (req) => ({
      status: 202,
      json: {
        ...render(req.body.title),
        layout: '16x9',
        style: 'broadcast',
        captions: false,
        theme: 'sg1-slate',
        branding: false,
        fileUrl: 'https://clip.test/media/renders/666.mp4',
        publicUrl: 'https://app.stategov.io/c/pub123',
      },
    }))
    const res = body(
      await call(PERSON, 'clip_create', {
        ...clipArgs,
        ...reviewArgs,
        speaker_legislator_id: LEG_A,
        confirm_speaker: true,
        layout: '16x9',
        style: 'broadcast',
        captions: false,
        theme: 'sg1-slate',
        branding: false,
        room_video: false,
      }),
    )
    expect(seen[1].body).toEqual({
      hearingId: HEARING,
      startMs: 1000,
      endMs: 3000,
      legislatorId: LEG_A,
      reviewToken,
      layout: '16x9',
      style: 'broadcast',
      captionStyle: 'l3',
      captions: false,
      roomVideo: true,
      title: '[TEST] clip',
      theme: 'sg1-slate',
      branding: false,
      via: 'mcp',
    })
    expect(res.result.clip).toMatchObject({
      layout: '16x9',
      style: 'broadcast',
      captions: false,
      room_video: true,
      theme: 'sg1-slate',
      branding: false,
      public_url: 'https://app.stategov.io/c/pub123',
      open_in: 'StateGov, under Watch -> Your clips',
    })
    // A just-queued clip has no download link yet, and the bearer-only fileUrl never leaks.
    expect(res.result.clip.download_url).toBeNull()
    expect(JSON.stringify(res.result)).not.toContain('/media/renders/666.mp4')
  })

  it('resolves 1x1 to editorial before computing room_video:false even when broadcast is passed', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, (req) => ({
      status: 202,
      json: { ...render(req.body.title), layout: '1x1', style: 'editorial', captions: true, roomVideo: false },
    }))
    await call(PERSON, 'clip_create', {
      ...clipArgs,
      ...reviewArgs,
      speaker_legislator_id: LEG_A,
      confirm_speaker: true,
      layout: '1x1',
      style: 'broadcast',
      room_video: false,
    })
    expect(seen[1].body).toMatchObject({
      layout: '1x1',
      style: 'editorial',
      captions: true,
      roomVideo: false,
    })
  })

  it('surfaces clip-api validation errors instead of silently changing layout or theme', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, () => ({ status: 400, json: { error: 'theme invalid' } }))
    const res = await call(PERSON, 'clip_create', {
      ...clipArgs,
      ...reviewArgs,
      speaker_legislator_id: LEG_A,
      confirm_speaker: true,
      layout: '16x9',
      theme: 'sg1-slate',
    })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('theme must be')
    expect(seen.filter((s) => s.url.pathname === '/v1/renders')).toHaveLength(1)
  })

  it('supports unattributed:true with step-1 quote preview and step-2 unattributed render without calling /v1/confirmations', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/hearings/${HEARING}/window$`), () => ({ json: windowResponse() }))
    const preview = body(await call(PERSON, 'clip_create', { ...clipArgs, unattributed: true }))
    expect(preview.result).toMatchObject({
      created: false,
      unattributed: true,
      speaker_review_required: false,
      quote: 'exact reviewed words',
      start_ms: 1000,
      end_ms: 3000,
      review_token: reviewToken,
      review_segment_idxs: [1, 2],
    })
    expect(seen.some((s) => s.method === 'POST')).toBe(false)

    seen.length = 0
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, (req) => ({
      status: 202,
      json: { ...render(req.body.title), legislatorId: null, speakerName: null, layout: '16x9', style: 'broadcast', captions: true },
    }))
    const created = body(
      await call(PERSON, 'clip_create', {
        ...clipArgs,
        ...reviewArgs,
        unattributed: true,
        layout: '16x9',
      }),
    )
    expect(created.result).toMatchObject({
      created: true,
      unattributed: true,
      speaker_confirmed_now: false,
      clip: { clip_id: CLIP_ID, layout: '16x9', style: 'broadcast', captions: true, speaker: 'Unattributed' },
    })
    expect(seen.map((s) => s.url.pathname)).toEqual(['/v1/renders'])
    expect(seen[0].body).toMatchObject({ legislatorId: null, unattributed: true })
  })

  it('still enforces strict 2-step speaker confirmation whenever speaker_legislator_id is passed', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/hearings/${HEARING}/window$`), () => ({ json: windowResponse('confirmed') }))
    const preview = body(
      await call(PERSON, 'clip_create', {
        ...clipArgs,
        ...reviewArgs,
        speaker_legislator_id: LEG_A,
      }),
    )
    expect(preview.result).toMatchObject({ created: false, speaker_review_required: true })
    expect(seen.some((s) => s.method === 'POST')).toBe(false)

    seen.length = 0
    const conflict = await call(PERSON, 'clip_create', {
      ...clipArgs,
      ...reviewArgs,
      speaker_legislator_id: LEG_A,
      unattributed: true,
    })
    expect(conflict.isError).toBe(true)
    expect(seen).toEqual([])
  })

  it('maps clip-api 403 feature_not_entitled to a crisp plan message', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/renders$/, () => ({ status: 403, json: { error: 'feature_not_entitled' } }))
    const res = await call(PERSON, 'clip_list_my_clips')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Clips are not enabled on this StateGov plan yet. Ask your admin or StateGov to turn Clips on.')
    expect(res.content[0].text).not.toContain('feature_not_entitled')
    expect(res.content[0].text).not.toContain('403')
  })

  it('keeps clip-api 403 not_available on the generic firm-access message', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/renders$/, () => ({ status: 403, json: { error: 'not_available' } }))
    const res = await call(PERSON, 'clip_list_my_clips')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('member of this firm')
  })

  it('clip_get returns studio fields, public_url, clean StateGov open_in, and omits bearer-only fileUrl', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/renders/${CLIP_ID}$`), () => ({
      json: {
        ...render('[TEST] done clip'),
        status: 'done',
        progress: 1,
        layout: '16x9',
        style: 'broadcast',
        captions: false,
        roomVideo: true,
        theme: 'sg1-paper',
        branding: true,
        fileUrl: 'https://clip.test/v1/renders/done/file',
        publicUrl: 'https://app.stategov.io/c/watch123',
      },
    }))
    const res = body(await call(PERSON, 'clip_get', { clip_id: CLIP_ID }))
    expect(res.result.clip).toMatchObject({
      clip_id: CLIP_ID,
      status: 'done',
      ready: true,
      layout: '16x9',
      style: 'broadcast',
      captions: false,
      room_video: true,
      theme: 'sg1-paper',
      branding: true,
      public_url: 'https://app.stategov.io/c/watch123',
      open_in: 'StateGov, under Watch -> Your clips',
    })
    // clip-api sent no signed link here, so none is invented; the bearer-only fileUrl never leaks.
    expect(res.result.clip.download_url).toBeNull()
    expect(JSON.stringify(res.result)).not.toContain('/v1/renders/done/file')
  })

  it('labels null-legislator renders neutrally on clip_get and clip_list_my_clips when API omits unattributed', async () => {
    const nullRec = { ...render('[TEST] raw room clip'), legislatorId: null, speakerName: null, layout: '16x9', style: 'broadcast' }
    route('GET', new RegExp(`^https://clip\\.test/v1/renders/${CLIP_ID}$`), () => ({ json: nullRec }))
    route('GET', /^https:\/\/clip\.test\/v1\/me\/renders$/, () => ({ json: { renders: [nullRec] } }))
    const got = body(await call(PERSON, 'clip_get', { clip_id: CLIP_ID }))
    const listed = body(await call(PERSON, 'clip_list_my_clips'))
    expect(got.result.clip.speaker).toBe('No legislator attribution')
    expect(listed.result.clips[0].speaker).toBe('No legislator attribution')
  })

  it('uses clean StateGov naming across all firm tool descriptions and messages', () => {
    expect(NO_FIRM_MESSAGE).not.toMatch(/The Clip|The Whip|The Floor/)
    for (const tool of TOOL_DEFS.filter((t) => t.name.startsWith('clip_') || t.name.startsWith('whip_'))) {
      expect(tool.description).not.toMatch(/The Clip|The Whip|The Floor/)
    }
  })
})

/* ── The Square ───────────────────────────────────────────────────────────── */

const ITEM = '77777777-7777-4777-8777-777777777777'
const MEETING = '88888888-8888-4888-8888-888888888888'
const BODY = '99999999-9999-4999-8999-999999999999'
const testBody = { id: BODY, level: 'city', kind: 'council', name: 'Testville City Council', short_name: 'Council', jurisdiction_name: 'Testville', coverage: { agendas: true, minutes: true, named_votes: true, video: false, note: null } }

describe('the square', () => {
  it('needs no firm and cites each hit', async () => {
    route('GET', /^https:\/\/platform\.test\/api\/search\/global$/, (req) => {
      expect(req.url.searchParams.get('jurisdiction')).toBe('LOCAL')
      return {
        json: {
          query: 'rezoning',
          degraded: false,
          degraded_reason: null,
          hits: [
            { type: 'agenda', id: `local_item:${ITEM}`, title: 'Rezone a lot', snippet: 's', date: '2027-01-05', cite: { agenda_kind: 'local_item', local_item_id: ITEM, local_meeting_id: MEETING, meeting_date: '2027-01-05', body: 'Testville City Council' } },
            { type: 'agenda', id: 'local_item:x', title: 'Other', snippet: 's', date: '2027-01-05', cite: { agenda_kind: 'local_item', local_item_id: 'x', local_meeting_id: 'y', meeting_date: '2027-01-05', body: 'Elsewhere School Board' } },
          ],
        },
      }
    })
    const res = body(await call(NO_ORG, 'square_search', { query: 'rezoning', body: 'testville' }))
    expect(res.result.hits).toHaveLength(1)
    expect(res.result.hits[0]).toMatchObject({ item_id: ITEM, meeting_id: MEETING, body: 'Testville City Council' })
    expect(res.provenance).toEqual([expect.objectContaining({ source_id: ITEM, source_type: 'local_item' })])
    expect(seen[0].headers['x-stategov-service-token']).toBeUndefined()
  })

  it('reads an item with its roll call, citing the minutes link', async () => {
    route('GET', new RegExp(`^https://platform\\.test/api/docket/items/${ITEM}$`), () => ({
      json: {
        id: ITEM,
        meeting: { id: MEETING, date: '2027-01-05', title_as_posted: 'Regular meeting' },
        body: testBody,
        kind: 'ordinance',
        number: '7',
        section: null,
        title_as_posted: 'AN ORDINANCE TO REZONE',
        text_as_posted: null,
        plain: { title: 'Rezone a lot', summary: 'Machine words', method: 'ai_from_source', source_id: 's1' },
        sponsor_as_written: null,
        case_numbers: [],
        money: [],
        outcome: { status: 'passed', label: 'Passed 5-1', yes: 5, no: 1, source_id: 's1', source_url: 'https://testville.example/minutes.pdf' },
        roll_call: { votes: [{ member_id: 'm', name: 'Alex Member', position: 'yes' }], source_id: 's1' },
        history: [],
        sources: [{ id: 's1', kind: 'minutes', title: 'Minutes', url: 'https://testville.example/minutes.pdf', publisher: 'Testville', published_at: null, retrieved_at: null }],
      },
    }))
    const res = body(await call(NO_ORG, 'square_get_item', { item_id: ITEM }))
    expect(res.result).toMatchObject({ ai_summary: 'Machine words', roll_call: { votes: [{ name: 'Alex Member', position: 'yes' }], source_url: 'https://testville.example/minutes.pdf' } })
    expect(res.result).not.toHaveProperty('_cite')
    expect(res.provenance[0]).toMatchObject({ source_id: ITEM, source_type: 'local_item', locator: { kind: 'url', url: 'https://testville.example/minutes.pdf' } })
    expect(res.provenance[1]).toMatchObject({ source_id: MEETING, source_type: 'local_meeting' })
  })

  it('lists covered places without a zip, and bodies with one', async () => {
    route('GET', /^https:\/\/platform\.test\/api\/docket\/places$/, () => ({ json: { places: [{ zip: '00000', name: 'Testville', county: 'Test' }] } }))
    route('GET', /^https:\/\/platform\.test\/api\/docket\/places\/00000$/, () => ({ json: { zip: '00000', name: 'Testville', bodies: [testBody], sources: [] } }))
    const places = body(await call(NO_ORG, 'square_list_governments'))
    expect(places.result.places).toHaveLength(1)
    expect(places.provenance[0]).toMatchObject({ provenance_status: 'unavailable' })
    const bodies = body(await call(NO_ORG, 'square_list_governments', { zip: '00000' }))
    expect(bodies.result.bodies[0]).toMatchObject({ body_id: BODY, name: 'Testville City Council', has: { minutes: true } })
    expect(bodies.provenance[0]).toMatchObject({ source_id: BODY, source_type: 'local_body' })
  })
})

describe('whip_create_count', () => {
  const BILL = { id: 'b-1', bill_id: 'HB1001', title: 'An act for testing' }
  const COMMITTEE = { id: 'c-1', name: 'Test Committee', chamber: 'H' }
  const args = { bill: 'hb 1001', session_code: '2027R', kind: 'floor', chamber: 'House' }

  function bills(list = [BILL]) {
    route('GET', /^https:\/\/whip\.test\/v1\/bills$/, () => ({ json: { ok: true, bills: list } }))
  }

  it('starts a floor count as the person, with no committee fields', async () => {
    bills()
    route('POST', /^https:\/\/whip\.test\/v1\/trackers$/, () => ({ json: { ok: true, tracker, roster: [{}, {}] } }))
    const res = body(await call(PERSON, 'whip_create_count', args))
    expect(res.result).toMatchObject({ created: true, roster_size: 2, count: { count_id: COUNT } })
    const post = seen.find((s) => s.method === 'POST')!
    expect(post.body).toEqual({
      session_code: '2027R',
      bill_substrate_id: 'b-1',
      bill_number: 'HB1001',
      kind: 'floor',
      chamber: 'H',
      threshold_kind: 'simple_majority',
    })
    expect(post.headers['x-stategov-acting-user']).toBe('user_tester')
    expect(res.provenance.map((p: any) => p.source_type)).toContain('whip_count')
  })

  it('resolves a committee count from a partial name', async () => {
    bills()
    route('GET', /^https:\/\/whip\.test\/v1\/committees$/, () => ({ json: { ok: true, committees: [COMMITTEE], substrate_ok: true } }))
    route('POST', /^https:\/\/whip\.test\/v1\/trackers$/, () => ({ json: { ok: true, tracker, roster: [] } }))
    await call(PERSON, 'whip_create_count', { ...args, kind: 'committee', committee: 'test' })
    const post = seen.find((s) => s.method === 'POST')!
    expect(post.body).toMatchObject({ kind: 'committee', committee_substrate_id: 'c-1', committee_name: 'Test Committee' })
  })

  it('returns the existing count instead of repeating it', async () => {
    bills()
    route('POST', /^https:\/\/whip\.test\/v1\/trackers$/, () => ({ status: 409, json: { ok: false, error: 'tracker_exists', tracker_id: COUNT } }))
    route('GET', /^https:\/\/whip\.test\/v1\/trackers\/[^/]+$/, () => ({ json: { ok: true, tracker, roster: [{}], substrate_ok: true } }))
    const res = body(await call(PERSON, 'whip_create_count', args))
    expect(res.result).toMatchObject({ created: false, roster_size: 1, count: { count_id: COUNT } })
  })

  it('refuses before writing: a key with no person, an unknown bill, mismatched committee args', async () => {
    const noPerson = await call(FIRM_ONLY, 'whip_create_count', args)
    expect(noPerson.isError).toBe(true)
    expect(noPerson.content[0].text).toContain(WRITE_NEEDS_PERSON_MESSAGE)

    bills([])
    const unknown = await call(PERSON, 'whip_create_count', args)
    expect(unknown.content[0].text).toContain('HB1001 is not in session 2027R.')

    const floorWithCommittee = await call(PERSON, 'whip_create_count', { ...args, committee: 'Test' })
    expect(floorWithCommittee.isError).toBe(true)
    expect(seen.filter((s) => s.method === 'POST')).toEqual([])
  })

  it('resolveCommittee refuses an ambiguous or unknown name', () => {
    const list = [{ name: 'Revenue and Tax' }, { name: 'Revenue Stabilization' }]
    expect(resolveCommittee(list, 'revenue and tax').name).toBe('Revenue and Tax')
    expect(() => resolveCommittee(list, 'revenue')).toThrow('More than one committee')
    expect(() => resolveCommittee(list, 'water')).toThrow('No committee matches')
  })
})

describe('clip_member_moments', () => {
  const member = { legislatorId: LEG_A, name: 'Test Member', status: 'confirmed', momentCount: 2, confirmedCount: 1, unverifiedCount: 1 }
  const moment = (status: string, startMs: number) => ({
    id: `${HEARING}:${startMs}`,
    hearingId: HEARING,
    hearingTitle: 'Test hearing',
    hearingDate: '2026-01-02',
    kind: 'committee',
    startMs,
    endMs: startMs + 1000,
    quote: 'Test words.',
    title: null,
    speaker: { legislatorId: LEG_A, name: 'Test Member', status },
  })

  beforeEach(() => {
    route('GET', /^https:\/\/clip\.test\/v1\/members$/, () => ({ json: { members: [member] } }))
    route('GET', /^https:\/\/clip\.test\/v1\/members\/[^/]+$/, () => ({ json: { member, moments: [moment('unverified', 1000), moment('confirmed', 2000)] } }))
  })

  it('finds a member by name, confirmed moments first, and names no unconfirmed speaker', async () => {
    const res = body(await call(PERSON, 'clip_member_moments', { member: 'Rep. Test Member' }))
    expect(seen[0].url.searchParams.get('q')).toBe('test member')
    expect(res.result.member).toMatchObject({ legislator_id: LEG_A, moment_count: 2, confirmed_count: 1 })
    expect(res.result.moments.map((m: any) => m.speaker.status)).toEqual(['confirmed', 'unverified'])
    expect(res.result.moments[1].speaker).toEqual({ status: 'unverified', legislator_id: null, name: null })
  })

  it('works for a key tied to a firm but not a person, and not for a key with no firm and no person', async () => {
    expect(body(await call(FIRM_ONLY, 'clip_member_moments', { member: LEG_A })).result.moments).toHaveLength(2)
    const res = await call(NO_ORG, 'clip_member_moments', { member: LEG_A })
    expect(res.content[0].text).toContain(NO_CLIP_IDENTITY_MESSAGE)
  })
})
