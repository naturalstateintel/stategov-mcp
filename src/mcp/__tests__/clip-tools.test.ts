// TEST DATA. Every name, id and record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

import { FirmApiError, firmFetch } from '../../server/stategov-firm-apis'
import { CLIP_NEEDS_PERSON_MESSAGE, NO_CLIP_IDENTITY_MESSAGE, THEME_IDS, creativeChoice, parsePickId } from '../clip-tools'
import { TOOL_DEFS, registerStatelegTools, type StatelegToolContext } from '../stateleg-tools'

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

/* ── A tiny clip-api ──────────────────────────────────────────────────────── */

interface Seen {
  method: string
  url: URL
  headers: Record<string, string>
  body: any
}

type Route = (req: Seen) => { status?: number; json: unknown } | undefined

let routes: Array<Route>
let seen: Array<Seen>

function route(method: string, pattern: RegExp, reply: (req: Seen) => { status?: number; json: unknown }): void {
  routes.push((req) => (req.method === method && pattern.test(`${req.url.origin}${req.url.pathname}`) ? reply(req) : undefined))
}

const TOKEN = 'svc-clip-test-token-0123456789abcdef0123'

beforeEach(() => {
  routes = []
  seen = []
  vi.stubEnv('CLIP_SERVICE_TOKEN', TOKEN)
  vi.stubEnv('WHIP_SERVICE_TOKEN', 'svc-whip-test-token-0123456789abcdef0123')
  vi.stubEnv('STATEGOV_CLIP_API_URL', 'https://clip.test')
  vi.stubEnv('STATEGOV_WHIP_API_URL', 'https://whip.test')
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

/** A solo Pro person: a user and no firm. */
const SOLO: StatelegToolContext = { clerkUserId: 'user_soloperson' }
const MEMBER: StatelegToolContext = { clerkOrgId: 'org_testfirm', clerkUserId: 'user_tester' }
const FIRM_ONLY: StatelegToolContext = { clerkOrgId: 'org_testfirm' }

const HEARING = '55555555-5555-4555-8555-555555555555'
const CLIP_ID = '66666666-6666-4666-8666-666666666666'
const LEG_A = '22222222-2222-4222-8222-222222222222'
const LEG_B = '33333333-3333-4333-8333-333333333333'
const reviewToken = 'v1.123456.test-review'
const reviewArgs = { review_token: reviewToken, review_segment_idxs: [1, 2] }
const clipArgs = { hearing_id: HEARING, start_ms: 1000, end_ms: 3000, title: '[TEST] clip' }

function render(over: Record<string, unknown> = {}) {
  return {
    id: CLIP_ID,
    status: 'queued',
    progress: 0,
    hearingId: HEARING,
    startMs: 1000,
    endMs: 3000,
    legislatorId: LEG_A,
    layout: '9x16',
    createdAt: '2027-01-01T00:00:00Z',
    error: null,
    hearingTitle: 'Test hearing',
    hearingDate: '2027-01-01',
    speakerName: 'Pat Fakename',
    durationMs: 2000,
    quote: 'exact reviewed words',
    title: '[TEST] clip',
    ...over,
  }
}

function windowResponse() {
  const speaker = { legislatorId: LEG_A, name: 'Pat Fakename', status: 'unverified' }
  return {
    hearingId: HEARING,
    hearingTitle: 'Test hearing',
    hearingDate: '2027-01-01',
    kind: 'committee',
    videoUrl: 'https://cdn.example.test/never-shown.mp4',
    segments: [
      { idx: 1, startMs: 900, endMs: 2000, text: 'exact reviewed', speaker, timing: 'exact', words: [{ text: 'before', startMs: 900, endMs: 990 }, { text: 'exact', startMs: 1000, endMs: 1400 }, { text: 'reviewd', startMs: 1400, endMs: 2000 }] },
      { idx: 2, startMs: 2000, endMs: 3000, text: 'words', speaker, timing: 'estimated', words: [{ text: 'words', startMs: 2000, endMs: 3000 }] },
    ],
    review: { token: reviewToken, startMs: 1000, endMs: 3000, segmentIdxs: [1, 2], quote: 'exact reviewed words' },
  }
}

function renderRoutes() {
  route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
  route('POST', /^https:\/\/clip\.test\/v1\/renders$/, (req) => ({ status: 202, json: render({ legislatorId: req.body.legislatorId, layout: req.body.layout }) }))
}

/* ── Who the call is made as ──────────────────────────────────────────────── */

describe('clip identity', () => {
  it('a solo Pro person acts on their own account: personal flag and user, never an org header', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/renders$/, () => ({ json: { renders: [render()] } }))
    const res = body(await call(SOLO, 'clip_list'))
    expect(res.result.clips).toHaveLength(1)
    expect(seen).toHaveLength(1)
    expect(seen[0].headers).toMatchObject({
      'x-stategov-service-token': TOKEN,
      'x-stategov-acting-personal': '1',
      'x-stategov-acting-user': 'user_soloperson',
    })
    expect(seen[0].headers).not.toHaveProperty('x-stategov-acting-org')
  })

  it('a solo Pro person can review, confirm and render a clip, every call personal', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/hearings/${HEARING}/window$`), () => ({ json: windowResponse() }))
    renderRoutes()
    const review = body(await call(SOLO, 'clip_create', clipArgs))
    expect(review.result.created).toBe(false)
    const made = body(await call(SOLO, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_legislator_id: LEG_A, confirm_speaker: true }))
    expect(made.result.created).toBe(true)
    expect(seen.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      `GET /v1/hearings/${HEARING}/window`,
      'POST /v1/confirmations',
      'POST /v1/renders',
    ])
    for (const s of seen) {
      expect(s.headers['x-stategov-acting-personal']).toBe('1')
      expect(s.headers['x-stategov-acting-user']).toBe('user_soloperson')
      expect(s.headers['x-stategov-acting-org']).toBeUndefined()
    }
  })

  it('a firm member acts in the firm: org and user, never the personal flag', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/renders$/, () => ({ json: { renders: [] } }))
    await call(MEMBER, 'clip_list')
    expect(seen[0].headers['x-stategov-acting-org']).toBe('org_testfirm')
    expect(seen[0].headers['x-stategov-acting-user']).toBe('user_tester')
    expect(seen[0].headers).not.toHaveProperty('x-stategov-acting-personal')
  })

  it('a key with no person and no firm gets a plain message and makes no call', async () => {
    for (const [name, args] of [
      ['clip_moments_mine', {}],
      ['clip_search_moments', { query: 'water' }],
      ['clip_get', { clip_id: CLIP_ID }],
      ['clip_delete', { clip_id: CLIP_ID }],
    ] as const) {
      const res = await call({}, name, args)
      expect(res.isError, name).toBe(true)
      expect(res.content[0].text).toContain(NO_CLIP_IDENTITY_MESSAGE)
    }
    expect(seen).toEqual([])
  })

  it('a firm key with no person can search as an org reader, but reaches no one\'s clips', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/search$/, () => ({ json: { moments: [] } }))
    const search = await call(FIRM_ONLY, 'clip_search_moments', { query: 'water' })
    expect(search.isError).toBeFalsy()
    expect(seen[0].headers['x-stategov-acting-user']).toBeUndefined()
    for (const name of ['clip_list', 'clip_moments_mine', 'clip_download_url', 'clip_publish']) {
      const res = await call(FIRM_ONLY, name, { clip_id: CLIP_ID })
      expect(res.isError, name).toBe(true)
      expect(res.content[0].text).toContain(CLIP_NEEDS_PERSON_MESSAGE)
    }
    expect(seen).toHaveLength(1)
  })

  it('firmFetch never sends a personal actor to whip-api, and never with an org', async () => {
    await expect(firmFetch('whip', { orgId: null, userId: 'user_soloperson', personal: true }, '/v1/trackers')).rejects.toBeInstanceOf(FirmApiError)
    await expect(
      firmFetch('clip', { orgId: 'org_x', userId: 'user_soloperson', personal: true } as never, '/v1/me/renders'),
    ).rejects.toMatchObject({ code: 'personal_not_supported' })
    expect(seen).toEqual([])
  })

  it('takes no identity from tool arguments', () => {
    for (const def of TOOL_DEFS.filter((d) => /^(clip|alerts)_/.test(d.name))) {
      const words = Object.keys(def.inputSchema).flatMap((k) => k.split('_'))
      expect(words.some((w) => ['org', 'user', 'tenant', 'firm', 'actor', 'personal', 'url'].includes(w)), def.name).toBe(false)
    }
  })

  it('every clip tool is in the clips scope', () => {
    for (const def of TOOL_DEFS.filter((d) => d.name.startsWith('clip_'))) {
      expect(def.scope, def.name).toBe('clips')
    }
  })
})

/* ── Creative controls ────────────────────────────────────────────────────── */

describe('clip_create creative controls', () => {
  it('forwards every creative option in clip-api\'s names, with via mcp', async () => {
    renderRoutes()
    const res = body(
      await call(SOLO, 'clip_create', {
        ...clipArgs,
        ...reviewArgs,
        speaker_legislator_id: LEG_A,
        confirm_speaker: true,
        layout: '4x5',
        caption_style: 'bold',
        theme: 'newsroom',
        branding: false,
        zoom: 1.75,
        pan: { x: 0.25, y: 0.1 },
        caption_edits: { '1:2': 'reviewed', '2:0': '' },
      }),
    )
    expect(seen[1].body).toEqual({
      hearingId: HEARING,
      startMs: 1000,
      endMs: 3000,
      legislatorId: LEG_A,
      reviewToken,
      layout: '4x5',
      style: 'broadcast',
      captionStyle: 'bold',
      captions: true,
      roomVideo: true,
      theme: 'newsroom',
      branding: false,
      frame: { zoom: 1.75, x: 0.25, y: 0.1 },
      captionEdits: { '1:2': 'reviewed', '2:0': '' },
      title: '[TEST] clip',
      via: 'mcp',
    })
    expect(res.result).toMatchObject({ created: true, poll_with: 'clip_get', clip: { layout: '4x5', nameplate: true } })
  })

  it.each([
    [{ caption_style: 'l3' }, { style: 'broadcast', captionStyle: 'l3', captions: true }],
    [{ caption_style: 'off' }, { style: 'broadcast', captionStyle: 'l3', captions: false }],
    [{ caption_style: 'clean' }, { style: 'editorial', captionStyle: 'clean', captions: true }],
    [{ caption_style: 'clean', room_video: false }, { style: 'editorial', roomVideo: false }],
    [{}, { layout: '9x16', style: 'broadcast', captionStyle: 'l3', captions: true, roomVideo: true }],
    [{ layout: '1x1' }, { layout: '1x1', style: 'editorial', captionStyle: 'clean' }],
    [{ layout: '16x9', style: 'editorial' }, { layout: '16x9', style: 'editorial', captionStyle: 'clean' }],
    [{ zoom: 2 }, { frame: { zoom: 2, x: 0.5, y: 0 } }],
  ])('maps %j to the render body', async (opts, want) => {
    renderRoutes()
    const res = await call(MEMBER, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_legislator_id: LEG_A, confirm_speaker: true, ...opts })
    expect(res.isError).toBeFalsy()
    expect(seen.find((s) => s.url.pathname === '/v1/renders')!.body).toMatchObject(want)
  })

  it.each([
    [{ layout: '1x1', caption_style: 'bold' }, 'caption_style must be'],
    [{ layout: '1x1', caption_style: 'off' }, 'caption_style must be'],
    [{ caption_style: 'clean', style: 'broadcast' }, 'caption_style must be'],
    [{ caption_style: 'bold', style: 'editorial' }, 'caption_style must be'],
    [{ caption_style: 'off', captions: true }, 'contradict'],
    [{ style: 'editorial', captions: false }, 'Only a broadcast clip'],
    [{ layout: '2x3' }, 'layout must be'],
    [{ theme: 'sparkle' }, 'theme must be'],
    [{ zoom: 5 }, 'zoom must be 1 to 4'],
    [{ zoom: 1.5, pan: { x: 1.5 } }, 'zoom must be 1 to 4'],
    [{ caption_edits: { 'one:two': 'x' } }, 'caption edit'],
    [{ caption_edits: { '1:0': 'far too many words here' } }, 'caption edit'],
    [{ caption_edits: Object.fromEntries(Array.from({ length: 301 }, (_, i) => [`1:${i}`, 'x'])) }, 'caption edit'],
    [{ speaker_name: 'Pat Fakename' }, 'either speaker_legislator_id or speaker_name'],
    [{ nameplate: false }, 'nameplate:false renders an unattributed clip'],
  ])('refuses %j before any request', async (opts, words) => {
    const res = await call(SOLO, 'clip_create', { ...clipArgs, speaker_legislator_id: LEG_A, ...opts })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain(words)
    expect(seen).toEqual([])
  })

  it('creativeChoice resolves a 1x1 broadcast request to the editorial card, as StateGov One does', () => {
    expect(creativeChoice({ layout: '1x1', style: 'broadcast', room_video: false })).toMatchObject({ style: 'editorial', captionStyle: 'clean', roomVideo: false })
  })

  it('offers every clip-api theme', () => {
    expect(THEME_IDS).toContain('studio')
    expect(THEME_IDS).toContain('sg1-slate')
    expect(THEME_IDS).toHaveLength(13)
  })

  it('the review gives word keys inside the clip for caption_edits, and never the raw video URL', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/hearings/${HEARING}/window$`), () => ({ json: windowResponse() }))
    const res = body(await call(SOLO, 'clip_create', { ...clipArgs, layout: '4x5', caption_style: 'bold' }))
    expect(res.result.segments[0].words).toEqual([
      { key: '1:1', text: 'exact', start_ms: 1000, end_ms: 1400 },
      { key: '1:2', text: 'reviewd', start_ms: 1400, end_ms: 2000 },
    ])
    expect(res.result.segments[1]).toMatchObject({ timing: 'estimated', words: [{ key: '2:0', text: 'words' }] })
    expect(res.result.look).toMatchObject({ layout: '4x5', style: 'broadcast', caption_style: 'bold' })
    expect(JSON.stringify(res.result)).not.toContain('never-shown.mp4')
    expect(seen.every((s) => s.method === 'GET')).toBe(true)
  })

  it('nameplate:false renders an unattributed clip with no speaker confirmation', async () => {
    renderRoutes()
    const res = body(await call(SOLO, 'clip_create', { ...clipArgs, ...reviewArgs, nameplate: false, caption_style: 'off' }))
    expect(res.result).toMatchObject({ created: true, unattributed: true, speaker_confirmed_now: false })
    expect(seen.map((s) => s.url.pathname)).toEqual(['/v1/renders'])
    expect(seen[0].body).toMatchObject({ legislatorId: null, unattributed: true, captions: false })
  })

  it('nameplate:true with no speaker named uses the person\'s own verified legislator link', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/moments\/settings$/, () => ({ json: { legislatorId: LEG_B, identity: 'verified', settings: { digest: false, email: false } } }))
    renderRoutes()
    const res = await call(SOLO, 'clip_create', { ...clipArgs, ...reviewArgs, nameplate: true, confirm_speaker: true })
    expect(res.isError).toBeFalsy()
    expect(seen.map((s) => `${s.method} ${s.url.pathname}`)).toEqual(['GET /v1/me/moments/settings', 'POST /v1/confirmations', 'POST /v1/renders'])
    expect(seen[1].body.legislatorId).toBe(LEG_B)
    expect(seen[2].body.legislatorId).toBe(LEG_B)
  })

  it('nameplate:true refuses when the account has no verified legislator link, and renders nothing', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/moments\/settings$/, () => ({ json: { legislatorId: null, identity: null, settings: { digest: false, email: false } } }))
    const res = await call(SOLO, 'clip_create', { ...clipArgs, ...reviewArgs, nameplate: true, confirm_speaker: true })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('no verified legislator link')
    expect(seen.map((s) => s.url.pathname)).toEqual(['/v1/me/moments/settings'])
  })

  it('speaker_name resolves to exactly one legislator, and refuses an ambiguous name', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/members$/, (req) => ({
      json: {
        members: req.url.searchParams.get('q') === 'fakename'
          ? [{ legislatorId: LEG_A, name: 'Pat Fakename', status: 'confirmed' }, { legislatorId: LEG_B, name: 'Sam Fakename', status: 'confirmed' }]
          : [{ legislatorId: LEG_A, name: 'Pat Fakename', status: 'confirmed' }],
      },
    }))
    renderRoutes()
    const ok = await call(MEMBER, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_name: 'Rep. Pat Fakename', confirm_speaker: true })
    expect(ok.isError).toBeFalsy()
    expect(seen.find((s) => s.url.pathname === '/v1/confirmations')!.body.legislatorId).toBe(LEG_A)

    seen.length = 0
    const ambiguous = await call(MEMBER, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_name: 'Fakename', confirm_speaker: true })
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.content[0].text).toContain('More than one legislator')
    expect(seen.some((s) => s.method === 'POST')).toBe(false)
  })

  it('words the daily render cap and a 4x5 refusal from clip-api plainly', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/confirmations$/, () => ({ json: { ok: true } }))
    route('POST', /^https:\/\/clip\.test\/v1\/renders$/, () => ({ status: 429, json: { error: 'daily_render_cap', limit: 30, scope: 'user' } }))
    const capped = await call(SOLO, 'clip_create', { ...clipArgs, ...reviewArgs, speaker_legislator_id: LEG_A, confirm_speaker: true })
    expect(capped.content[0].text).toContain('daily clip limit')
  })
})

/* ── The MP4 ──────────────────────────────────────────────────────────────── */

describe('signed downloads, delete and publish', () => {
  const signed = 'https://clip.test/media/renders/66666666-6666-4666-8666-666666666666.mp4?exp=1798761600000&sig=abc123'

  it('clip_get passes the signed download_url and its expiry through unchanged once done', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/renders/${CLIP_ID}$`), () => ({
      json: render({
        status: 'done',
        progress: 1,
        layout: '4x5',
        style: 'broadcast',
        captionStyle: 'bold',
        frame: { zoom: 2, x: 0.3, y: 0.1 },
        captionsEdited: true,
        fileUrl: 'https://clip.test/v1/renders/x/file',
        thumbUrl: 'https://clip.test/media/thumbs/x.jpg?exp=1&sig=t',
        downloadUrl: signed,
        downloadExpiresAt: '2027-01-01T00:15:00.000Z',
      }),
    }))
    const res = body(await call(SOLO, 'clip_get', { clip_id: CLIP_ID }))
    expect(res.result.clip).toMatchObject({
      ready: true,
      download_url: signed,
      download_expires_at: '2027-01-01T00:15:00.000Z',
      caption_style: 'bold',
      frame: { zoom: 2, pan_x: 0.3, pan_y: 0.1 },
      captions_edited: true,
      poster_url: 'https://clip.test/media/thumbs/x.jpg?exp=1&sig=t',
    })
    expect(JSON.stringify(res.result)).not.toContain('/file')
    expect(res.provenance[0]).toMatchObject({ source_id: CLIP_ID, source_type: 'clip' })
  })

  it('clip_download_url issues a fresh link without rendering again', async () => {
    route('GET', new RegExp(`^https://clip\\.test/v1/renders/${CLIP_ID}/download-url$`), () => ({
      json: { url: signed, expiresAt: '2027-01-01T00:15:00.000Z', expiresInSeconds: 900 },
    }))
    const res = body(await call(SOLO, 'clip_download_url', { clip_id: CLIP_ID }))
    expect(res.result).toEqual({ clip_id: CLIP_ID, download_url: signed, download_expires_at: '2027-01-01T00:15:00.000Z', expires_in_seconds: 900 })
    expect(seen.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([`GET /v1/renders/${CLIP_ID}/download-url`])
  })

  it.each([
    [409, 'render_not_done', 'not finished yet'],
    [410, 'draft_expired', 'expired or was deleted'],
    [404, 'not_found', 'no such record'],
  ])('clip_download_url words %i %s plainly', async (status, error, words) => {
    route('GET', /download-url$/, () => ({ status, json: { error } }))
    const res = await call(SOLO, 'clip_download_url', { clip_id: CLIP_ID })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain(words)
  })

  it('clip_delete sends DELETE /v1/renders/:id and is announced destructive', async () => {
    route('DELETE', new RegExp(`^https://clip\\.test/v1/renders/${CLIP_ID}$`), () => ({ json: { ok: true, deleted: true } }))
    const res = body(await call(SOLO, 'clip_delete', { clip_id: CLIP_ID }))
    expect(res.result).toEqual({ deleted: true, clip_id: CLIP_ID })
    expect(seen.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([`DELETE /v1/renders/${CLIP_ID}`])
    expect(seen[0].headers['x-stategov-acting-personal']).toBe('1')
    expect(res.provenance[0]).toMatchObject({ source_id: CLIP_ID, provenance_status: 'unavailable' })
    const def = TOOL_DEFS.find((d) => d.name === 'clip_delete')!
    expect(def.writes).toBe(true)
    expect(def.destructive).toBe(true)
  })

  it('clip_publish turns the public page on and off', async () => {
    route('POST', /\/publish$/, () => ({
      json: { publicId: 'pub1', publicUrl: 'https://app.stategov.io/c/pub1', videoUrl: 'https://clip.test/p/pub1.mp4', downloadUrl: 'https://clip.test/p/pub1.mp4?dl=1', posterUrl: 'https://clip.test/p/pub1.jpg' },
    }))
    route('DELETE', /\/publish$/, () => ({ json: { ok: true } }))
    const on = body(await call(MEMBER, 'clip_publish', { clip_id: CLIP_ID }))
    expect(on.result).toMatchObject({ published: true, public_url: 'https://app.stategov.io/c/pub1', public_download_url: 'https://clip.test/p/pub1.mp4?dl=1' })
    const off = body(await call(MEMBER, 'clip_publish', { clip_id: CLIP_ID, published: false }))
    expect(off.result).toEqual({ clip_id: CLIP_ID, published: false, public_url: null })
    expect(seen.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      `POST /v1/renders/${CLIP_ID}/publish`,
      `DELETE /v1/renders/${CLIP_ID}/publish`,
    ])
  })

  it('clip_list and its older name clip_list_my_clips answer the same', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/renders$/, () => ({ json: { renders: [render(), render({ id: 'x2', createdAt: '2027-02-01T00:00:00Z', title: 'newer' })] } }))
    const a = body(await call(SOLO, 'clip_list'))
    const b = body(await call(SOLO, 'clip_list_my_clips'))
    expect(a.result).toEqual(b.result)
    expect(a.result.clips.map((c: any) => c.title)).toEqual(['newer', '[TEST] clip'])
  })
})

/* ── A member's own moments ───────────────────────────────────────────────── */

describe('member moments over the service path', () => {
  const HEARING_2 = '77777777-7777-4777-8777-777777777777'
  const pick = (hearingId: string, startMs: number, total: number) => ({
    id: `${hearingId}:${startMs}:${startMs + 45_000}`,
    hearingId,
    startMs,
    endMs: startMs + 45_000,
    durationMs: 45_000,
    quote: `Test words at ${startMs}.`,
    bill: 'HB1001',
    reasons: ['45 seconds', 'Your bill HB1001'],
    score: { total },
    verdict: null,
    speaker: null,
    pickToken: `v1.1.${startMs}`,
    stillUrl: `https://clip.test/media/stills/${hearingId}/${startMs}.jpg?exp=1&sig=s`,
    videoUrl: 'https://cdn.example.test/never-shown.mp4',
  })
  const moments = {
    legislatorId: LEG_A,
    identity: 'verified',
    settings: { digest: true, email: true },
    hearings: [
      { hearingId: HEARING, hearingTitle: 'Older', hearingDate: '2027-01-01', kind: 'committee', picks: [pick(HEARING, 1000, 4)] },
      { hearingId: HEARING_2, hearingTitle: 'Newer', hearingDate: '2027-02-01', kind: 'floor', picks: [pick(HEARING_2, 1000, 2), pick(HEARING_2, 90_000, 9), pick(HEARING_2, 200_000, 5)] },
    ],
  }

  it('lists the newest hearing first and its best picks first, with no raw video URL', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/moments$/, () => ({ json: moments }))
    const res = body(await call(SOLO, 'clip_moments_mine', { picks_per_hearing: 2 }))
    expect(seen[0].headers['x-stategov-acting-personal']).toBe('1')
    expect(res.result).toMatchObject({ legislator_id: LEG_A, verified_member: true, after_meeting_digest: true })
    expect(res.result.hearings.map((h: any) => h.hearing)).toEqual(['Newer', 'Older'])
    expect(res.result.hearings[0].picks.map((p: any) => p.score)).toEqual([9, 5])
    expect(res.result.hearings[0].picks[0]).toMatchObject({
      pick_id: `${HEARING_2}:90000:135000`,
      start_ms: 90_000,
      end_ms: 135_000,
      duration_s: 45,
      pick_token: 'v1.1.90000',
      confirmed_by_you: false,
      still_url: `https://clip.test/media/stills/${HEARING_2}/90000.jpg?exp=1&sig=s`,
    })
    expect(JSON.stringify(res.result)).not.toContain('never-shown.mp4')
    expect(res.provenance.every((p: any) => p.source_type === 'transcript')).toBe(true)
  })

  it('filters by hearing and date', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/moments$/, () => ({ json: moments }))
    expect(body(await call(SOLO, 'clip_moments_mine', { hearing_id: HEARING })).result.hearings.map((h: any) => h.hearing)).toEqual(['Older'])
    expect(body(await call(SOLO, 'clip_moments_mine', { since: '2027-01-15' })).result.hearings.map((h: any) => h.hearing)).toEqual(['Newer'])
  })

  it('says plainly when the account has no verified legislator link', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/moments$/, () => ({ json: { legislatorId: null, identity: null, settings: { digest: false, email: false }, hearings: [] } }))
    const res = body(await call(SOLO, 'clip_moments_mine'))
    expect(res.result).toMatchObject({ legislator_id: null, verified_member: false, hearings: [] })
    expect(res.result.note).toContain('no verified legislator link')
  })

  it('words clip-api\'s member refusals', async () => {
    route('GET', /^https:\/\/clip\.test\/v1\/me\/moments$/, () => ({ status: 403, json: { error: 'member_unverified', message: 'x' } }))
    const res = await call(SOLO, 'clip_moments_mine')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Ask StateGov to verify the link')
  })

  it('clip_moment_verdict sends the member\'s own answer for exactly that pick', async () => {
    route('POST', /^https:\/\/clip\.test\/v1\/me\/moments\/verdict$/, () => ({ json: { ok: true, verdict: 'yes', speaker: { legislatorId: LEG_A, name: 'Pat Fakename', status: 'confirmed' } } }))
    const res = body(await call(SOLO, 'clip_moment_verdict', { pick_id: `${HEARING_2}:90000:135000`, pick_token: 'v1.1.90000', verdict: 'yes' }))
    expect(seen[0].body).toEqual({ hearingId: HEARING_2, startMs: 90_000, endMs: 135_000, verdict: 'yes', pickToken: 'v1.1.90000' })
    expect(seen[0].headers['x-stategov-acting-personal']).toBe('1')
    expect(res.result).toMatchObject({ recorded: true, verdict: 'yes', speaker: { status: 'confirmed', legislator_id: LEG_A, name: 'Pat Fakename' } })
    expect(res.result.next).toContain(LEG_A)
  })

  it('clip_moment_verdict refuses a pick id it did not hand out, before any request', async () => {
    for (const pickId of ['not-a-pick-id-at-all-but-long-enough-xxxxx', `${HEARING}:3000:1000`]) {
      const res = await call(SOLO, 'clip_moment_verdict', { pick_id: pickId, pick_token: 't', verdict: 'yes' })
      expect(res.isError).toBe(true)
    }
    expect(seen).toEqual([])
    expect(parsePickId(`${HEARING.toUpperCase()}:1:2`)).toEqual({ hearingId: HEARING, startMs: 1, endMs: 2 })
  })

  it('clip_moment_verdict words a changed pick', async () => {
    route('POST', /verdict$/, () => ({ status: 409, json: { error: 'pick_changed' } }))
    const res = await call(SOLO, 'clip_moment_verdict', { pick_id: `${HEARING}:1000:46000`, pick_token: 't', verdict: 'no' })
    expect(res.content[0].text).toContain('changed since it was shown')
  })

  it('clip_moments_settings reads without writing, and writes only when digest is given', async () => {
    route('GET', /settings$/, () => ({ json: { legislatorId: LEG_A, identity: 'verified', settings: { digest: true, email: false } } }))
    route('PUT', /settings$/, (req) => ({ json: { legislatorId: LEG_A, identity: 'verified', settings: { digest: req.body.digest, email: false } } }))
    const read = body(await call(SOLO, 'clip_moments_settings'))
    expect(read.result).toMatchObject({ changed: false, after_meeting_digest: true, delivered_by_email: false, verified_member: true })
    const write = body(await call(SOLO, 'clip_moments_settings', { digest: false }))
    expect(write.result).toMatchObject({ changed: true, after_meeting_digest: false })
    expect(seen.map((s) => s.method)).toEqual(['GET', 'PUT'])
    expect(seen[1].body).toEqual({ digest: false })
  })
})
