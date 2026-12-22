import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  DIFF_UNAVAILABLE_SENTENCES,
  PROVISIONAL_TRANSCRIPT_NOTE,
  RATE_LIMIT_TIMEOUT_MS,
  SERVER_INFO,
  SERVER_INSTRUCTIONS,
  TOOL_DEFS,
  assertToolProvenance,
  assertToolScopes,
  checkRateLimitBounded,
  registerStatelegTools,
  scopeForTool,
} from '../stateleg-tools'
import { MCP_SOURCE_TYPES } from '../provenance'
import { MCP_UNAVAILABLE_RETRY_SECONDS } from '../../server/mcp-commerce/errors'
import { MCP_SCOPES } from '../../server/mcp-commerce/scopes'
import {
  INVALID_BILL_REF_MESSAGE,
  billDiffPath,
  billNotFoundError,
  billPath,
  getBill,
  getBillCodeContext,
  getBillDiff,
  getBillVotes,
  getCommitteeAgendaChanges,
  getCommitteeMembers,
  getHearing,
  getLegislator,
  getLegislatorVotes,
  hiddenBillRefs,
  listAnomalies,
  listBills,
  listHearings,
  listLegislators,
  resolveCommitteeAlias,
} from '../../server/stateleg-api'
import {
  getHearingMoments,
  getHearingTranscript,
  listAllMediaHearings,
  listMediaHearings,
  resolveHearingTranscript,
  searchTranscripts,
  searchTranscriptsFiltered,
} from '../../server/stateleg-media-api'
import { listDiffEvents } from '../../server/stateleg-me-api'
import { firmFeedConfigured, listFirmChanges } from '../../server/stateleg-firm-feed'
import {
  getEntityGroup,
  getFiler,
  searchEntityGroups,
  searchFilers,
  topFilers,
} from '../../server/arkansas-watch-api'
import { firmFetch } from '../../server/stategov-firm-apis'
import { followsFetch, platformServiceFetch } from '../../server/stateleg-follows'
import { getBody, getItem, getMeeting, getPlace, listPlaces, searchLocal } from '../../server/stategov-square'
import type { StatelegToolContext, ToolDef } from '../stateleg-tools'
import type { McpScope } from '../../server/mcp-commerce/scopes'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type * as StatelegApiModule from '../../server/stateleg-api'
import type * as ArkansasWatchModule from '../../server/arkansas-watch-api'
import type * as FirmApisModule from '../../server/stategov-firm-apis'
import type * as SquareModule from '../../server/stategov-square'
import type * as FollowsModule from '../../server/stateleg-follows'

// vitest hoists vi.mock above the imports, so the imported symbols are the mocks.
vi.mock('../../server/stateleg-api', async (importOriginal) => {
  const actual = await importOriginal<typeof StatelegApiModule>()
  return {
  listBills: vi.fn(),
  getBill: vi.fn(),
  getBillCodeContext: vi.fn(),
  getBillDiff: vi.fn(),
  getBillVotes: vi.fn(),
  listLegislators: vi.fn(),
  getLegislator: vi.fn(),
  getLegislatorVotes: vi.fn(),
  listHearings: vi.fn(),
  getHearing: vi.fn(),
  listAnomalies: vi.fn(),
  resolveCommitteeAlias: vi.fn(),
  getCommitteeAgendaChanges: vi.fn(),
  getCommitteeMembers: vi.fn(),
  // Pure predicate over a diff payload, not a network call: the tool is tested
  // against the REAL availability guard so "usable diff" cannot mean one thing
  // here and another in the client.
  isAvailableBillDiff: actual.isAvailableBillDiff,
  // Operator-hidden bills (W106E): the network read is mocked, the predicate is real.
  hiddenBillRefs: vi.fn(async () => new Set<string>()),
  billIsHidden: actual.billIsHidden,
  billRefKey: actual.billRefKey,
  // Bill-id checks, route paths and the 404 a hidden bill is refused with are
  // pure: the real ones, so "rejected locally" is the shipped check.
  INVALID_BILL_REF_MESSAGE: actual.INVALID_BILL_REF_MESSAGE,
  StatelegHttpError: actual.StatelegHttpError,
  isBillRef: actual.isBillRef,
  assertBillRef: actual.assertBillRef,
  canonicalBillRef: actual.canonicalBillRef,
  billPath: actual.billPath,
  billDiffPath: actual.billDiffPath,
  billNotFoundError: actual.billNotFoundError,
  isNotFoundError: actual.isNotFoundError,
  }
})
vi.mock('../../server/stateleg-media-api', () => ({
  listMediaHearings: vi.fn(),
  listAllMediaHearings: vi.fn(),
  getHearingTranscript: vi.fn(),
  resolveHearingTranscript: vi.fn(),
  searchTranscripts: vi.fn(),
  searchTranscriptsFiltered: vi.fn(),
  getHearingMoments: vi.fn(async (hearingId: string) => ({ hearing_id: hearingId, moments: [] })),
  transcriptReady: (status: string, provisional?: boolean) =>
    provisional === true || ['provisional', 'matched', 'reviewed'].includes(status),
  isLikelyNonOfficialHearing: (title?: string | null) =>
    /boys state|girls state|mock|model|youth|student congress|moot court|simulation/i.test(title ?? ''),
}))
vi.mock('../../server/stateleg-me-api', () => ({
  listDiffEvents: vi.fn(),
}))
vi.mock('../../server/stateleg-firm-feed', () => ({
  firmFeedConfigured: vi.fn(() => true),
  listFirmChanges: vi.fn(),
}))
// The money clients (story 3.2). Only the NETWORK half is mocked: `rollupByYear`
// is pure, so the real one runs — a tool that rolls monthly points into years must
// be tested against the same arithmetic the product surface uses, not a stub of it.
vi.mock('../../server/arkansas-watch-api', async (importOriginal) => {
  const actual = await importOriginal<typeof ArkansasWatchModule>()
  return {
    searchFilers: vi.fn(),
    topFilers: vi.fn(),
    getFiler: vi.fn(),
    searchEntityGroups: vi.fn(),
    getEntityGroup: vi.fn(),
    rollupByYear: actual.rollupByYear,
  }
})
// The Whip / Clip service client and The Square's reads (server 3.1.0). Only the
// network call is mocked; FirmApiError stays real so refusal wording is tested.
vi.mock('../../server/stategov-firm-apis', async (importOriginal) => {
  const actual = await importOriginal<typeof FirmApisModule>()
  return { ...actual, firmFetch: vi.fn() }
})
// A person's own follow groups (server 3.3.0). Only the network call is mocked.
vi.mock('../../server/stateleg-follows', async (importOriginal) => {
  const actual = await importOriginal<typeof FollowsModule>()
  return { ...actual, followsFetch: vi.fn(), platformServiceFetch: vi.fn() }
})
vi.mock('../../server/stategov-square', async (importOriginal) => {
  const actual = await importOriginal<typeof SquareModule>()
  return {
    ...actual,
    searchLocal: vi.fn(),
    listPlaces: vi.fn(),
    getPlace: vi.fn(),
    getBody: vi.fn(),
    getMeeting: vi.fn(),
    getItem: vi.fn(),
  }
})
// `stategov-money.ts` is NOT mocked at all: it is pure filtering with no network,
// and the tools' filter/sort behaviour is only meaningful against the real helpers
// the app's own money route uses.

const mocks = {
  listBills: vi.mocked(listBills),
  getBill: vi.mocked(getBill),
  getBillCodeContext: vi.mocked(getBillCodeContext),
  getBillDiff: vi.mocked(getBillDiff),
  getBillVotes: vi.mocked(getBillVotes),
  listLegislators: vi.mocked(listLegislators),
  getLegislator: vi.mocked(getLegislator),
  getLegislatorVotes: vi.mocked(getLegislatorVotes),
  listHearings: vi.mocked(listHearings),
  getHearing: vi.mocked(getHearing),
  listAnomalies: vi.mocked(listAnomalies),
  resolveCommitteeAlias: vi.mocked(resolveCommitteeAlias),
  getCommitteeAgendaChanges: vi.mocked(getCommitteeAgendaChanges),
  getCommitteeMembers: vi.mocked(getCommitteeMembers),
  listMediaHearings: vi.mocked(listMediaHearings),
  listAllMediaHearings: vi.mocked(listAllMediaHearings),
  getHearingTranscript: vi.mocked(getHearingTranscript),
  resolveHearingTranscript: vi.mocked(resolveHearingTranscript),
  searchTranscripts: vi.mocked(searchTranscripts),
  searchTranscriptsFiltered: vi.mocked(searchTranscriptsFiltered),
  listDiffEvents: vi.mocked(listDiffEvents),
  listFirmChanges: vi.mocked(listFirmChanges),
  firmFeedConfigured: vi.mocked(firmFeedConfigured),
  searchFilers: vi.mocked(searchFilers),
  topFilers: vi.mocked(topFilers),
  getFiler: vi.mocked(getFiler),
  searchEntityGroups: vi.mocked(searchEntityGroups),
  getEntityGroup: vi.mocked(getEntityGroup),
  firmFetch: vi.mocked(firmFetch),
  followsFetch: vi.mocked(followsFetch),
  platformServiceFetch: vi.mocked(platformServiceFetch),
  getHearingMoments: vi.mocked(getHearingMoments),
  searchLocal: vi.mocked(searchLocal),
  listPlaces: vi.mocked(listPlaces),
  getPlace: vi.mocked(getPlace),
  getBody: vi.mocked(getBody),
  getMeeting: vi.mocked(getMeeting),
  getItem: vi.mocked(getItem),
}

/** A person in a firm, so the Whip and Clip tools run in the registry-wide sweeps. */
const FIRM_PERSON = { clerkOrgId: 'org_testfirm', clerkUserId: 'user_tester' } as const

/** The args the Whip, Clip and Square tools need, for the registry-wide sweeps. */
const FIRM_ARGS = {
  count_id: '11111111-1111-4111-8111-111111111111',
  legislator: 'Pat Fakename',
  position: 'no',
  note: '[TEST] note',
  teammate: 'me',
  clip_id: '66666666-6666-4666-8666-666666666666',
  start_ms: 1000,
  end_ms: 3000,
  title: '[TEST] clip',
  item_id: '77777777-7777-4777-8777-777777777777',
  body_id: '99999999-9999-4999-8999-999999999999',
  zip: '00000',
  member: 'Pat Fakename',
  bill: 'HB1001',
  session_code: '2027R',
  kind: 'floor',
  chamber: 'House',
  // A member's own lists and follows (server 3.3.0).
  list_name: '[TEST] new list',
  goal: 'Track the test bills',
  bills: ['HB1001'],
  list: '[TEST] my list',
  committee_name: 'House Public Health',
  // Server 3.7.0: a member pick to answer, and an alert preset to apply.
  pick_id: '12121212-1212-4212-8212-121212121212:1000:3000',
  pick_token: ('v1.' + '123456.test-pick'),
  verdict: 'yes',
  preset: 'quiet',
}

/**
 * Fixtures for whip-api, clip-api (behind `firmFetch`) and The Square. Invented
 * records. `urls: false` nulls every public URL The Square could return.
 */
function mockFirmAndSquare({ urls }: { urls: boolean }) {
  const u = (real: string) => (urls ? real : null)
  const tracker = {
    id: FIRM_ARGS.count_id,
    jurisdiction: 'AR',
    session_code: '2027R',
    bill_number: 'HB1001',
    bill_title: 'A bill',
    bill_nickname: null,
    kind: 'floor',
    chamber: 'H',
    committee_name: null,
    threshold_kind: 'simple_majority',
    tally: { yes: 0, maybe: 0, no: 0, not_asked: 1, need: 1, roster_size: 1, short: 1, has_votes: false },
    last_change_at: null,
    archived_at: null,
  }
  const legislator = { id: 'leg-1', full_name: 'Pat Fakename', chamber: 'H', party: 'X', district: '1' }
  const note = { id: 'n-1', legislator_id: 'leg-1', legislator, tracker_id: tracker.id, bill_number: 'HB1001', author_user_id: 'user_tester', author_name: 'Tess', body: 'b', created_at: '2027-01-01T00:00:00Z', edited_at: null }
  const speaker = { legislatorId: 'leg-1', name: 'Pat Fakename', status: 'confirmed' }
  // The title carries ANY_ARGS.query ('huck'), so clip_list_my_clips' query filter keeps it in the sweeps.
  const render = { id: FIRM_ARGS.clip_id, status: 'queued', progress: 0, hearingId: 'h-1', startMs: 1000, endMs: 3000, legislatorId: 'leg-1', layout: '9x16', createdAt: '2027-01-01T00:00:00Z', error: null, hearingTitle: 'T', hearingDate: '2027-01-01', speakerName: 'Pat Fakename', durationMs: 2000, quote: 'q', title: '[TEST] huck clip' }
  mocks.firmFetch.mockImplementation((async (_app: string, _actor: unknown, path: string, init: { method?: string } = {}) => {
    const m = init.method ?? 'GET'
    const p = path.split('?')[0]
    if (m === 'GET' && p === '/v1/trackers') return { trackers: [tracker], substrate_ok: true }
    if (m === 'GET' && p.startsWith('/v1/trackers/')) {
      return { tracker, roster: [{ legislator_id: 'leg-1', legislator, position: 'not_asked', set_by: null, set_at: null, assigned_user_id: null, last_note: null, note_count: 0 }], substrate_ok: true }
    }
    if (m === 'GET' && p === '/v1/team') return { members: [{ user_id: 'user_tester', name: 'Tess', email: 'tess@example.test', role: 'admin', is_you: true }], invitations: [] }
    if (m === 'GET' && p === '/v1/notes') return { notes: [note] }
    if (m === 'PUT' && p === '/v1/positions') return { result: { status: 'applied', current: { position: 'no', set_by: 'user_tester', set_at: '2027-01-01T00:00:00Z' } }, tracker: { id: tracker.id, version: 2, tally: tracker.tally } }
    if (m === 'POST' && p === '/v1/notes') return { note, duplicate: false }
    if (m === 'GET' && p === '/v1/bills') return { bills: [{ id: 'b-1', bill_id: 'HB1001', title: 'A bill' }] }
    if (m === 'POST' && p === '/v1/trackers') return { tracker, roster: [] }
    if (m === 'GET' && p === '/v1/members') return { members: [{ ...speaker, momentCount: 1, confirmedCount: 1, unverifiedCount: 0 }] }
    if (m === 'GET' && p.startsWith('/v1/members/')) {
      return { member: { ...speaker, momentCount: 1, confirmedCount: 1, unverifiedCount: 0 }, moments: [{ id: 'mo-1', hearingId: 'h-1', hearingTitle: 'T', hearingDate: '2027-01-01', kind: 'committee', startMs: 1000, endMs: 3000, quote: 'q', title: null, speaker }] }
    }
    if (m === 'PATCH') return { ok: true }
    if (m === 'GET' && p === '/v1/search') {
      return { members: [], searchedBy: 'keyword', moments: [{ id: 'mo-1', hearingId: 'h-1', hearingTitle: 'T', hearingDate: '2027-01-01', kind: 'committee', startMs: 1000, endMs: 2000, quote: 'q', title: null, speaker }] }
    }
    if (m === 'GET' && p === '/v1/me/renders') return { renders: [render] }
    // Server 3.7.0: member picks, the digest setting, signed downloads, delete and publish.
    if (m === 'GET' && p === '/v1/me/moments') {
      return {
        legislatorId: 'leg-1',
        identity: 'verified',
        settings: { digest: true, email: true },
        hearings: [{ hearingId: 'h-1', hearingTitle: 'T', hearingDate: '2027-01-01', kind: 'committee', picks: [{ id: 'h-1:1000:3000', hearingId: 'h-1', startMs: 1000, endMs: 3000, durationMs: 2000, quote: 'q', bill: null, reasons: ['2 seconds'], score: { total: 3 }, verdict: null, speaker: null, pickToken: ('v1.' + '123456.test-pick'), stillUrl: null }] }],
      }
    }
    if (m === 'POST' && p === '/v1/me/moments/verdict') return { ok: true, verdict: 'yes', speaker }
    if (p === '/v1/me/moments/settings') return { legislatorId: 'leg-1', identity: 'verified', settings: { digest: true, email: true } }
    if (m === 'GET' && p.endsWith('/download-url')) return { url: u('https://clip.test/media/renders/x.mp4?exp=1&sig=s'), expiresAt: '2027-01-01T00:15:00Z', expiresInSeconds: 900 }
    if (m === 'DELETE' && p.startsWith('/v1/renders/') && !p.endsWith('/publish')) return { ok: true, deleted: true }
    if (m === 'POST' && p.endsWith('/publish')) return { publicId: 'pub1', publicUrl: u('https://app.stategov.io/c/pub1'), videoUrl: u('https://clip.test/p/pub1.mp4'), downloadUrl: u('https://clip.test/p/pub1.mp4?dl=1'), posterUrl: u('https://clip.test/p/pub1.jpg') }
    if (m === 'DELETE' && p.endsWith('/publish')) return { ok: true }
    if (m === 'GET' && p.startsWith('/v1/renders/')) return render
    if (m === 'GET' && p.endsWith('/window')) {
      return { hearingId: decodeURIComponent(p.split('/')[3]), hearingTitle: 'T', hearingDate: '2027-01-01', kind: 'committee', videoUrl: '', segments: [{ idx: 1, startMs: 1000, endMs: 2900, text: 'q', speaker, words: [], timing: 'exact' }], review: { token: 'v1.123456.test-review', startMs: 1000, endMs: 3000, segmentIdxs: [1], quote: 'q' } }
    }
    if (m === 'POST' && p === '/v1/renders') return render
    if (m === 'POST' && p === '/v1/confirmations') return { ok: true }
    throw new Error(`no firm fixture for ${m} ${path}`)
  }) as any)
  // The person's own follow groups: one watch list holding HB1001, and Following
  // with one committee. Both carry StateGov One's own copy (`app_state`).
  const listGroup = {
    id: 'my-test1',
    label: FIRM_ARGS.list,
    goals: ['Track the test bills'],
    items: [{ id: 'f-1', type: 'bill', label: null, jurisdiction: 'AR', bill: 'HB1001', session_code: '2027R', bill_title: 'A bill' }],
    app_state: { v: 1, list: { id: 'my-test1', name: FIRM_ARGS.list, goals: ['Track the test bills'], bills: ['2027R:HB1001'], dismissed: [], mute: [], at: 1 } },
    updated_at: '2027-01-01T00:00:00Z',
  }
  const following = {
    id: 'sg1-follows',
    label: 'Following',
    items: [{ id: 'f-2', type: 'committee', label: 'Senate Judiciary', jurisdiction: 'AR', committee_id: 'c9', committee_name: 'Senate Judiciary' }],
    app_state: { v: 1, follows: { 'committee:c9': 'All' }, level: 'All' },
  }
  mocks.followsFetch.mockImplementation((async (_user: string, path: string, init: { method?: string } = {}) => {
    const m = init.method ?? 'GET'
    if (m === 'GET' && path === '') return { owner: 'user:user_tester', groups: [listGroup, following] }
    if (m === 'PUT') return { accepted: 1, removed: 0, unresolved: [] }
    throw new Error(`no follows fixture for ${m} ${path}`)
  }) as any)
  // The person's own alert policy (server 3.7.0), behind platform-api's service twin.
  const cell = (cadence: string) => ({ cadence, source: 'system_default', locked: false, deliverable: true, blocked_reason: null })
  const cats = ['agendas', 'hearings', 'bill_moves', 'amendments', 'documents', 'topics', 'team']
  const policy = {
    workspace: 'user:user_tester',
    tenant_key: null,
    rules: Object.fromEntries(cats.map((c) => [c, { in_app: cell('immediate'), email: cell('off'), sms: cell('off'), push: cell('off') }])),
    digest_schedule: { frequency: 'daily', times: ['07:00'], timezone: 'America/Chicago', source: 'system_default', locked: false },
    channels: { in_app: { ready: true, blocked_reason: null }, email: { ready: true, blocked_reason: null }, sms: { ready: false, blocked_reason: 'no_verified_phone' }, push: { ready: false, blocked_reason: 'no_push_device' } },
    status: 'custom',
    has_overrides: true,
    locked_count: 0,
    revision: 3,
  }
  mocks.platformServiceFetch.mockImplementation((async (_user: string, path: string) => {
    if (path === '/api/service/alert-policy') return policy
    throw new Error(`no service fixture for ${path}`)
  }) as any)
  const body = { id: FIRM_ARGS.body_id, level: 'city', kind: 'council', name: 'Testville City Council', short_name: 'Council', coverage: {} }
  const source = { id: 's1', kind: 'minutes', title: 'Minutes', url: u('https://testville.example/minutes.pdf'), publisher: 'Testville', published_at: null, retrieved_at: null }
  const outcome = { status: 'passed', label: 'Passed', source_id: 's1', source_url: u('https://testville.example/minutes.pdf') }
  mocks.searchLocal.mockResolvedValue({
    query: 'q',
    degraded: false,
    degraded_reason: null,
    hits: [{ type: 'agenda', id: `local_item:${FIRM_ARGS.item_id}`, title: 'An item', snippet: 's', date: '2027-01-01', cite: { local_item_id: FIRM_ARGS.item_id, local_meeting_id: 'mt-1', meeting_date: '2027-01-01', body: 'Testville City Council' } }],
  } as any)
  mocks.listPlaces.mockResolvedValue({ places: [{ zip: '00000', name: 'Testville', county: 'Test' }] } as any)
  mocks.getPlace.mockResolvedValue({ zip: '00000', name: 'Testville', bodies: [body], sources: [] } as any)
  mocks.getBody.mockResolvedValue({ zip: '00000', today: '2027-01-02', body, members: [], votes_note: null, upcoming: [], recent: [{ id: 'mt-1', date: '2027-01-01' }], next_before: null, sources: [] } as any)
  mocks.getMeeting.mockResolvedValue({
    id: 'mt-1',
    date: '2027-01-01',
    body,
    agenda_source_id: null,
    minutes_source_id: 's1',
    all_items: [{ id: FIRM_ARGS.item_id, meeting_id: 'mt-1', kind: 'ordinance', number: '1', title: 'An item', title_as_posted: 'AN ITEM', outcome }],
    sources: [source],
  } as any)
  mocks.getItem.mockResolvedValue({
    id: FIRM_ARGS.item_id,
    meeting: { id: 'mt-1', date: '2027-01-01' },
    body,
    kind: 'ordinance',
    number: '1',
    section: null,
    title_as_posted: 'AN ITEM',
    text_as_posted: null,
    plain: { title: 'An item', summary: null, method: 'as_posted', source_id: 's1' },
    sponsor_as_written: null,
    case_numbers: [],
    money: [],
    outcome,
    roll_call: { votes: [{ member_id: null, name: 'Alex Member', position: 'yes' }], source_id: 's1' },
    history: [],
    sources: [source],
  } as any)
}

/** Capture the registered tool callbacks by passing a fake McpServer. */
type Handler = (
  args: Record<string, unknown>,
  extra: { signal?: AbortSignal },
) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>

function captureHandlers(ctx: StatelegToolContext = {}): Record<string, Handler> {
  const handlers: Record<string, Handler> = {}
  const fake = {
    registerTool: (name: string, _config: unknown, cb: Handler) => {
      handlers[name] = cb
    },
  } as unknown as McpServer
  // The tier gate fails closed, so the behaviour suites below have to declare a
  // tier that reaches everything or they'd all be testing the gate instead of
  // the tools. The gate's own cases pass their tier explicitly.
  registerStatelegTools(fake, { tier: 'builder', ...ctx })
  return handlers
}

/**
 * The tool's own data, unwrapped from the AD-9 `{ result, provenance }`
 * envelope every non-error response now carries.
 */
function payload(result: { content: Array<{ text: string }> }): any {
  return JSON.parse(result.content[0].text).result
}

/** The citations half of the same envelope. */
function provenance(result: { content: Array<{ text: string }> }): Array<any> {
  return JSON.parse(result.content[0].text).provenance
}

/** Parse the rejection envelope out of an isError result. */
function envelope(result: { content: Array<{ text: string }> }): any {
  return JSON.parse(result.content[0].text)
}

const EXPECTED_TOOLS = [
  'search_bills',
  'get_bill',
  'get_bill_votes',
  'get_bill_version_diff',
  'resolve_legislator',
  'get_legislator_sponsored_bills',
  'get_legislator_votes',
  'get_legislator_quotes',
  'list_upcoming_hearings',
  'get_hearing_agenda',
  'list_recent_hearings',
  'get_hearing_transcript',
  'search_transcripts',
  'get_anomalies',
  'get_hearing_ingestion_shape',
  'resolve_committee',
  'get_committee_agenda_changes',
  'get_committee_members',
  'get_recent_changes',
  'search_money_filers',
  'get_money_filer',
  'list_money_filer_contributions',
  'get_money_filer_reconciliation',
  'search_money_donors',
  'get_money_donor',
  'whip_list_counts',
  'whip_get_count',
  'whip_record_position',
  'whip_add_note',
  'whip_assign_legislator',
  'whip_create_count',
  'clip_search_moments',
  'clip_member_moments',
  'clip_list_my_clips',
  'clip_get',
  'clip_create',
  'square_search',
  'square_list_governments',
  'square_get_body',
  'square_get_meeting',
  'square_get_item',
  'list_watch_lists',
  'create_watch_list',
  'add_to_watch_list',
  'remove_from_watch_list',
  'follow_committee',
  'what_happened_for_me',
  'suggest_clip_moments',
  // Server 3.5.0 (pulse-tool.ts).
  'get_today_pulse',
  // Server 3.6.0 (workflow-tools.ts).
  'get_watched_agenda',
  'get_watchlist_amendments',
  'get_bill_statutory_context',
  // Server 3.7.0 (clip-tools.ts, alert-tools.ts).
  'clip_moments_mine',
  'clip_moment_verdict',
  'clip_moments_settings',
  'clip_list',
  'clip_download_url',
  'clip_delete',
  'clip_publish',
  'alerts_settings_get',
  'alerts_settings_update',
]

/** The AD-7 scope each tool is priced under. A change here must be deliberate. */
const EXPECTED_SCOPES: Record<string, McpScope> = {
  search_bills: 'commodity',
  get_bill: 'commodity',
  get_bill_votes: 'commodity',
  // The `amendments` paid scope: the redline is the paid addition, while
  // `get_bill` keeps serving amendment status + PDF links at commodity.
  get_bill_version_diff: 'amendments',
  resolve_legislator: 'commodity',
  get_legislator_sponsored_bills: 'commodity',
  get_legislator_votes: 'commodity',
  resolve_committee: 'commodity',
  get_committee_members: 'commodity',
  get_legislator_quotes: 'transcripts',
  list_recent_hearings: 'transcripts',
  get_hearing_transcript: 'transcripts',
  search_transcripts: 'transcripts',
  list_upcoming_hearings: 'calendars',
  get_hearing_agenda: 'calendars',
  // Re-scoped from `changes` to `calendars` in story 3.4: an agenda revision is
  // a calendar fact, and `calendars` is sold as agendas + hearing schedules +
  // agenda revisions. The move is tier-neutral (both scopes Builder-only), so
  // this table is the only place the change is observable in the mapping.
  get_committee_agenda_changes: 'calendars',
  get_recent_changes: 'changes',
  get_anomalies: 'changes',
  // Story 3.5. `changes` IS the ingestion scope, so the normalized raw→media→
  // platform join keys are priced with the change feed rather than under a
  // seventh scope — AD-7's closed set is not amended to make room for a tool.
  get_hearing_ingestion_shape: 'changes',
  // The `money` paid scope (story 3.2). All six, and nothing else: the app's own
  // money surface is not a tier here, so every campaign-finance tool is priced
  // together rather than split across scopes.
  search_money_filers: 'money',
  get_money_filer: 'money',
  list_money_filer_contributions: 'money',
  get_money_filer_reconciliation: 'money',
  search_money_donors: 'money',
  // Server 3.1.0. The firm workspace tools act in the firm's own Whip and Clip
  // data, which is a paid seat, so they sit in the Builder-only `firm` scope.
  whip_list_counts: 'firm',
  whip_get_count: 'firm',
  whip_record_position: 'firm',
  whip_add_note: 'firm',
  whip_assign_legislator: 'firm',
  whip_create_count: 'firm',
  // Server 3.7.0 moved the clip tools to their own `clips` scope (builder holds
  // it, so no Builder caller lost anything), because a solo Pro person has no firm.
  clip_search_moments: 'clips',
  clip_member_moments: 'clips',
  clip_list_my_clips: 'clips',
  clip_get: 'clips',
  clip_create: 'clips',
  clip_moments_mine: 'clips',
  clip_moment_verdict: 'clips',
  clip_moments_settings: 'clips',
  clip_list: 'clips',
  clip_download_url: 'clips',
  clip_delete: 'clips',
  clip_publish: 'clips',
  // A person's own alert settings, priced with their own lists and follows.
  alerts_settings_get: 'firm',
  alerts_settings_update: 'firm',
  // The Square's records are public local government records, priced with the
  // other public legislative reads.
  square_search: 'commodity',
  square_list_governments: 'commodity',
  square_get_body: 'commodity',
  square_get_meeting: 'commodity',
  square_get_item: 'commodity',
  get_money_donor: 'money',
  // Server 3.3.0. A person's own lists and follows, and what touched them, need a
  // credential tied to a person, which only a paid seat has.
  list_watch_lists: 'firm',
  create_watch_list: 'firm',
  add_to_watch_list: 'firm',
  remove_from_watch_list: 'firm',
  follow_committee: 'firm',
  what_happened_for_me: 'firm',
  // Read only over the public transcript; the person's follows only re-rank it.
  suggest_clip_moments: 'transcripts',
  // Commodity, but each section checks the scope of the tool that serves that
  // data, so it widens no tier (pulse-tool.test.ts).
  get_today_pulse: 'commodity',
  // The person's own list; each also checks the scope of the data it reads
  // (calendars, commodity) before any read (workflow-tools.test.ts).
  get_watched_agenda: 'firm',
  get_watchlist_amendments: 'firm',
  // A derived legal comparison, priced like get_bill_version_diff.
  get_bill_statutory_context: 'amendments',
}

/**
 * The whole money scope, DERIVED from the scope table above rather than restated.
 *
 * A hand-kept second list of the same six names is a drift surface: a seventh money
 * tool would be added to `EXPECTED_SCOPES` (the registry test forces that) and
 * quietly skipped by every sweep below.
 */
const MONEY_TOOLS = Object.entries(EXPECTED_SCOPES)
  .filter(([, scope]) => scope === 'money')
  .map(([tool]) => tool)

/* ── Money fixtures (story 3.2) ───────────────────────────────────────────────
 * Shared by the provenance sweep and the money suite so both describe ONE
 * disclosure record. Shaped like the Arkansas Watch API's real payloads, which
 * carry no URL field of any kind — every money citation is a record path.
 */
const MONEY_FILER = {
  filer_id: 1234,
  filer_type: 'Candidate',
  entity_name_raw: 'HUCKABEE FOR GOVERNOR',
  last_name: 'Huckabee',
  first_name: 'Sarah',
  committee_name: 'HUCKABEE FOR GOVERNOR',
  total_contributions: 12_500,
  total_expenditures: 4_000,
  n_contributions: 3,
  n_expenditures: 1,
  min_year: 2024,
  max_year: 2025,
  last_seen_snapshot: '2026-07-01',
}

const MONEY_GROUP = {
  group_id: 'g-1',
  group_name: 'ACME CORP',
  n_parties: 2,
  total_contributions: 9_000,
  total_expenditures: 0,
  kind: 'organization',
}

/** One filer detail payload. Overrides let a case drop or bend a single block. */
function moneyFilerDetail(overrides: Record<string, unknown> = {}) {
  return {
    filer: MONEY_FILER,
    donors: [
      { groupId: 'g-1', name: 'ACME CORP', nParties: 2, total: 9_000, nContributions: 2, kind: 'organization', primarySourceType: 'Business' },
      // A name the SoS ledger recorded as literally "UNKNOWN" — a data artifact,
      // not a person, so it must come back null rather than as a display string.
      { groupId: 'g-2', name: 'UNKNOWN', nParties: 1, total: 500, nContributions: 1, kind: null, primarySourceType: null },
    ],
    fundingSummary: {
      identified_count: 3,
      identified_total: 12_500,
      non_itemized_count: 0,
      non_itemized_total: 0,
      org_donor_count: 1,
      org_total: 9_000,
      individual_donor_count: 1,
      individual_total: 3_500,
    },
    sourceTypeBreakdown: [
      { source_type: 'Business', total: 9_000, n_contributions: 2, n_donors: 1 },
    ],
    timeseries: [
      { date: '2024-06', amount: 3_500 },
      { date: '2025-02', amount: 9_000 },
    ],
    expenditureTimeseries: [],
    transactions: [
      {
        id: 't-1',
        date: '2025-02-10',
        from_id: 'g-1',
        from_name: 'ACME CORP',
        amount: 9_000,
        funding_source_type: 'Business',
        source: 'api',
        report_name: '2025 Q1',
        report_filed_date: '2025-04-10',
      },
      {
        id: 't-2',
        date: '2024-06-04',
        from_id: null,
        from_name: 'UNKNOWN',
        amount: 3_500,
        funding_source_type: null,
        // Recovered from a scanned paper filing the SoS never machine-read.
        source: 'ocr_paper',
        report_name: null,
        report_filed_date: null,
      },
    ],
    sourceBreakdown: { api: 9_000, ocr_paper: 3_500, api_n: 2, ocr_paper_n: 1 },
    ...overrides,
  }
}

/** One donor-group detail payload. */
function moneyGroupDetail(overrides: Record<string, unknown> = {}) {
  return {
    group: MONEY_GROUP,
    variants: [
      {
        party_id: 'p-1',
        canonical_name: 'ACME CORP',
        canonical_state: 'AR',
        canonical_zip5: '72201',
      },
    ],
    recipients: [{ filerId: 1234, name: 'FRIENDS OF SOMEONE', total: 5_000 }],
    ...overrides,
  }
}

/**
 * Every money client resolved to the shared fixtures.
 *
 * ONE definition, called by both the provenance sweep's `mockSubstrate` and the
 * money suite's `moneyHandlers`: two copies of this block drifted apart silently,
 * and the sweep asserting a payload the suite no longer describes is exactly the
 * drift these fixtures exist to prevent. No URL field appears anywhere on purpose —
 * the disclosure API returns none, which is what makes the "never synthesizes a
 * URL" sweep meaningful for the money scope rather than vacuous.
 */
function mockMoneySubstrate() {
  mocks.searchFilers.mockResolvedValue([MONEY_FILER] as any)
  mocks.topFilers.mockResolvedValue([MONEY_FILER] as any)
  mocks.getFiler.mockResolvedValue(moneyFilerDetail() as any)
  mocks.searchEntityGroups.mockResolvedValue([MONEY_GROUP] as any)
  mocks.getEntityGroup.mockResolvedValue(moneyGroupDetail() as any)
}

/** The bill record the bill-route visibility gate reads by default: visible. */
const VISIBLE_BILL = { id: 'b-visible', bill_id: 'HB1001', session_code: '2025R', title: 'AN ACT FOR TESTING', status: 'filed' }

beforeEach(() => {
  vi.clearAllMocks()
  // get_bill_votes and get_bill_version_diff read the bill record first to
  // refuse a hidden bill; a test about a hidden bill overrides this.
  mocks.getBill.mockResolvedValue(VISIBLE_BILL as any)
})

// `clearAllMocks` wipes call records but LEAVES a `spyOn` replacement installed,
// so a test that silences `console.error` would keep it silenced for every test
// after it — including ones appended later that expect to see their own logs.
// Restore puts the originals back between tests.
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('operator-hidden bills never reach an answer (W106E)', () => {
  const visible = { id: 'b-2', bill_id: 'HB1001', title: 'AN ACT CONCERNING WATER', session_code: '2027R', status: 'filed' }
  const hiddenRow = { id: 'b-1', bill_id: 'SB1', title: 'AN ACT FOR A SESSION', session_code: '2027R', status: 'filed' }
  const testBill = { id: 'b-3', bill_id: 'SB2', title: 'TEST BILL FOR ENGROSSING', session_code: '2027R', status: 'filed' }

  beforeEach(() => {
    vi.mocked(hiddenBillRefs).mockResolvedValue(new Set(['2027R:SB1']))
  })

  it('search_bills drops hidden bills and clerk test bills, and lowers the total', async () => {
    mocks.listBills.mockResolvedValue({ total: 3, limit: 50, offset: 0, bills: [hiddenRow, visible, testBill] } as any)
    const h = captureHandlers()
    const res = await h.search_bills({ q: 'act' }, {})
    const data = payload(res)
    expect(data.bills.map((b: any) => b.bill_id)).toEqual(['HB1001'])
    expect(data.total).toBe(1)
    expect(JSON.stringify(provenance(res))).not.toContain('SB1')
  })

  it('search_bills passes a page with nothing hidden through unchanged', async () => {
    const page = { total: 1, limit: 50, offset: 0, bills: [visible] }
    mocks.listBills.mockResolvedValue(page as any)
    expect(payload(await captureHandlers().search_bills({ q: 'water' }, {}))).toEqual(page)
  })

  it('get_bill answers a hidden bill exactly like an unknown one', async () => {
    mocks.getBill.mockResolvedValue({ ...hiddenRow, session: { code: '2027R', year: 2027, name: 'R' } } as any)
    const res = await captureHandlers().get_bill({ bill_id: 'SB1', session_code: '2027R' }, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('404')
    expect(res.content[0].text).not.toContain('AN ACT FOR A SESSION')
  })

  it('get_bill refuses a clerk test bill even when the hidden list is empty', async () => {
    vi.mocked(hiddenBillRefs).mockResolvedValue(new Set())
    mocks.getBill.mockResolvedValue({ ...testBill, session: { code: '2027R', year: 2027, name: 'R' } } as any)
    const res = await captureHandlers().get_bill({ bill_id: 'SB2' }, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).not.toContain('ENGROSSING')
  })

  it('get_bill still serves a visible bill', async () => {
    mocks.getBill.mockResolvedValue({ ...visible, session: { code: '2027R', year: 2027, name: 'R' } } as any)
    const res = await captureHandlers().get_bill({ bill_id: 'HB1001' }, {})
    expect(res.isError).toBeFalsy()
    expect(payload(res).bill_id).toBe('HB1001')
  })
})

/* ── Security review (W106C) P1 #1, P1 #2, P2 #4 ──────────────────────────── */

describe('bill tools refuse a non-bill id before any upstream call (W106C P1 #1)', () => {
  const BAD = ['hidden', '..', '.', '../hidden', 'HB1001/votes', '']

  it.each(BAD)('get_bill(%j) is rejected locally', async (bad) => {
    const res = await captureHandlers().get_bill({ bill_id: bad }, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain(INVALID_BILL_REF_MESSAGE)
    expect(mocks.getBill).not.toHaveBeenCalled()
    expect(hiddenBillRefs).not.toHaveBeenCalled()
  })

  it.each(BAD)('get_bill_votes and get_bill_version_diff(%j) are rejected locally', async (bad) => {
    const h = captureHandlers()
    for (const res of [
      await h.get_bill_votes({ bill_id: bad }, {}),
      await h.get_bill_version_diff({ bill_id: bad, from_doc: 1, to_doc: 2 }, {}),
    ]) {
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain(INVALID_BILL_REF_MESSAGE)
    }
    expect(mocks.getBill).not.toHaveBeenCalled()
    expect(mocks.getBillVotes).not.toHaveBeenCalled()
    expect(mocks.getBillDiff).not.toHaveBeenCalled()
    expect(hiddenBillRefs).not.toHaveBeenCalled()
  })

  it('the published input schema refuses them too, and accepts measure numbers and UUIDs', () => {
    for (const name of ['get_bill', 'get_bill_votes', 'get_bill_version_diff']) {
      const schema = TOOL_DEFS.find((d) => d.name === name)!.inputSchema.bill_id as z.ZodTypeAny
      for (const bad of BAD) expect(schema.safeParse(bad).success, `${name} ${bad}`).toBe(false)
      for (const good of ['HB1001', 'SB 12', 'hjr1', '0f8fad5b-d9cb-469f-a165-70867728950e']) {
        expect(schema.safeParse(good).success, `${name} ${good}`).toBe(true)
      }
    }
  })
})

describe('every sibling bill tool hides an operator-hidden bill (W106C P1 #2, P2 #4)', () => {
  const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const hiddenRecord = { id: UUID, bill_id: 'SB1', title: 'AN ACT FOR A SESSION', session_code: '2027R', session: { code: '2027R', year: 2027, name: 'R' } }
  const DIFF_ARGS = { from_doc: 12, to_doc: 19 }

  beforeEach(() => {
    vi.mocked(hiddenBillRefs).mockResolvedValue(new Set(['2027R:SB1']))
    mocks.getBill.mockResolvedValue(hiddenRecord as any)
    mocks.getBillVotes.mockResolvedValue({ votes: [{ vote_id: 'v-secret', source_url: 'https://www.arkleg.state.ar.us/rc/secret' }] } as any)
    mocks.getBillDiff.mockResolvedValue({ available: false, reason: 'same_version', message: 'SECRET DIFF', from_version: null, to_version: null, summary: null, segments: null } as any)
  })

  it('get_bill refuses with the same message platform-api gives an unknown bill, session or not', async () => {
    const h = captureHandlers()
    const withSession = await h.get_bill({ bill_id: 'SB1', session_code: '2027R' }, {})
    expect(withSession.content[0].text).toBe(
      `Tool "get_bill" failed: stateleg /api/bills/SB1?session_code=2027R → 404: {"detail":"Bill SB1 not found"}`,
    )
    const bare = await h.get_bill({ bill_id: 'SB1' }, {})
    expect(bare.content[0].text).toBe(`Tool "get_bill" failed: stateleg /api/bills/SB1 → 404: {"detail":"Bill SB1 not found"}`)

    // An unknown bill, as `get` reports it, reads identically.
    mocks.getBill.mockRejectedValue(billNotFoundError(billPath('SB1', '', '2027R'), 'SB1'))
    const unknown = await h.get_bill({ bill_id: 'SB1', session_code: '2027R' }, {})
    expect(unknown.content[0].text).toBe(withSession.content[0].text)
  })

  it.each([
    ['a measure with session', { bill_id: 'SB1', session_code: '2027R' }],
    ['a measure with no session', { bill_id: 'SB1' }],
    ['a differently spelled measure', { bill_id: 'SB 01', session_code: '2027r' }],
    ['the bill UUID', { bill_id: UUID }],
  ])('get_bill_votes refuses %s with its own route 404', async (_label, args) => {
    const res = await captureHandlers().get_bill_votes(args, {})
    expect(res.isError).toBe(true)
    const path = billPath(args.bill_id, '/votes', (args as { session_code?: string }).session_code)
    expect(res.content[0].text).toBe(`Tool "get_bill_votes" failed: ${billNotFoundError(path, args.bill_id).message}`)
    expect(res.content[0].text).not.toContain('v-secret')
  })

  it('get_bill_votes refuses a bill hidden by UUID on the list', async () => {
    vi.mocked(hiddenBillRefs).mockResolvedValue(new Set([UUID.toUpperCase()]))
    mocks.getBill.mockResolvedValue({ ...hiddenRecord, bill_id: 'HB77', session_code: '2027R' } as any)
    const res = await captureHandlers().get_bill_votes({ bill_id: 'HB77' }, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('→ 404: {"detail":"Bill HB77 not found"}')
  })

  it('get_bill_votes fails closed when the bill record cannot be read, and maps its 404 onto the votes route', async () => {
    mocks.getBill.mockRejectedValue(new Error('stateleg /api/bills/SB1 → 503: down'))
    const down = await captureHandlers().get_bill_votes({ bill_id: 'SB1' }, {})
    expect(down.isError).toBe(true)
    expect(down.content[0].text).not.toContain('v-secret')

    mocks.getBill.mockRejectedValue(billNotFoundError(billPath('SB1', ''), 'SB1'))
    const missing = await captureHandlers().get_bill_votes({ bill_id: 'SB1' }, {})
    expect(missing.content[0].text).toBe(`Tool "get_bill_votes" failed: stateleg /api/bills/SB1/votes → 404: {"detail":"Bill SB1 not found"}`)
  })

  it.each([
    ['a measure with session', { bill_id: 'SB1', session_code: '2027R' }],
    ['a measure with no session', { bill_id: 'SB1' }],
    ['the bill UUID', { bill_id: UUID }],
  ])('get_bill_version_diff refuses %s with its own route 404', async (_label, args) => {
    const res = await captureHandlers().get_bill_version_diff({ ...args, ...DIFF_ARGS }, {})
    expect(res.isError).toBe(true)
    const path = billDiffPath(args.bill_id, 12, 19, (args as { session_code?: string }).session_code)
    expect(res.content[0].text).toBe(`Tool "get_bill_version_diff" failed: ${billNotFoundError(path, args.bill_id).message}`)
    expect(res.content[0].text).not.toContain('SECRET DIFF')
  })

  it('get_bill_votes and get_bill_version_diff still serve a visible bill', async () => {
    mocks.getBill.mockResolvedValue({ ...hiddenRecord, id: 'b-9', bill_id: 'HB1001', title: 'AN ACT CONCERNING WATER' } as any)
    const h = captureHandlers()
    const votes = await h.get_bill_votes({ bill_id: 'HB1001' }, {})
    expect(votes.isError).toBeFalsy()
    expect(payload(votes).votes[0].vote_id).toBe('v-secret')
    const diff = await h.get_bill_version_diff({ bill_id: 'HB1001', ...DIFF_ARGS }, {})
    expect(diff.isError).toBeFalsy()
  })

  it('get_legislator_sponsored_bills drops hidden bills and clerk test bills from the list and the count', async () => {
    mocks.getLegislator.mockResolvedValue({
      id: 'leg-1',
      full_name: 'Pat Fakename',
      chamber: 'S',
      party: 'R',
      district: '9',
      bills: [
        { bill_id: 'SB1', title: 'AN ACT FOR A SESSION', session_code: '2027R', sponsor_type: 'primary' },
        { bill_id: 'SB 01', title: 'AN ACT FOR A SESSION', session_code: '2027R', sponsor_type: 'primary' },
        { bill_id: 'SB2', title: 'TEST BILL FOR ENGROSSING', session_code: '2027R', sponsor_type: 'primary' },
        { bill_id: 'SB3', title: 'AN ACT CONCERNING ROADS', session_code: '2027R', sponsor_type: 'primary' },
      ],
    } as any)
    const h = captureHandlers()
    for (const args of [{ legislator_id: 'leg-1' }, { legislator_id: 'leg-1', session_code: '2027R' }]) {
      const res = await h.get_legislator_sponsored_bills(args, {})
      const data = payload(res)
      expect(data.bills.map((b: any) => b.bill_id)).toEqual(['SB3'])
      expect(data.bill_count).toBe(1)
      expect(JSON.stringify(provenance(res))).not.toMatch(/SB1|SB2/)
    }
  })

  it('get_legislator_votes drops roll calls on a hidden bill', async () => {
    mocks.getLegislatorVotes.mockResolvedValue({
      votes: [
        { vote_id: 'v-hidden', bill_id: 'SB1', bill_title: 'AN ACT FOR A SESSION', session_code: '2027R', source_url: 'https://www.arkleg.state.ar.us/rc/1' },
        { vote_id: 'v-test', bill_id: 'SB2', bill_title: 'TEST BILL FOR ENGROSSING', session_code: '2027R', source_url: 'https://www.arkleg.state.ar.us/rc/2' },
        { vote_id: 'v-ok', bill_id: 'SB3', bill_title: 'AN ACT CONCERNING ROADS', session_code: '2027R', source_url: 'https://www.arkleg.state.ar.us/rc/3' },
      ],
    } as any)
    const res = await captureHandlers().get_legislator_votes({ legislator_id: 'leg-1' }, {})
    expect(payload(res).votes.map((v: any) => v.vote_id)).toEqual(['v-ok'])
  })
})

describe('tool registry', () => {
  it('exposes exactly the expected Phase-1 tool surface', () => {
    expect(TOOL_DEFS.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort())
  })

  it('registers every tool on the server without throwing', () => {
    const handlers = captureHandlers()
    expect(Object.keys(handlers).sort()).toEqual([...EXPECTED_TOOLS].sort())
  })

  it('every tool has a non-empty description and an input schema', () => {
    for (const def of TOOL_DEFS) {
      expect(def.description.length).toBeGreaterThan(20)
      expect(def.inputSchema).toBeTypeOf('object')
    }
  })

  it('uses a stable server identity', () => {
    expect(SERVER_INFO.name).toBe('stateleg')
  })

  it('advertises a MAJOR version for the AD-9 envelope wire break', () => {
    // Every successful result moved from a bare top-level object to
    // `{ result, provenance }`, which breaks any client that parsed
    // `content[0].text` directly. `initialize` has to say so.
    // 2.1.0 added the MINOR for the money scope's new source types and `watch`
    // substrate system. 2.2.0 adds the MINOR for story 3.4's calendars re-scope:
    // the `scope` value in this tool's refusal envelope and usage attribution
    // changed name, which a client keying on the string has to be able to notice.
    // 2.3.0 is story 3.5's additive MINOR: `get_hearing_ingestion_shape` joins the
    // registry under the existing `changes` scope. Nothing existing moved, but a
    // client with a pinned tool list needs a number to key the new surface off.
    // 3.0.0 is story 3.6's MAJOR: transcript output dropped turn-level speaker
    // identity, the AI recap is withheld, and `get_legislator_quotes` retired to
    // a refusal. A client that read a speaker off a segment breaks, so the wire
    // contract has to carry a number that says a break happened.
    // 3.1.0 is the additive MINOR for the Whip, Clip and Square tools: a new
    // `firm` scope, six source types and two substrate systems in provenance,
    // and the first tools that write (each announced as readOnlyHint false).
    // 3.2.0 is the additive MINOR for `whip_create_count` and `clip_member_moments`.
    // 3.3.0 is the additive MINOR for a member's own lists, follows and meetings.
    // 3.4.0 is the additive MINOR for provisional live-capture transcripts.
    // 3.5.0 is the additive MINOR for `get_today_pulse` and the idempotent
    // read-only annotations.
    // 3.6.0 is the additive MINOR for the watched-agenda, watched-amendment and
    // statutory-context tools and four built-in prompts.
    // 3.7.0 is the MINOR for creative clipping (the `clips` scope, solo Pro
    // clips, signed downloads), alert settings and hidden-bill filtering.
    // 3.8.0 adds hosted research diagnostics and send_feedback.
    expect(SERVER_INFO.version).toBe('3.8.0')
    expect(SERVER_INFO.version.startsWith('1.')).toBe(false)
    expect(SERVER_INFO.version.startsWith('2.')).toBe(false)
  })

  it('states the envelope ONCE in the server instructions', () => {
    // The 25 tool descriptions describe what is inside `result`; the envelope
    // itself is stated here, so it cannot drift across one string per tool.
    expect(SERVER_INSTRUCTIONS).toMatch(/`result`/)
    expect(SERVER_INSTRUCTIONS).toMatch(/`provenance`/)
    expect(SERVER_INSTRUCTIONS).toMatch(/substrate_path/)
  })

  it('states the absence convention, including that the block is truthy', () => {
    // Tools report an absent result OR an absent field as `{ available: false,
    // reason }`. Stated once at `initialize` rather than only inside the
    // descriptions of the tools that happen to use it — and the truthiness
    // warning is the load-bearing half: a plain `if (field)` reads "unknown" as
    // a value, which is the opposite of what the block is for.
    expect(SERVER_INSTRUCTIONS).toMatch(/available: false/)
    expect(SERVER_INSTRUCTIONS).toMatch(/truthy/)
  })

  it('no tool description contradicts the envelope shape', () => {
    // A description asserting a TOP-LEVEL object shape is now false — that
    // object lives under `result`. Matching one exact sentence would guard only
    // the phrasing that happened to exist when the envelope landed, so this
    // covers the CLASS of claim: any "the result/response is `{`" phrasing, and
    // the words "top-level" / "top level" outside a `result.` qualifier.
    const shapeClaims = [
      /the (result|response) is `\{/i,
      /(returns|answers with) `\{/i,
      /at the top[- ]level/i,
    ]
    for (const def of TOOL_DEFS) {
      for (const pattern of shapeClaims) {
        expect(def.description, `${def.name} vs ${pattern}`).not.toMatch(pattern)
      }
    }
  })
})

describe('tool scopes (AD-7)', () => {
  it('every tool declares one taxonomy scope, as a bare string not a list', () => {
    for (const def of TOOL_DEFS) {
      // "Exactly one" is a shape claim as much as a membership one — a future
      // `scope: ['a','b']` must fail here, not just at the type level.
      expect(typeof def.scope, `${def.name} scope type`).toBe('string')
      expect(MCP_SCOPES, `${def.name} scope`).toContain(def.scope)
    }
  })

  it('the registry is frozen, so no tool can be added after the assertion ran', () => {
    // A post-import push would register a tool the scope lookup can't resolve.
    expect(Object.isFrozen(TOOL_DEFS)).toBe(true)
    expect(() => (TOOL_DEFS as Array<ToolDef>).push(TOOL_DEFS[0])).toThrow()
  })

  it('each def is frozen too, so a scope cannot drift from the lookup', () => {
    // A shallow freeze leaves `def.scope = 'money'` legal while SCOPE_BY_TOOL
    // keeps the load-time value — the gate would enforce one scope while the
    // def declares another. Deep freeze is what makes the two agree.
    for (const def of TOOL_DEFS) expect(Object.isFrozen(def)).toBe(true)
    expect(() => {
      ;(TOOL_DEFS[0] as ToolDef).scope = 'money'
    }).toThrow()
    expect(TOOL_DEFS[0].scope).toBe(scopeForTool(TOOL_DEFS[0].name))
  })

  it('the scope taxonomy itself is frozen (as const does not survive runtime)', () => {
    expect(Object.isFrozen(MCP_SCOPES)).toBe(true)
    expect(() => (MCP_SCOPES as unknown as Array<string>).push('everything')).toThrow()
  })

  it('scope never reaches the MCP client: it is not in the registerTool config', () => {
    // This is the REAL guard for AC 4. A substring check on the tools/list
    // response cannot catch a stray `...def` spread, because the MCP SDK
    // rebuilds each entry from a fixed allowlist and drops unknown keys — so
    // the leak would be invisible there but present here, at the boundary we
    // actually control.
    const configs: Array<Record<string, unknown>> = []
    const fake = {
      registerTool: (_name: string, config: Record<string, unknown>) => {
        configs.push(config)
      },
    } as unknown as McpServer
    registerStatelegTools(fake)
    expect(configs).toHaveLength(TOOL_DEFS.length)
    for (const config of configs) {
      expect(config).not.toHaveProperty('scope')
      // `_meta` is the one passthrough channel the SDK does forward verbatim.
      expect(config).not.toHaveProperty('_meta')
    }
  })

  // Asserted literally so a future re-scope is a deliberate edit, not a drift.
  it('declares the expected name -> scope mapping', () => {
    const actual = Object.fromEntries(TOOL_DEFS.map((t) => [t.name, t.scope]))
    expect(actual).toEqual(EXPECTED_SCOPES)
  })

  it('list_recent_hearings is transcripts, not calendars', () => {
    // It is the only discovery path to a transcript id, so pricing it as a
    // calendar would hand the transcripts tier away for free.
    expect(scopeForTool('list_recent_hearings')).toBe('transcripts')
  })

  it('scopeForTool returns the declared value, not one derived from the name', () => {
    expect(scopeForTool('get_hearing_transcript')).toBe('transcripts')
    expect(scopeForTool('get_hearing_agenda')).toBe('calendars')
    // Its name ends in `_changes`; its scope is `calendars` (story 3.4). Which
    // is exactly the case a name-derived scope would get wrong.
    expect(scopeForTool('get_committee_agenda_changes')).toBe('calendars')
    for (const def of TOOL_DEFS) expect(scopeForTool(def.name)).toBe(def.scope)
  })

  it('moving the agenda differential to calendars did not touch the taxonomy', () => {
    // Story 3.4 re-scoped ONE tool. A re-scope must never be the back door that
    // widens or shrinks the closed set (AD-7), so `changes` is asserted to
    // SURVIVE the move rather than be emptied out, and the tool is asserted to
    // have landed in `calendars` rather than merely left `changes`.
    //
    // Asserted by MEMBERSHIP, not by an exact tool list: story 3.5 adds the
    // normalized-ingestion tool to `changes`, and a full-equality assertion here
    // would fail that unrelated story for doing exactly what it is supposed to.
    // The "exactly six scopes, in order" property is owned by
    // `mcp-commerce/__tests__/scopes.test.ts` and is deliberately not restated.
    expect(MCP_SCOPES).toContain('changes')
    const byScope = (scope: McpScope) =>
      TOOL_DEFS.filter((d) => d.scope === scope).map((d) => d.name)
    expect(byScope('changes')).toEqual(
      expect.arrayContaining(['get_anomalies', 'get_recent_changes']),
    )
    expect(byScope('changes')).not.toContain('get_committee_agenda_changes')
    expect(byScope('calendars')).toContain('get_committee_agenda_changes')
  })

  it('scopeForTool returns undefined for an unknown tool (caller fails closed)', () => {
    expect(scopeForTool('not_a_tool')).toBeUndefined()
  })

  it('assertToolScopes passes for the real registry', () => {
    expect(() => assertToolScopes()).not.toThrow()
  })

  it('assertToolScopes is actually invoked at MODULE LOAD, not just by tests', () => {
    // The startup gate is the bare top-level call, not the exported function.
    // Every other test in this block calls it explicitly, so deleting that one
    // line would leave all of them green while the AC ("if the type check is
    // bypassed, the module-load assertion throws so the service cannot serve")
    // silently became false. Asserted against the source because the module is
    // already loaded by the time any test runs.
    const src = readFileSync(
      fileURLToPath(new URL('../stateleg-tools.ts', import.meta.url)),
      'utf8',
    )
    expect(src).toMatch(/^assertToolScopes\(\)$/m)
  })

  // Missing and out-of-taxonomy share one branch by design — there is no
  // "declared but wrong" vs "not declared" distinction to make, both are
  // ungated. The assertions name the branch so a future reorder can't pass by
  // tripping the duplicate check instead.
  it('assertToolScopes throws when a def has no scope', () => {
    const bad = [{ ...TOOL_DEFS[0], scope: undefined }] as unknown as Array<ToolDef>
    expect(() => assertToolScopes(bad)).toThrow(/"search_bills" declares an invalid scope/)
  })

  it('assertToolScopes throws on a scope outside the taxonomy', () => {
    const bad = [{ ...TOOL_DEFS[0], scope: 'everything' }] as unknown as Array<ToolDef>
    expect(() => assertToolScopes(bad)).toThrow(/declares an invalid scope "everything"/)
  })

  it('reports the unscoped tool even when it is also a duplicate', () => {
    // The first def must be VALID, or iteration 1 throws on scope regardless of
    // check order and the test proves nothing. Only a def that is both a
    // duplicate AND unscoped exercises the documented precedence.
    const bad = [
      { ...TOOL_DEFS[0] },
      { ...TOOL_DEFS[0], scope: 'everything' },
    ] as unknown as Array<ToolDef>
    expect(() => assertToolScopes(bad)).toThrow(/declares an invalid scope "everything"/)
  })

  it('assertToolScopes throws on a duplicate tool name', () => {
    expect(() => assertToolScopes([TOOL_DEFS[0], TOOL_DEFS[0]])).toThrow(
      /duplicate tool name "search_bills"/,
    )
  })

  it('assertToolScopes rejects a blank tool name', () => {
    const bad = [{ ...TOOL_DEFS[0], name: '  ' }] as unknown as Array<ToolDef>
    expect(() => assertToolScopes(bad)).toThrow(/non-blank string/)
  })

  // The name is the key both the scope lookup and the mcp_usage rollup file
  // under, so variants that trim to something non-blank are still wrong keys.
  it.each(['  search_bills  ', 'Search_Bills', 'search-bills', 'search bills'])(
    'assertToolScopes rejects the malformed tool name %j',
    (name) => {
      const bad = [{ ...TOOL_DEFS[0], name }] as unknown as Array<ToolDef>
      expect(() => assertToolScopes(bad)).toThrow(/non-blank string of/)
    },
  )

  it('assertToolScopes rejects a def with no run handler', () => {
    // It would register cleanly and fail only once a caller invoked it —
    // after the gate admitted the call and the usage row was written.
    const bad = [{ ...TOOL_DEFS[0], run: undefined }] as unknown as Array<ToolDef>
    expect(() => assertToolScopes(bad)).toThrow(/has no run handler/)
  })

  it('assertToolScopes rejects an empty registry', () => {
    expect(() => assertToolScopes([])).toThrow(/registry is empty/)
  })

  it('the PRIMARY gate holds: a def with no scope does not compile', () => {
    // Every other bad-def test above casts through `unknown` to reach the
    // runtime assertion, which means none of them would notice if `scope`
    // silently became optional on ToolDef. `pnpm typecheck` fails on this
    // line if it ever does — @ts-expect-error errors when there is no error.
    // @ts-expect-error — `scope` is required on ToolDef; omitting it must not compile.
    const unscoped: ToolDef = {
      name: 'x',
      title: 'x',
      description: 'x',
      inputSchema: {},
      run: async () => ({}),
    }
    expect(unscoped.name).toBe('x')
  })

  it('every registered tool resolves through the same lookup the gate reads', () => {
    // Documents the invariant, it does not guard a live failure mode: both
    // registration and SCOPE_BY_TOOL read the same frozen TOOL_DEFS, so this
    // can only go red if that single source is split in a future change —
    // which is exactly when it would matter.
    const registered: Array<string> = []
    const server = {
      registerTool: (name: string) => {
        registered.push(name)
      },
    } as unknown as McpServer
    registerStatelegTools(server)
    expect(registered).toHaveLength(TOOL_DEFS.length)
    for (const name of registered) expect(scopeForTool(name)).toBeDefined()
  })
})

/**
 * The AD-9 / AD-21 contract, at the boundary a customer's agent actually sees.
 *
 * The load-bearing case is the SECOND fixture set: every substrate URL field
 * nulled. If any locator still points at arkleg, it was pattern-built from an
 * identifier — the exact fabrication this contract exists to prevent.
 */
describe('provenance contract (AD-9 / AD-21)', () => {
  /** Args wide enough to satisfy every tool's input schema at once. */
  const ANY_ARGS = {
    q: 'dispensing fee',
    bill_id: 'HB1001',
    // Required (not optional) on get_bill_version_diff, so they belong in the
    // shared arg bag every tool is exercised with.
    from_doc: 12,
    to_doc: 19,
    hearing_id: 'h-1',
    // The ingestion-shape tool's own coordinate (story 3.5). The same id under a
    // different key on purpose: it resolves by ANY of the four join keys, so the
    // sweep drives it with one that the media fixture below really carries.
    hearing_ref: 'h-1',
    legislator_id: 'leg-1',
    meeting_id: 'meet-1',
    committee_id: 'c1',
    name: 'House Public Health',
    // The money tools (story 3.2). `filer_id` is a NUMBER on the wire, and
    // `group_id`/`query` are the donor-side coordinates.
    filer_id: 1234,
    group_id: 'g-1',
    query: 'huck',
  }

  /** Per-tool args the server 3.6.0 workflow tools need on top of ANY_ARGS and FIRM_ARGS. */
  const WORKFLOW_ARGS: Record<string, Record<string, unknown>> = {
    get_watched_agenda: { watch_list_id: 'my-test1' },
    get_watchlist_amendments: { watch_list_id: 'my-test1', since: '2027-01-01' },
  }

  /**
   * get_watched_agenda reads only meetings from today forward, so its sweep run
   * gets one meeting dated today (Central) instead of the shared past fixture.
   * Watch lists also need the follows secret present, which the tools check
   * before any read.
   */
  function primeWorkflowSweep(name: string, { urls }: { urls: boolean }) {
    vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', 'test-follows-token')
    if (name !== 'get_watched_agenda') return
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date())
    mocks.listHearings.mockResolvedValueOnce({
      total: 1,
      limit: 200,
      offset: 0,
      hearings: [{ id: 'meet-1', meeting_date: today, jurisdiction: 'AR', bills: [] }],
    } as any)
    mocks.getHearing.mockResolvedValueOnce({
      id: 'meet-1',
      meeting_date: today,
      agenda: [{ item_order: 1, bill_subtitle: null, bill: { id: 'b-1', bill_id: 'HB1001', title: 'A bill', session_code: '2027R' } }],
      agenda_pdf_url: urls ? 'https://www.arkleg.state.ar.us/agendas/meet-1.pdf' : null,
    } as any)
  }

  /**
   * One substrate fixture set. `urls: false` nulls every provenance-bearing URL
   * field the substrate can return — `pdf_url`, `source_url`, `agenda_pdf_url`,
   * `video_url`, `arkleg_bill_url` — leaving nothing verbatim to cite.
   */
  function mockSubstrate({ urls }: { urls: boolean }) {
    const u = (real: string) => (urls ? real : null)
    mocks.listBills.mockResolvedValue({
      total: 1,
      limit: 50,
      offset: 0,
      bills: [{ bill_id: 'HB1001', pdf_url: u('https://www.arkleg.state.ar.us/HB1001.pdf') }],
    } as any)
    mocks.getBill.mockResolvedValue({
      bill_id: 'HB1001',
      pdf_url: u('https://www.arkleg.state.ar.us/HB1001.pdf'),
    } as any)
    // An available redline. Both sides carry BOTH locator columns, so `urls:false`
    // leaves each side with nothing verbatim to cite — which is what proves the
    // extractor never composes a link from the doc_id or the caller's bill_id.
    mocks.getBillDiff.mockResolvedValue({
      available: true,
      reason: null,
      message: null,
      from_version: {
        doc_id: 12,
        version_label: 'Introduced',
        filed_date: '2025-01-15',
        pdf_url: u('https://www.arkleg.state.ar.us/HB1001.pdf'),
        source_url: u('https://www.arkleg.state.ar.us/HB1001.pdf'),
        retrieved_at: '2025-01-16T00:00:00Z',
        char_count: 900,
      },
      to_version: {
        doc_id: 19,
        version_label: 'Engrossed',
        filed_date: '2025-01-27',
        pdf_url: u('https://www.arkleg.state.ar.us/HB1001_engrossed.pdf'),
        source_url: u('https://www.arkleg.state.ar.us/HB1001_engrossed.pdf'),
        retrieved_at: '2025-01-28T00:00:00Z',
        char_count: 950,
      },
      summary: { added: 4, removed: 1, changed: 2, unchanged: 310, changed_pct: 2.2 },
      segments: [{ op: 'insert', old_lines: [], new_lines: ['EMERGENCY CLAUSE'] }],
    } as any)
    mocks.getBillVotes.mockResolvedValue({
      votes: [
        { vote_id: 'v1', source_url: u('https://www.arkleg.state.ar.us/rc/1') },
      ],
    } as any)
    mocks.listLegislators.mockResolvedValue([
      { id: 'leg-1', full_name: 'Jim Wooten', chamber: 'H', party: 'R', district: '2' },
    ] as any)
    mocks.getLegislator.mockResolvedValue({
      id: 'leg-1',
      full_name: 'Jim Wooten',
      bills: [{ bill_id: 'HB1001', session_code: '2025R' }],
    } as any)
    mocks.getLegislatorVotes.mockResolvedValue({
      votes: [
        {
          vote_id: 'v9',
          bill_id: 'HB1001',
          source_url: u('https://www.arkleg.state.ar.us/rc/9'),
        },
      ],
    } as any)
    mocks.searchTranscriptsFiltered.mockResolvedValue({
      query: '',
      total: 1,
      hits: [
        {
          hearing_id: 'h-1',
          hearing_title: 'Public Health',
          hearing_date: '2026-06-01',
          arkleg_hearing_id: 'a1',
          segment_idx: 3,
          start_ms: 412000,
          end_ms: 413000,
          text: 'a real quote',
          legislator_id: 'leg-1',
          legislator_name: 'Jim Wooten',
          confidence: 0.9,
          source_method: 'voice_match',
        },
      ],
    } as any)
    mocks.listHearings.mockResolvedValue({
      total: 1,
      limit: 50,
      offset: 0,
      hearings: [{ id: 'meet-1', meeting_date: '2026-06-05', bills: [] }],
    } as any)
    mocks.getHearing.mockResolvedValue({
      id: 'meet-1',
      agenda: [],
      agenda_pdf_url: u('https://www.arkleg.state.ar.us/agendas/meet-1.pdf'),
    } as any)
    mocks.getBillCodeContext.mockResolvedValue({
      bill_id: 'HB1001',
      version_label: 'Introduced',
      doc_id: 12,
      meta: {},
      blocks: [
        {
          bill_section_no: 1,
          citation: 'Ark. Code Ann. § 6-1-101',
          heading: null,
          subdivision: '(a)',
          operation: 'amend',
          ref_state: 'resolved',
          current_code_text: 'old',
          current_code_source: 'Arkansas Code',
          bill_new_text: 'new',
          change_summary: 'changes a word',
          diff: null,
          cite_token: null,
          source_url: u('https://law.example.test/6-1-101'),
          edition: '2025',
          note: null,
        },
      ],
    } as any)
    mocks.listMediaHearings.mockResolvedValue({
      total: 1,
      hearings: [
        {
          hearing_id: 'h-1',
          arkleg_hearing_id: 'a1',
          arkleg_hearing_slug: '2026-06-01-house-public-health',
          platform_scheduled_meeting_id: 'meet-1',
          title: 'Public Health',
          date: '2026-06-01',
          ingest_status: 'matched',
          duration_ms: 1000,
          content_duration_ms: 1000,
          segment_count: 1,
          has_transcript: true,
          has_summary: true,
          has_moments: false,
          // The AI recap trio the discovery endpoint serves with
          // `include_summary`. Populated WITH A RECOGNIZABLE NAME on purpose:
          // the story's guard is "no speaker name reaches the wire", and a
          // fixture that never set these fields would pass that guard while
          // guarding nothing.
          summary: 'Rep. Jim Wooten presented HB1082 and Sen. Ruth Carver objected.',
          summary_model: 'claude-sonnet-4-6',
          summary_generated_at: '2026-06-01T18:00:00Z',
        },
      ],
    } as any)
    // The full-library sweep the ingestion-shape tool resolves through. Joined
    // to the platform meeting the `getHearing` fixture above returns, so the
    // tool's platform half is exercised rather than short-circuited.
    mocks.listAllMediaHearings.mockResolvedValue([
      {
        hearing_id: 'h-1',
        arkleg_hearing_id: 'a1',
        arkleg_hearing_slug: '2026-06-01-house-public-health',
        platform_scheduled_meeting_id: 'meet-1',
        title: 'Public Health',
        date: '2026-06-01',
        ingest_status: 'matched',
        duration_ms: 1000,
        content_duration_ms: 1000,
        segment_count: 1,
        has_transcript: true,
        has_summary: true,
        has_moments: false,
      },
    ] as any)
    // EVERY optional field media-api can serve, filled in — including the AI
    // recap and both speaker-name shapes. The end-to-end "no speaker name
    // reaches the wire" assertion is only worth anything if the fixture
    // actually carries names for the projection to drop.
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'h-1',
      arkleg_hearing_id: 'a1',
      sliq_content_id: 'sliq-9',
      platform_scheduled_meeting_id: 'meet-1',
      jurisdiction: 'AR',
      title: 'Public Health',
      date: '2026-06-01',
      video_url: u('https://media.example.com/h-1.mp4'),
      audio_url: null,
      duration_ms: 1000,
      content_duration_ms: 1000,
      ingest_status: 'matched',
      segment_count: 2,
      summary: 'Rep. Jim Wooten presented HB1082; Dr. Ruth Carver testified against it.',
      summary_model: 'claude-sonnet-4-6',
      summary_generated_at: '2026-06-01T18:00:00Z',
      segments: [
        {
          idx: 0,
          start_ms: 412000,
          end_ms: 413000,
          text: 'a real quote',
          diarization_label: 'Speaker A',
          legislator_id: 'leg-1',
          legislator_name: 'Jim Wooten',
          external_speaker_id: null,
          speaker_display_name: 'Rep. Jim Wooten',
          confidence: 0.94,
          source_method: 'voice_match',
          words: [{ text: 'a', start_ms: 412000, end_ms: 412100, confidence: 0.9 }],
        },
        {
          idx: 1,
          start_ms: 414000,
          end_ms: 415000,
          text: 'a witness answer',
          // Both fields the substrate may serve as an explicit null.
          diarization_label: null,
          legislator_id: null,
          legislator_name: null,
          external_speaker_id: 'ext-7',
          speaker_display_name: 'Dr. Ruth Carver',
          confidence: null,
          source_method: 'unknown',
          words: null,
        },
      ],
    } as any)
    mocks.searchTranscripts.mockResolvedValue({
      query: 'dispensing fee',
      total: 1,
      hits: [
        {
          hearing_id: 'h-1',
          hearing_title: 'Public Health',
          hearing_date: '2026-06-01',
          arkleg_hearing_id: 'a1',
          segment_idx: 3,
          start_ms: 412000,
          end_ms: 413000,
          text: 'a real quote',
          platform_scheduled_meeting_id: 'meet-1',
          legislator_id: 'leg-1',
          legislator_name: 'Jim Wooten',
          confidence: 0.94,
          source_method: 'voice_match',
        },
      ],
    } as any)
    mocks.listAnomalies.mockResolvedValue([
      {
        id: 'anom-77',
        rule: 'voted_against_own_bill',
        surfaced_at: '2026-06-01',
        payload: {},
        legislator: null,
        legislators: [],
        bills: [{ bill_id: 'HB1001', title: 'A bill', session_code: '2025R' }],
        explainer: 'why',
      },
    ] as any)
    mocks.resolveCommitteeAlias.mockResolvedValue({
      committee_id: 'c1',
      canonical_name: 'HOUSE PUBLIC HEALTH',
    } as any)
    mocks.getCommitteeAgendaChanges.mockResolvedValue({
      committee_id: 'c1',
      changes: [{ meeting_id: 'm1', added: [], removed: [] }],
    } as any)
    mocks.getCommitteeMembers.mockResolvedValue({
      committee_id: 'c1',
      members: [{ legislator_id: 'leg-1', full_name: 'Jim Wooten', role: 'chair' }],
    } as any)
    mocks.listDiffEvents.mockResolvedValue({
      events: [
        {
          id: 'e1',
          seq: 1,
          event_type: 'vote_recorded',
          bill: { bill_id: 'HB1001', session_code: '2025R', title: 'A bill', tag: null },
          payload: {},
          created_at: '2026-05-30T10:00:00Z',
          source_links: {
            arkleg_bill_url: u('https://www.arkleg.state.ar.us/Bills/Detail?id=HB1001'),
            platform_bill_api: '/api/bills/HB1001',
          },
        },
      ],
      next_cursor: '',
      has_more: false,
    } as any)
    // Money (story 3.2). `urls` is not threaded through: the disclosure API returns
    // no URL field at all, so the money fixtures are identical under `urls: false`.
    mockMoneySubstrate()
  }

  it('the PRIMARY gate holds: a def with no provenance does not compile', () => {
    // The runtime tests below all cast through `unknown`, so none of them would
    // notice if `provenance` silently became optional on ToolDef. This line is
    // what `pnpm typecheck` fails on if it ever does.
    // @ts-expect-error — `provenance` is required on ToolDef; omitting it must not compile.
    const uncitable: ToolDef = {
      name: 'x',
      scope: 'commodity',
      title: 'x',
      description: 'x',
      inputSchema: {},
      run: () => Promise.resolve({}),
    }
    expect(uncitable.name).toBe('x')
  })

  it('assertToolProvenance passes for the real registry', () => {
    expect(() => assertToolProvenance()).not.toThrow()
  })

  it('assertToolProvenance throws when a def declares no extractor', () => {
    const bad = [{ ...TOOL_DEFS[0], provenance: undefined }] as unknown as Array<ToolDef>
    expect(() => assertToolProvenance(bad)).toThrow(/declares no provenance extractor/)
  })

  it('assertToolProvenance rejects an empty array standing in for an extractor', () => {
    // "provenance: []" is the tempting way to satisfy the contract without
    // doing the work; it isn't callable, so it never registers.
    const bad = [{ ...TOOL_DEFS[0], provenance: [] }] as unknown as Array<ToolDef>
    expect(() => assertToolProvenance(bad)).toThrow(/declares no provenance extractor/)
  })

  it('assertToolProvenance is invoked at MODULE LOAD, not just by tests', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../stateleg-tools.ts', import.meta.url)),
      'utf8',
    )
    expect(src).toMatch(/^assertToolProvenance\(\)$/m)
  })

  // SG-59: platform-api applies the org's AI policy to a follows call only if
  // it knows the org, so every follows call names the principal's org.
  it('sends the principal org as the acting org on every follows call', async () => {
    mockSubstrate({ urls: true })
    mockFirmAndSquare({ urls: true })
    const h = captureHandlers({ tier: 'builder', meToken: 'req-token', ...FIRM_PERSON })
    const before = mocks.followsFetch.mock.calls.length
    for (const name of [
      'list_watch_lists',
      'add_to_watch_list',
      'follow_committee',
      'what_happened_for_me',
      'get_today_pulse',
      'get_watched_agenda',
      'get_watchlist_amendments',
    ]) {
      primeWorkflowSweep(name, { urls: true })
      const res = await h[name]({ ...ANY_ARGS, ...FIRM_ARGS, ...WORKFLOW_ARGS[name] }, {})
      expect(res.isError, name).toBeFalsy()
    }
    const calls = mocks.followsFetch.mock.calls.slice(before) as Array<Array<any>>
    expect(calls.length).toBeGreaterThanOrEqual(7)
    for (const call of calls) {
      expect(call[0]).toBe(FIRM_PERSON.clerkUserId)
      expect(call[2]?.actingOrgId).toBe(FIRM_PERSON.clerkOrgId)
    }
  })

  it('every tool answers with a well-formed provenance array', async () => {
    mockSubstrate({ urls: true })
    mockFirmAndSquare({ urls: true })
    const h = captureHandlers({ tier: 'builder', meToken: 'req-token', ...FIRM_PERSON })
    for (const def of TOOL_DEFS) {
      primeWorkflowSweep(def.name, { urls: true })
      const res = await h[def.name]({ ...ANY_ARGS, ...FIRM_ARGS, ...WORKFLOW_ARGS[def.name] }, {})
      expect(res.isError, def.name).toBeFalsy()
      const entries = provenance(res)
      expect(Array.isArray(entries), def.name).toBe(true)
      // Every tool in this fixture set returns at least one record, so an empty
      // array here would mean a record went out uncited.
      expect(entries.length, def.name).toBeGreaterThan(0)
      for (const e of entries) {
        expect(typeof e.source_id, `${def.name} source_id`).toBe('string')
        expect(e.source_id.length, `${def.name} source_id`).toBeGreaterThan(0)
        expect(MCP_SOURCE_TYPES, `${def.name} source_type`).toContain(e.source_type)
        if (e.locator === null) {
          expect(e.provenance_status, def.name).toBe('unavailable')
          expect(e.reason.length, def.name).toBeGreaterThan(0)
        } else {
          expect(['url', 'substrate_path'], def.name).toContain(e.locator.kind)
        }
        if (e.source_type === 'transcript') {
          expect(typeof e.hearing_id, def.name).toBe('string')
          expect(Number.isInteger(e.start_ms), def.name).toBe(true)
        }
      }
    }
  })

  it('uses the substrate URL VERBATIM when the record carries one', async () => {
    mockSubstrate({ urls: true })
    const h = captureHandlers({ tier: 'builder', meToken: 'req-token' })

    expect(provenance(await h.get_bill(ANY_ARGS, {}))).toEqual([
      {
        source_id: 'HB1001',
        source_type: 'bill',
        locator: { kind: 'url', url: 'https://www.arkleg.state.ar.us/HB1001.pdf' },
      },
    ])
    expect(provenance(await h.get_bill_votes(ANY_ARGS, {}))[0].locator).toEqual({
      kind: 'url',
      url: 'https://www.arkleg.state.ar.us/rc/1',
    })
    expect(provenance(await h.get_hearing_agenda(ANY_ARGS, {}))[0].locator).toEqual({
      kind: 'url',
      url: 'https://www.arkleg.state.ar.us/agendas/meet-1.pdf',
    })
    expect(provenance(await h.get_recent_changes(ANY_ARGS, {}))[0].locator).toEqual({
      kind: 'url',
      url: 'https://www.arkleg.state.ar.us/Bills/Detail?id=HB1001',
    })
    expect(provenance(await h.get_hearing_transcript(ANY_ARGS, {}))[0]).toEqual({
      source_id: 'h-1:412000',
      source_type: 'transcript',
      hearing_id: 'h-1',
      start_ms: 412000,
      locator: { kind: 'url', url: 'https://media.example.com/h-1.mp4' },
    })
  })

  it('falls back to a substrate record path when the URL field is null', async () => {
    mockSubstrate({ urls: false })
    const h = captureHandlers({ tier: 'builder', meToken: 'req-token' })

    expect(provenance(await h.get_bill(ANY_ARGS, {}))).toEqual([
      {
        source_id: 'HB1001',
        source_type: 'bill',
        locator: { kind: 'substrate_path', system: 'platform', path: '/api/bills/HB1001' },
      },
    ])
    expect(provenance(await h.get_legislator_votes(ANY_ARGS, {}))[0].locator).toEqual({
      kind: 'substrate_path',
      system: 'platform',
      path: '/api/bills/HB1001/votes',
    })
    expect(provenance(await h.resolve_legislator(ANY_ARGS, {}))[0].locator).toEqual({
      kind: 'substrate_path',
      system: 'platform',
      path: '/api/legislators/leg-1',
    })
    expect(provenance(await h.get_hearing_transcript(ANY_ARGS, {}))[0].locator).toEqual({
      kind: 'substrate_path',
      system: 'media',
      path: '/api/modules/media/hearings/h-1/transcript',
    })
    // [0] is the committee SUBJECT; the differentials follow it.
    expect(provenance(await h.get_committee_agenda_changes(ANY_ARGS, {}))[1]).toEqual({
      source_id: 'm1',
      source_type: 'agenda_change',
      locator: {
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/committees/c1/agenda-changes',
      },
    })
  })

  /**
   * The guard for AD-21. With no URL anywhere in the substrate response, a
   * locator that still names arkleg could only have been assembled from an id.
   */
  it('never synthesizes a URL: with every substrate URL nulled, no url locator exists', async () => {
    mockSubstrate({ urls: false })
    mockFirmAndSquare({ urls: false })
    const h = captureHandlers({ tier: 'builder', meToken: 'req-token', ...FIRM_PERSON })
    for (const def of TOOL_DEFS) {
      primeWorkflowSweep(def.name, { urls: false })
      const res = await h[def.name]({ ...ANY_ARGS, ...FIRM_ARGS, ...WORKFLOW_ARGS[def.name] }, {})
      expect(res.isError, def.name).toBeFalsy()
      const entries = provenance(res)
      const serialized = JSON.stringify(entries)
      expect(serialized, def.name).not.toContain('arkleg.state.ar.us')
      expect(serialized, def.name).not.toContain('http')
      for (const e of entries) {
        expect(e.locator?.kind ?? 'substrate_path', def.name).toBe('substrate_path')
      }
    }
  })

  it('says so explicitly when a record has neither a URL nor a record path', async () => {
    const h = captureHandlers({ tier: 'builder' })
    // An anomaly that names no bill: the feed has no per-row endpoint either.
    mocks.listAnomalies.mockResolvedValue([
      { id: 'anom-77', rule: 'sponsor_surge', bills: [], explainer: 'why' },
    ] as any)
    expect(provenance(await h.get_anomalies(ANY_ARGS, {}))).toEqual([
      {
        source_id: 'anom-77',
        source_type: 'anomaly',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('references no bill'),
      },
    ])

    // A bill-scoped roll call with no source_url: the payload does not repeat
    // the measure number, and the id the CALLER passed is not evidence.
    mocks.getBillVotes.mockResolvedValue({
      votes: [{ vote_id: 'v1', source_url: null }],
    } as any)
    const vote = provenance(await h.get_bill_votes(ANY_ARGS, {}))[0]
    expect(vote.locator).toBeNull()
    expect(vote.provenance_status).toBe('unavailable')
    expect(vote.reason).toMatch(/no ArkLeg source_url/)
  })

  /**
   * The composite payloads assert facts about a SUBJECT (a member's name/party/
   * district, a committee) alongside their list. An empty list must not produce
   * `provenance: []`, because the published client contract states that means
   * "the result contains no records at all".
   */
  it('cites the subject of a composite payload even when its list is empty', async () => {
    mockSubstrate({ urls: false })
    const h = captureHandlers({ tier: 'builder', meToken: 'req-token' })

    mocks.getLegislator.mockResolvedValue({
      id: 'leg-1',
      full_name: 'Jim Wooten',
      chamber: 'H',
      party: 'R',
      district: '2',
      bills: [],
    } as any)
    const sponsored = await h.get_legislator_sponsored_bills({ legislator_id: 'leg-1' }, {})
    expect(payload(sponsored).bills).toEqual([])
    expect(provenance(sponsored)).toEqual([
      {
        source_id: 'leg-1',
        source_type: 'legislator',
        locator: { kind: 'substrate_path', system: 'platform', path: '/api/legislators/leg-1' },
      },
    ])

    // `get_legislator_quotes` is no longer a composite payload at all — it is
    // retired (story 3.6) and its single entry is asserted in the retirement
    // suite below. The rule this test states still binds every other composite.
    mocks.listHearings.mockResolvedValue({ total: 0, limit: 50, offset: 0, hearings: [] } as any)

    mocks.getCommitteeAgendaChanges.mockResolvedValue({
      committee_id: 'c1',
      changes: [],
    } as any)
    const agenda = await h.get_committee_agenda_changes({ committee_id: 'c1' }, {})
    expect(provenance(agenda)).toEqual([
      {
        source_id: 'c1',
        source_type: 'committee',
        locator: { kind: 'substrate_path', system: 'platform', path: '/api/committees/c1/members' },
      },
    ])
  })

  /**
   * `JSON.stringify` DROPS a key whose value is `undefined`. Without the
   * `?? null` the envelope would ship with no `result` key at all — the one
   * shape the published contract promises is always there.
   */
  it('keeps the result key when a tool resolves to nothing', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.getBill.mockResolvedValue(undefined as any)
    const res = await h.get_bill({ bill_id: 'HB1001' }, {})
    const parsed = JSON.parse(res.content[0].text)
    expect('result' in parsed).toBe(true)
    expect(parsed.result).toBeNull()
    expect(parsed.provenance).toEqual([])
  })

  /**
   * `//evil.example/api/bills/HB1001` passes a naive `startsWith('/')` check
   * while resolving against a FOREIGN origin. The outbox supplies this field,
   * so a bad value must degrade to the composed path — never fail the call, and
   * never be emitted as "a path on our own substrate".
   */
  it('refuses a protocol-relative substrate-supplied path and falls back', async () => {
    mockSubstrate({ urls: false })
    const h = captureHandlers({ tier: 'builder', meToken: 'req-token' })
    mocks.listDiffEvents.mockResolvedValue({
      events: [
        {
          id: 'evt-1',
          seq: 1,
          event_type: 'status_changed',
          created_at: '2026-06-01T10:00:00Z',
          bill: { bill_id: 'HB1001', session_code: '2025R' },
          source_links: {
            arkleg_bill_url: null,
            platform_bill_api: '//evil.example/api/bills/HB1001',
          },
          payload: {},
        },
      ],
      has_more: false,
      next_cursor: null,
    } as any)
    const res = await h.get_recent_changes({}, {})
    expect(res.isError).toBeFalsy()
    const entry = provenance(res)[0]
    expect(JSON.stringify(entry)).not.toContain('evil.example')
    expect(entry.locator).toEqual({
      kind: 'substrate_path',
      system: 'platform',
      path: '/api/bills/HB1001?session_code=2025R',
    })
  })

  it('keeps the envelope on the transcript-unavailable branch', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.resolveHearingTranscript.mockRejectedValue(new Error('404: no recorded hearing'))
    const res = await h.get_hearing_transcript({ hearing_id: 'h-404' }, {})
    expect(payload(res).available).toBe(false)
    expect(provenance(res)).toEqual([
      {
        source_id: 'h-404',
        source_type: 'hearing',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('not been recorded or transcribed'),
      },
    ])
  })

  it('keeps the envelope on the not-connected change feed', async () => {
    const saved = process.env.STATELEG_ME_TOKEN
    delete process.env.STATELEG_ME_TOKEN
    try {
      const h = captureHandlers({ tier: 'builder' })
      const res = await h.get_recent_changes({}, {})
      expect(payload(res).connected).toBe(false)
      const entries = provenance(res)
      expect(entries).toHaveLength(1)
      expect(entries[0].provenance_status).toBe('unavailable')
      expect(entries[0].reason).toMatch(/not linked to a firm/i)
    } finally {
      if (saved !== undefined) process.env.STATELEG_ME_TOKEN = saved
    }
  })

  it('cites nothing when there is nothing to cite (empty search)', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.listBills.mockResolvedValue({ total: 0, limit: 50, offset: 0, bills: [] } as any)
    const res = await h.search_bills({ q: 'nothing matches this' }, {})
    expect(payload(res).bills).toEqual([])
    expect(provenance(res)).toEqual([])
  })

  it('treats a throwing extractor as a tool failure, metered exactly once', async () => {
    const settled: Array<unknown> = []
    const h = captureHandlers({ tier: 'builder', onCallSettled: (i) => void settled.push(i) })
    // A record whose own field read blows up — the extractor is the first thing
    // to touch it, so this is the "malformed substrate record" path rather than
    // a mocked-out extractor that proves nothing about the real ones.
    mocks.getBill.mockResolvedValue({
      get bill_id(): string {
        throw new Error('malformed record')
      },
    } as any)
    const res = await h.get_bill(ANY_ARGS, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('malformed record')
    expect(settled).toEqual([
      {
        tool: 'get_bill',
        scope: 'commodity',
        outcome: 'rejected',
        errorCode: 'service_unavailable',
      },
    ])
  })

  /* ── Session-qualified measure paths ──────────────────────────────────────
   * Measure numbers are not globally unique: "HB1001" exists in every session
   * and every state, and `getBill` scopes the lookup by session_code +
   * jurisdiction for exactly that reason. An unqualified bill path is a
   * citation that can resolve to a DIFFERENT bill.
   */
  describe('bill locators are session-qualified from the record', () => {
    it('carries the record session (and jurisdiction) into the bill path', async () => {
      const h = captureHandlers({ tier: 'builder' })
      mocks.getBill.mockResolvedValue({
        bill_id: 'HB1001',
        pdf_url: null,
        session_code: '2025R',
        jurisdiction: 'MS',
      } as any)
      expect(provenance(await h.get_bill(ANY_ARGS, {}))[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/HB1001?session_code=2025R&jurisdiction=MS',
      })
    })

    it('reads BillDetail\'s NESTED session.code when there is no flat field', async () => {
      const h = captureHandlers({ tier: 'builder' })
      mocks.getBill.mockResolvedValue({
        bill_id: 'HB1001',
        pdf_url: null,
        session: { code: '2025S1', year: 2025, name: 'First Extraordinary' },
      } as any)
      expect(provenance(await h.get_bill(ANY_ARGS, {}))[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/HB1001?session_code=2025S1',
      })
    })

    it('keeps the BARE path when the record names no session', async () => {
      // Unqualified is `getBill`'s own default, so the locator resolves the way
      // the client that produced this record would. Guessing a session here
      // would be the same fabrication as guessing a URL.
      const h = captureHandlers({ tier: 'builder' })
      mocks.getBill.mockResolvedValue({ bill_id: 'HB1001', pdf_url: null } as any)
      expect(provenance(await h.get_bill(ANY_ARGS, {}))[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/HB1001',
      })
    })

    it('qualifies the votes path from the vote ROW, not the call args', async () => {
      const h = captureHandlers({ tier: 'builder' })
      // The caller asked for HB1001 with no session; the ROW says 2025R. The
      // row wins, because the row is the evidence.
      mocks.getLegislatorVotes.mockResolvedValue({
        votes: [
          { vote_id: 'v9', bill_id: 'HB1001', session_code: '2025R', source_url: null },
          { vote_id: 'v10', bill_id: 'HB1001', source_url: null },
        ],
      } as any)
      const entries = provenance(await h.get_legislator_votes(ANY_ARGS, {}))
      expect(entries[0].locator.path).toBe('/api/bills/HB1001/votes?session_code=2025R')
      expect(entries[1].locator.path).toBe('/api/bills/HB1001/votes')
    })
  })

  /* ── The fabricated-timestamp guard ─────────────────────────────────────── */
  it('never anchors a transcript at a start_ms the record did not state', async () => {
    // `?? 0` here would claim the cited moment is at the very start of the
    // hearing — a positive assertion the record never made.
    const h = captureHandlers({ tier: 'builder' })
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'h-1',
      title: 'Public Health',
      date: '2026-06-01',
      video_url: 'https://media.example.com/h-1.mp4',
      segments: [{ idx: 0, start_ms: null, end_ms: 413000, text: 'a real quote' }],
    } as any)
    const entries = provenance(await h.get_hearing_transcript(ANY_ARGS, {}))
    expect(entries).toEqual([
      {
        source_id: 'h-1',
        source_type: 'hearing',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('usable start_ms'),
      },
      // The deferred hearing header rides EVERY available:true branch, this one
      // included — the invariant the code holds is the invariant asserted.
      {
        source_id: 'h-1#hearing_header',
        source_type: 'hearing',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('Deferred, not inferred'),
      },
    ])
    // Specifically: not a transcript entry anchored at zero.
    expect(entries[0].start_ms).toBeUndefined()
  })

  it('anchors at the first segment that HAS a timestamp, not segment[0]', async () => {
    // One untimed leading segment is not a reason to call a fully transcribed
    // hearing unanchorable — the anchor just sits a little later, and it is
    // still a timestamp the record actually stated.
    const h = captureHandlers({ tier: 'builder' })
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'h-1',
      title: 'Public Health',
      date: '2026-06-01',
      video_url: null,
      segments: [
        { idx: 0, start_ms: null, end_ms: null, text: '[recording begins]' },
        { idx: 1, start_ms: 412000, end_ms: 413000, text: 'a real quote' },
      ],
    } as any)
    const entry = provenance(await h.get_hearing_transcript(ANY_ARGS, {}))[0]
    expect(entry.source_type).toBe('transcript')
    expect(entry.start_ms).toBe(412000)
    expect(entry.source_id).toBe('h-1:412000')
  })

  it('still anchors at a genuine start_ms of 0', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'h-1',
      title: 'Public Health',
      date: '2026-06-01',
      video_url: null,
      segments: [{ idx: 0, start_ms: 0, end_ms: 900, text: 'call to order' }],
    } as any)
    const entry = provenance(await h.get_hearing_transcript(ANY_ARGS, {}))[0]
    expect(entry.source_type).toBe('transcript')
    expect(entry.start_ms).toBe(0)
  })

  /* ── get_recent_changes: substrate-supplied evidence + unique ids ────────── */
  describe('get_recent_changes prefers the evidence the substrate returned', () => {
    function events(rows: Array<Record<string, unknown>>) {
      mocks.listDiffEvents.mockResolvedValue({
        events: rows,
        next_cursor: '',
        has_more: false,
      } as any)
    }

    it('prefers the substrate-supplied platform_bill_api over a composed path', async () => {
      const h = captureHandlers({ tier: 'builder', meToken: 't' })
      events([
        {
          id: 'e1',
          seq: 1,
          event_type: 'vote_recorded',
          bill: { bill_id: 'HB1001', session_code: '2025R' },
          payload: {},
          created_at: '2026-05-30T10:00:00Z',
          source_links: {
            arkleg_bill_url: null,
            // Deliberately NOT what we would compose — proves the substrate's
            // own answer is what gets cited.
            platform_bill_api: '/api/bills/uuid-abc?session_code=2025R',
          },
        },
      ])
      expect(provenance(await h.get_recent_changes({}, {}))[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/uuid-abc?session_code=2025R',
      })
    })

    it('reduces a FULL platform_bill_api URL to its path, never a url locator', async () => {
      // An absolute API URL is infra, not a public citation: a customer cannot
      // open it and it moves when the service moves.
      const h = captureHandlers({ tier: 'builder', meToken: 't' })
      events([
        {
          id: 'e1',
          seq: 1,
          event_type: 'status_changed',
          bill: { bill_id: 'HB1001', session_code: '2025R' },
          payload: {},
          created_at: '2026-05-30T10:00:00Z',
          source_links: {
            arkleg_bill_url: null,
            platform_bill_api:
              'http://localhost:3001/api/bills/HB1001?session_code=2025R',
          },
        },
      ])
      const locator = provenance(await h.get_recent_changes({}, {}))[0].locator
      expect(locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/HB1001?session_code=2025R',
      })
      expect(JSON.stringify(locator)).not.toContain('http')
    })

    it('falls back to the composed, session-qualified path when nothing is supplied', async () => {
      const h = captureHandlers({ tier: 'builder', meToken: 't' })
      events([
        {
          id: 'e1',
          seq: 1,
          event_type: 'status_changed',
          bill: { bill_id: 'HB1001', session_code: '2025R' },
          payload: {},
          created_at: '2026-05-30T10:00:00Z',
          source_links: { arkleg_bill_url: null, platform_bill_api: '' },
        },
      ])
      expect(provenance(await h.get_recent_changes({}, {}))[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/HB1001?session_code=2025R',
      })
    })

    it('gives colliding (bill, type, time) events DISTINCT source_ids', async () => {
      // The triple is descriptive, not unique — two amendments filed on one bill
      // in the same poll produce identical triples, and two entries sharing a
      // source_id collapse in any client that keys citations by id.
      const h = captureHandlers({ tier: 'builder', meToken: 't' })
      const row = {
        id: 'e1',
        seq: 1,
        event_type: 'amendment_filed',
        bill: { bill_id: 'HB1001', session_code: '2025R' },
        payload: {},
        created_at: '2026-05-30T10:00:00Z',
        source_links: { arkleg_bill_url: null, platform_bill_api: '/api/bills/HB1001' },
      }
      events([{ ...row }, { ...row, seq: 2 }])
      const ids = provenance(await h.get_recent_changes({}, {})).map((e) => e.source_id)
      expect(ids).toHaveLength(2)
      expect(new Set(ids).size).toBe(2)
      for (const id of ids) expect(id).toContain('HB1001:amendment_filed')
    })

    it('refuses a platform_bill_api on a FOREIGN origin instead of stripping its host', async () => {
      // Keeping only the pathname would re-present someone else's path as a
      // record on our substrate — the same laundering the protocol-relative
      // guard already refuses, just spelled with a scheme.
      const h = captureHandlers({ tier: 'builder', meToken: 't' })
      events([
        {
          id: 'e1',
          seq: 1,
          event_type: 'status_changed',
          bill: { bill_id: 'HB1001', session_code: '2025R' },
          payload: {},
          created_at: '2026-05-30T10:00:00Z',
          source_links: {
            arkleg_bill_url: null,
            platform_bill_api: 'https://evil.example/api/bills/HB9999',
          },
        },
      ])
      // Falls back to the composed path for the bill the RECORD names.
      expect(provenance(await h.get_recent_changes({}, {}))[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/HB1001?session_code=2025R',
      })
    })

    it('refuses an API-root platform_bill_api that names no record', async () => {
      // `/` is not a record path, and accepting it would let it preempt the
      // correct composed bill path.
      const h = captureHandlers({ tier: 'builder', meToken: 't' })
      events([
        {
          id: 'e1',
          seq: 1,
          event_type: 'status_changed',
          bill: { bill_id: 'HB1001', session_code: '2025R' },
          payload: {},
          created_at: '2026-05-30T10:00:00Z',
          source_links: { arkleg_bill_url: null, platform_bill_api: '/' },
        },
      ])
      expect(provenance(await h.get_recent_changes({}, {}))[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/bills/HB1001?session_code=2025R',
      })
    })
  })

  it('reports a recorded hearing whose transcript is not READY as unavailable', async () => {
    // `has_transcript` alone is not readiness: a `pending`/`failed` ingest has
    // no transcript to read, and its media path 404s. A locator that 404s is
    // worse than saying plainly that nothing is openable yet.
    const h = captureHandlers({ tier: 'builder' })
    mocks.listMediaHearings.mockResolvedValue({
      total: 2,
      hearings: [
        { hearing_id: 'h-ready', title: 'A', date: '2026-06-01', has_transcript: true, ingest_status: 'matched' },
        { hearing_id: 'h-pending', title: 'B', date: '2026-06-02', has_transcript: true, ingest_status: 'pending' },
      ],
    } as any)
    const entries = provenance(await h.list_recent_hearings(ANY_ARGS, {}))
    expect(entries[0]).toMatchObject({ source_id: 'h-ready', locator: { kind: 'substrate_path' } })
    expect(entries[1]).toMatchObject({
      source_id: 'h-pending',
      locator: null,
      provenance_status: 'unavailable',
    })
  })

  it('cites a provisional live-capture transcript as openable and says it is provisional', async () => {
    // A hearing the live service heard is readable as soon as it ends. Its row is
    // 'provisional', or 'downloaded' once the archive lands but before the handoff
    // replaces the text; either way the transcript read serves it.
    const h = captureHandlers({ tier: 'builder' })
    mocks.listMediaHearings.mockResolvedValue({
      total: 2,
      hearings: [
        { hearing_id: 'h-live', title: 'A', date: '2026-11-17', has_transcript: true, ingest_status: 'provisional', transcript_provisional: true },
        { hearing_id: 'h-adopted', title: 'B', date: '2026-11-17', has_transcript: true, ingest_status: 'downloaded', transcript_provisional: true },
      ],
    } as any)
    const res = await h.list_recent_hearings(ANY_ARGS, {})
    expect(payload(res).hearings.map((r: any) => r.transcript_provisional)).toEqual([true, true])
    for (const [i, id] of ['h-live', 'h-adopted'].entries()) {
      expect(provenance(res)[i]).toMatchObject({ source_id: id, locator: { kind: 'substrate_path' } })
    }

    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'h-live',
      arkleg_hearing_id: 'live-sliq-34546',
      sliq_content_id: '34546',
      title: 'House Organizational Meeting',
      date: '2026-11-17',
      video_url: null,
      audio_url: null,
      duration_ms: null,
      ingest_status: 'provisional',
      transcript_provisional: true,
      segment_count: 1,
      segments: [{ idx: 0, start_ms: 0, end_ms: 4000, text: 'Call the meeting to order.', diarization_label: null, speaker: null }],
    } as any)
    const t = payload(await h.get_hearing_transcript({ hearing_id: 'h-live' }, {}))
    expect(t).toMatchObject({
      available: true,
      ingest_status: 'provisional',
      transcript_provisional: true,
      provisional: PROVISIONAL_TRANSCRIPT_NOTE,
      video_url: null,
      audio_url: null,
    })
    expect(t.segments[0]).not.toHaveProperty('speaker_display_name')
  })

  it('omits transcript_provisional and the note when the media API does not report it', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.listMediaHearings.mockResolvedValue({
      total: 1,
      hearings: [{ hearing_id: 'h-old', title: 'A', date: '2026-06-01', has_transcript: true, ingest_status: 'matched' }],
    } as any)
    expect(payload(await h.list_recent_hearings(ANY_ARGS, {})).hearings[0]).not.toHaveProperty(
      'transcript_provisional',
    )
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'h-old', arkleg_hearing_id: 'a', title: 'A', date: '2026-06-01',
      video_url: 'v', audio_url: 'a', duration_ms: 1, ingest_status: 'matched', segment_count: 1,
      segments: [{ idx: 0, start_ms: 0, end_ms: 1, text: 'x', diarization_label: 'A' }],
    } as any)
    const t = payload(await h.get_hearing_transcript({ hearing_id: 'h-old' }, {}))
    expect(t).not.toHaveProperty('transcript_provisional')
    expect(t).not.toHaveProperty('provisional')
  })

  it('gives two quotes at the same timestamp in one hearing DISTINCT source_ids', async () => {
    // (hearing_id, start_ms) reads unique but is not: overlapping or interjected
    // turns share a start_ms, and two entries on one id collapse in an id-keyed
    // client — the collision this contract refuses everywhere else.
    const h = captureHandlers({ tier: 'builder' })
    const hit = {
      hearing_id: 'h-1',
      hearing_title: 'Public Health',
      hearing_date: '2026-06-01',
      start_ms: 412000,
      end_ms: 413000,
      text: 'a real quote',
      confidence: 0.9,
      source_method: 'voice_match',
    }
    mocks.searchTranscripts.mockResolvedValue({
      query: 'q',
      total: 2,
      hits: [{ ...hit, segment_idx: 3 }, { ...hit, segment_idx: 4, text: 'interjection' }],
    } as any)
    const ids = provenance(await h.search_transcripts({ q: 'q' }, {})).map((e) => e.source_id)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(id).toContain('h-1:412000')
  })

  it('keeps the hearing reference when a transcript hit has no usable start_ms', async () => {
    // The hearing is a real, citable record. Reporting "carries no hearing_id"
    // would throw away a reference the response actually made.
    const h = captureHandlers({ tier: 'builder' })
    mocks.searchTranscripts.mockResolvedValue({
      query: 'q',
      total: 1,
      hits: [
        {
          hearing_id: 'h-1',
          hearing_title: 'Public Health',
          hearing_date: '2026-06-01',
          segment_idx: 3,
          start_ms: null,
          end_ms: null,
          text: 'a real quote',
          confidence: 0.9,
          source_method: 'voice_match',
        },
      ],
    } as any)
    const entry = provenance(await h.search_transcripts({ q: 'q' }, {}))[0]
    expect(entry).toEqual({
      source_id: 'h-1',
      source_type: 'hearing',
      locator: {
        kind: 'substrate_path',
        system: 'media',
        path: '/api/modules/media/hearings/h-1/transcript',
      },
    })
  })

  it('cites a measure an anomaly names TWICE only once', async () => {
    // `{anomaly}:{bill}` is identical on both mentions, and one would silently
    // overwrite the other in an id-keyed client.
    const h = captureHandlers({ tier: 'builder' })
    mocks.listAnomalies.mockResolvedValue([
      {
        id: 'anom-77',
        rule: 'cosponsor_cluster',
        bills: [
          { bill_id: 'HB1001', session_code: '2025R' },
          { bill_id: 'HB1001', session_code: '2025R' },
        ],
        explainer: 'why',
      },
    ] as any)
    const entries = provenance(await h.get_anomalies(ANY_ARGS, {}))
    expect(entries).toHaveLength(1)
    expect(entries[0].source_id).toBe('anom-77:HB1001')
  })

  it('cites EVERY bill an anomaly references, not just the first', async () => {
    // A cosponsor_cluster / voted_against_own_caucus row routinely names several
    // measures; citing bills[0] alone left the rest unverifiable while looking
    // fully cited.
    const h = captureHandlers({ tier: 'builder' })
    mocks.listAnomalies.mockResolvedValue([
      {
        id: 'anom-77',
        rule: 'cosponsor_cluster',
        bills: [
          { bill_id: 'HB1001', session_code: '2025R' },
          { bill_id: 'SB0042', session_code: '2025R' },
        ],
        explainer: 'why',
      },
    ] as any)
    const entries = provenance(await h.get_anomalies(ANY_ARGS, {}))
    expect(entries).toEqual([
      {
        source_id: 'anom-77:HB1001',
        source_type: 'anomaly',
        locator: {
          kind: 'substrate_path',
          system: 'platform',
          path: '/api/bills/HB1001?session_code=2025R',
        },
      },
      {
        source_id: 'anom-77:SB0042',
        source_type: 'anomaly',
        locator: {
          kind: 'substrate_path',
          system: 'platform',
          path: '/api/bills/SB0042?session_code=2025R',
        },
      },
    ])
  })
})

describe('neutrality guardrail: get_legislator_quotes requires a resolved id, not a name', () => {
  const quotesDef = TOOL_DEFS.find((t) => t.name === 'get_legislator_quotes')!
  const resolveDef = TOOL_DEFS.find((t) => t.name === 'resolve_legislator')!

  it('get_legislator_quotes takes legislator_id and not name', () => {
    const schema = z.object(quotesDef.inputSchema)
    expect(quotesDef.inputSchema).toHaveProperty('legislator_id')
    expect(quotesDef.inputSchema).not.toHaveProperty('name')
    expect(schema.safeParse({ name: 'Jim Wooten' }).success).toBe(false)
    expect(schema.safeParse({ legislator_id: 'uuid-1' }).success).toBe(true)
  })

  it('resolve_legislator is the name->id entrypoint', () => {
    expect(resolveDef.inputSchema).toHaveProperty('name')
  })
})

describe('bill tools', () => {
  it('search_bills maps params through to listBills', async () => {
    const h = captureHandlers()
    mocks.listBills.mockResolvedValue({ total: 1, limit: 50, offset: 0, bills: [] } as any)
    await h.search_bills({ q: 'pbm', chamber: 'S', limit: 10 }, {})
    expect(mocks.listBills).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'pbm', chamber: 'S', limit: 10 }),
      undefined,
    )
  })

  it('get_bill resolves a measure number with optional session', async () => {
    const h = captureHandlers()
    mocks.getBill.mockResolvedValue({ bill_id: 'HB1001' } as any)
    const res = await h.get_bill({ bill_id: 'HB1001', session_code: '2025R' }, {})
    expect(mocks.getBill).toHaveBeenCalledWith('HB1001', '2025R', undefined, undefined)
    expect(payload(res).bill_id).toBe('HB1001')
  })

  it('get_bill_votes returns the roll-call payload', async () => {
    const h = captureHandlers()
    mocks.getBillVotes.mockResolvedValue({ votes: [{ vote_id: 'v1', yeas: 20, nays: 10 }] } as any)
    const res = await h.get_bill_votes({ bill_id: 'HB1001' }, {})
    expect(payload(res).votes[0].vote_id).toBe('v1')
  })
})

/**
 * Story 3.3: the `amendments` scope's tool.
 *
 * Two things are being proved here, and they are the whole point of the story.
 * First, that a real redline comes back with a citable entry PER COMPARED
 * DOCUMENT — a diff cites two documents, not one measure. Second, and more
 * important, that every way of NOT having a diff is an explicit, reasoned
 * answer: the substrate's own unavailable envelope relayed verbatim, and an
 * available-but-empty segment list converted rather than passed on. An empty
 * diff reads to a human as "nothing changed", which is a claim about the bill
 * that nobody made.
 */
describe('get_bill_version_diff (amendments scope, story 3.3)', () => {
  const VERSION = (docId: number, label: string, urls: { pdf?: string | null; source?: string | null } = {}) => ({
    doc_id: docId,
    version_label: label,
    filed_date: '2025-01-15',
    pdf_url: urls.pdf === undefined ? `https://www.arkleg.state.ar.us/${label}.pdf` : urls.pdf,
    source_url: urls.source === undefined ? `https://www.arkleg.state.ar.us/${label}.pdf` : urls.source,
    retrieved_at: '2025-01-16T00:00:00Z',
    char_count: 900,
  })
  const SEGMENTS = [{ op: 'insert', old_lines: [], new_lines: ['EMERGENCY CLAUSE'] }]
  const SUMMARY = { added: 4, removed: 1, changed: 2, unchanged: 310, changed_pct: 2.2 }

  const available = (over: Record<string, unknown> = {}) => ({
    available: true,
    reason: null,
    message: null,
    from_version: VERSION(12, 'Introduced'),
    to_version: VERSION(19, 'Engrossed'),
    summary: SUMMARY,
    segments: SEGMENTS,
    ...over,
  })

  const ARGS = { bill_id: 'HB1001', session_code: '2025R', from_doc: 12, to_doc: 19 }

  it('passes the pair through and echoes the request onto the result', async () => {
    mocks.getBillDiff.mockResolvedValue(available() as any)
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})

    // Positional signature: (billId, fromDoc, toDoc, sessionCode, signal).
    expect(mocks.getBillDiff).toHaveBeenCalledWith('HB1001', 12, 19, '2025R', undefined)
    const p = payload(res)
    expect(p).toMatchObject({
      bill_id: 'HB1001',
      session_code: '2025R',
      from_doc: 12,
      to_doc: 19,
      available: true,
    })
    // The substrate's structured redline is relayed, not reshaped.
    expect(p.summary).toEqual(SUMMARY)
    expect(p.segments).toEqual(SEGMENTS)
  })

  it('cites one bill_version entry per compared document, by its stored PDF', async () => {
    mocks.getBillDiff.mockResolvedValue(available() as any)
    const h = captureHandlers()
    expect(provenance(await h.get_bill_version_diff(ARGS, {}))).toEqual([
      {
        source_id: 'doc:12',
        source_type: 'bill_version',
        locator: { kind: 'url', url: 'https://www.arkleg.state.ar.us/Introduced.pdf' },
      },
      {
        source_id: 'doc:19',
        source_type: 'bill_version',
        locator: { kind: 'url', url: 'https://www.arkleg.state.ar.us/Engrossed.pdf' },
      },
    ])
  })

  it('falls back to the recorded fetch url when a side has no stored pdf_url', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({
        from_version: VERSION(12, 'Introduced', {
          pdf: null,
          source: 'https://www.arkleg.state.ar.us/fetched/12.pdf',
        }),
      }) as any,
    )
    const h = captureHandlers()
    const entries = provenance(await h.get_bill_version_diff(ARGS, {}))
    expect(entries[0].locator).toEqual({
      kind: 'url',
      url: 'https://www.arkleg.state.ar.us/fetched/12.pdf',
    })
    // The other side is untouched.
    expect(entries[1].locator.kind).toBe('url')
  })

  /**
   * The AD-21 case. The diff response does not repeat the measure number, and the
   * `bill_id` the CALLER passed is not evidence — so a side with no stored link
   * says so instead of pointing at a composed record path.
   */
  it('reports a side with neither url as unavailable, and still cites the other', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({ from_version: VERSION(12, 'Introduced', { pdf: null, source: null }) }) as any,
    )
    const h = captureHandlers()
    const entries = provenance(await h.get_bill_version_diff(ARGS, {}))
    expect(entries[0]).toEqual({
      source_id: 'doc:12',
      source_type: 'bill_version',
      locator: null,
      provenance_status: 'unavailable',
      reason: expect.stringContaining('neither a stored ArkLeg PDF link'),
    })
    expect(JSON.stringify(entries[0])).not.toContain('HB1001')
    expect(entries[1].locator.kind).toBe('url')
  })

  it('names the position, not an invented id, when a side carries no doc_id', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({ to_version: { version_label: 'Engrossed', pdf_url: null, source_url: null } }) as any,
    )
    const h = captureHandlers()
    const entries = provenance(await h.get_bill_version_diff(ARGS, {}))
    expect(entries[1]).toMatchObject({
      source_id: 'get_bill_version_diff#1',
      source_type: 'bill_version',
      locator: null,
      provenance_status: 'unavailable',
      reason: expect.stringContaining('doc_id'),
    })
    // NOT `doc:19` — the id in the ARGS is the caller's claim, not the record's.
    expect(entries[1].source_id).not.toBe('doc:19')
  })

  it.each([
    ['version_not_found', 'No stored version for doc_id=19'],
    ['text_not_extracted', 'No extracted text for version doc_id=19'],
    ['text_extract_failed', 'Text extraction failed for version doc_id=19'],
    ['text_empty', 'Version doc_id=19 has no extractable text'],
    ['same_version', 'from_doc and to_doc are the same version (doc_id=12)'],
  ])('relays the substrate unavailable reason %s verbatim, with no diff payload', async (reason, message) => {
    mocks.getBillDiff.mockResolvedValue({
      available: false,
      reason,
      message,
      from_version: null,
      to_version: null,
      summary: null,
      segments: null,
    } as any)
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})

    // Unavailability is a SUCCESSFUL result, not a tool failure.
    expect(res.isError).toBeFalsy()
    const p = payload(res)
    expect(p).toMatchObject({ available: false, reason, message, from_doc: 12, to_doc: 19 })
    expect(p.summary).toBeNull()
    // Never `[]`: an empty segment list reads as "nothing changed".
    expect(p.segments).toBeNull()

    // Exactly ONE entry, naming the pair that could not be compared and quoting
    // the substrate's own explanation. No locator is claimed.
    expect(provenance(res)).toEqual([
      {
        source_id: 'doc:12->doc:19',
        source_type: 'bill_version',
        locator: null,
        provenance_status: 'unavailable',
        reason: message,
      },
    ])
  })

  it('supplies a sentence for a reason code the substrate sent without a message', async () => {
    mocks.getBillDiff.mockResolvedValue({
      available: false,
      reason: 'text_empty',
      message: null,
      summary: null,
      segments: null,
    } as any)
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})
    expect(payload(res).message).toMatch(/no extractable text/i)
    expect(provenance(res)[0].reason).toMatch(/no extractable text/i)
  })

  /**
   * The load-bearing conversion. The substrate's contract says an available diff
   * always carries a payload, so `segments: []` is an anomaly — and reporting it
   * as a clean success would render as "no differences between these versions",
   * a claim about the bill that no comparison produced.
   */
  it('converts an available-but-empty segment list into an explicit unavailable', async () => {
    mocks.getBillDiff.mockResolvedValue(available({ segments: [] }) as any)
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})

    const p = payload(res)
    expect(p.available).toBe(false)
    // Not one of the substrate's five enumerated facts.
    expect(p.reason).toBeNull()
    expect(p.message).toMatch(/no diff segments/i)
    expect(p.message).toMatch(/NOT a statement that the two versions are identical/i)
    expect(p.summary).toBeNull()
    expect(p.segments).toBeNull()
    // The pair entry carries the reason the COMPARISON failed; the two sides the
    // substrate DID resolve still ride on the payload with their stored ArkLeg
    // links, so they are cited on their own terms. An uncited URL inside a result
    // whose provenance says "nothing to cite" is the contradiction the envelope
    // exists to prevent.
    const entries = provenance(res)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({ provenance_status: 'unavailable' })
    expect(entries.slice(1).map((e) => e.source_id)).toEqual(['doc:12', 'doc:19'])
    expect(entries.slice(1).every((e) => e.locator?.kind === 'url')).toBe(true)
  })

  it('cites nothing but the pair when the substrate resolved neither side', async () => {
    mocks.getBillDiff.mockResolvedValue({
      available: false,
      reason: 'version_not_found',
      message: 'No stored version with doc_id 19.',
      from_version: null,
      to_version: null,
      summary: null,
      segments: null,
    } as any)
    const h = captureHandlers()
    const entries = provenance(await h.get_bill_version_diff(ARGS, {}))
    expect(entries).toEqual([
      {
        source_id: 'doc:12->doc:19',
        source_type: 'bill_version',
        locator: null,
        provenance_status: 'unavailable',
        reason: 'No stored version with doc_id 19.',
      },
    ])
  })

  it('pins message null on a delivered redline', async () => {
    // A caveat sentence riding on a diff the caller DID receive reads as a
    // warning about that diff. `message` travels with `reason`, or not at all.
    mocks.getBillDiff.mockResolvedValue(available({ message: 'stale cache note' }) as any)
    const h = captureHandlers()
    const p = payload(await h.get_bill_version_diff(ARGS, {}))
    expect(p.available).toBe(true)
    expect(p.message).toBeNull()
    expect(p.reason).toBeNull()
  })

  it('survives a 200 with a null body instead of failing the call', async () => {
    mocks.getBillDiff.mockResolvedValue(null as any)
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})
    expect(res.isError).toBeFalsy()
    const p = payload(res)
    // The echo still says which pair was asked for, and nothing claims a diff.
    expect(p).toMatchObject({ bill_id: 'HB1001', from_doc: 12, to_doc: 19, available: false })
    expect(p.summary).toBeNull()
    expect(provenance(res)[0].provenance_status).toBe('unavailable')
  })

  it('refuses to cite doc:0 — a zero doc_id is a missing id wearing a number', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({ from_version: { ...VERSION(12, 'Introduced'), doc_id: 0 } }) as any,
    )
    const h = captureHandlers()
    const entries = provenance(await h.get_bill_version_diff(ARGS, {}))
    expect(entries[0].source_id).toBe('get_bill_version_diff#0')
    expect(entries[0].provenance_status).toBe('unavailable')
    expect(entries[1].source_id).toBe('doc:19')
  })

  it('treats a payload-less "available" envelope as unavailable rather than crashing', async () => {
    // The shape an older platform-api deploy could still produce.
    mocks.getBillDiff.mockResolvedValue({ available: true, summary: null, segments: null } as any)
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})
    expect(res.isError).toBeFalsy()
    expect(payload(res).available).toBe(false)
    expect(payload(res).message).toMatch(/no diff payload/i)
  })

  /**
   * An unknown bill 404s in the client. That stays a metered tool FAILURE, exactly
   * like `get_bill` — swallowing it into `available: false` would tell the caller
   * "we cannot diff these versions" when the truth is "we never found the bill".
   */
  it('lets a thrown substrate error stay a tool failure, not a fake unavailable diff', async () => {
    mocks.getBillDiff.mockRejectedValue(new Error('platform-api 404: Bill ZZ9999 not found'))
    const settled: Array<unknown> = []
    const h = captureHandlers({ onCallSettled: (i) => void settled.push(i) })
    const res = await h.get_bill_version_diff({ ...ARGS, bill_id: 'ZZ9999' }, {})

    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Tool "get_bill_version_diff" failed')
    expect(res.content[0].text).toContain('Bill ZZ9999 not found')
    expect(settled).toEqual([
      {
        tool: 'get_bill_version_diff',
        scope: 'amendments',
        outcome: 'rejected',
        errorCode: 'service_unavailable',
      },
    ])
  })

  /**
   * A metered success carrying real redline lines and NOT ONE citable document
   * is the single state the AD-9 envelope exists to make impossible. If the
   * substrate identified neither side, the honest answer is not "here is the
   * redline" — so this converts rather than shipping two `unavailable` entries
   * underneath a delivered diff.
   */
  it('refuses to deliver a redline when neither compared version was identified', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({ from_version: null, to_version: null }) as any,
    )
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})

    const p = payload(res)
    expect(p.available).toBe(false)
    expect(p.message).toMatch(/identified neither compared version/i)
    expect(p.summary).toBeNull()
    expect(p.segments).toBeNull()
    expect(provenance(res)).toEqual([
      {
        source_id: 'doc:12->doc:19',
        source_type: 'bill_version',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('identified neither compared version'),
      },
    ])
  })

  /**
   * Two entries under ONE `source_id` silently collapse in any client that keys
   * citations by id — the exact collision the `bill_version` type was added to
   * prevent. Both sides carrying one doc_id is a substrate anomaly (`same_version`
   * is supposed to be an unavailable REASON), so it cites the one document once.
   */
  it('emits a single entry when both sides resolve to the same document', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({ to_version: VERSION(12, 'Introduced') }) as any,
    )
    const h = captureHandlers()
    const entries = provenance(await h.get_bill_version_diff(ARGS, {}))
    expect(entries).toHaveLength(1)
    expect(entries[0].source_id).toBe('doc:12')
  })

  /**
   * The pair entry's fallback id must not be `#0`, which is what an unidentified
   * FROM side already answers to. Same array, same key — one of the two would be
   * dropped by a client keying on `source_id`.
   */
  it('gives the pair entry an id that cannot collide with an unidentified side', async () => {
    // No readable from_doc/to_doc on the payload: the run branch echoes them, so
    // this is reached by calling the extractor directly with a hand-built record.
    const def = TOOL_DEFS.find((d) => d.name === 'get_bill_version_diff')!
    const entries = def.provenance!({
      available: false,
      reason: null,
      message: 'No redline.',
      from_version: { version_label: 'Introduced' },
      to_version: null,
    })
    const ids = entries.map((e) => e.source_id)
    expect(ids).toContain('get_bill_version_diff#pair')
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('carries no tier check of its own — the pipeline gates it (AD-8)', () => {
    const def = TOOL_DEFS.find((d) => d.name === 'get_bill_version_diff')!
    expect(def.scope).toBe('amendments')
    // The gate is a pipeline concern (`registerStatelegTools`), so the handler
    // must contain no tier logic of its own — a tool that gated itself would
    // double-gate paid scopes and drift from the one authoritative mapping.
    const src = def.run.toString()
    for (const forbidden of ['scope_not_in_tier', 'tierAllowsScope', 'ctx.tier']) {
      expect(src, `run must not mention ${forbidden}`).not.toContain(forbidden)
    }
  })

  it('declares both doc ids as REQUIRED integers (the substrate 422s otherwise)', () => {
    const def = TOOL_DEFS.find((d) => d.name === 'get_bill_version_diff')!
    for (const key of ['from_doc', 'to_doc'] as const) {
      const schema = def.inputSchema[key] as unknown as z.ZodType
      expect(schema.safeParse(undefined).success, `${key} must be required`).toBe(false)
      expect(schema.safeParse(1.5).success, `${key} must be an integer`).toBe(false)
      expect(schema.safeParse(0).success, `${key} must be positive`).toBe(false)
      expect(schema.safeParse(2147483648).success, `${key} must fit int32`).toBe(false)
      expect(schema.safeParse(19).success, `${key} accepts a real doc_id`).toBe(true)
    }
  })

  it('tells the model plainly that an unavailable diff is an answer, never a gap to fill', () => {
    const def = TOOL_DEFS.find((d) => d.name === 'get_bill_version_diff')!
    expect(def.description).toMatch(/available/i)
    expect(def.description).toMatch(/nothing changed/i)
    // And that the surface is PAID. The description is the only tier-relevant
    // text the calling model ever reads (the doc guide is for humans), so
    // without it a free credential retries a billing refusal on a loop.
    expect(def.description).toMatch(/amendments/)
    expect(def.description).toMatch(/scope_not_in_tier/)
    // …and that ORDER is load-bearing, since passing the pair backwards is the
    // one wrong answer this tool produces without any visible symptom.
    expect(def.description).toMatch(/pair_order_warning/)
  })

  /**
   * `asRecord` asked whether a side was PRESENT; `diffVersionEntry` asks whether
   * it is IDENTIFIED (`doc_id >= 1`). Two present-but-unidentified refs therefore
   * slipped through the guard above and shipped a metered `available: true`
   * carrying real redline lines with two `unavailable` provenance entries and
   * nothing citable — the exact state the previous branch was written to close.
   */
  it('refuses a redline when both sides are present objects with no usable doc_id', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({
        from_version: { ...VERSION(12, 'Introduced'), doc_id: 0 },
        to_version: { ...VERSION(19, 'Engrossed'), doc_id: null },
      }) as any,
    )
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})

    const p = payload(res)
    expect(p.available).toBe(false)
    expect(p.message).toMatch(/identified neither compared version/i)
    expect(p.segments).toBeNull()
    // Nothing openable is claimed, and the sides are NOT cited — they have no id.
    const entries = provenance(res)
    expect(entries.every((e) => e.locator === null)).toBe(true)
    expect(new Set(entries.map((e) => e.source_id)).size).toBe(entries.length)
  })

  /**
   * A blank substrate `message` is not an explanation. `??` kept it and made it
   * the caller's whole account of why there is no redline, while `provenance`
   * reads the same field through `str()` (which rejects blank) and falls back to
   * a real sentence — two rules for "usable message" in one response.
   */
  it('does not relay a blank substrate message as the explanation', async () => {
    mocks.getBillDiff.mockResolvedValue({
      available: false,
      reason: 'text_not_extracted',
      message: '   ',
      from_version: null,
      to_version: null,
      summary: null,
      segments: null,
    } as any)
    const h = captureHandlers()
    const res = await h.get_bill_version_diff(ARGS, {})

    const p = payload(res)
    expect(p.message).toMatch(/has not extracted the text/i)
    // The payload and the provenance entry now agree on the reason.
    expect(provenance(res)[0].reason).toBe(p.message)
  })

  /**
   * An unavailable envelope still carries whatever refs the substrate sent, and
   * `same_version` means both sides ARE one document — so the side entries need
   * the same dedupe the available branch already applies.
   */
  it('cites one document once on an unavailable diff whose sides share a doc_id', async () => {
    mocks.getBillDiff.mockResolvedValue({
      available: false,
      reason: 'same_version',
      message: 'Both sides name the same version.',
      from_version: VERSION(12, 'Introduced'),
      to_version: VERSION(12, 'Introduced'),
      summary: null,
      segments: null,
    } as any)
    const h = captureHandlers()
    const entries = provenance(await h.get_bill_version_diff(ARGS, {}))
    expect(entries.map((e) => e.source_id)).toEqual(['doc:12->doc:19', 'doc:12'])
  })

  /**
   * The one wrong answer this tool gives SILENTLY: a reversed pair yields a
   * correct redline computed backwards, so every added line reads as a struck
   * one. Doc ids are not monotonic, but the substrate's `filed_date`s are, so the
   * ordering is checkable after the fact.
   */
  it('warns when the filed dates say the pair was passed in reverse order', async () => {
    mocks.getBillDiff.mockResolvedValue(
      available({
        from_version: { ...VERSION(19, 'Engrossed'), filed_date: '2025-04-01' },
        to_version: { ...VERSION(12, 'Introduced'), filed_date: '2025-01-15' },
      }) as any,
    )
    const h = captureHandlers()
    const p = payload(await h.get_bill_version_diff(ARGS, {}))
    expect(p.available).toBe(true)
    expect(p.pair_order_warning).toMatch(/computed BACKWARDS/)
  })

  it('stays silent on pair order when the dates agree or one is missing', async () => {
    const h = captureHandlers()
    // Correct order.
    mocks.getBillDiff.mockResolvedValue(
      available({
        from_version: { ...VERSION(12, 'Introduced'), filed_date: '2025-01-15' },
        to_version: { ...VERSION(19, 'Engrossed'), filed_date: '2025-04-01' },
      }) as any,
    )
    expect(payload(await h.get_bill_version_diff(ARGS, {})).pair_order_warning).toBeNull()
    // A missing date says nothing either way, and a warning nobody can act on is
    // worse than none.
    mocks.getBillDiff.mockResolvedValue(
      available({ to_version: { ...VERSION(19, 'Engrossed'), filed_date: null } }) as any,
    )
    expect(payload(await h.get_bill_version_diff(ARGS, {})).pair_order_warning).toBeNull()
  })

  /**
   * `NaN`/`Infinity`/negatives are all typed `number` and all reach a sentence
   * intact — "NaN% changed" is a fabricated claim about the bill in exactly the
   * way a missing counter was.
   */
  it.each([
    ['NaN changed_pct', { ...SUMMARY, changed_pct: Number.NaN }],
    ['infinite counter', { ...SUMMARY, added: Number.POSITIVE_INFINITY }],
    ['negative counter', { ...SUMMARY, removed: -1 }],
  ])('converts an unprintable summary (%s) to unavailable', async (_label, summary) => {
    mocks.getBillDiff.mockResolvedValue(available({ summary }) as any)
    const h = captureHandlers()
    const p = payload(await h.get_bill_version_diff(ARGS, {}))
    expect(p.available).toBe(false)
    expect(p.summary).toBeNull()
    expect(p.segments).toBeNull()
  })

  /**
   * Segments reach a sentence as directly as the counters do — both renderers
   * iterate `old_lines`/`new_lines` — so one malformed element takes the reader's
   * bill page down inside a `useMemo`. The MCP branch would relay it raw.
   */
  it.each([
    ['a null element', [null]],
    ['a segment missing its line arrays', [{ op: 'insert' }]],
  ])('converts an unwalkable segment list (%s) to unavailable', async (_label, segments) => {
    mocks.getBillDiff.mockResolvedValue(available({ segments }) as any)
    const h = captureHandlers()
    const p = payload(await h.get_bill_version_diff(ARGS, {}))
    expect(p.available).toBe(false)
    expect(p.segments).toBeNull()
  })

  it('does not accept a stringy available flag as available', async () => {
    mocks.getBillDiff.mockResolvedValue(available({ available: 'false' }) as any)
    const h = captureHandlers()
    expect(payload(await h.get_bill_version_diff(ARGS, {})).available).toBe(false)
  })

  /**
   * The fallback-sentence table is what a reason code falls back to when the
   * substrate's own `message` is missing. It is annotated against the reason
   * union, but CI does not currently fail on a typecheck error, so coverage is
   * pinned at runtime too: a code with no sentence relays an empty reason.
   */
  it('has a fallback sentence for every substrate unavailable reason', () => {
    const REASONS = [
      'version_not_found',
      'text_not_extracted',
      'text_extract_failed',
      'text_empty',
      'same_version',
    ]
    for (const reason of REASONS) {
      expect(DIFF_UNAVAILABLE_SENTENCES[reason], `no sentence for ${reason}`).toEqual(
        expect.stringMatching(/\S/),
      )
    }
    expect(Object.keys(DIFF_UNAVAILABLE_SENTENCES).sort()).toEqual([...REASONS].sort())
    // Null-prototyped, so an inherited Function can never be relayed as a reason.
    expect(DIFF_UNAVAILABLE_SENTENCES['constructor']).toBeUndefined()
    expect(DIFF_UNAVAILABLE_SENTENCES['toString']).toBeUndefined()
  })
})

describe('legislator tools', () => {
  it('resolve_legislator picks the exact full-name match as best', async () => {
    const h = captureHandlers()
    mocks.listLegislators.mockResolvedValue([
      { id: 'b', full_name: 'Jimmy Woods', chamber: 'H', party: 'R', district: '1' },
      { id: 'a', full_name: 'Jim Wooten', chamber: 'H', party: 'R', district: '2' },
    ] as any)
    const res = payload(await h.resolve_legislator({ name: 'Jim Wooten' }, {}))
    expect(res.best).toBe('a')
    expect(res.match_count).toBe(2)
    expect(res.matches[0]).toHaveProperty('legislator_id')
  })

  it('resolve_legislator falls back to the top match when no exact hit', async () => {
    const h = captureHandlers()
    mocks.listLegislators.mockResolvedValue([
      { id: 'x', full_name: 'Jane Smithers', chamber: 'S', party: 'D', district: '9' },
    ] as any)
    const res = payload(await h.resolve_legislator({ name: 'Smith' }, {}))
    expect(res.best).toBe('x')
  })

  it('get_legislator_sponsored_bills returns bills and count, filtered by session', async () => {
    const h = captureHandlers()
    mocks.getLegislator.mockResolvedValue({
      id: 'a',
      full_name: 'Jim Wooten',
      chamber: 'H',
      party: 'R',
      district: '2',
      bills: [
        { bill_id: 'HB1', session_code: '2025R' },
        { bill_id: 'HB2', session_code: '2023R' },
      ],
    } as any)
    const res = payload(await h.get_legislator_sponsored_bills({ legislator_id: 'a', session_code: '2025R' }, {}))
    expect(res.bill_count).toBe(1)
    expect(res.bills[0].bill_id).toBe('HB1')
  })

  it('get_legislator_votes passes the id + params through', async () => {
    const h = captureHandlers()
    mocks.getLegislatorVotes.mockResolvedValue({ votes: [] } as any)
    await h.get_legislator_votes({ legislator_id: 'a', limit: 50 }, {})
    expect(mocks.getLegislatorVotes).toHaveBeenCalledWith(
      'a',
      expect.objectContaining({ limit: 50 }),
      undefined,
    )
  })
})

/**
 * Story 3.6 — the per-legislator quote reel is RETIRED, not deleted.
 *
 * Retiring rather than deregistering is the whole design: a pinned client that
 * still calls it gets an explained refusal inside the normal envelope instead
 * of an unknown-tool error, and the tool def, its scope and its input schema
 * stay exactly where a `tools/list` consumer expects them.
 */
describe('get_legislator_quotes is retired (story 3.6)', () => {
  it('answers an explicit unavailable object with a reason, on any valid id', async () => {
    const h = captureHandlers()
    const res = await h.get_legislator_quotes({ legislator_id: 'leg-1', limit: 12 }, {})
    expect(res.isError).toBeFalsy()
    const body = payload(res)
    expect(body.available).toBe(false)
    expect(body.reason).toMatch(/hearing-level, never turn-level/i)
    expect(body.reason).toMatch(/search_transcripts/)
    // No empty success: the retired tool never answers with an empty reel.
    expect(body.quotes).toBeUndefined()
    expect(body.quote_count).toBeUndefined()
  })

  it('calls NO substrate client at all', async () => {
    // The point of a network-free retirement: saying no must not cost a read.
    const h = captureHandlers()
    await h.get_legislator_quotes({ legislator_id: 'leg-1' }, {})
    for (const [name, mock] of Object.entries(mocks)) {
      expect(mock, `${name} must not be called by a retired tool`).not.toHaveBeenCalled()
    }
  })

  it('keeps a non-empty provenance array: one unavailable entry (AD-9)', async () => {
    const h = captureHandlers()
    expect(provenance(await h.get_legislator_quotes({ legislator_id: 'leg-1' }, {}))).toEqual([
      {
        source_id: 'get_legislator_quotes#retired',
        source_type: 'legislator',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('hearing-level'),
      },
    ])
  })

  it('stays registered, in the transcripts scope, with its input schema intact', () => {
    const def = TOOL_DEFS.find((d) => d.name === 'get_legislator_quotes')
    expect(def).toBeDefined()
    expect(def!.scope).toBe('transcripts')
    expect(def!.inputSchema).toHaveProperty('legislator_id')
    expect(def!.inputSchema).toHaveProperty('limit')
    // The description has to say so out loud — a model reading `tools/list`
    // must not spend a call discovering the tool no longer works.
    expect(def!.description).toMatch(/retired/i)
  })

  it('names no legislator anywhere in its serialized response', async () => {
    const h = captureHandlers()
    const raw = (await h.get_legislator_quotes({ legislator_id: 'leg-1' }, {})).content[0].text
    expect(raw).not.toMatch(/Wooten|Carver/)
  })
})

/**
 * Story 3.6 — MCP transcript output is timestamped and UNNAMED.
 *
 * Speaker attribution is hearing-level, never turn-level: the substrate proves
 * who held an office or was scheduled to appear, never who spoke in a turn. So
 * every turn-shaped record is projected through an explicit allow-list PICK,
 * and the fixtures below deliberately populate EVERY optional field media-api
 * can serve — including both speaker-name shapes and the AI recap — with
 * recognizable names, so the guards exercise what they claim to guard.
 */
describe('transcripts carry no turn-level speaker identity (story 3.6)', () => {
  /** Names that must never survive the projection, in any field. */
  // Names AND the attribution metadata that only qualifies a name: a
  // reintroduced `source_method` or `external_speaker_id` is the same
  // turn-level claim wearing a different key.
  const NAMES =
    /Wooten|Carver|voice_match|legislator_name|legislator_id|speaker_display_name|external_speaker_id|source_method/

  function transcriptFixture(overrides: Record<string, unknown> = {}) {
    return {
      hearing_id: 'h-1',
      arkleg_hearing_id: 'a1',
      sliq_content_id: 'sliq-9',
      platform_scheduled_meeting_id: 'meet-1',
      jurisdiction: 'AR',
      title: 'Public Health',
      date: '2026-06-01',
      video_url: 'https://media.example.com/h-1.mp4',
      audio_url: null,
      duration_ms: 1000,
      content_duration_ms: 1000,
      ingest_status: 'matched',
      segment_count: 2,
      summary: 'Rep. Jim Wooten presented HB1082; Dr. Ruth Carver testified against it.',
      summary_model: 'claude-sonnet-4-6',
      summary_generated_at: '2026-06-01T18:00:00Z',
      segments: [
        {
          idx: 0,
          start_ms: 412000,
          end_ms: 413000,
          text: 'a real quote',
          diarization_label: 'Speaker A',
          legislator_id: 'leg-1',
          legislator_name: 'Jim Wooten',
          external_speaker_id: null,
          speaker_display_name: 'Rep. Jim Wooten',
          confidence: 0.94,
          source_method: 'voice_match',
          words: [{ text: 'a', start_ms: 412000, end_ms: 412100, confidence: 0.9 }],
        },
        {
          idx: 1,
          start_ms: 414000,
          end_ms: 415000,
          text: 'a witness answer',
          diarization_label: null,
          legislator_id: null,
          legislator_name: null,
          external_speaker_id: 'ext-7',
          speaker_display_name: 'Dr. Ruth Carver',
          confidence: null,
          source_method: 'unknown',
          words: null,
        },
      ],
      ...overrides,
    }
  }

  function withTranscript(overrides: Record<string, unknown> = {}) {
    mocks.resolveHearingTranscript.mockResolvedValue(transcriptFixture(overrides) as any)
    return captureHandlers({ tier: 'builder' })
  }

  it('emits only the allow-listed segment fields', async () => {
    const h = withTranscript()
    const res = payload(
      await h.get_hearing_transcript({ hearing_id: 'h-1', include_words: true }, {}),
    )
    expect(Object.keys(res.segments[0]).sort()).toEqual(
      ['diarization_label', 'end_ms', 'idx', 'start_ms', 'text', 'words'].sort(),
    )
    for (const field of [
      'legislator_id',
      'legislator_name',
      'external_speaker_id',
      'speaker_display_name',
      'confidence',
      'source_method',
    ]) {
      expect(res.segments[0], field).not.toHaveProperty(field)
      expect(res.segments[1], field).not.toHaveProperty(field)
    }
    // Verbatim text and its timing are untouched — that is the product.
    expect(res.segments[0].text).toBe('a real quote')
    expect(res.segments[0].start_ms).toBe(412000)
    expect(res.segments[0].words[0].confidence).toBe(0.9) // ASR word timing stays
  })

  it('allow-lists the nested words too, so a later per-word speaker field cannot ship', async () => {
    const h = withTranscript({
      segments: [
        {
          idx: 0,
          start_ms: 1000,
          end_ms: 2000,
          text: 'a real quote',
          diarization_label: 'Speaker A',
          legislator_id: null,
          legislator_name: null,
          confidence: null,
          source_method: 'unknown',
          words: [
            {
              text: 'a',
              start_ms: 1000,
              end_ms: 1100,
              confidence: 0.9,
              // The field media-api has not added yet. `words` is the one
              // nested array it serves from the same resolver.
              speaker_display_name: 'Rep. Jim Wooten',
            },
          ],
        },
      ],
    })
    const res = await h.get_hearing_transcript({ hearing_id: 'h-1', include_words: true }, {})
    const word = payload(res).segments[0].words[0]
    expect(Object.keys(word).sort()).toEqual(['confidence', 'end_ms', 'start_ms', 'text'].sort())
    expect(res.content[0].text).not.toMatch(NAMES)
  })

  it('omits word timing by default and pages the segments', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      idx: i,
      start_ms: i * 1000,
      end_ms: i * 1000 + 900,
      text: `line ${i}`,
      diarization_label: 'Speaker A',
      words: [{ text: 'line', start_ms: i * 1000, end_ms: i * 1000 + 100, confidence: 0.9 }],
    }))
    const h = withTranscript({ segments: many, segment_count: 5 })
    const first = payload(
      await h.get_hearing_transcript({ hearing_id: 'h-1', max_segments: 2 }, {}),
    )
    expect(first.segments.map((s: any) => s.idx)).toEqual([0, 1])
    expect(first.segments[0]).not.toHaveProperty('words')
    expect(first.page).toEqual({
      start_segment: 0,
      returned: 2,
      total_segments: 5,
      next_start_segment: 2,
      words_included: false,
    })
    const last = payload(
      await h.get_hearing_transcript(
        { hearing_id: 'h-1', start_segment: 4, max_segments: 2 },
        {},
      ),
    )
    expect(last.segments.map((s: any) => s.idx)).toEqual([4])
    expect(last.page.next_start_segment).toBeNull()
  })

  it('normalizes the two fields the substrate may serve as an explicit null', async () => {
    const h = withTranscript()
    const res = payload(await h.get_hearing_transcript({ hearing_id: 'h-1' }, {}))
    // A present label passes through verbatim — it is the only speaker boundary
    // a client has left.
    expect(res.segments[0].diarization_label).toBe('Speaker A')
    // …and an absent one is an OBJECT, never a bare null.
    expect(res.segments[1].diarization_label).toEqual({
      available: false,
      reason: expect.stringContaining('no diarization label'),
    })
    // `words: null` is omitted rather than published as "this turn has no words".
    expect(res.segments[1]).not.toHaveProperty('words')
  })

  it('withholds the AI recap as an availability object, not as a deletion', async () => {
    const h = withTranscript()
    const res = payload(await h.get_hearing_transcript({ hearing_id: 'h-1' }, {}))
    expect(res.summary).toEqual({
      available: false,
      reason: expect.stringContaining('speaker-attributed'),
    })
    expect(res).not.toHaveProperty('summary_model')
    expect(res).not.toHaveProperty('summary_generated_at')
  })

  it('states the deferred hearing header in the result AND in provenance', async () => {
    const h = withTranscript()
    const res = await h.get_hearing_transcript({ hearing_id: 'h-1' }, {})
    expect(payload(res).hearing_header).toEqual({
      available: false,
      reason: expect.stringContaining('Deferred, not inferred'),
    })
    const entries = provenance(res)
    expect(entries[0]).toMatchObject({ source_type: 'transcript', hearing_id: 'h-1' })
    expect(entries[1]).toEqual({
      source_id: 'h-1#hearing_header',
      source_type: 'hearing',
      locator: null,
      provenance_status: 'unavailable',
      reason: expect.stringContaining('roster as of the hearing'),
    })
  })

  it('never derives the header from the present-day roster', async () => {
    // A chair label would have to come from somewhere; the only "somewhere" on
    // hand is today's roster, and AD-21 forbids that. So the legislator client
    // is not consulted at all.
    const h = withTranscript()
    await h.get_hearing_transcript({ hearing_id: 'h-1' }, {})
    expect(mocks.getCommitteeMembers).not.toHaveBeenCalled()
    expect(mocks.listLegislators).not.toHaveBeenCalled()
    expect(mocks.getLegislator).not.toHaveBeenCalled()
  })

  /** The end-to-end guard: the whole serialized response, not one field. */
  it('lets NO legislator name reach the wire, including inside result.summary', async () => {
    const h = withTranscript()
    const raw = (await h.get_hearing_transcript({ hearing_id: 'h-1' }, {})).content[0].text
    expect(raw).not.toMatch(NAMES)
    expect(raw).not.toContain('HB1082') // the recap's bill claim rode in its prose
    expect(raw).not.toContain('claude-sonnet-4-6')
    // …and the guard is reading a real response, not an empty one.
    expect(raw).toContain('a real quote')
  })

  it('leaves the transcript-unavailable branch exactly as it was', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.resolveHearingTranscript.mockRejectedValue(new Error('404'))
    const res = await h.get_hearing_transcript({ hearing_id: 'h-404' }, {})
    expect(payload(res)).toEqual({
      available: false,
      hearing_id: 'h-404',
      reason: expect.stringContaining('not been recorded or transcribed'),
    })
    // ONE entry: an unavailable result has no header to defer.
    expect(provenance(res)).toHaveLength(1)
  })

  it('emits only the allow-listed search-hit fields', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.searchTranscripts.mockResolvedValue({
      query: 'dispensing fee',
      total: 1,
      hits: [
        {
          hearing_id: 'h-1',
          hearing_title: 'Public Health',
          hearing_date: '2026-06-01',
          arkleg_hearing_id: 'a1',
          platform_scheduled_meeting_id: 'meet-1',
          segment_idx: 3,
          start_ms: 412000,
          end_ms: 413000,
          text: 'a real quote',
          legislator_id: 'leg-1',
          legislator_name: 'Jim Wooten',
          confidence: 0.94,
          source_method: 'voice_match',
        },
      ],
    } as any)
    const res = await h.search_transcripts({ q: 'dispensing fee' }, {})
    const hit = payload(res).hits[0]
    expect(Object.keys(hit).sort()).toEqual(
      [
        'arkleg_hearing_id',
        'end_ms',
        'hearing_date',
        'hearing_id',
        'hearing_title',
        'official',
        'platform_scheduled_meeting_id',
        'segment_idx',
        'start_ms',
        'text',
      ].sort(),
    )
    expect(res.content[0].text).not.toMatch(NAMES)
    // The citation still anchors the moment — that is what replaces the name.
    expect(provenance(res)[0]).toMatchObject({ hearing_id: 'h-1', start_ms: 412000 })
  })

  it('drops the recap trio from list_recent_hearings rows but keeps has_summary', async () => {
    const h = captureHandlers({ tier: 'builder' })
    mocks.listMediaHearings.mockResolvedValue({
      total: 1,
      hearings: [
        {
          hearing_id: 'h-1',
          arkleg_hearing_id: 'a1',
          arkleg_hearing_slug: '2026-06-01-house-public-health',
          platform_scheduled_meeting_id: 'meet-1',
          title: 'Public Health',
          date: '2026-06-01',
          ingest_status: 'matched',
          duration_ms: 1000,
          content_duration_ms: 1000,
          segment_count: 1,
          has_transcript: true,
          has_summary: true,
          has_moments: false,
          summary: 'Rep. Jim Wooten presented HB1082.',
          summary_model: 'claude-sonnet-4-6',
          summary_generated_at: '2026-06-01T18:00:00Z',
        },
      ],
    } as any)
    const res = await h.list_recent_hearings({}, {})
    const row = payload(res).hearings[0]
    for (const field of ['summary', 'summary_model', 'summary_generated_at']) {
      expect(row, field).not.toHaveProperty(field)
    }
    // A boolean saying a recap EXISTS is not the recap.
    expect(row.has_summary).toBe(true)
    // The discovery fields a client navigates by all survive.
    expect(row).toMatchObject({
      hearing_id: 'h-1',
      arkleg_hearing_id: 'a1',
      arkleg_hearing_slug: '2026-06-01-house-public-health',
      platform_scheduled_meeting_id: 'meet-1',
      ingest_status: 'matched',
      has_transcript: true,
      official: true,
    })
    expect(res.content[0].text).not.toMatch(NAMES)
  })

  it('omits has_summary / has_moments when the substrate did not report them', async () => {
    // Both flags are optional ONLY for older media-api deployments. Publishing
    // `false` there would state "no recap exists" as a fact nobody asserted —
    // and would contradict get_hearing_ingestion_shape, which omits them.
    const h = captureHandlers({ tier: 'builder' })
    mocks.listMediaHearings.mockResolvedValue({
      total: 1,
      hearings: [
        {
          hearing_id: 'h-2',
          arkleg_hearing_id: 'a2',
          title: 'Judiciary',
          date: '2026-06-02',
          ingest_status: 'matched',
          duration_ms: 1000,
          segment_count: 1,
          has_transcript: true,
        },
      ],
    } as any)
    const row = payload(await h.list_recent_hearings({}, {})).hearings[0]
    expect(row).not.toHaveProperty('has_summary')
    expect(row).not.toHaveProperty('has_moments')
  })

  it('publishes the break as server 3.0.0', () => {
    // Major 3 is the break; 3.1.0 added tools without moving it.
    expect(SERVER_INFO.version.startsWith('3.')).toBe(true)
  })

  it('moved no tool out of the transcripts scope', () => {
    const transcripts = TOOL_DEFS.filter((d) => d.scope === 'transcripts').map((d) => d.name)
    expect(transcripts.sort()).toEqual(
      [
        'get_hearing_transcript',
        'get_legislator_quotes',
        'list_recent_hearings',
        'search_transcripts',
        // Server 3.3.0: joins the scope, names no speaker (member-tools.test.ts).
        'suggest_clip_moments',
      ].sort(),
    )
  })
})

describe('hearing + transcript + anomaly tools', () => {
  it('list_upcoming_hearings forces upcoming=true', async () => {
    const h = captureHandlers()
    mocks.listHearings.mockResolvedValue({ total: 0, limit: 50, offset: 0, hearings: [] } as any)
    await h.list_upcoming_hearings({ chamber: 'H' }, {})
    expect(mocks.listHearings).toHaveBeenCalledWith(
      expect.objectContaining({ upcoming: true, chamber: 'H' }),
      undefined,
    )
  })

  it('get_hearing_agenda calls the platform hearing endpoint', async () => {
    const h = captureHandlers()
    mocks.getHearing.mockResolvedValue({ id: 'meet-1', agenda: [] } as any)
    await h.get_hearing_agenda({ meeting_id: 'meet-1' }, {})
    expect(mocks.getHearing).toHaveBeenCalledWith('meet-1', undefined)
  })

  it('search_transcripts defaults the limit to 50', async () => {
    const h = captureHandlers()
    mocks.searchTranscripts.mockResolvedValue({ query: 'x', total: 0, hits: [] } as any)
    await h.search_transcripts({ q: 'dispensing fee' }, {})
    expect(mocks.searchTranscripts).toHaveBeenCalledWith('dispensing fee', 50, undefined)
  })

  it('get_anomalies passes rule + limit through', async () => {
    const h = captureHandlers()
    mocks.listAnomalies.mockResolvedValue([] as any)
    await h.get_anomalies({ rule: 'voted_against_own_caucus', limit: 10 }, {})
    expect(mocks.listAnomalies).toHaveBeenCalledWith(
      expect.objectContaining({ rule: 'voted_against_own_caucus', limit: 10 }),
      undefined,
    )
  })
})

describe('committee tools', () => {
  it('resolve_committee wraps the resolve-alias endpoint', async () => {
    const h = captureHandlers()
    mocks.resolveCommitteeAlias.mockResolvedValue({
      committee_id: 'c1',
      canonical_name: 'HOUSE PUBLIC HEALTH',
      session_id: 's1',
      alias_source: 'seed',
    } as any)
    const res = payload(await h.resolve_committee({ name: 'Public Health' }, {}))
    expect(mocks.resolveCommitteeAlias).toHaveBeenCalledWith('Public Health', undefined)
    expect(res.committee_id).toBe('c1')
  })

  it('get_committee_agenda_changes passes committee_id + days', async () => {
    const h = captureHandlers()
    mocks.getCommitteeAgendaChanges.mockResolvedValue({ committee_id: 'c1', changes: [] } as any)
    await h.get_committee_agenda_changes({ committee_id: 'c1', days: 7 }, {})
    expect(mocks.getCommitteeAgendaChanges).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ days: 7 }),
      undefined,
    )
  })

  it('get_committee_members returns the roster', async () => {
    const h = captureHandlers()
    mocks.getCommitteeMembers.mockResolvedValue({
      committee_id: 'c1',
      committee_name: 'HOUSE PUBLIC HEALTH',
      members: [{ legislator_id: 'l1', full_name: 'Jim Wooten', role: 'chair' }],
    } as any)
    const res = payload(await h.get_committee_members({ committee_id: 'c1' }, {}))
    expect(mocks.getCommitteeMembers).toHaveBeenCalledWith('c1', undefined)
    expect(res.members[0].role).toBe('chair')
  })
})

describe('get_recent_changes (canonical alert outbox)', () => {
  const OLD_TOKEN = process.env.STATELEG_ME_TOKEN
  afterEach(() => {
    if (OLD_TOKEN === undefined) delete process.env.STATELEG_ME_TOKEN
    else process.env.STATELEG_ME_TOKEN = OLD_TOKEN
  })

  it('reads /me/diff-events, applies the since cutoff, and cites each event', async () => {
    process.env.STATELEG_ME_TOKEN = 'tenant-token'
    const h = captureHandlers()
    mocks.listDiffEvents.mockResolvedValue({
      events: [
        {
          id: 'e-old',
          seq: 1,
          event_type: 'action_added',
          bill: { bill_id: 'HB1', session_code: '2025R', title: 'Old', status: null, disposition: 'pending', tag: 'monitor' },
          payload: { action_description: 'Filed' },
          created_at: '2026-05-01T10:00:00Z',
          source_links: { arkleg_bill_url: 'https://arkleg/HB1', platform_bill_api: '/api/bills/HB1' },
        },
        {
          id: 'e-new',
          seq: 2,
          event_type: 'vote_recorded',
          bill: { bill_id: 'HB1', session_code: '2025R', title: 'New', status: null, disposition: 'pending', tag: 'monitor' },
          payload: { yeas: 51, nays: 40 },
          created_at: '2026-05-30T10:00:00Z',
          source_links: { arkleg_bill_url: 'https://arkleg/HB1', platform_bill_api: '/api/bills/HB1' },
        },
      ],
      next_cursor: 'cur2',
      has_more: false,
    } as any)

    const res = payload(await h.get_recent_changes({ since: '2026-05-15' }, {}))
    expect(mocks.listDiffEvents).toHaveBeenCalledWith(
      'tenant-token',
      expect.objectContaining({ limit: 100 }),
      undefined,
    )
    expect(res.connected).toBe(true)
    // The 05-01 event is filtered out by the since cutoff; only the 05-30 remains.
    expect(res.events).toHaveLength(1)
    expect(res.events[0].event_type).toBe('vote_recorded')
    expect(res.events[0].source.arkleg_bill_url).toBe('https://arkleg/HB1')
    expect(res.next_cursor).toBe('cur2')
    expect(res.summary).toMatch(/1 change/)
  })

  it('resolves tenant identity from the per-request context (hosting-agnostic), no env needed', async () => {
    delete process.env.STATELEG_ME_TOKEN
    const h = captureHandlers({ meToken: 'req-token' })
    mocks.listDiffEvents.mockResolvedValue({ events: [], next_cursor: '', has_more: false } as any)
    const res = payload(await h.get_recent_changes({}, {}))
    expect(mocks.listDiffEvents).toHaveBeenCalledWith('req-token', expect.any(Object), undefined)
    expect(res.connected).toBe(true)
  })

  it('prefers the per-request token over the process env fallback', async () => {
    process.env.STATELEG_ME_TOKEN = 'env-token'
    const h = captureHandlers({ meToken: 'req-token' })
    mocks.listDiffEvents.mockResolvedValue({ events: [], next_cursor: '', has_more: false } as any)
    await h.get_recent_changes({}, {})
    expect(mocks.listDiffEvents).toHaveBeenCalledWith('req-token', expect.any(Object), undefined)
  })

  it('degrades honestly (connected:false) when neither a request token nor env is set', async () => {
    delete process.env.STATELEG_ME_TOKEN
    const h = captureHandlers()
    const res = payload(await h.get_recent_changes({}, {}))
    expect(res.connected).toBe(false)
    expect(mocks.listDiffEvents).not.toHaveBeenCalled()
    expect(res.detail).toMatch(/not linked to a firm/i)
    expect(res.detail).not.toMatch(/email/i)
  })
})

describe('get_recent_changes (firm feed)', () => {
  const OLD_TOKEN = process.env.STATELEG_ME_TOKEN
  beforeEach(() => {
    delete process.env.STATELEG_ME_TOKEN
    mocks.firmFeedConfigured.mockReturnValue(true)
  })
  afterEach(() => {
    if (OLD_TOKEN === undefined) delete process.env.STATELEG_ME_TOKEN
    else process.env.STATELEG_ME_TOKEN = OLD_TOKEN
  })

  const WATCHING = { bills: 2, committees: 1, topics: 1, hearings: 0, total: 4 }

  it('reads the firm feed for the context firm, never the per-user feed', async () => {
    const h = captureHandlers({ ...FIRM_PERSON, firmKey: 'org:org_testfirm', meToken: 'user-token' })
    mocks.listFirmChanges.mockResolvedValue({
      watching: WATCHING,
      events: [],
      next_cursor: null,
      has_more: false,
    } as any)
    const res = payload(
      await h.get_recent_changes({ since: '2026-10-01', bill_id: 'HB1', types: ['topic_match'] }, {}),
    )
    expect(mocks.listFirmChanges).toHaveBeenCalledWith(
      'org:org_testfirm',
      expect.objectContaining({
        since: '2026-10-01',
        bill_id: 'HB1',
        types: ['topic_match'],
        limit: 100,
      }),
      undefined,
      FIRM_PERSON.clerkUserId,
    )
    expect(mocks.listDiffEvents).not.toHaveBeenCalled()
    expect(res.connected).toBe(true)
    expect(res.summary).toBe("No changes on your firm's watch list since 2026-10-01.")
  })

  it('ignores any firm a client names in the tool arguments', async () => {
    const h = captureHandlers({ ...FIRM_PERSON, firmKey: 'org:org_testfirm' })
    mocks.listFirmChanges.mockResolvedValue({
      watching: WATCHING,
      events: [],
      next_cursor: null,
      has_more: false,
    } as any)
    await h.get_recent_changes({ firmKey: 'tenant-b', tenant_key: 'tenant-b' } as any, {})
    expect(mocks.listFirmChanges).toHaveBeenCalledWith('org:org_testfirm', expect.any(Object), undefined, FIRM_PERSON.clerkUserId)
  })

  it('says plainly when the firm has no watch list yet', async () => {
    const h = captureHandlers({ ...FIRM_PERSON, firmKey: 'org:org_testfirm' })
    mocks.listFirmChanges.mockResolvedValue({
      watching: { bills: 0, committees: 0, topics: 0, hearings: 0, total: 0 },
      events: [],
      next_cursor: null,
      has_more: false,
    } as any)
    const res = payload(await h.get_recent_changes({}, {}))
    expect(res.connected).toBe(true)
    expect(res.summary).toBe(
      'No bills or topics are on your watch list yet, so there are no changes to report.',
    )
    expect(JSON.stringify(res)).not.toMatch(/email/i)
  })

  it('says the feed is off, with no email claim, when the feed secret is missing', async () => {
    mocks.firmFeedConfigured.mockReturnValue(false)
    const h = captureHandlers({ ...FIRM_PERSON, firmKey: 'org:org_testfirm' })
    const raw = await h.get_recent_changes({}, {})
    const res = payload(raw)
    expect(res.connected).toBe(false)
    expect(res.detail).toMatch(/not turned on/i)
    expect(res.detail).not.toMatch(/email/i)
    expect(mocks.listFirmChanges).not.toHaveBeenCalled()
    expect(provenance(raw)[0].provenance_status).toBe('unavailable')
  })

  it('maps bill and committee events, names watch lists, and cites sources', async () => {
    const watchlistNames = vi.fn((ids: ReadonlyArray<string>) => {
      expect(ids).toEqual(['wl-1'])
      return Promise.resolve(new Map([['wl-1', 'Medicaid']]))
    })
    const h = captureHandlers({ ...FIRM_PERSON, firmKey: 'org:org_testfirm', watchlistNames })
    mocks.listFirmChanges.mockResolvedValue({
      watching: WATCHING,
      events: [
        {
          id: 'e2',
          seq: 2,
          event_type: 'agenda_published',
          bill: null,
          committee: { id: 'c-1', name: 'Public Health', chamber: 'H' },
          watchlist_id: null,
          payload: { agenda_pdf_url: 'https://www.arkleg.state.ar.us/agenda.pdf' },
          created_at: '2026-10-20T15:00:00Z',
          source_links: {
            arkleg_bill_url: null,
            document_url: 'https://www.arkleg.state.ar.us/agenda.pdf',
            platform_bill_api: null,
          },
        },
        {
          id: 'e1',
          seq: 1,
          event_type: 'sponsor_changed',
          bill: {
            bill_id: 'HB1001',
            session_code: '2025R',
            jurisdiction: 'AR',
            title: 'A bill',
            status: null,
            disposition: 'pending',
          },
          committee: null,
          watchlist_id: 'wl-1',
          payload: { change: 'added' },
          created_at: '2026-10-19T15:00:00Z',
          source_links: {
            arkleg_bill_url: 'https://www.arkleg.state.ar.us/Bills/Detail?id=HB1001',
            document_url: null,
            platform_bill_api: '/api/bills/HB1001',
          },
        },
      ],
      next_cursor: 'older',
      has_more: true,
    } as any)
    const raw = await h.get_recent_changes({}, {})
    const res = payload(raw)
    expect(res.summary).toBe(
      "2 changes on your firm's watch list (more available, page with next_cursor).",
    )
    expect(res.watching).toEqual(WATCHING)
    expect(res.next_cursor).toBe('older')
    expect(res.events[0].committee.name).toBe('Public Health')
    expect(res.events[1].watch_list).toBe('Medicaid')
    expect(res.coverage_note).not.toMatch(/email/i)
    const entries = provenance(raw)
    expect(entries.map((e) => e.locator)).toEqual([
      { kind: 'url', url: 'https://www.arkleg.state.ar.us/agenda.pdf' },
      { kind: 'url', url: 'https://www.arkleg.state.ar.us/Bills/Detail?id=HB1001' },
    ])
    expect(entries[0].source_id).toMatch(/^committee:c-1:agenda_published:/)
  })

  it('still answers when the watch list name lookup fails', async () => {
    const h = captureHandlers({
      ...FIRM_PERSON, firmKey: 'org:org_testfirm',
      watchlistNames: () => Promise.reject(new Error('db down')),
    })
    mocks.listFirmChanges.mockResolvedValue({
      watching: WATCHING,
      events: [
        {
          id: 'e1',
          seq: 1,
          event_type: 'topic_match',
          bill: null,
          committee: null,
          watchlist_id: 'wl-1',
          payload: { term: 'medicaid' },
          created_at: '2026-10-19T15:00:00Z',
          source_links: { arkleg_bill_url: null, document_url: null, platform_bill_api: null },
        },
      ],
      next_cursor: null,
      has_more: false,
    } as any)
    const res = payload(await h.get_recent_changes({}, {}))
    expect(res.events[0].watch_list).toBeNull()
    expect(res.summary).toBe("1 change on your firm's watch list.")
  })
})

describe('error shaping', () => {
  it('returns isError + a message when a client throws', async () => {
    const h = captureHandlers()
    mocks.getBill.mockRejectedValue(new Error('stateleg /api/bills/HB9999 → 404: not found'))
    const res = await h.get_bill({ bill_id: 'HB9999' }, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('get_bill')
    expect(res.content[0].text).toContain('404')
  })
})

describe('get_hearing_transcript reports an honest gap instead of failing (P0 #9 mitigation)', () => {
  it('returns available:false + a reason when the hearing is not in the archive (404)', async () => {
    const h = captureHandlers()
    mocks.resolveHearingTranscript.mockRejectedValue(new Error('404: no recorded hearing matches id "x"'))
    const res = payload(await h.get_hearing_transcript({ hearing_id: 'x' }, {}))
    expect(res.available).toBe(false)
    expect(res.hearing_id).toBe('x')
    expect(res.reason).toMatch(/not been recorded or transcribed/i)
  })

  it('returns available:false when recorded but not transcribed (no segments)', async () => {
    const h = captureHandlers()
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'y',
      title: 'Future Hearing',
      date: '2026-06-02',
      segments: [],
    } as any)
    const res = payload(await h.get_hearing_transcript({ hearing_id: 'y' }, {}))
    expect(res.available).toBe(false)
    expect(res.reason).toMatch(/not transcribed yet/i)
  })

  it('returns available:true with segments when the transcript exists', async () => {
    const h = captureHandlers()
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'z',
      title: 'Public Health',
      date: '2026-06-01',
      segments: [{ idx: 0, start_ms: 1, end_ms: 2, text: 'real quote' }],
    } as any)
    const res = payload(await h.get_hearing_transcript({ hearing_id: 'z' }, {}))
    expect(res.available).toBe(true)
    expect(res.segments.length).toBe(1)
    expect(res.official).toBe(true)
  })

  it('routes the id through resolveHearingTranscript so a platform meeting id resolves (P0 #9 fix)', async () => {
    const h = captureHandlers()
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'media-uuid',
      title: 'Public Health',
      date: '2026-06-04',
      segments: [{ idx: 0, start_ms: 1, end_ms: 2, text: 'resolved from a platform id' }],
    } as any)
    // The agent passes a platform meeting id (not a media uuid); the tool must resolve it
    // rather than 404 — this was the core JTBD failure (#9).
    const res = payload(await h.get_hearing_transcript({ hearing_id: 'platform-meeting-id' }, {}))
    expect(mocks.resolveHearingTranscript).toHaveBeenCalled()
    // the resolver's transcript flowed through (the UUID-only getter was NOT used)
    expect(res.available).toBe(true)
    expect(res.segments[0].text).toBe('resolved from a platform id')
  })
})

/**
 * The money scope (story 3.2), over the Arkansas Watch disclosure API.
 *
 * Two claims carry most of the weight here: no locator is ever a URL (the dataset
 * publishes none, so one appearing could only have been built from an id), and no
 * absent aggregate is ever a zero (a zeroed reconciliation is a factual claim
 * about what the SoS digitized).
 */
describe('money tools (story 3.2)', () => {
  function moneyHandlers() {
    mockMoneySubstrate()
    return captureHandlers({ tier: 'builder' })
  }

  /** The schema a tool actually validates against, for the rejection cases. */
  function schemaOf(tool: string) {
    return z.object(TOOL_DEFS.find((d) => d.name === tool)!.inputSchema)
  }

  it('searches filers and cites each row by its disclosure record', async () => {
    const h = moneyHandlers()
    const res = await h.search_money_filers({ query: 'huck' }, {})
    expect(mocks.searchFilers).toHaveBeenCalledWith('huck', undefined)
    expect(mocks.topFilers).not.toHaveBeenCalled()
    expect(payload(res).available).toBe(true)
    expect(payload(res).mode).toBe('search')
    expect(payload(res).filer_count).toBe(1)
    // The substrate row goes out verbatim — no composed display name.
    expect(payload(res).filers[0].committee_name).toBe('HUCKABEE FOR GOVERNOR')
    expect(provenance(res)).toEqual([
      {
        source_id: 'filer:1234',
        source_type: 'money_filer',
        locator: { kind: 'substrate_path', system: 'watch', path: '/api/filers/1234' },
      },
    ])
  })

  it('lists the top committees when no query is passed, and echoes the mode', async () => {
    const h = moneyHandlers()
    const res = await h.search_money_filers({ limit: 5 }, {})
    expect(mocks.topFilers).toHaveBeenCalledWith(5, undefined)
    expect(mocks.searchFilers).not.toHaveBeenCalled()
    expect(payload(res).mode).toBe('top')
    expect(payload(res).limit).toBe(5)
    expect(payload(res).query).toBeNull()
    // `limit` is echoed only where it was applied: `searchFilers` pins its own page
    // size server-side, so a search must not claim the caller's window.
    const search = await h.search_money_filers({ query: 'huck', limit: 5 }, {})
    expect(payload(search).limit).toBeNull()
  })

  it('rejects a one-character filer query at the schema, before any substrate call', () => {
    // The handlers captured here bypass the SDK's validation, so the schema is
    // asserted directly — this is the gate that keeps a metered upstream call from
    // being spent on a query that matches most of the dataset.
    expect(schemaOf('search_money_filers').safeParse({ query: 'h' }).success).toBe(false)
    expect(schemaOf('search_money_filers').safeParse({ query: 'hu' }).success).toBe(true)
    // …and the donor search, where `query` is required rather than optional.
    expect(schemaOf('search_money_donors').safeParse({ query: 'a' }).success).toBe(false)
    expect(schemaOf('search_money_donors').safeParse({}).success).toBe(false)
  })

  /**
   * Whitespace is not a short query, it is a DIFFERENT question. `'  '` cleared a
   * bare `min(2)`, and the two tools then diverged in the worst way each could: the
   * filer search fell through to the top-committees listing (answering something
   * nobody asked), and the donor search issued an unbounded upstream `?search=`.
   */
  it.each([
    ['search_money_filers', '  '],
    ['search_money_filers', ' h'],
    ['search_money_donors', '  '],
    ['search_money_donors', ' h'],
    ['list_money_filer_contributions', '  '],
  ])('rejects a whitespace query %s: %p', (tool, query) => {
    const args: Record<string, unknown> = { query }
    if (tool === 'list_money_filer_contributions') args.filer_id = 1234
    expect(schemaOf(tool).safeParse(args).success).toBe(false)
  })

  it('trims the query it accepts, so no padded value reaches the substrate', () => {
    const parsed = schemaOf('search_money_donors').safeParse({ query: '  acme  ' })
    expect(parsed.success).toBe(true)
    expect((parsed as any).data.query).toBe('acme')
  })

  it.each([
    ['a blank group_id', { group_id: '   ' }],
    ['an empty group_id', { group_id: '' }],
  ])('rejects %s at the schema', (_label, args) => {
    // A blank group id would become a path segment in a citation and an upstream
    // lookup that can only 404.
    expect(schemaOf('get_money_donor').safeParse(args).success).toBe(false)
  })

  it.each([
    ['a filer_id of 0', { filer_id: 0 }],
    ['a negative filer_id', { filer_id: -1 }],
    ['a fractional filer_id', { filer_id: 12.5 }],
    ['a string filer_id', { filer_id: '1234' }],
  ])('rejects %s at the schema', (_label, args) => {
    // A filer id below 1 cannot exist, so refusing it costs the caller nothing.
    expect(schemaOf('get_money_filer').safeParse(args).success).toBe(false)
  })

  it('returns a filer profile with donors, funding summary and yearly totals', async () => {
    const h = moneyHandlers()
    const res = await h.get_money_filer({ filer_id: 1234 }, {})
    // The aggregate window, not the receipts one.
    expect(mocks.getFiler).toHaveBeenCalledWith(1234, 25, undefined)
    const data = payload(res)
    expect(data.filer.filer_id).toBe(1234)
    expect(data.funding_summary.identified_total).toBe(12_500)
    // Rolled up by the REAL `rollupByYear`, not a stub.
    expect(data.by_year).toEqual([
      { year: 2024, total: 3_500 },
      { year: 2025, total: 9_000 },
    ])
    expect(data.donors[0]).toMatchObject({ groupId: 'g-1', name: 'ACME CORP', count: 2 })
    // "UNKNOWN" is a ledger artifact, not a name: it stays null all the way out.
    expect(data.donors[1]).toMatchObject({ groupId: 'g-2', name: null })
    // ONE locator per filer record, with no `?limit=` on it: the window is a caveat
    // in `coverage`, and three query-string variants of one path would look like
    // three sources to a client deduping citations by locator.
    expect(provenance(res)).toEqual([
      {
        source_id: 'filer:1234',
        source_type: 'money_filer',
        locator: { kind: 'substrate_path', system: 'watch', path: '/api/filers/1234' },
      },
    ])
  })

  it('truncates the donor list to donor_limit and counts what it returned', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        donors: [
          { groupId: 'g-1', name: 'A', total: 900, nContributions: 1, kind: null },
          { groupId: 'g-2', name: 'B', total: 800, nContributions: 1, kind: null },
          { groupId: 'g-3', name: 'C', total: 700, nContributions: 1, kind: null },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_filer({ filer_id: 1234, donor_limit: 2 }, {}))
    // `donor_count` describes the PAYLOAD, `donors_returned` the page: reporting the
    // truncated length as `donor_count` published our own default limit as a fact
    // about the filer ("this committee has 2 donors").
    expect(data.donor_count).toBe(3)
    expect(data.donors_returned).toBe(2)
    expect(data.donors.map((d: any) => d.groupId)).toEqual(['g-1', 'g-2'])
    expect(data.coverage).toContain('3 readable row(s) in the payload, truncated to the top 2')
  })

  /**
   * The coverage line is a claim about what we did, so it must not assert a cut
   * that never happened: "truncated to 25 row(s) of 3 readable" describes a
   * truncation nobody made, and on an ABSENT donor block it describes one made to
   * rows that were never there.
   */
  it('does not claim a donor truncation that did not happen', async () => {
    const h = moneyHandlers()
    const untruncated = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(untruncated.coverage).not.toMatch(/truncated to the top/)
    expect(untruncated.coverage).toContain('all returned')

    mocks.getFiler.mockResolvedValue(moneyFilerDetail({ donors: undefined }) as any)
    const absent = payload(await captureHandlers({ tier: 'builder' }).get_money_filer(
      { filer_id: 1234 },
      {},
    ))
    expect(absent.donors).toBeNull()
    expect(absent.coverage).not.toMatch(/truncated/)
    expect(absent.coverage).toContain('donor block was absent')
  })

  /**
   * `filterDonors` defaults to amount-descending and to 25 rows, and both were
   * asserted only against a fixture that was ALREADY in that order — the same
   * vacuous shape the receipt-sort test had. This one arrives out of order.
   */
  it('ranks donors largest-first by default, on a fixture that is not pre-sorted', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        donors: [
          { groupId: 'g-small', name: 'SMALL', total: 100, nContributions: 1, kind: null },
          { groupId: 'g-big', name: 'BIG', total: 9_000, nContributions: 1, kind: null },
          { groupId: 'g-mid', name: 'MID', total: 500, nContributions: 1, kind: null },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(data.donors.map((d: any) => d.groupId)).toEqual(['g-big', 'g-mid', 'g-small'])
  })

  it('applies the default donor_limit of 25 rather than returning every row', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        donors: Array.from({ length: 30 }, (_, i) => ({
          groupId: `g-${i}`,
          name: `D${i}`,
          // Ascending, so a dropped sort would return the SMALLEST 25.
          total: i + 1,
          nContributions: 1,
          kind: null,
        })),
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(data.donor_count).toBe(30)
    expect(data.donors_returned).toBe(25)
    expect(data.donors[0].groupId).toBe('g-29')
  })

  /**
   * The story's rule is that an absent number is not a zero, and the donor `count`
   * was the one place it still was: `LedgerDonor.count` is a non-nullable number for
   * the app's renderer, so `?? 0` published "gave once" for a payload that never
   * said how many times.
   */
  it('reports a donor count of null when the payload did not carry one', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        donors: [
          { groupId: 'g-1', name: 'A', total: 900, nContributions: 4, kind: null },
          // No `nContributions` key at all.
          { groupId: 'g-2', name: 'B', total: 800, kind: null },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(data.donors.map((d: any) => d.count)).toEqual([4, null])
  })

  it('cites one filer record for every filer-scoped tool, at the same locator', async () => {
    // The same record read through two different transaction windows is ONE source.
    const h = moneyHandlers()
    const one = provenance(await h.get_money_filer({ filer_id: 1234 }, {}))
    const two = provenance(await h.list_money_filer_contributions({ filer_id: 1234 }, {}))
    const three = provenance(
      await h.get_money_filer_reconciliation({ filer_id: 1234 }, {}),
    )
    expect(one).toEqual(two)
    expect(two).toEqual(three)
    expect(JSON.stringify(one)).not.toContain('limit=')
  })

  it('filters, sorts and cites contributions against the containing filer', async () => {
    const h = moneyHandlers()
    const res = await h.list_money_filer_contributions(
      { filer_id: 1234, sort: 'amount', limit: 50 },
      {},
    )
    // Receipts want the wide window; the citation does NOT carry it (see above) —
    // `coverage` does.
    expect(mocks.getFiler).toHaveBeenCalledWith(1234, 200, undefined)
    const data = payload(res)
    expect(data.available).toBe(true)
    expect(data.contribution_count).toBe(2)
    expect(data.matched_count).toBe(2)
    expect(data.matched_total).toBe(12_500)
    expect(data.coverage).toContain('200')
    expect(data.coverage).toContain('50')
    expect(data.contributions[0]).toEqual({
      id: 't-1',
      date: '2025-02-10',
      donor: 'ACME CORP',
      amount: 9_000,
      recovered: false,
      source: 'api',
      report: '2025 Q1',
      reportFiledDate: '2025-04-10',
    })
    // The recovered row: null donor preserved, `recovered` derived only from
    // `source === 'ocr_paper'`.
    expect(data.contributions[1]).toMatchObject({ id: 't-2', donor: null, recovered: true })
    expect(provenance(res)).toEqual([
      {
        source_id: 'filer:1234',
        source_type: 'money_filer',
        locator: { kind: 'substrate_path', system: 'watch', path: '/api/filers/1234' },
      },
    ])
  })

  /**
   * The published dollar total must describe every match, not the page.
   *
   * `filterReceipts` slices to its `limit` before anything can sum the result, so
   * aggregating its return value made `matched_total` a top-N sum — with
   * `sort: 'amount'` and more matches than `limit`, materially understated while
   * being labelled the filtered total.
   */
  it('aggregates every matching receipt even when limit truncates the rows', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        transactions: [1_000, 900, 800, 700, 600].map((amount, i) => ({
          id: `t-${i}`,
          date: '2025-03-0' + (i + 1),
          from_id: null,
          from_name: 'DONOR ' + i,
          amount,
          funding_source_type: null,
          source: 'api',
          report_name: null,
          report_filed_date: null,
        })),
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(
      await h.list_money_filer_contributions(
        { filer_id: 1234, sort: 'amount', limit: 2 },
        {},
      ),
    )
    expect(data.contributions).toHaveLength(2)
    expect(data.contribution_count).toBe(2)
    expect(data.matched_count).toBe(5)
    expect(data.matched_total).toBe(4_000)
    // The two windows a caller has to know about — the upstream fetch and the row
    // limit — are both disclosed.
    expect(data.coverage).toContain('200')
    expect(data.coverage).toContain('2 row(s)')
  })

  it('applies recovered_only, year and min_amount to the receipts', async () => {
    const h = moneyHandlers()
    const recovered = payload(
      await h.list_money_filer_contributions({ filer_id: 1234, recovered_only: true }, {}),
    )
    expect(recovered.contributions.map((r: any) => r.id)).toEqual(['t-2'])
    const byYear = payload(
      await h.list_money_filer_contributions({ filer_id: 1234, year: 2025 }, {}),
    )
    expect(byYear.contributions.map((r: any) => r.id)).toEqual(['t-1'])
    const byAmount = payload(
      await h.list_money_filer_contributions({ filer_id: 1234, min_amount: 5_000 }, {}),
    )
    expect(byAmount.contributions.map((r: any) => r.id)).toEqual(['t-1'])
    const byDonor = payload(
      await h.list_money_filer_contributions({ filer_id: 1234, query: 'acme' }, {}),
    )
    expect(byDonor.contributions.map((r: any) => r.id)).toEqual(['t-1'])
  })

  /**
   * Three DIFFERENT expected orders, deliberately.
   *
   * The shared fixture's two rows happen to rank identically under all three sorts,
   * so asserting the same pair for each mode passed whether `sort` was honoured,
   * inverted or dropped on the floor. This fixture separates them: the newest row is
   * not the largest, and the largest is not the first alphabetically.
   */
  it.each([
    // 'recent' is the default: newest date first.
    ['recent', undefined, ['t-1', 't-2', 't-3']],
    ['amount', 'amount', ['t-3', 't-1', 't-2']],
    // By donor NAME, and the null-donor row sorts last rather than crashing or
    // being dropped — an unreadable giver is still a disclosed receipt.
    ['name', 'name', ['t-1', 't-3', 't-2']],
  ])('sorts receipts by %s', async (_label, sort, ids) => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        transactions: [
          { id: 't-1', date: '2025-02-10', from_name: 'ACME CORP', amount: 9_000, source: 'api' },
          // Newest-but-one, smallest, and an unreadable giver.
          { id: 't-2', date: '2024-06-04', from_name: 'UNKNOWN', amount: 3_500, source: 'ocr_paper' },
          // Oldest, largest, last alphabetically.
          { id: 't-3', date: '2023-01-05', from_name: 'ZEBRA PAC', amount: 12_000, source: 'api' },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(
      await h.list_money_filer_contributions({ filer_id: 1234, sort }, {}),
    )
    expect(data.contributions.map((r: any) => r.id)).toEqual(ids)
  })

  /**
   * `recovered` is the dataset's marquee claim in a single boolean, so a `false` has
   * to have been earned. A row with no `source` column at all reports `null`.
   */
  it('reports recovered:null for a row whose source column is absent', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        transactions: [
          {
            id: 't-9',
            date: '2025-05-05',
            from_id: null,
            from_name: 'ACME CORP',
            amount: 100,
            funding_source_type: null,
            source: null,
            report_name: null,
            report_filed_date: null,
          },
          {
            id: 't-10',
            date: '2025-05-06',
            from_id: null,
            from_name: 'ACME CORP',
            amount: 50,
            funding_source_type: null,
            // No `source` key at all — an older deploy that stopped sending it.
            report_name: null,
            report_filed_date: null,
          },
          {
            id: 't-11',
            date: '2025-05-07',
            from_id: null,
            from_name: 'ACME CORP',
            amount: 25,
            funding_source_type: null,
            // A value, but not one of the two this dataset defines. `false` here
            // would assert "the SoS digitized this row" out of a code we do not
            // understand — the same mistake as deriving it from an absent field.
            source: 'PAPER',
            report_name: null,
            report_filed_date: null,
          },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.list_money_filer_contributions({ filer_id: 1234 }, {}))
    expect(data.contributions.map((r: any) => r.recovered)).toEqual([null, null, null])
    // The raw column is echoed so the caller can see what was recorded (default
    // sort is 'recent', so the unrecognized-source row from 05-07 leads).
    expect(data.contributions.map((r: any) => r.source)).toEqual(['PAPER', null, null])
    // …and an unknown-source row is never COUNTED as digitized either: it does not
    // survive `recovered_only`, and it is not asserted to be baseline.
    const only = payload(
      await h.list_money_filer_contributions({ filer_id: 1234, recovered_only: true }, {}),
    )
    expect(only.contributions).toEqual([])
    expect(only.matched_total).toBe(0)
  })

  /**
   * The `year` filter matches a `YYYY` prefix, so an undated row silently vanished
   * from the answer. It is still excluded — a row with no date cannot be placed in a
   * calendar year — but the count is now reported.
   */
  it('reports how many rows a year filter dropped for want of a usable date', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        transactions: [
          { id: 'dated', date: '2025-01-01', from_name: 'A', amount: 10, source: 'api' },
          { id: 'undated', date: null, from_name: 'B', amount: 20, source: 'api' },
          { id: 'bent', date: 'unknown', from_name: 'C', amount: 30, source: 'api' },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const filtered = payload(
      await h.list_money_filer_contributions({ filer_id: 1234, year: 2025 }, {}),
    )
    expect(filtered.contributions.map((r: any) => r.id)).toEqual(['dated'])
    expect(filtered.undated_excluded).toBe(2)
    // Null, not 0, with no year filter: nothing was excluded for a date, so there is
    // no count to report.
    const unfiltered = payload(
      await h.list_money_filer_contributions({ filer_id: 1234 }, {}),
    )
    expect(unfiltered.undated_excluded).toBeNull()
  })

  /**
   * `MaybePartial` makes the payload's top-level keys optional, but every array
   * ELEMENT under them stays total to the compiler — so a row that lost a column is
   * unguarded, and `NaN` from its arithmetic serializes to a JSON `null` sitting in
   * a dollar figure.
   */
  it('drops an unreadable row inside a present block rather than emitting NaN', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        transactions: [
          { id: 't-1', date: '2025-02-10', from_name: 'ACME CORP', amount: 9_000, source: 'api' },
          // No amount at all — cannot be summed, sorted or filtered honestly.
          { id: 't-broken', date: '2025-02-11', from_name: 'ACME CORP', source: 'api' },
          // Not an object.
          'nonsense',
          null,
        ],
        donors: [
          { groupId: 'g-1', name: 'ACME CORP', total: 9_000, nContributions: 2, kind: null },
          { groupId: 'g-bad', name: 'B', nContributions: 1, kind: null },
        ],
        timeseries: [
          { date: '2025-02', amount: 9_000 },
          { date: '2025-03', amount: '900' },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const receipts = payload(await h.list_money_filer_contributions({ filer_id: 1234 }, {}))
    expect(receipts.contributions.map((r: any) => r.id)).toEqual(['t-1'])
    expect(receipts.matched_total).toBe(9_000)
    // Disclosed, not disappeared: three rows could not be read.
    expect(receipts.unusable_excluded).toBe(3)
    expect(JSON.stringify(receipts)).not.toContain('NaN')
    const profile = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(profile.donors.map((d: any) => d.groupId)).toEqual(['g-1'])
    // A string amount would have concatenated inside `rollupByYear`.
    expect(profile.by_year).toEqual([{ year: 2025, total: 9_000 }])
    // Dropped, but DISCLOSED — a giver missing from a "largest donors" answer and a
    // month missing from a yearly total are both undisclosed gaps otherwise, in
    // exactly the numbers the caller asked for.
    expect(profile.donors_unusable_excluded).toBe(1)
    expect(profile.by_year_unusable_excluded).toBe(1)
  })

  /**
   * `rollupByYear` computes `Number(date.slice(0, 4))` and skips a NaN, so a point
   * dated with a non-blank but unparseable string passed the "is it a string"
   * guard, was counted as USABLE, and then had its dollars dropped downstream —
   * money leaving a published per-year total with the disclosure counter reading 0.
   */
  it('counts a timeseries point whose date is not a year, rather than losing its dollars', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        timeseries: [
          { date: '2025-02', amount: 9_000 },
          { date: 'unknown', amount: 5_000 },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(data.by_year).toEqual([{ year: 2025, total: 9_000 }])
    expect(data.by_year_unusable_excluded).toBe(1)
  })

  /**
   * The receipt `date` was the one string in this layer that was not trimmed, and
   * a padded one fails BOTH the `year` filter and the `/^\d{4}/` test behind
   * `undated_excluded` — reported as undated with the date sitting right there.
   */
  it('trims a padded receipt date so the year filter still matches it', async () => {
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        transactions: [
          { id: 't-1', date: ' 2025-02-10 ', from_name: 'ACME', amount: 9_000, source: 'api' },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.list_money_filer_contributions({ filer_id: 1234, year: 2025 }, {}))
    expect(data.contributions.map((r: any) => r.date)).toEqual(['2025-02-10'])
    expect(data.undated_excluded).toBe(0)
  })

  /**
   * `recipients` is documented as a hand-off into `get_money_filer`, whose schema
   * takes an int in 1..2147483647 — so publishing an id outside that range hands
   * the caller a next call that always fails.
   */
  it.each([
    ['zero', 0],
    ['negative', -3],
    ['fractional', 12.5],
    ['above the int32 ceiling', 2147483648],
  ])('nulls a recipient filerId that is %s', async (_label, filerId) => {
    mocks.getEntityGroup.mockResolvedValue(
      moneyGroupDetail({ recipients: [{ filerId, name: 'FRIENDS OF SOMEONE', total: 5_000 }] }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_donor({ group_id: 'g-1' }, {}))
    expect(data.recipients[0].filerId).toBeNull()
    // The rest of the row is still real — only the unusable id is withheld.
    expect(data.recipients[0].name).toBe('FRIENDS OF SOMEONE')
  })

  it('keeps publishing a recipient filerId that get_money_filer would accept', async () => {
    mocks.getEntityGroup.mockResolvedValue(
      moneyGroupDetail({ recipients: [{ filerId: '1234', name: 'X', total: 1 }] }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_donor({ group_id: 'g-1' }, {}))
    expect(data.recipients[0].filerId).toBe(1234)
    expect(schemaOf('get_money_filer').safeParse({ filer_id: 1234 }).success).toBe(true)
  })

  /**
   * A locator has to name a record that could exist. `String(1e21)` is `'1e+21'`,
   * so an out-of-range id would be cited as `/api/filers/1e%2B21`; and
   * `encodeURIComponent` leaves a dot segment intact, so a payload `group_id` of
   * `'..'` cites `/api/entity-groups/..`, which normalizes to the COLLECTION
   * endpoint answering under a record's citation. The input schema refuses a dot
   * segment, but an id also arrives from a payload row.
   */
  it('refuses to cite an out-of-range filer id', async () => {
    mocks.searchFilers.mockResolvedValue([{ ...MONEY_FILER, filer_id: 1e21 }] as any)
    const h = captureHandlers({ tier: 'builder' })
    const entries = provenance(await h.search_money_filers({ query: 'huck' }, {}))
    expect(entries[0]).toMatchObject({ locator: null, provenance_status: 'unavailable' })
    expect(JSON.stringify(entries)).not.toContain('1e+21')
  })

  it.each([['.'], ['..']])('refuses to cite a dot-segment group id (%s)', async (groupId) => {
    mocks.searchEntityGroups.mockResolvedValue([{ ...MONEY_GROUP, group_id: groupId }] as any)
    const h = captureHandlers({ tier: 'builder' })
    const entries = provenance(await h.search_money_donors({ query: 'acme' }, {}))
    expect(entries[0]).toMatchObject({ locator: null, provenance_status: 'unavailable' })
    expect(JSON.stringify(entries)).not.toContain('entity-groups/.')
  })

  it('treats a non-array where a list was expected as an absent block', async () => {
    mocks.searchFilers.mockResolvedValue({ oops: true } as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h.search_money_filers({ query: 'huck' }, {})
    // Not a metered failure — a malformed payload is still a successful read.
    expect(res.isError).toBeFalsy()
    const data = payload(res)
    expect(data.available).toBe(false)
    expect(data.filers).toBeNull()
    expect(data.filer_count).toBeNull()
    expect(data.reason).toMatch(/NOT a statement that no filer matched/)
    // The BODY said "we could not see the list"; the provenance layer said nothing
    // at all, and an empty entry list is also what a zero-match search emits. A
    // client reading only the citations could not tell those two apart.
    expect(provenance(res)).toEqual([
      {
        source_id: 'search_money_filers#list',
        source_type: 'money_filer',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('never read'),
      },
    ])
  })

  it('cites the unread list on the donor search too, and cites rows when it read one', async () => {
    mocks.searchEntityGroups.mockResolvedValue(null as any)
    const unread = provenance(
      await captureHandlers({ tier: 'builder' }).search_money_donors({ query: 'acme' }, {}),
    )
    expect(unread).toEqual([
      {
        source_id: 'search_money_donors#list',
        source_type: 'money_donor',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('never read'),
      },
    ])
    // A read that returned NO matches is a different fact and cites nothing.
    mocks.searchEntityGroups.mockResolvedValue([] as any)
    const empty = await captureHandlers({ tier: 'builder' }).search_money_donors(
      { query: 'acme' },
      {},
    )
    expect(payload(empty).available).toBe(true)
    expect(provenance(empty)).toEqual([])
  })

  /**
   * A row the payload carried but that could not be read is a COUNTED drop
   * everywhere else in this scope. In the two search tools it was silent, and it
   * also ate the truncation warning: a genuinely full 50-row page with one bad row
   * computed 49 >= 50 and stopped saying "there are probably more matches".
   */
  it('counts unreadable search rows and keys the full-page warning off the raw count', async () => {
    mocks.searchFilers.mockResolvedValue([
      ...Array.from({ length: 49 }, (_, i) => ({ ...MONEY_FILER, filer_id: i + 1 })),
      'nonsense',
    ] as any)
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.search_money_filers({ query: 'huck' }, {}))
    expect(data.filer_count).toBe(49)
    expect(data.filers_unusable_excluded).toBe(1)
    expect(data.coverage).toMatch(/FULL page/)
    expect(data.coverage).toContain('1 row(s) could not be read')
  })

  it('counts unreadable donor-search rows and keeps its own full-page warning honest', async () => {
    mocks.searchEntityGroups.mockResolvedValue([MONEY_GROUP, null] as any)
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.search_money_donors({ query: 'acme', limit: 2 }, {}))
    expect(data.donor_count).toBe(1)
    expect(data.donors_unusable_excluded).toBe(1)
    expect(data.coverage).toMatch(/FULL page/)
  })

  it('splits the reconciliation into the SoS baseline and the recovered paper', async () => {
    const h = moneyHandlers()
    const data = payload(await h.get_money_filer_reconciliation({ filer_id: 1234 }, {}))
    expect(data).toMatchObject({
      available: true,
      reason: null,
      baseline_total: 9_000,
      baseline_count: 2,
      recovered_total: 3_500,
      recovered_count: 1,
      // Named for its derivation: the sum of THIS split, which the filer row's own
      // `total_contributions` is allowed to disagree with.
      split_total: 12_500,
    })
    expect(data.total).toBeUndefined()
    expect(data.source_types).toEqual([
      { source_type: 'Business', total: 9_000, contribution_count: 2, donor_count: 1 },
    ])
  })

  it('says the split total is a derived sum that may differ from the filer’s', () => {
    const def = TOOL_DEFS.find((d) => d.name === 'get_money_filer_reconciliation')!
    expect(def.description).toMatch(/split_total/)
    expect(def.description).toMatch(/total_contributions/)
    expect(def.description).toMatch(/can differ/)
  })

  it('answers available:true with zeros when nothing was recovered from paper', async () => {
    // A real finding, not a gap: this filer's disclosures were fully digitized.
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        sourceBreakdown: { api: 12_500, ocr_paper: 0, api_n: 3, ocr_paper_n: 0 },
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_filer_reconciliation({ filer_id: 1234 }, {}))
    expect(data.available).toBe(true)
    expect(data.recovered_total).toBe(0)
    expect(data.recovered_count).toBe(0)
    expect(data.baseline_total).toBe(12_500)
  })

  it.each([
    ['the block is missing', undefined],
    ['the block is null', null],
    // A PARTIAL block cannot be split without inventing the missing half.
    ['a total is missing', { api: 9_000, api_n: 2, ocr_paper_n: 1 }],
    ['a count is not a number', { api: 9_000, ocr_paper: 3_500, api_n: 2, ocr_paper_n: '1' }],
  ])('reports unavailable with null aggregates when %s', async (_label, sourceBreakdown) => {
    mocks.getFiler.mockResolvedValue(moneyFilerDetail({ sourceBreakdown }) as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h.get_money_filer_reconciliation({ filer_id: 1234 }, {})
    const data = payload(res)
    expect(data.available).toBe(false)
    expect(data.reason).toMatch(/NOT a statement that nothing was recovered/)
    // The embedded filer row DOES still carry its own recorded totals on this
    // branch, so "every total is null" would be contradicted by the payload — the
    // reason names that difference instead of leaving it to be discovered.
    expect(data.filer.total_contributions).toBe(12_500)
    expect(data.reason).toMatch(/not a provenance split/)
    // Pinned NULL, never zeroed — a zero would claim the SoS digitized all of it.
    for (const key of [
      'baseline_total',
      'baseline_count',
      'recovered_total',
      'recovered_count',
      'split_total',
      'source_types',
    ]) {
      expect(data[key], key).toBeNull()
    }
    // The filer record was still genuinely read, so it is still cited: the missing
    // block is a fact about the payload, not about the record's existence.
    expect(provenance(res)[0]).toMatchObject({
      source_id: 'filer:1234',
      source_type: 'money_filer',
    })
  })

  it('returns null source_types rather than an empty list when the block is absent', async () => {
    mocks.getFiler.mockResolvedValue(moneyFilerDetail({ sourceTypeBreakdown: undefined }) as any)
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_filer_reconciliation({ filer_id: 1234 }, {}))
    expect(data.available).toBe(true)
    // `[]` would read as "there are no funding-source types", a different fact.
    expect(data.source_types).toBeNull()
  })

  it('returns a donor group with its variants and recipients, cited as one record', async () => {
    const h = moneyHandlers()
    const res = await h.get_money_donor({ group_id: 'g-1' }, {})
    expect(mocks.getEntityGroup).toHaveBeenCalledWith('g-1', undefined)
    const data = payload(res)
    expect(data.group.group_id).toBe('g-1')
    expect(data.variants).toHaveLength(1)
    expect(data.recipient_count).toBe(1)
    expect(data.recipients[0]).toEqual({ filerId: 1234, name: 'FRIENDS OF SOMEONE', total: 5_000 })
    // No `sitting` flag anywhere: that claim needs a second substrate read, and
    // guessing it from a name is the fabrication this scope cannot afford.
    expect(JSON.stringify(data)).not.toContain('sitting')
    expect(provenance(res)).toEqual([
      {
        source_id: 'entity_group:g-1',
        source_type: 'money_donor',
        locator: { kind: 'substrate_path', system: 'watch', path: '/api/entity-groups/g-1' },
      },
    ])
  })

  it('searches donor identities and cites each group', async () => {
    const h = moneyHandlers()
    const res = await h.search_money_donors({ query: 'acme', limit: 10 }, {})
    expect(mocks.searchEntityGroups).toHaveBeenCalledWith('acme', 10, undefined)
    expect(payload(res).available).toBe(true)
    expect(payload(res).donor_count).toBe(1)
    expect(provenance(res)[0].source_id).toBe('entity_group:g-1')
  })

  /**
   * A truncated result set that does not SAY it is truncated reads as the complete
   * one, and the filer search is the worst case: `searchFilers` pins `limit=50`
   * server-side and ignores the caller's `limit` entirely.
   */
  it('discloses the filer search page size and a full page', async () => {
    mocks.searchFilers.mockResolvedValue(
      Array.from({ length: 50 }, (_, i) => ({ ...MONEY_FILER, filer_id: i + 1 })) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const full = payload(await h.search_money_filers({ query: 'smith', limit: 5 }, {}))
    // The caller's `limit` was NOT applied and is echoed null rather than described.
    expect(mocks.searchFilers).toHaveBeenCalledWith('smith', undefined)
    expect(full.limit).toBeNull()
    expect(full.filer_count).toBe(50)
    expect(full.coverage).toContain('at most 50')
    expect(full.coverage).toMatch(/FULL page/)
    mocks.searchFilers.mockResolvedValue([MONEY_FILER] as any)
    const partial = payload(await h.search_money_filers({ query: 'smith' }, {}))
    expect(partial.coverage).not.toMatch(/FULL page/)
  })

  it('discloses a full page of donor identities against the requested limit', async () => {
    mocks.searchEntityGroups.mockResolvedValue(
      Array.from({ length: 2 }, (_, i) => ({ ...MONEY_GROUP, group_id: `g-${i}` })) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.search_money_donors({ query: 'acme', limit: 2 }, {}))
    expect(data.coverage).toMatch(/FULL page/)
  })

  it('discloses the read window on both reconciliation branches', async () => {
    const h = moneyHandlers()
    const ok = payload(await h.get_money_filer_reconciliation({ filer_id: 1234 }, {}))
    expect(ok.coverage).toContain('25-transaction window')
    mocks.getFiler.mockResolvedValue(moneyFilerDetail({ sourceBreakdown: undefined }) as any)
    const missing = payload(await h.get_money_filer_reconciliation({ filer_id: 1234 }, {}))
    // The caveat describes the READ, so it survives the unavailable branch.
    expect(missing.available).toBe(false)
    expect(missing.coverage).toContain('25-transaction window')
  })

  it('keeps the recipient hand-off working when filerId arrives as a string', async () => {
    mocks.getEntityGroup.mockResolvedValue(
      moneyGroupDetail({
        recipients: [{ filerId: '1234', name: 'FRIENDS OF SOMEONE', total: 5_000 }],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const data = payload(await h.get_money_donor({ group_id: 'g-1' }, {}))
    // The provenance layer already accepts the string form of a filer id; nulling it
    // only here would break the documented recipients → get_money_filer hand-off.
    expect(data.recipients[0].filerId).toBe(1234)
  })

  it.each(['.', '..'])('rejects the path dot-segment %p as a group_id', (raw) => {
    // `encodeURIComponent` leaves a dot segment intact, so `/api/entity-groups/..`
    // normalizes to a DIFFERENT endpoint under a locator that names a record.
    expect(schemaOf('get_money_donor').safeParse({ group_id: raw }).success).toBe(false)
  })

  /**
   * `moneyName` is the ledger-artifact filter, and it has to match the app route's
   * `/^unknown/i` rather than an exact `'UNKNOWN'`: the SoS records suffixed
   * variants too, and an exact test published "UNKNOWN DONOR" as a giver's name.
   */
  it.each([
    'UNKNOWN',
    'UNKNOWN DONOR',
    'Unknown - non-itemized',
    'unknown',
  ])('nulls the ledger artifact %p wherever a donor name is published', async (raw) => {
    mocks.searchEntityGroups.mockResolvedValue([{ ...MONEY_GROUP, group_name: raw }] as any)
    mocks.getEntityGroup.mockResolvedValue(
      moneyGroupDetail({
        group: { ...MONEY_GROUP, group_name: raw },
        variants: [
          { party_id: 'p-1', canonical_name: raw, canonical_state: 'AR', canonical_zip5: null },
        ],
        recipients: [{ filerId: 1234, name: raw, total: 5_000 }],
      }) as any,
    )
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({
        donors: [{ groupId: 'g-1', name: raw, total: 9_000, nContributions: 1, kind: null }],
        transactions: [
          { id: 't-1', date: '2025-02-10', from_name: raw, amount: 9_000, source: 'api' },
        ],
      }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    expect(payload(await h.search_money_donors({ query: 'unk' }, {})).donors[0].group_name).toBeNull()
    const donor = payload(await h.get_money_donor({ group_id: 'g-1' }, {}))
    expect(donor.group.group_name).toBeNull()
    expect(donor.variants[0].canonical_name).toBeNull()
    expect(donor.recipients[0].name).toBeNull()
    expect(payload(await h.get_money_filer({ filer_id: 1234 }, {})).donors[0].name).toBeNull()
    expect(
      payload(await h.list_money_filer_contributions({ filer_id: 1234 }, {}))
        .contributions[0].donor,
    ).toBeNull()
  })

  it.each([
    ['a missing filer_id', { filer_id: undefined }],
    ['a blank filer_id', { filer_id: '   ' }],
    // 0 is a missing id wearing a number — the Watch ids start at 1.
    ['a zero filer_id', { filer_id: 0 }],
    // A placeholder string wearing the field. Percent-encoding it would produce
    // `/api/filers/n%2Fa`, a locator that resolves to nothing.
    ['an unusable string filer_id', { filer_id: 'n/a' }],
  ])('says so explicitly for a filer row with %s', async (_label, over) => {
    mocks.searchFilers.mockResolvedValue([{ ...MONEY_FILER, ...over }] as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h.search_money_filers({ query: 'huck' }, {})
    // The result is still returned — it just cannot be cited.
    expect(res.isError).toBeFalsy()
    expect(payload(res).filer_count).toBe(1)
    expect(provenance(res)).toEqual([
      {
        source_id: 'search_money_filers#0',
        source_type: 'money_filer',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('no usable filer_id'),
      },
    ])
    expect(JSON.stringify(provenance(res))).not.toContain('/api/filers/')
  })

  it('accepts a filer_id an older deploy sent as its decimal string', async () => {
    mocks.searchFilers.mockResolvedValue([{ ...MONEY_FILER, filer_id: ' 1234 ' }] as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h.search_money_filers({ query: 'huck' }, {})
    expect(provenance(res)[0]).toEqual({
      source_id: 'filer:1234',
      source_type: 'money_filer',
      locator: { kind: 'substrate_path', system: 'watch', path: '/api/filers/1234' },
    })
  })

  it('says so explicitly when a filer-scoped payload carries no filer record', async () => {
    mocks.getFiler.mockResolvedValue(moneyFilerDetail({ filer: null }) as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h.get_money_filer({ filer_id: 1234 }, {})
    expect(provenance(res)).toEqual([
      {
        source_id: 'get_money_filer#subject',
        source_type: 'money_filer',
        locator: null,
        provenance_status: 'unavailable',
        // The id the CALLER passed is not evidence the substrate returned a record,
        // so it is not used to build a locator.
        reason: expect.stringContaining('not evidence'),
      },
    ])
    expect(JSON.stringify(provenance(res))).not.toContain('/api/filers/1234')
  })

  it('says so explicitly when a donor payload carries no group record', async () => {
    mocks.getEntityGroup.mockResolvedValue({ group: null, variants: [], recipients: [] } as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h.get_money_donor({ group_id: 'g-1' }, {})
    expect(provenance(res)[0]).toMatchObject({
      source_id: 'get_money_donor#subject',
      source_type: 'money_donor',
      locator: null,
      provenance_status: 'unavailable',
    })
  })

  it('never emits a url locator even when the payload plants one', async () => {
    // Asserting "no http" against fixtures that carry no URL field cannot fail
    // whatever the extractors do. These payloads plant one on every record the
    // money extractors touch, so the claim is actually under test.
    const planted = { url: 'https://example.gov/filing', source_url: 'https://example.gov/f' }
    mocks.searchFilers.mockResolvedValue([{ ...MONEY_FILER, ...planted }] as any)
    mocks.topFilers.mockResolvedValue([{ ...MONEY_FILER, ...planted }] as any)
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({ filer: { ...MONEY_FILER, ...planted } }) as any,
    )
    mocks.searchEntityGroups.mockResolvedValue([{ ...MONEY_GROUP, ...planted }] as any)
    mocks.getEntityGroup.mockResolvedValue(
      moneyGroupDetail({ group: { ...MONEY_GROUP, ...planted } }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    for (const tool of MONEY_TOOLS) {
      const entries = provenance(
        await h[tool]({ filer_id: 1234, group_id: 'g-1', query: 'huck' }, {}),
      )
      expect(entries.length, tool).toBeGreaterThan(0)
      expect(JSON.stringify(entries), tool).not.toContain('example.gov')
      for (const e of entries) {
        expect(e.locator?.kind ?? 'substrate_path', tool).toBe('substrate_path')
      }
    }
  })

  it('never emits a url locator: the disclosure API publishes none', async () => {
    const h = moneyHandlers()
    for (const tool of MONEY_TOOLS) {
      const entries = provenance(
        await h[tool]({ filer_id: 1234, group_id: 'g-1', query: 'huck' }, {}),
      )
      expect(entries.length, tool).toBeGreaterThan(0)
      expect(JSON.stringify(entries), tool).not.toContain('http')
      for (const e of entries) {
        expect(e.locator?.kind ?? 'substrate_path', tool).toBe('substrate_path')
        if (e.locator) expect(e.locator.system, tool).toBe('watch')
      }
    }
  })

  it.each(MONEY_TOOLS)(
    'lets an upstream failure through as a metered service_unavailable on %s',
    async (tool) => {
      // No try/catch in any money `run`: a 404 or a 5xx from the disclosure API is a
      // failed READ, and softening it into a success shape would tell the caller
      // "this filer has no contributions" when the truth is "we never reached the API".
      const settled: Array<unknown> = []
      const failure = new Error('arkansas-watch /api/filers/1234 → 502: bad gateway')
      mocks.searchFilers.mockRejectedValue(failure)
      mocks.topFilers.mockRejectedValue(failure)
      mocks.getFiler.mockRejectedValue(failure)
      mocks.searchEntityGroups.mockRejectedValue(failure)
      mocks.getEntityGroup.mockRejectedValue(failure)
      const h = captureHandlers({
        tier: 'builder',
        onCallSettled: (i) => void settled.push(i),
      })
      const res = await h[tool]({ filer_id: 1234, group_id: 'g-1', query: 'huck' }, {})
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('bad gateway')
      expect(settled).toEqual([
        { tool, scope: 'money', outcome: 'rejected', errorCode: 'service_unavailable' },
      ])
    },
  )

  /**
   * The absent-vs-empty distinction, per tool. This is the spec's "do not return
   * `[]` or zeroed aggregates in place of an unavailable signal", and it cuts both
   * ways: a PRESENT empty block is a real "there is none of it" answer and must not
   * be reported as unavailable either.
   */
  it('pins every absent block null rather than empty or zeroed', async () => {
    mocks.getFiler.mockResolvedValue({ filer: MONEY_FILER } as any)
    mocks.getEntityGroup.mockResolvedValue({ group: MONEY_GROUP } as any)
    const h = captureHandlers({ tier: 'builder' })
    const profile = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(profile.funding_summary).toBeNull()
    expect(profile.donors).toBeNull()
    expect(profile.donor_count).toBeNull()
    expect(profile.donors_returned).toBeNull()
    expect(profile.donors_unusable_excluded).toBeNull()
    expect(profile.by_year).toBeNull()
    expect(profile.by_year_unusable_excluded).toBeNull()
    const receipts = payload(await h.list_money_filer_contributions({ filer_id: 1234 }, {}))
    expect(receipts.available).toBe(false)
    expect(receipts.reason).toMatch(/NOT a statement that the filer disclosed no/)
    for (const key of [
      'contributions',
      'contribution_count',
      'matched_count',
      'matched_total',
      'undated_excluded',
      'unusable_excluded',
    ]) {
      expect(receipts[key], key).toBeNull()
    }
    const donor = payload(await h.get_money_donor({ group_id: 'g-1' }, {}))
    expect(donor.variants).toBeNull()
    expect(donor.recipients).toBeNull()
    expect(donor.recipient_count).toBeNull()
  })

  it('answers a PRESENT but empty block with zeros and empty lists, not nulls', async () => {
    // The other half of the rule: this filer really did disclose nothing, and saying
    // "we could not see it" would be just as wrong as a fabricated zero.
    mocks.getFiler.mockResolvedValue(
      moneyFilerDetail({ transactions: [], donors: [], timeseries: [] }) as any,
    )
    mocks.getEntityGroup.mockResolvedValue(
      moneyGroupDetail({ variants: [], recipients: [] }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const profile = payload(await h.get_money_filer({ filer_id: 1234 }, {}))
    expect(profile.donors).toEqual([])
    expect(profile.donor_count).toBe(0)
    expect(profile.donors_returned).toBe(0)
    expect(profile.donors_unusable_excluded).toBe(0)
    expect(profile.by_year).toEqual([])
    expect(profile.by_year_unusable_excluded).toBe(0)
    const receipts = payload(await h.list_money_filer_contributions({ filer_id: 1234 }, {}))
    expect(receipts.available).toBe(true)
    expect(receipts.contributions).toEqual([])
    expect(receipts.contribution_count).toBe(0)
    expect(receipts.matched_count).toBe(0)
    expect(receipts.matched_total).toBe(0)
    expect(receipts.unusable_excluded).toBe(0)
    const donor = payload(await h.get_money_donor({ group_id: 'g-1' }, {}))
    expect(donor.variants).toEqual([])
    expect(donor.recipients).toEqual([])
    expect(donor.recipient_count).toBe(0)
  })
})

/**
 * Link 3 of AD-8. The gate reads the tool's DECLARED scope against the
 * caller's server-resolved tier, and fails closed — the case that matters most
 * is the one where a tier is absent or unrecognized.
 */
describe('tier gate (story 1.5)', () => {
  // Reaching the substrate mock is the proof the gate let the call through —
  // stronger than `isError !== true`, which a stubbed-out tool could satisfy
  // without ever running.
  it.each([
    ['get_bill', 'getBill'],
    // The AC's "a transcript can actually be found on free": discovery and the
    // transcript itself both have to be reachable, or free buys nothing usable.
    ['list_recent_hearings', 'listMediaHearings'],
    ['get_hearing_transcript', 'resolveHearingTranscript'],
  ] as const)('lets free through to %s', async (tool, mockName) => {
    mocks.getBill.mockResolvedValue({ bill_id: 'b1', bill_number: 'HB1' } as any)
    mocks.listMediaHearings.mockResolvedValue([] as any)
    mocks.resolveHearingTranscript.mockResolvedValue(null as any)
    const h = captureHandlers({ tier: 'free' })
    const res = await h[tool]({ bill_id: 'b1', hearing_id: 'z' }, {})
    expect(res.content[0].text).not.toContain('scope_not_in_tier')
    expect(mocks[mockName]).toHaveBeenCalled()
  })

  it.each([
    ['get_bill_version_diff', 'amendments'],
    ['list_upcoming_hearings', 'calendars'],
    ['get_hearing_agenda', 'calendars'],
    // Named `calendars` since story 3.4 — free is refused either way (neither
    // scope is in FREE_GRANT), which is what makes the re-scope tier-neutral;
    // only the scope named in the envelope moved.
    ['get_committee_agenda_changes', 'calendars'],
    ['get_anomalies', 'changes'],
    ['get_recent_changes', 'changes'],
    // Story 3.5: the ingestion shape is sold under the SAME `changes` scope, so
    // a free credential is refused by name here too — never a hollowed-out
    // result with the join keys stripped out.
    ['get_hearing_ingestion_shape', 'changes'],
    // Every money tool, individually: the scope is Builder-only, and a single
    // spot-check would let one of the six ship declaring something else.
    ['search_money_filers', 'money'],
    ['get_money_filer', 'money'],
    ['list_money_filer_contributions', 'money'],
    ['get_money_filer_reconciliation', 'money'],
    ['search_money_donors', 'money'],
    ['get_money_donor', 'money'],
  ])('refuses free on %s and never calls the substrate', async (tool, scope) => {
    const rejected: Array<{ tool: string; scope: McpScope }> = []
    const h = captureHandlers({
      tier: 'free',
      onScopeRejected: (info) => {
        rejected.push(info)
      },
    })
    const res = await h[tool](
      {
        meeting_id: 'm1',
        committee: 'Public Health',
        // `get_committee_agenda_changes` requires `committee_id`, not
        // `committee`. Without it the refusal would be indistinguishable from
        // an argument-validation failure, which is the opposite of what this
        // case proves.
        committee_id: 'c1',
        // Same reasoning for the ingestion-shape tool: a resolvable ref, so the
        // refusal can only have come from the gate.
        hearing_ref: 'h-1',
        bill_id: 'HB1001',
        from_doc: 12,
        to_doc: 19,
        // Valid money args on purpose: the refusal has to come from the GATE, not
        // from a handler that would have failed on a missing id anyway.
        filer_id: 1234,
        group_id: 'g-1',
        query: 'huck',
      },
      {},
    )

    expect(res.isError).toBe(true)
    expect(envelope(res)).toEqual({
      error: { code: 'scope_not_in_tier', message: expect.any(String), scope },
    })
    // Never partial data, never a success shape.
    expect(envelope(res).result).toBeUndefined()
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled()
    expect(rejected).toEqual([{ tool, scope }])
  })

  it('lets builder reach every tool, repeatedly and uncapped', async () => {
    // Proved POSITIVELY: each tool's `run` must actually reach its substrate
    // client. Asserting only that the text lacks `scope_not_in_tier` also
    // passes when the tool throws before doing anything — i.e. when the gate
    // never mattered.
    const rejected: Array<unknown> = []
    mocks.listBills.mockResolvedValue({ total: 0, limit: 50, offset: 0, bills: [] } as any)
    mocks.getBill.mockResolvedValue({ bill_id: 'b1' } as any)
    mocks.getBillVotes.mockResolvedValue({ votes: [] } as any)
    mocks.getBillDiff.mockResolvedValue({
      available: false,
      reason: 'text_not_extracted',
      message: 'No extracted text for version doc_id=19',
      from_version: null,
      to_version: null,
      summary: null,
      segments: null,
    } as any)
    mocks.listLegislators.mockResolvedValue([] as any)
    mocks.getLegislator.mockResolvedValue({ id: 'a', full_name: 'A', bills: [] } as any)
    mocks.getLegislatorVotes.mockResolvedValue({ votes: [] } as any)
    mocks.searchTranscriptsFiltered.mockResolvedValue({ query: '', total: 0, hits: [] } as any)
    mocks.listHearings.mockResolvedValue({ total: 0, limit: 50, offset: 0, hearings: [] } as any)
    mocks.getHearing.mockResolvedValue({ id: 'meet-1', agenda: [] } as any)
    mocks.listMediaHearings.mockResolvedValue({ total: 0, hearings: [] } as any)
    mocks.listAllMediaHearings.mockResolvedValue([
      {
        hearing_id: 'z',
        arkleg_hearing_id: 'a-z',
        title: 'T',
        date: '2026-06-01',
        ingest_status: 'matched',
        duration_ms: 1,
        segment_count: 1,
        has_transcript: true,
      },
    ] as any)
    mocks.resolveHearingTranscript.mockResolvedValue({
      hearing_id: 'z',
      title: 'T',
      date: '2026-06-01',
      segments: [{ idx: 0, start_ms: 1, end_ms: 2, text: 'real quote' }],
    } as any)
    mocks.searchTranscripts.mockResolvedValue({ query: 'x', total: 0, hits: [] } as any)
    mocks.listAnomalies.mockResolvedValue([] as any)
    mocks.resolveCommitteeAlias.mockResolvedValue({ committee_id: 'c1' } as any)
    mocks.getCommitteeAgendaChanges.mockResolvedValue({ committee_id: 'c1', changes: [] } as any)
    mocks.getCommitteeMembers.mockResolvedValue({ committee_id: 'c1', members: [] } as any)
    mocks.listDiffEvents.mockResolvedValue({ events: [], next_cursor: '', has_more: false } as any)
    mocks.getBillCodeContext.mockResolvedValue({ bill_id: 'b1', version_label: null, doc_id: null, meta: {}, blocks: [] } as any)
    vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', 'test-follows-token')
    mocks.searchFilers.mockResolvedValue([] as any)
    mocks.topFilers.mockResolvedValue([] as any)
    mocks.getFiler.mockResolvedValue(moneyFilerDetail() as any)
    mocks.searchEntityGroups.mockResolvedValue([] as any)
    mocks.getEntityGroup.mockResolvedValue({ group: MONEY_GROUP, variants: [], recipients: [] } as any)
    mockFirmAndSquare({ urls: true })

    /**
     * The substrate call each tool must make if the gate let it run.
     *
     * `null` = the tool is DELIBERATELY network-free (the retired
     * `get_legislator_quotes`, story 3.6). Its proof is the opposite one — a
     * positive assertion on the payload it returns, plus "no client was
     * touched" — and it is carried in this map rather than excluded from it so
     * the coverage check below still forces every tool to be accounted for.
     */
    const REACHES: Record<string, keyof typeof mocks | null> = {
      search_bills: 'listBills',
      get_bill: 'getBill',
      get_bill_votes: 'getBillVotes',
      get_bill_version_diff: 'getBillDiff',
      resolve_legislator: 'listLegislators',
      get_legislator_sponsored_bills: 'getLegislator',
      get_legislator_votes: 'getLegislatorVotes',
      get_legislator_quotes: null, // retired at 3.0.0 — refuses without reading
      list_upcoming_hearings: 'listHearings',
      get_hearing_agenda: 'getHearing',
      list_recent_hearings: 'listMediaHearings',
      get_hearing_transcript: 'resolveHearingTranscript',
      search_transcripts: 'searchTranscripts',
      get_anomalies: 'listAnomalies',
      get_hearing_ingestion_shape: 'listAllMediaHearings',
      resolve_committee: 'resolveCommitteeAlias',
      get_committee_agenda_changes: 'getCommitteeAgendaChanges',
      get_committee_members: 'getCommitteeMembers',
      get_recent_changes: 'listDiffEvents',
      // The money tools. `search_money_filers` is driven with a `query` below, so
      // the client it must reach is the SEARCH endpoint, not the top-filers one.
      search_money_filers: 'searchFilers',
      get_money_filer: 'getFiler',
      list_money_filer_contributions: 'getFiler',
      get_money_filer_reconciliation: 'getFiler',
      search_money_donors: 'searchEntityGroups',
      get_money_donor: 'getEntityGroup',
      // Server 3.1.0. A Whip or Clip tool may make several firmFetch calls per
      // call (read the count, then write), so for these the proof is "at least
      // once per call" rather than exactly once.
      whip_list_counts: 'firmFetch',
      whip_get_count: 'firmFetch',
      whip_record_position: 'firmFetch',
      whip_add_note: 'firmFetch',
      whip_assign_legislator: 'firmFetch',
      whip_create_count: 'firmFetch',
      clip_search_moments: 'firmFetch',
      clip_member_moments: 'firmFetch',
      clip_list_my_clips: 'firmFetch',
      clip_get: 'firmFetch',
      clip_create: 'firmFetch',
      square_search: 'searchLocal',
      square_list_governments: 'getPlace',
      square_get_body: 'getBody',
      square_get_meeting: 'getMeeting',
      square_get_item: 'getItem',
      // Server 3.3.0. Each reads the person's follow groups first, and a write
      // reads before it writes, so again "at least once per call".
      list_watch_lists: 'followsFetch',
      create_watch_list: 'followsFetch',
      add_to_watch_list: 'followsFetch',
      remove_from_watch_list: 'followsFetch',
      follow_committee: 'followsFetch',
      what_happened_for_me: 'followsFetch',
      suggest_clip_moments: 'resolveHearingTranscript',
      // Server 3.5.0. One calendar read per call (builder holds `calendars`).
      get_today_pulse: 'listHearings',
      // Server 3.6.0. The two list tools read the person's own lists first; the
      // statutory tool reads the code context once per call.
      get_watched_agenda: 'followsFetch',
      get_watchlist_amendments: 'followsFetch',
      get_bill_statutory_context: 'getBillCodeContext',
      // Server 3.7.0. Clip tools may make several clip-api calls per call; the
      // alert tools read the policy (and write it) through the service twin.
      clip_moments_mine: 'firmFetch',
      clip_moment_verdict: 'firmFetch',
      clip_moments_settings: 'firmFetch',
      clip_list: 'firmFetch',
      clip_download_url: 'firmFetch',
      clip_delete: 'firmFetch',
      clip_publish: 'firmFetch',
      alerts_settings_get: 'platformServiceFetch',
      alerts_settings_update: 'platformServiceFetch',
    }
    // Every tool is covered, so a new tool cannot join the registry and skip
    // this proof.
    expect(Object.keys(REACHES).sort()).toEqual(TOOL_DEFS.map((d) => d.name).sort())

    // `meToken` so get_recent_changes reaches the outbox client instead of
    // short-circuiting on "not connected" — that early return would leave the
    // one authed tool unproven.
    const h = captureHandlers({
      tier: 'builder',
      meToken: 'req-token',
      ...FIRM_PERSON,
      onScopeRejected: (i) => void rejected.push(i),
    })

    for (const def of TOOL_DEFS) {
      const reach = REACHES[def.name]
      const mock = reach === null ? null : mocks[reach]
      const before = mock ? mock.mock.calls.length : 0
      // 25 calls each: well past any plausible free cap, to prove the GATE
      // imposes none (rate limiting is story 1.6 and lives elsewhere).
      for (let i = 0; i < 25; i++) {
        const res = await h[def.name](
          {
            q: 'ab',
            bill_id: 'b1',
            hearing_id: 'z',
            hearing_ref: 'z',
            from_doc: 12,
            to_doc: 19,
            // Money coordinates, so the six money tools reach their clients too
            // rather than being "proved" by a handler that returned early.
            filer_id: 1234,
            group_id: 'g-1',
            query: 'huck',
            ...FIRM_ARGS,
            // Server 3.6.0: the list tools name the fixture list, and only the
            // amendment scan takes a filing date (other tools read `since` too).
            watch_list_id: 'my-test1',
            ...(def.name === 'get_watchlist_amendments' ? { since: '2027-01-01' } : {}),
          },
          {},
        )
        expect(res.isError, def.name).toBeFalsy()
        if (mock === null) {
          // The gate let it through — proved POSITIVELY by the refusal object
          // the retired tool is supposed to return, not by "it did not error",
          // which a scope rejection would also satisfy at this assertion.
          const body = payload(res)
          expect(body.available, def.name).toBe(false)
          expect(body.reason, def.name).toMatch(/hearing-level, never turn-level/i)
        }
      }
      if (mock === mocks.firmFetch || mock === mocks.followsFetch || mock === mocks.platformServiceFetch) expect(mock.mock.calls.length - before, def.name).toBeGreaterThanOrEqual(25)
      else if (mock) expect(mock.mock.calls.length - before, def.name).toBe(25)
    }
    expect(rejected).toEqual([])
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['unrecognized', 'enterprise'],
  ])('rejects every tool when the tier is %s', async (_label, tier) => {
    const h = captureHandlers({ tier })
    for (const def of TOOL_DEFS) {
      const res = await h[def.name]({}, {})
      expect(res.isError, def.name).toBe(true)
      expect(envelope(res).error.code, def.name).toBe('scope_not_in_tier')
    }
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled()
  })

  it('still answers the refusal when the usage sink never resolves', async () => {
    // A stalled DB connection must cost a log line, not the response the caller
    // already earned: the await on the sink is bounded.
    const errors: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(' '))
    })
    vi.useFakeTimers()
    try {
      const h = captureHandlers({
        tier: 'free',
        onScopeRejected: () => new Promise<void>(() => {}), // never settles
      })
      const pending = h.get_anomalies({}, {})
      await vi.advanceTimersByTimeAsync(2_000)
      const res = await pending
      expect(res.isError).toBe(true)
      expect(envelope(res).error.code).toBe('scope_not_in_tier')
      expect(errors.join('\n')).toMatch(/scope-rejection metering exceeded/i)
      // The abandoned insert is never cancelled, and the log must say so — an
      // operator reconciling these lines against `mcp_usage` would otherwise
      // read them as missing rows and backfill duplicates.
      expect(errors.join('\n')).toMatch(/may still land/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still rejects when the usage sink throws, so metering cannot grant access', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const h = captureHandlers({
      tier: 'free',
      onScopeRejected: () => {
        throw new Error('connection terminated unexpectedly')
      },
    })
    const res = await h.get_anomalies({}, {})
    expect(res.isError).toBe(true)
    expect(envelope(res).error.code).toBe('scope_not_in_tier')
  })
})

/**
 * Link 4 of AD-8 at the tools layer. The DB-backed decision has its own suite
 * (`server/mcp-commerce/__tests__/rate-limit.test.ts`); what only lives here is
 * the FAIL-CLOSED wrapper — the branches that fire when the limiter is sick,
 * which the real handler cannot be driven into.
 */
describe('rate-limit link (AD-8 link 4)', () => {
  it('runs the limiter only after the scope gate, so a refused scope costs no quota', async () => {
    const calls: Array<string> = []
    const h = captureHandlers({
      tier: 'free',
      onScopeRejected: () => {},
      onCheckRateLimit: ({ tool }) => {
        calls.push(tool)
        return Promise.resolve({ allowed: true as const })
      },
    })
    // `get_anomalies` is `changes` — out of the free tier.
    const res = await h.get_anomalies({}, {})
    expect(envelope(res).error.code).toBe('scope_not_in_tier')
    expect(calls).toEqual([])
  })

  it('admits and executes when the limiter says yes', async () => {
    const h = captureHandlers({
      onCheckRateLimit: () => Promise.resolve({ allowed: true as const }),
    })
    mocks.getBill.mockResolvedValue({ bill_id: 'HB1001' } as any)
    const res = await h.get_bill({ bill_id: 'HB1001' }, {})
    expect(res.isError).toBeUndefined()
    expect(payload(res).bill_id).toBe('HB1001')
  })

  it('passes the refusal through verbatim and never runs the tool', async () => {
    const h = captureHandlers({
      onCheckRateLimit: () =>
        Promise.resolve({
          allowed: false as const,
          code: 'rate_limited' as const,
          message: 'Daily call limit of 3 reached. Resets 2026-07-29T00:00:00.000Z (UTC).',
          retryAfter: 42,
          scope: 'commodity' as const,
        }),
    })
    const res = await h.get_bill({ bill_id: 'HB1001' }, {})
    expect(res.isError).toBe(true)
    expect(envelope(res).error).toEqual({
      code: 'rate_limited',
      message: 'Daily call limit of 3 reached. Resets 2026-07-29T00:00:00.000Z (UTC).',
      retry_after: 42,
      scope: 'commodity',
    })
    expect(mocks.getBill).not.toHaveBeenCalled()
  })

  it('allows the call when no limiter is injected (unauthenticated single-tenant deploy)', async () => {
    const h = captureHandlers()
    mocks.getBill.mockResolvedValue({ bill_id: 'HB1001' } as any)
    expect(payload(await h.get_bill({ bill_id: 'HB1001' }, {})).bill_id).toBe('HB1001')
  })

  it('refuses, never admits, when the limiter never answers', async () => {
    // A hung DB connection must not become the way past the cap.
    const errors: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(' '))
    })
    vi.useFakeTimers()
    try {
      const h = captureHandlers({
        onCheckRateLimit: () => new Promise(() => {}), // never settles
      })
      const pending = h.get_bill({ bill_id: 'HB1001' }, {})
      await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS)
      const res = await pending
      expect(res.isError).toBe(true)
      const error = envelope(res).error
      expect(error.code).toBe('service_unavailable')
      // A finite hint, so the caller waits instead of hot-looping the sick DB.
      expect(error.retry_after).toBe(MCP_UNAVAILABLE_RETRY_SECONDS)
      expect(error.scope).toBe('commodity')
      expect(mocks.getBill).not.toHaveBeenCalled()
      expect(errors.join('\n')).toMatch(/rate-limit check exceeded/i)
      // The window write is not cancelled; the log has to say so or an operator
      // reconciling against `mcp_rate_windows` reads the count as wrong.
      expect(errors.join('\n')).toMatch(/may still land/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses, never admits, when the limiter throws', async () => {
    const errors: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(' '))
    })
    const h = captureHandlers({
      onCheckRateLimit: () => {
        throw new Error('connection terminated unexpectedly')
      },
    })
    const res = await h.get_bill({ bill_id: 'HB1001' }, {})
    expect(res.isError).toBe(true)
    expect(envelope(res).error.code).toBe('service_unavailable')
    expect(envelope(res).error.retry_after).toBe(MCP_UNAVAILABLE_RETRY_SECONDS)
    expect(mocks.getBill).not.toHaveBeenCalled()
    expect(errors.join('\n')).toMatch(/rate-limit check failed/i)
  })

  it('exposes the bounded checker directly, so the wrapper is testable in isolation', async () => {
    const def = TOOL_DEFS.find((d) => d.name === 'get_bill')!
    expect(await checkRateLimitBounded({}, def)).toEqual({ allowed: true })
  })
})

/**
 * Link 6 of AD-8 at the tools layer, settled path. The DB-backed row has its
 * own end-to-end proof (`stateleg-mcp-handler.test.ts`); what only lives here
 * is the callback contract and the never-change-the-outcome guarantees — a sink
 * that throws, a sink that hangs, and no sink at all.
 */
describe('settled-call metering link (AD-8 link 6)', () => {
  it('reports an ok outcome with the tool’s declared scope', async () => {
    const settled: Array<unknown> = []
    mocks.getBill.mockResolvedValue({ bill_id: 'HB1001' } as any)
    const h = captureHandlers({ onCallSettled: (i) => void settled.push(i) })
    const res = await h.get_bill({ bill_id: 'HB1001' }, {})

    expect(payload(res).bill_id).toBe('HB1001')
    expect(settled).toEqual([
      { tool: 'get_bill', scope: 'commodity', outcome: 'ok', errorCode: undefined },
    ])
  })

  it('reports a thrown tool as rejected/service_unavailable, response unchanged', async () => {
    const settled: Array<any> = []
    mocks.getBill.mockRejectedValue(new Error('substrate down'))
    const h = captureHandlers({ onCallSettled: (i) => void settled.push(i) })
    const res = await h.get_bill({ bill_id: 'HB1001' }, {})

    // The caller-facing failure text is deliberately untouched by metering.
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Tool "get_bill" failed: substrate down')
    expect(settled).toEqual([
      {
        tool: 'get_bill',
        scope: 'commodity',
        outcome: 'rejected',
        errorCode: 'service_unavailable',
      },
    ])
  })

  // The three terminal paths are mutually exclusive, so a gated call is metered
  // once — as a scope rejection — and never also as a settled call.
  it('never fires on a scope rejection or a rate-limit rejection', async () => {
    const settled: Array<unknown> = []
    const gated = captureHandlers({
      tier: 'free',
      onScopeRejected: () => {},
      onCallSettled: (i) => void settled.push(i),
    })
    expect(envelope(await gated.get_anomalies({}, {})).error.code).toBe('scope_not_in_tier')

    const capped = captureHandlers({
      onCheckRateLimit: () =>
        Promise.resolve({
          allowed: false as const,
          code: 'rate_limited' as const,
          retryAfter: 42,
          scope: 'commodity' as const,
        }),
      onCallSettled: (i) => void settled.push(i),
    })
    expect(envelope(await capped.get_bill({ bill_id: 'HB1001' }, {})).error.code).toBe(
      'rate_limited',
    )
    expect(settled).toEqual([])
  })

  // ABSENT MEANS NOT METERED: an unauthenticated single-tenant deploy has no
  // principal and therefore no credential to bill, and must keep working.
  it('executes normally with no callback injected', async () => {
    mocks.getBill.mockResolvedValue({ bill_id: 'HB1001' } as any)
    const h = captureHandlers()
    expect(payload(await h.get_bill({ bill_id: 'HB1001' }, {})).bill_id).toBe('HB1001')
  })

  // Exactly one row per call, even when the failure happens BETWEEN a
  // successful `def.run` and the response: rendering the result is part of
  // serving the call, so a result that cannot be rendered is one rejection, not
  // a success plus a rejection.
  it('meters an unserializable result once, as a rejection', async () => {
    const circular: Record<string, unknown> = { bill_id: 'HB1001' }
    circular.self = circular
    mocks.getBill.mockResolvedValue(circular as any)
    const settled: Array<unknown> = []
    const h = captureHandlers({ onCallSettled: (i) => void settled.push(i) })

    const res = await h.get_bill({ bill_id: 'HB1001' }, {})

    expect(res.isError).toBe(true)
    expect(settled).toEqual([
      {
        tool: 'get_bill',
        scope: 'commodity',
        outcome: 'rejected',
        errorCode: 'service_unavailable',
      },
    ])
  })

  it('returns the tool result when the sink throws, so metering cannot fail a call', async () => {
    const errors: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(' '))
    })
    mocks.getBill.mockResolvedValue({ bill_id: 'HB1001' } as any)
    const h = captureHandlers({
      onCallSettled: () => {
        throw new Error('connection terminated unexpectedly')
      },
    })
    const res = await h.get_bill({ bill_id: 'HB1001' }, {})
    expect(res.isError).toBeUndefined()
    expect(payload(res).bill_id).toBe('HB1001')
    expect(errors.join('\n')).toMatch(/call metering failed/i)
  })

  it('answers after the bound when the sink never resolves', async () => {
    // A stalled DB connection must cost a log line, not the answer the caller
    // already earned: the await on the sink is bounded.
    const errors: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(' '))
    })
    mocks.getBill.mockResolvedValue({ bill_id: 'HB1001' } as any)
    vi.useFakeTimers()
    try {
      const h = captureHandlers({
        onCallSettled: () => new Promise<void>(() => {}), // never settles
      })
      const pending = h.get_bill({ bill_id: 'HB1001' }, {})
      await vi.advanceTimersByTimeAsync(2_000)
      const res = await pending
      expect(payload(res).bill_id).toBe('HB1001')
      expect(errors.join('\n')).toMatch(/call metering exceeded/i)
      // The abandoned insert is never cancelled, and the log must say so — an
      // operator reconciling these lines against `mcp_usage` would otherwise
      // read them as missing rows and backfill duplicates.
      expect(errors.join('\n')).toMatch(/may still land/i)
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * The normalized ingestion shape (story 3.5) — one case per row of the spec's
 * I/O matrix, because the matrix IS the contract for this tool. What a Builder
 * buys here is the normalization (raw ArkLeg → media recording → platform
 * meeting) plus how far ingest got, so the cases that matter most are the ones
 * where a piece of that join is MISSING: every one of them has to come back as
 * an explicit `{ available: false, reason }` block rather than a null, a zero,
 * or a silently dropped key.
 */
describe('get_hearing_ingestion_shape (story 3.5)', () => {
  const TOOL = 'get_hearing_ingestion_shape'

  /** One media summary row, fully joined. Overrides bend a single field.
   *
   *  All four ids are DISTINCT on purpose: when `arkleg_hearing_id` and
   *  `arkleg_hearing_slug` carry the same string, every slug-keyed lookup is
   *  answered by the earlier `arkleg_hearing_id` clause and the slug branch —
   *  the one that lets a hearing opened by its platform id find its recording —
   *  is never executed by any test in this block. */
  function shapeHearing(overrides: Record<string, unknown> = {}) {
    return {
      hearing_id: 'h-9',
      arkleg_hearing_id: 'ark-hearing-9',
      arkleg_hearing_slug: '2026-06-01-house-public-health',
      platform_scheduled_meeting_id: 'meet-9',
      title: 'House Public Health',
      date: '2026-06-01',
      ingest_status: 'matched',
      duration_ms: 3_600_000,
      content_duration_ms: 3_500_000,
      segment_count: 412,
      has_transcript: true,
      has_summary: true,
      has_moments: false,
      ...overrides,
    }
  }

  /** The platform scheduled meeting the row above joins to. */
  function shapeMeeting(overrides: Record<string, unknown> = {}) {
    return {
      id: 'meet-9',
      arkleg_meeting_id: 'ark-meet-9',
      jurisdiction: 'AR',
      meeting_date: '2026-06-01',
      committee: {
        id: 'c9',
        name: 'HOUSE PUBLIC HEALTH',
        chamber: 'H',
        arkleg_committee_id: '090',
      },
      has_agenda: true,
      arkleg_hearing_slug: '2026-06-01-house-public-health',
      agenda: [],
      ...overrides,
    }
  }

  function mockShape(
    hearing: Record<string, unknown> | null = shapeHearing(),
    meeting: Record<string, unknown> | null = shapeMeeting(),
  ) {
    mocks.listAllMediaHearings.mockResolvedValue(
      (hearing ? [hearing] : []) as any,
    )
    // Set unconditionally: `clearAllMocks` wipes call records but LEAVES the
    // previous test's implementation installed, so a `null` meeting that just
    // skipped this line would silently inherit the last fixture the moment a
    // case reaches `getHearing` at all.
    mocks.getHearing.mockResolvedValue((meeting ?? null) as any)
  }

  it.each([
    ['media hearing_id', 'h-9'],
    ['arkleg_hearing_id', 'ark-hearing-9'],
    ['platform_scheduled_meeting_id', 'meet-9'],
    ['arkleg_hearing_slug', '2026-06-01-house-public-health'],
  ])('resolves a hearing by its %s', async (_label, ref) => {
    mockShape()
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: ref }, {})
    const out = payload(res)
    expect(out.available).toBe(true)
    expect(out.join_keys).toEqual({
      media_hearing_id: 'h-9',
      arkleg_hearing_id: 'ark-hearing-9',
      arkleg_hearing_slug: '2026-06-01-house-public-health',
      platform_scheduled_meeting_id: 'meet-9',
    })
    expect(out.ingest_coverage.available).toBe(true)
    expect(out.platform_record.available).toBe(true)
    // Exactly one entry: this is a per-record lookup, not an enumeration.
    expect(provenance(res)).toHaveLength(1)
    expect(provenance(res)[0].source_type).toBe('hearing')
  })

  it('resolves by the deterministic arkleg_hearing_slug when that is the only shared key', async () => {
    // The slug is what lets a hearing opened by its PLATFORM id find its
    // recording before the substrate has resolved platform_scheduled_meeting_id.
    mockShape(shapeHearing({ platform_scheduled_meeting_id: null }), null)
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(
      await h[TOOL]({ hearing_ref: '2026-06-01-house-public-health' }, {}),
    )
    expect(out.available).toBe(true)
    expect(out.join_keys.media_hearing_id).toBe('h-9')
  })

  it('scans both states by default, so an MS recording is not invisible', async () => {
    mockShape()
    const h = captureHandlers({ tier: 'builder' })
    await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(mocks.listAllMediaHearings.mock.calls[0][0]).toBe('ALL')
    await h[TOOL]({ hearing_ref: 'h-9', jurisdiction: 'MS' }, {})
    expect(mocks.listAllMediaHearings.mock.calls[1][0]).toBe('MS')
  })

  it('reports a transcribed hearing as ready and cites the transcript record', async () => {
    mockShape()
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(payload(res).ingest_coverage).toEqual({
      available: true,
      ingest_status: 'matched',
      transcript_ready: true,
      has_transcript: true,
      segment_count: 412,
      duration_ms: 3_600_000,
      has_summary: true,
      has_moments: false,
      content_duration_ms: 3_500_000,
    })
    expect(provenance(res)).toEqual([
      {
        source_id: 'h-9',
        source_type: 'hearing',
        locator: {
          kind: 'substrate_path',
          system: 'media',
          path: '/api/modules/media/hearings/h-9/transcript',
        },
      },
    ])
  })

  it.each(['pending', 'downloading', 'downloaded', 'transcribing', 'failed'])(
    'still reports coverage for a %s recording and falls back to the platform meeting',
    async (status) => {
      // The transcript path would 404 for these, so citing it would be worse
      // than useless — the platform meeting it joins to is what really exists.
      mockShape(shapeHearing({ ingest_status: status, has_transcript: false }))
      const h = captureHandlers({ tier: 'builder' })
      const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
      expect(payload(res).ingest_coverage).toMatchObject({
        available: true,
        ingest_status: status,
        transcript_ready: false,
        has_transcript: false,
      })
      expect(provenance(res)[0].locator).toEqual({
        kind: 'substrate_path',
        system: 'platform',
        path: '/api/hearings/meet-9',
      })
    },
  )

  it('treats a reviewed recording as ready too, not just a matched one', async () => {
    // Both terminal statuses are ready in `transcriptReady`; asserting only
    // `matched` would leave the other half of the split unverified.
    mockShape(shapeHearing({ ingest_status: 'reviewed' }))
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(payload(res).ingest_coverage).toMatchObject({
      ingest_status: 'reviewed',
      transcript_ready: true,
    })
    expect(provenance(res)[0].locator.system).toBe('media')
  })

  it('does not call a transcript ready when the status says so but no transcript row exists', async () => {
    // BOTH halves, the rule `list_recent_hearings` documents: a matched/reviewed
    // status with no transcript row is just as unopenable as a pending one, and
    // the media transcript read 404s on it. The RESULT and the CITATION are
    // asserted together here on purpose — they read the same field, so they
    // cannot disagree about what exists.
    mockShape(shapeHearing({ ingest_status: 'matched', has_transcript: false }))
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(payload(res).ingest_coverage).toMatchObject({
      available: true,
      ingest_status: 'matched',
      transcript_ready: false,
      has_transcript: false,
    })
    expect(provenance(res)[0].locator).toEqual({
      kind: 'substrate_path',
      system: 'platform',
      path: '/api/hearings/meet-9',
    })
  })

  it('calls a provisional transcript ready and says it is provisional', async () => {
    mockShape(shapeHearing({ ingest_status: 'provisional', transcript_provisional: true }))
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(payload(res).ingest_coverage).toMatchObject({
      available: true,
      ingest_status: 'provisional',
      transcript_ready: true,
      transcript_provisional: true,
    })
    expect(provenance(res)[0].locator.system).toBe('media')
  })

  it('reports a miss when the matched media row carries no hearing_id', async () => {
    // A record with no id is not citable, so it cannot go out as an available
    // payload whose provenance would have to say nothing matched.
    mockShape(shapeHearing({ hearing_id: '' }), null)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'meet-9' }, {})
    const out = payload(res)
    expect(out.available).toBe(false)
    expect(out.reason).toMatch(/no hearing_id/)
    expect(out.join_keys).toBeUndefined()
    expect(provenance(res)[0].provenance_status).toBe('unavailable')
  })

  it('never lets a count, a duration, a title or a date serialize as a bare null', async () => {
    mockShape(
      shapeHearing({
        segment_count: null,
        duration_ms: null,
        title: null,
        date: null,
      }),
    )
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    for (const block of [
      out.ingest_coverage.segment_count,
      out.ingest_coverage.duration_ms,
      out.title,
      out.date,
    ]) {
      expect(block).toEqual({ available: false, reason: expect.any(String) })
    }
    // The rest of the coverage still stands — unavailability is per field.
    expect(out.ingest_coverage.available).toBe(true)
  })

  it('normalizes a lowercase jurisdiction rather than reporting an empty sweep', async () => {
    mockShape()
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9', jurisdiction: ' ar ' }, {}))
    expect(mocks.listAllMediaHearings.mock.calls[0][0]).toBe('AR')
    expect(out.available).toBe(true)
  })

  it('refuses a jurisdiction outside the closed set instead of sweeping nothing', async () => {
    // The media server answers an unknown scope with an EMPTY page, which this
    // tool would otherwise publish as "not in the recorded archive" — a claim
    // about the legislature manufactured out of a typo.
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9', jurisdiction: 'Arkansas' }, {})
    const out = payload(res)
    expect(out.available).toBe(false)
    expect(out.reason).toContain("'AR'")
    expect(out.reason).toContain("'MS'")
    expect(out.reason).toContain("'ALL'")
    expect(out.reason).not.toMatch(/recorded archive/)
    expect(mocks.listAllMediaHearings).not.toHaveBeenCalled()
    // The citation echoes the result's own reason, so it cannot claim a lookup
    // that never ran found nothing.
    expect(provenance(res)[0].reason).toContain('Nothing was looked up')
  })

  it('rethrows an aborted platform read instead of inventing a substrate failure', async () => {
    const err = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
    })
    mocks.listAllMediaHearings.mockResolvedValue([shapeHearing()] as any)
    mocks.getHearing.mockRejectedValue(err)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    // A cancelled call settles as a failure, NOT as a metered success carrying a
    // reason that blames a platform fault which never happened.
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('aborted')
  })

  it('does not present a join as confirmed when the platform answers to another id', async () => {
    mocks.listAllMediaHearings.mockResolvedValue([shapeHearing()] as any)
    mocks.getHearing.mockResolvedValue(shapeMeeting({ id: 'meet-OTHER' }) as any)
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.platform_record.available).toBe(false)
    expect(out.platform_record.reason).toContain('meet-9')
    expect(out.platform_record.reason).toContain('meet-OTHER')
    expect(out.platform_record).not.toHaveProperty('meeting_id')
  })

  it('refuses an ambiguous ref instead of returning whichever row paged first', async () => {
    // The four id spaces are independent, so a ref can land on two rows. This
    // tool sells a CONFIRMED join; first-wins would publish an arbitrary one.
    mocks.listAllMediaHearings.mockResolvedValue([
      shapeHearing({ hearing_id: 'h-A', arkleg_hearing_id: 'shared-ref' }),
      shapeHearing({ hearing_id: 'h-B', arkleg_hearing_slug: 'shared-ref' }),
    ] as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'shared-ref' }, {})
    const out = payload(res)
    expect(out.available).toBe(false)
    expect(out.reason).toContain('ambiguous')
    expect(out.reason).toContain('h-A')
    expect(out.reason).toContain('h-B')
    expect(out.join_keys).toBeUndefined()
    // The ids are carried as data too, so the caller's recovery path does not
    // depend on parsing them back out of an English sentence.
    expect(out.candidate_media_hearing_ids).toEqual(['h-A', 'h-B'])
    expect(provenance(res)[0].provenance_status).toBe('unavailable')
    expect(mocks.getHearing).not.toHaveBeenCalled()
  })

  it('does not tell the caller to re-ask by id when no colliding row has one', async () => {
    // Advice that cannot be followed is worse than none: without a media id on
    // either row, "re-ask with the media hearing_id" is a dead end.
    mocks.listAllMediaHearings.mockResolvedValue([
      shapeHearing({ hearing_id: '', arkleg_hearing_id: 'shared-ref' }),
      shapeHearing({ hearing_id: '', arkleg_hearing_slug: 'shared-ref' }),
    ] as any)
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'shared-ref' }, {}))
    expect(out.available).toBe(false)
    expect(out.reason).toContain('cannot be disambiguated by id')
    expect(out.reason).not.toMatch(/Re-ask with the media hearing_id/)
    expect(out).not.toHaveProperty('candidate_media_hearing_ids')
  })

  it('treats the same row returned twice by the sweep as one hearing, not a collision', async () => {
    // A page boundary over a library that changed mid-sweep repeats a row. That
    // is ONE hearing; refusing it as ambiguous would name the same id twice and
    // send the caller back with an id that lands right here again.
    mocks.listAllMediaHearings.mockResolvedValue([
      shapeHearing(),
      shapeHearing(),
    ] as any)
    mocks.getHearing.mockResolvedValue(shapeMeeting() as any)
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.available).toBe(true)
    expect(out.join_keys.media_hearing_id).toBe('h-9')
  })

  it('survives a non-object row in the sweep instead of failing the whole call', async () => {
    // The rows are read as records BEFORE they are matched; matching the raw row
    // first would dereference the null and convert a successful substrate read
    // into a metered failure.
    mocks.listAllMediaHearings.mockResolvedValue([
      null,
      'not-a-row',
      shapeHearing(),
    ] as any)
    mocks.getHearing.mockResolvedValue(shapeMeeting() as any)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(res.isError).toBeFalsy()
    expect(payload(res).join_keys.media_hearing_id).toBe('h-9')
  })

  it('reports a cancelled platform meeting as cancelled', async () => {
    // The join holds, but answering "what does this recording link to" without
    // the cancellation the substrate served presents a meeting that never sat as
    // though it did.
    mocks.listAllMediaHearings.mockResolvedValue([shapeHearing()] as any)
    mocks.getHearing.mockResolvedValue(
      shapeMeeting({ is_cancelled: true, is_legislative: true }) as any,
    )
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.platform_record.available).toBe(true)
    expect(out.platform_record.is_cancelled).toBe(true)
    expect(out.platform_record.is_legislative).toBe(true)
  })

  it('omits the cancellation flags a platform deploy did not serve', async () => {
    mockShape()
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.platform_record.available).toBe(true)
    expect(out.platform_record).not.toHaveProperty('is_cancelled')
    expect(out.platform_record).not.toHaveProperty('is_legislative')
  })

  it('does not publish a missing has_transcript as "not transcribed"', async () => {
    // Absent ≠ false, the same rule has_summary/has_moments get. Laundering the
    // silence into `false` would also steer the citation ladder off a
    // transcript that may exist.
    mockShape(shapeHearing({ has_transcript: undefined }))
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    const out = payload(res)
    expect(out.ingest_coverage.available).toBe(true)
    for (const block of [
      out.ingest_coverage.has_transcript,
      out.ingest_coverage.transcript_ready,
    ]) {
      expect(block).toEqual({
        available: false,
        reason: expect.stringContaining('has_transcript'),
      })
    }
    // Unknown readiness cites the platform meeting, never the transcript path.
    expect(provenance(res)[0].locator.system).toBe('platform')
  })

  it('never lets a malformed content_duration_ms serialize as a bare null', async () => {
    mockShape(shapeHearing({ content_duration_ms: Number.NaN }))
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.ingest_coverage).not.toHaveProperty('content_duration_ms')
  })

  it('does not cite a platform meeting the same call could not read', async () => {
    // One rung down from the transcript rule: citing /api/hearings/<id> after
    // reporting that read unreadable would hand back a locator this very result
    // says does not open.
    mockShape(shapeHearing({ ingest_status: 'pending', has_transcript: false }))
    mocks.getHearing.mockRejectedValue(new Error('stateleg /api/hearings → 500'))
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(payload(res).platform_record.available).toBe(false)
    expect(provenance(res)[0]).toMatchObject({
      source_id: 'h-9',
      locator: null,
      provenance_status: 'unavailable',
    })
  })

  it('names an ingest status it does not recognize rather than calling it not-ready', async () => {
    // `transcriptReady` answers false for anything outside the known set, so a
    // status this server cannot interpret would otherwise be laundered into a
    // confident readiness claim.
    mockShape(shapeHearing({ ingest_status: 'quarantined' }))
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.available).toBe(true)
    expect(out.ingest_coverage).toEqual({
      available: false,
      reason: expect.stringContaining('quarantined'),
    })
    expect(out.ingest_coverage.transcript_ready).toBeUndefined()
  })

  it('says so when a recording has neither a transcript nor a platform join key', async () => {
    mockShape(
      shapeHearing({
        ingest_status: 'failed',
        has_transcript: false,
        platform_scheduled_meeting_id: null,
      }),
      null,
    )
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(provenance(res)).toEqual([
      {
        source_id: 'h-9',
        source_type: 'hearing',
        locator: null,
        provenance_status: 'unavailable',
        reason: expect.stringContaining('no platform scheduled meeting was confirmed'),
      },
    ])
  })

  it('names the missing join key when the recording is not joined to a platform meeting', async () => {
    mockShape(shapeHearing({ platform_scheduled_meeting_id: null }), null)
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    // The MEDIA half is still fully available — unavailability is per block.
    expect(out.available).toBe(true)
    expect(out.ingest_coverage.available).toBe(true)
    expect(out.join_keys.platform_scheduled_meeting_id).toEqual({
      available: false,
      reason: expect.stringContaining('platform join key'),
    })
    expect(out.platform_record).toEqual({
      available: false,
      reason: expect.stringContaining('platform_scheduled_meeting_id'),
    })
    expect(mocks.getHearing).not.toHaveBeenCalled()
  })

  it('names the missing key when the ingest never slugged the recording', async () => {
    mockShape(shapeHearing({ arkleg_hearing_slug: null }))
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.join_keys.arkleg_hearing_slug).toEqual({
      available: false,
      reason: expect.stringContaining('slug'),
    })
  })

  it('does not fail the call when the platform read throws', async () => {
    mocks.listAllMediaHearings.mockResolvedValue([shapeHearing()] as any)
    mocks.getHearing.mockRejectedValue(
      new Error('stateleg /api/hearings/meet-9 → 404'),
    )
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'h-9' }, {})
    expect(res.isError).toBeFalsy()
    const out = payload(res)
    expect(out.available).toBe(true)
    expect(out.platform_record).toEqual({
      available: false,
      reason: expect.stringContaining('meet-9'),
    })
    // The media half — and its citation — survive the platform failure.
    expect(out.ingest_coverage.available).toBe(true)
    expect(provenance(res)[0].locator.system).toBe('media')
  })

  it('reports an unresolvable join key when the platform returns no meeting', async () => {
    mocks.listAllMediaHearings.mockResolvedValue([shapeHearing()] as any)
    mocks.getHearing.mockResolvedValue(undefined as any)
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.platform_record).toEqual({
      available: false,
      reason: expect.stringContaining('does not resolve'),
    })
  })

  it('never presents a zeroed coverage block when the substrate supplied no ingest_status', async () => {
    mockShape(shapeHearing({ ingest_status: null }))
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.available).toBe(true)
    expect(out.ingest_coverage).toEqual({
      available: false,
      reason: expect.stringContaining('ingest_status'),
    })
    expect(out.ingest_coverage.transcript_ready).toBeUndefined()
    expect(out.ingest_coverage.segment_count).toBeUndefined()
  })

  it('omits optional coverage fields the media deploy did not serve', async () => {
    // Absent ≠ false. An older media-api serves no has_summary/has_moments at
    // all, and nulling them in would read as "generated: no".
    mockShape(
      shapeHearing({
        has_summary: undefined,
        has_moments: undefined,
        content_duration_ms: undefined,
      }),
    )
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.ingest_coverage).not.toHaveProperty('has_summary')
    expect(out.ingest_coverage).not.toHaveProperty('has_moments')
    expect(out.ingest_coverage).not.toHaveProperty('content_duration_ms')
  })

  it('drops an explicitly null optional flag rather than publishing the null', async () => {
    // `null` is the likelier wire shape from a partially-migrated media deploy
    // than `undefined`, and a bare null inside an `available: true` block is the
    // exact output every guard in this block exists to prevent.
    mockShape(shapeHearing({ has_summary: null, has_moments: null }))
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(await h[TOOL]({ hearing_ref: 'h-9' }, {}))
    expect(out.ingest_coverage.available).toBe(true)
    expect(out.ingest_coverage).not.toHaveProperty('has_summary')
    expect(out.ingest_coverage).not.toHaveProperty('has_moments')
  })

  it('returns an honest miss for a ref that matches nothing', async () => {
    mockShape(null, null)
    const h = captureHandlers({ tier: 'builder' })
    const res = await h[TOOL]({ hearing_ref: 'not-a-hearing' }, {})
    expect(res.isError).toBeFalsy()
    const out = payload(res)
    expect(out.available).toBe(false)
    // Scoped to THIS SCAN, never "the hearing does not exist": the sweep is
    // bounded (page-capped, jurisdiction-scoped), so an absolute negative is a
    // claim about the legislature the lookup did not earn.
    expect(out.reason).toMatch(/not found in this scan/i)
    // The only mention of non-existence is the PROHIBITION against concluding
    // it, never an instruction to state it — and the boundedness of the scan is
    // stated outright rather than left for the reader to know.
    expect(out.reason).toContain(
      'rather than concluding that the hearing was never recorded or does not exist',
    )
    expect(out.reason).toContain('carries no completeness guarantee')
    // No "likeliest reading" verdict: the sweep is page-capped, so ranking
    // "never recorded" as the probable truth is a conclusion it cannot support.
    expect(out.reason).not.toMatch(/likeliest/i)
    expect(out.join_keys).toBeUndefined()
    expect(provenance(res)).toEqual([
      {
        source_id: 'not-a-hearing',
        source_type: 'hearing',
        locator: null,
        provenance_status: 'unavailable',
        // The result's OWN reason is what gets cited, so the entry cannot say
        // "nothing matched" on a call that never looked.
        reason: expect.stringContaining('No recorded hearing in the scanned media library'),
      },
    ])
  })

  it('hedges a miss on the jurisdiction that was actually scanned', async () => {
    // An AR-only scan cannot speak for MS. Reporting "not recorded" flat would
    // publish a fabricated absence produced by the caller's own narrowing.
    mockShape(null, null)
    const h = captureHandlers({ tier: 'builder' })
    const out = payload(
      await h[TOOL]({ hearing_ref: 'not-a-hearing', jurisdiction: 'AR' }, {}),
    )
    expect(out.available).toBe(false)
    expect(out.reason).toContain('this scan covered AR only')
  })

  it('lets the SDK own the empty ref: the schema itself refuses it', () => {
    // `''` and a missing argument never reach `run` in production — the SDK
    // validates `inputSchema` first — so this half is asserted against the
    // SCHEMA. Driving the handler with `undefined` would prove nothing about
    // the wire, because that call cannot happen there.
    const schema = TOOL_DEFS.find((d) => d.name === TOOL)!.inputSchema
    const hearingRef = schema.hearing_ref as unknown as z.ZodType
    expect(hearingRef.safeParse('').success).toBe(false)
    expect(hearingRef.safeParse(undefined).success).toBe(false)
    expect(hearingRef.safeParse('h-9').success).toBe(true)
  })

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
  ])(
    'refuses a %s hearing_ref without touching the substrate',
    async (_label, ref) => {
      const h = captureHandlers({ tier: 'builder' })
      const res = await h[TOOL]({ hearing_ref: ref }, {})
      expect(payload(res).available).toBe(false)
      expect(mocks.listAllMediaHearings).not.toHaveBeenCalled()
      expect(mocks.getHearing).not.toHaveBeenCalled()
      // Still citable-by-absence: the sweep's "no record goes out uncited" rule
      // holds even when there was no record to look up.
      expect(provenance(res)).toHaveLength(1)
      expect(provenance(res)[0].provenance_status).toBe('unavailable')
    },
  )

  it('reads only public substrate clients — no admin token, /internal/, or Clerk path', () => {
    // Asserted against the SOURCE because the forbidden calls are absences: a
    // behavioural test cannot prove a call that was never written isn't there.
    const src = readFileSync(
      fileURLToPath(new URL('../stateleg-tools.ts', import.meta.url)),
      'utf8',
    )
    const start = src.indexOf("name: 'get_hearing_ingestion_shape'")
    expect(start).toBeGreaterThan(0)
    // The slice ends at the NEXT tool, whichever it turns out to be — anchoring
    // on a named neighbour makes this test quietly scan the wrong region the
    // day someone inserts a tool between the two, and it would still pass.
    const end = src.indexOf('name: ', start + 1)
    expect(end).toBeGreaterThan(start)
    const body = src.slice(start, end)
    // …and the slice really is the whole def: both ends of it are named, so a
    // region that stopped short would fail here rather than pass vacuously.
    expect(body).toContain('listAllMediaHearings')
    expect(body).toContain('P.mediaTranscript')
    for (const forbidden of [
      '/internal/',
      'mediaAdminToken',
      'getHearingReview',
      'setHearingSummary',
      'stateleg-me-api',
      'meToken',
    ]) {
      expect(body, `${TOOL} must not reach ${forbidden}`).not.toContain(
        forbidden,
      )
    }
  })
})
