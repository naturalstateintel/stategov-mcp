import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  transcriptReady,
  applyPublicSpeaker,
  getHearingTranscript,
  isLikelyMediaHearingUuid,
  isLikelyNonOfficialCommittee,
  isLikelyNonOfficialHearing,
  resolveHearingTranscript,
  setHearingSummary,
} from './stateleg-media-api'
import type { TranscriptSegment } from './stateleg-media-api'

describe('transcriptReady', () => {
  it('is ready once matched or reviewed', () => {
    expect(transcriptReady('matched')).toBe(true)
    expect(transcriptReady('reviewed')).toBe(true)
    expect(transcriptReady('transcribing')).toBe(false)
  })

  it('is ready while the provisional live-capture text stands in', () => {
    expect(transcriptReady('provisional')).toBe(true)
    expect(transcriptReady('downloaded', true)).toBe(true)
    expect(transcriptReady('downloaded', false)).toBe(false)
    expect(transcriptReady('downloaded')).toBe(false)
  })
})

describe('isLikelyMediaHearingUuid', () => {
  it('accepts a canonical media hearing UUID', () => {
    expect(isLikelyMediaHearingUuid('3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(true)
    expect(isLikelyMediaHearingUuid('3F2504E0-4F89-41D3-9A0C-0305E82C3301')).toBe(true)
  })

  it('rejects the arkleg slug / date id the agent may cite instead', () => {
    // Real example from the field — resolved via the hearings list, not direct.
    expect(isLikelyMediaHearingUuid('2026-05-29-boys-state')).toBe(false)
    expect(isLikelyMediaHearingUuid('boys-state')).toBe(false)
    expect(isLikelyMediaHearingUuid('')).toBe(false)
    expect(isLikelyMediaHearingUuid('not-a-uuid-1234')).toBe(false)
  })
})

describe('isLikelyNonOfficialHearing', () => {
  it('flags mock / youth / training recordings as non-official', () => {
    expect(isLikelyNonOfficialHearing('Boys State 2026 — Mock Session')).toBe(true)
    expect(isLikelyNonOfficialHearing('Arkansas Girls State')).toBe(true)
    expect(isLikelyNonOfficialHearing('Model Legislature Day')).toBe(true)
    expect(isLikelyNonOfficialHearing('Youth in Government')).toBe(true)
    expect(isLikelyNonOfficialHearing('Mock Trial Finals')).toBe(true)
  })

  it('treats real committee/floor titles (and unknowns) as official', () => {
    expect(isLikelyNonOfficialHearing('House Committee on Public Health')).toBe(false)
    expect(isLikelyNonOfficialHearing('Senate Revenue and Taxation')).toBe(false)
    expect(isLikelyNonOfficialHearing('State Agencies Committee')).toBe(false)
    expect(isLikelyNonOfficialHearing('')).toBe(false)
    expect(isLikelyNonOfficialHearing(null)).toBe(false)
  })
})

describe('resolveHearingTranscript fallback scan', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("scans the media library with jurisdiction 'ALL' (the AR server default would dead-end every MS id)", async () => {
    const urls: Array<string> = []
    const jsonRes = (body: unknown) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(''),
    })
    vi.stubGlobal(
      'fetch',
      vi.fn((url: RequestInfo | URL) => {
        const u = String(url)
        urls.push(u)
        if (u.includes('/transcript')) {
          return Promise.resolve(jsonRes({ hearing_id: 'm-uuid', segments: [] }))
        }
        return Promise.resolve(
          jsonRes({
            total: 1,
            hearings: [
              {
                hearing_id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
                arkleg_hearing_id: 'ms-3hI3FGyLbjg',
                platform_scheduled_meeting_id: 'psm-ms-1',
                title: 'Public Health and Welfare',
                date: '2026-06-04',
                ingest_status: 'matched',
                duration_ms: 1000,
                content_duration_ms: 1000,
                segment_count: 1,
                has_transcript: true,
              },
            ],
          }),
        )
      }),
    )

    // A platform meeting id is not a media UUID → goes straight to the list scan.
    await resolveHearingTranscript('psm-ms-1')

    const listUrl = urls.find((u) => u.includes('/api/modules/media/hearings?'))
    expect(listUrl).toBeDefined()
    expect(listUrl).toContain('jurisdiction=ALL')
  })

  const jsonRes = (body: unknown) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(''),
  })

  const mediaRow = (over: Record<string, unknown>) => ({
    hearing_id: '00000000-0000-0000-0000-000000000000',
    arkleg_hearing_id: 'x',
    platform_scheduled_meeting_id: null,
    arkleg_hearing_slug: null,
    title: 'Filler',
    date: '2026-07-01',
    ingest_status: 'matched',
    duration_ms: 1,
    content_duration_ms: 1,
    segment_count: 1,
    has_transcript: true,
    ...over,
  })

  it('pages past the first 200 rows (the target sits beyond a full first page)', async () => {
    // Regression for the single-`limit:200` scan: once the library crossed 200
    // rows, anything beyond was unresolvable. Page 0 is a FULL page of fillers
    // (none match); the target only appears on page 1. Finding it proves we page.
    const target = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    let transcriptFetchedFor: string | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn((url: RequestInfo | URL) => {
        const u = String(url)
        if (u.includes('/transcript')) {
          transcriptFetchedFor = u
          return Promise.resolve(jsonRes({ hearing_id: target, segments: [] }))
        }
        const offset = Number(new URL(u, 'http://x').searchParams.get('offset'))
        if (offset === 0) {
          // 100 filler rows → a full page, forcing a second page fetch.
          return Promise.resolve(
            jsonRes({
              total: 130,
              hearings: Array.from({ length: 100 }, (_, i) =>
                mediaRow({ hearing_id: `filler-${i}`, platform_scheduled_meeting_id: `psm-${i}` }),
              ),
            }),
          )
        }
        return Promise.resolve(
          jsonRes({
            total: 130,
            hearings: [mediaRow({ hearing_id: target, platform_scheduled_meeting_id: 'psm-target' })],
          }),
        )
      }),
    )

    const tx = await resolveHearingTranscript('psm-target')
    expect(tx.hearing_id).toBe(target)
    expect(transcriptFetchedFor).toContain(encodeURIComponent(target))
  })

  it('resolves by the shared arkleg_hearing_slug when the platform link is null', async () => {
    // The fractured-hearing case: the recording carries the slug but NOT the
    // platform_scheduled_meeting_id, so only the deterministic slug match links it.
    const target = 'ffffffff-1111-2222-3333-444444444444'
    vi.stubGlobal(
      'fetch',
      vi.fn((url: RequestInfo | URL) => {
        const u = String(url)
        if (u.includes('/transcript')) {
          return Promise.resolve(jsonRes({ hearing_id: target, segments: [] }))
        }
        return Promise.resolve(
          jsonRes({
            total: 1,
            hearings: [
              mediaRow({
                hearing_id: target,
                platform_scheduled_meeting_id: null,
                arkleg_hearing_slug: '2026-07-01-public-health-welfare-and-labor-committee-senate',
              }),
            ],
          }),
        )
      }),
    )

    const tx = await resolveHearingTranscript(
      '2026-07-01-public-health-welfare-and-labor-committee-senate',
    )
    expect(tx.hearing_id).toBe(target)
  })
})

describe('setHearingSummary', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.STATELEG_MEDIA_ADMIN_TOKEN
  })

  it('POSTs to the admin summary endpoint with the admin token + correct body', async () => {
    let captured: { url: string; init: RequestInit } | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn((url: RequestInfo | URL, init: RequestInit) => {
        captured = { url: String(url), init }
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: () => Promise.resolve({ ok: true, hearing_id: 'h-1' }),
          text: () => Promise.resolve(''),
        })
      }),
    )

    await setHearingSummary('h-1', 'A neutral recap.', 'claude-sonnet-4-6', 'tok-123')

    expect(captured).not.toBeNull()
    const c = captured as unknown as { url: string; init: RequestInit }
    expect(c.url).toContain('/api/modules/media/admin/hearings/h-1/summary')
    expect(c.init.method).toBe('POST')
    expect((c.init.headers as Record<string, string>)['X-Admin-Token']).toBe('tok-123')
    expect(JSON.parse(c.init.body as string)).toEqual({
      summary_text: 'A neutral recap.',
      model: 'claude-sonnet-4-6',
    })
  })

  it('sends model: null when no model is given', async () => {
    process.env.STATELEG_MEDIA_ADMIN_TOKEN = 'env-tok'
    let body: unknown = null
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: RequestInfo | URL, init: RequestInit) => {
        body = JSON.parse(init.body as string)
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: () => Promise.resolve({ ok: true }),
          text: () => Promise.resolve(''),
        })
      }),
    )
    await setHearingSummary('h-1', 'recap')
    expect(body).toEqual({ summary_text: 'recap', model: null })
  })

  it('throws on a non-OK response (so the sweep can log + continue)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 404,
          statusText: 'Not Found',
          json: () => Promise.resolve({}),
          text: () => Promise.resolve('unknown hearing'),
        }),
      ),
    )
    await expect(setHearingSummary('nope', 'recap', undefined, 'tok')).rejects.toThrow(/404/)
  })
})

describe('isLikelyNonOfficialCommittee', () => {
  it('flags mock bodies so their roster Members card is suppressed', () => {
    expect(isLikelyNonOfficialCommittee('BOYS STATE')).toBe(true)
    expect(isLikelyNonOfficialCommittee('GIRLS STATE')).toBe(true)
  })

  it('keeps real committees official', () => {
    expect(isLikelyNonOfficialCommittee('EDUCATION COMMITTEE - SENATE')).toBe(false)
    expect(isLikelyNonOfficialCommittee('JUDICIARY COMMITTEE - HOUSE')).toBe(false)
    expect(isLikelyNonOfficialCommittee(null)).toBe(false)
  })
})

describe('D16b public speaker mapping', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // A public segment as the substrate serves it since D16b: the one `speaker`
  // field, no top-level identity / source_method / confidence.
  const pub = (speaker: unknown): TranscriptSegment =>
    ({
      idx: 3,
      start_ms: 1000,
      end_ms: 2000,
      text: 'Thank you, Madam Chair.',
      diarization_label: 'B',
      speaker,
    }) as unknown as TranscriptSegment

  it('maps a verified speaker to a confirmed (manual) name', () => {
    const out = applyPublicSpeaker(
      pub({ name: 'Clarke Tucker', legislator_id: 'leg-1', verified: true }),
    )
    expect(out.speaker_display_name).toBe('Clarke Tucker')
    expect(out.legislator_id).toBe('leg-1')
    expect(out.source_method).toBe('manual')
    expect(out.confidence).toBeNull()
  })

  it('maps an auto-tier speaker to speaker_v2 so readers mark it automatic', () => {
    const out = applyPublicSpeaker(pub({ name: 'Paula Stone', legislator_id: null, verified: false }))
    expect(out.speaker_display_name).toBe('Paula Stone')
    expect(out.legislator_id).toBeNull()
    expect(out.source_method).toBe('speaker_v2')
  })

  it('leaves a null speaker (or a blank name) unnamed, never guessed', () => {
    for (const sp of [null, { name: '  ', legislator_id: 'leg-9', verified: true }]) {
      const out = applyPublicSpeaker(pub(sp))
      expect(out.speaker_display_name).toBeNull()
      expect(out.legislator_id).toBeNull()
      expect(out.legislator_name).toBeNull()
      expect(out.source_method).toBe('unknown')
    }
  })

  it('passes a segment with no speaker key (older substrate) through untouched', () => {
    const legacy = {
      ...pub(undefined),
      speaker_display_name: 'Legacy Name',
      source_method: 'voice_match',
      confidence: 0.9,
    } as TranscriptSegment
    delete (legacy as { speaker?: unknown }).speaker
    expect(applyPublicSpeaker(legacy)).toBe(legacy)
  })

  it('getHearingTranscript applies the mapping to every segment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: () =>
            Promise.resolve({
              hearing_id: 'h1',
              segments: [
                pub({ name: 'Clarke Tucker', legislator_id: 'leg-1', verified: true }),
                pub({ name: 'Paula Stone', legislator_id: null, verified: false }),
                pub(null),
              ],
            }),
          text: () => Promise.resolve(''),
        }),
      ),
    )
    const t = await getHearingTranscript('h1')
    expect(t.segments.map((s) => [s.speaker_display_name, s.source_method])).toEqual([
      ['Clarke Tucker', 'manual'],
      ['Paula Stone', 'speaker_v2'],
      [null, 'unknown'],
    ])
  })
})
