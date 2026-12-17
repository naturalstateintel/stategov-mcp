// TEST DATA. Every name, id and record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

import { NO_PERSON_ALERTS_MESSAGE, WATCH_LIST_ID_RE, matchingPreset, planAlertsUpdate } from '../alert-tools'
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

const TOKEN = 'svc-follows-test-token-0123456789abcdef'

beforeEach(() => {
  routes = []
  seen = []
  vi.stubEnv('STATELEG_FOLLOWS_SERVICE_TOKEN', TOKEN)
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
      return new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 })
    }),
  )
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const SOLO: StatelegToolContext = { clerkUserId: 'user_soloperson' }
const MEMBER: StatelegToolContext = { clerkOrgId: 'org_testfirm', clerkUserId: 'user_tester' }

const CATS = ['agendas', 'hearings', 'bill_moves', 'amendments', 'documents', 'topics', 'team'] as const
const cell = (cadence: string, locked = false) => ({ cadence, source: locked ? 'org_locked' : 'user_override', locked, deliverable: true, blocked_reason: null })

/** Every category the same: in_app immediate, everything else off (the Quiet preset). */
function policy(over: Record<string, unknown> = {}) {
  return {
    user_id: 'user_soloperson',
    workspace: 'user:user_soloperson',
    tenant_key: null,
    rules: Object.fromEntries(CATS.map((c) => [c, { in_app: cell('immediate'), email: cell('off'), sms: cell('off'), push: cell('off') }])),
    digest_schedule: { frequency: 'daily', times: ['07:00'], weekday: null, timezone: 'America/Chicago', quiet_hours: { enabled: false, start: '21:00', end: '07:00' }, source: 'system_default', locked: false },
    channels: {
      in_app: { ready: true, blocked_reason: null },
      email: { ready: true, blocked_reason: null, entitled: true },
      sms: { ready: false, blocked_reason: 'no_verified_phone', phone_masked: null },
      push: { ready: false, blocked_reason: 'no_push_device', device_count: 0 },
    },
    status: 'custom',
    has_overrides: true,
    locked_count: 0,
    can_manage_org: false,
    revision: 4,
    org_revision: 0,
    catalog: {},
    ...over,
  }
}

const follows = {
  owner: 'user:user_soloperson',
  groups: [
    { id: 'my-water', label: 'Water bills', items: [], alerts: { mode: 'stages', stages: ['hearing', 'final'], campuses: ['North Campus'], excluded: ['Old Hall'] } },
    { id: 'my-roads', label: 'Roads', items: [], alerts: null },
    { id: 'sg1-follows', label: 'Following', items: [] },
  ],
  settings: { cadence: 'immediate', event_types: null },
}

function platformRoutes(p = policy()) {
  route('GET', /^https:\/\/platform\.test\/api\/service\/alert-policy$/, () => ({ json: p }))
  route('GET', /^https:\/\/platform\.test\/api\/service\/follows$/, () => ({ json: follows }))
}

describe('alerts_settings_get', () => {
  it('reads the person\'s own policy and watch list alerts through the service path', async () => {
    platformRoutes()
    const res = body(await call(SOLO, 'alerts_settings_get'))
    expect(seen.map((s) => `${s.method} ${s.url.pathname}`).sort()).toEqual(['GET /api/service/alert-policy', 'GET /api/service/follows'])
    for (const s of seen) {
      expect(s.headers['x-stategov-service-token']).toBe(TOKEN)
      expect(s.headers['x-stategov-acting-user']).toBe('user_soloperson')
      expect(s.headers).not.toHaveProperty('x-stategov-acting-org')
    }
    expect(res.result).toMatchObject({
      workspace: 'personal',
      cadence_preset: 'Quiet',
      cadence_preset_key: 'quiet',
      revision: 4,
      channels: { sms: { ready: false, blocked_reason: 'no_verified_phone' } },
      rules: { hearings: { email: { cadence: 'off', locked: false, delivers: true } } },
    })
    expect(res.result.watch_lists).toEqual([
      { watch_list_id: 'my-water', name: 'Water bills', alerts: { mode: 'stages', stages: ['hearing', 'final'], campuses: ['North Campus'] } },
      { watch_list_id: 'my-roads', name: 'Roads', alerts: { mode: 'all', stages: [], campuses: [] } },
    ])
    expect(res.result.options.presets.map((p: any) => p.label)).toEqual(['Session Live', 'Daily Brief', 'Quiet'])
    expect(res.provenance.map((p: any) => p.source_type)).toEqual(['account_setting', 'account_setting', 'account_setting'])
    expect(JSON.stringify(res)).not.toContain(TOKEN)
  })

  it('sends the firm member\'s org so the org\'s AI policy and locks apply', async () => {
    platformRoutes(policy({ tenant_key: 'org:org_testfirm', locked_count: 2 }))
    const res = body(await call(MEMBER, 'alerts_settings_get'))
    for (const s of seen) expect(s.headers['x-stategov-acting-org']).toBe('org_testfirm')
    expect(res.result).toMatchObject({ workspace: 'organization', locked_by_org: 2 })
  })

  it('a key with no person gets a plain message and makes no call', async () => {
    for (const name of ['alerts_settings_get', 'alerts_settings_update']) {
      const res = await call({ clerkOrgId: 'org_testfirm' }, name, { preset: 'quiet' })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain(NO_PERSON_ALERTS_MESSAGE)
    }
    expect(seen).toEqual([])
  })

  it('says alert settings are not connected when platform-api has no service twin yet', async () => {
    route('GET', /follows$/, () => ({ json: follows }))
    const res = await call(SOLO, 'alerts_settings_get')
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Alert settings are not connected')
  })

  it('still answers the policy when watch lists cannot be read', async () => {
    route('GET', /alert-policy$/, () => ({ json: policy() }))
    route('GET', /follows$/, () => ({ status: 503, json: { detail: 'down' } }))
    const res = body(await call(SOLO, 'alerts_settings_get'))
    expect(res.result.cadence_preset).toBe('Quiet')
    expect(res.result.watch_lists).toEqual([])
    expect(res.result.watch_lists_unavailable).toContain('not answering')
  })

  it('reports Custom when no preset matches', async () => {
    const p = policy()
    ;(p.rules as any).hearings.push = cell('immediate')
    platformRoutes(p)
    expect(body(await call(SOLO, 'alerts_settings_get')).result).toMatchObject({ cadence_preset: 'Custom', cadence_preset_key: null })
  })
})

describe('matchingPreset', () => {
  const rulesFrom = (fn: (cat: string, ch: string) => string) =>
    Object.fromEntries(CATS.map((c) => [c, Object.fromEntries(['in_app', 'email', 'sms', 'push'].map((ch) => [ch, { cadence: fn(c, ch) }]))]))

  it('recognizes Session Live, Daily Brief and Quiet as platform-api writes them', () => {
    const live = rulesFrom((c, ch) => {
      if (c === 'documents') return 'off'
      if (c === 'topics') return ch === 'in_app' ? 'immediate' : ch === 'email' ? 'digest' : 'off'
      return ch === 'sms' ? 'off' : 'immediate'
    })
    const brief = rulesFrom((c, ch) => {
      if (c === 'documents' || ch === 'sms' || ch === 'push') return 'off'
      if (ch === 'in_app') return 'immediate'
      return c === 'hearings' || c === 'team' ? 'immediate' : 'digest'
    })
    const quiet = rulesFrom((_c, ch) => (ch === 'in_app' ? 'immediate' : 'off'))
    expect(matchingPreset(live)).toBe('session_live')
    expect(matchingPreset(brief)).toBe('daily_brief')
    expect(matchingPreset(quiet)).toBe('quiet')
    expect(matchingPreset(rulesFrom(() => 'immediate'))).toBeNull()
    expect(matchingPreset(undefined)).toBeNull()
  })
})

describe('alerts_settings_update', () => {
  it('sends one policy patch: preset, then whole channels, then single cells, with the revision', async () => {
    platformRoutes()
    route('PATCH', /alert-policy$/, () => ({ json: policy({ revision: 5 }) }))
    const res = body(
      await call(SOLO, 'alerts_settings_update', {
        preset: 'session_live',
        channels: { sms: 'off', email: 'digest' },
        rules: { hearings: { email: 'immediate', push: null } },
        digest_schedule: { frequency: 'twice_daily', times: ['07:00', '17:00'] },
        revision: 4,
      }),
    )
    const patch = seen.find((s) => s.method === 'PATCH')!
    expect(patch.url.pathname).toBe('/api/service/alert-policy')
    expect(patch.headers['x-stategov-acting-user']).toBe('user_soloperson')
    expect(patch.body.preset).toBe('session_live')
    expect(patch.body.revision).toBe(4)
    expect(patch.body.digest_schedule).toEqual({ frequency: 'twice_daily', times: ['07:00', '17:00'] })
    for (const c of CATS) expect(patch.body.rules[c].sms).toBe('off')
    expect(patch.body.rules.agendas.email).toBe('digest')
    expect(patch.body.rules.hearings).toEqual({ sms: 'off', email: 'immediate', push: null })
    expect(res.result.changed).toEqual({ policy: ['preset', 'rules', 'digest_schedule'], watch_lists: [] })
    expect(res.result.cadence_preset).toBe('Quiet')
  })

  it('sets per watch list alerts, keeping campus filters set in the app', async () => {
    platformRoutes()
    route('PUT', /\/api\/service\/follows\/groups\/[^/]+\/alerts$/, (req) => ({ json: { ...req.body } }))
    const res = body(
      await call(MEMBER, 'alerts_settings_update', {
        watch_lists: [
          { watch_list_id: 'my-water', mode: 'stages', stages: ['amended', 'floor_vote', 'amended'] },
          { watch_list_id: 'my-roads', mode: 'off' },
        ],
      }),
    )
    const puts = seen.filter((s) => s.method === 'PUT')
    expect(puts.map((s) => s.url.pathname)).toEqual([
      '/api/service/follows/groups/my-water/alerts',
      '/api/service/follows/groups/my-roads/alerts',
    ])
    expect(puts[0].body).toEqual({ mode: 'stages', stages: ['amended', 'floor_vote'], campuses: ['North Campus'], excluded: ['Old Hall'] })
    expect(puts[1].body).toEqual({ mode: 'off', stages: [], campuses: [], excluded: [] })
    for (const s of puts) expect(s.headers['x-stategov-acting-org']).toBe('org_testfirm')
    expect(seen.some((s) => s.method === 'PATCH')).toBe(false)
    expect(res.result.changed).toEqual({ policy: [], watch_lists: ['my-water', 'my-roads'] })
  })

  it('refuses an unknown watch list before writing anything', async () => {
    platformRoutes()
    const res = await call(SOLO, 'alerts_settings_update', { preset: 'quiet', watch_lists: [{ watch_list_id: 'my-other', mode: 'off' }] })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('my-other')
    expect(seen.every((s) => s.method === 'GET')).toBe(true)
  })

  it.each([
    [{}, 'Nothing to change'],
    [{ channels: { in_app: 'digest' } }, 'in_app channel can be off or immediate'],
    [{ rules: { hearings: { in_app: 'digest' } } }, 'in_app channel can be off or immediate'],
    [{ watch_lists: [{ watch_list_id: 'my-water', mode: 'stages' }] }, 'at least one stage'],
    [{ watch_lists: [{ watch_list_id: 'my-water', mode: 'all', stages: ['final'] }] }, 'only apply with mode'],
    [{ watch_lists: [{ watch_list_id: 'my-water', mode: 'off' }, { watch_list_id: 'my-water', mode: 'all' }] }, 'once'],
  ])('refuses %j before any request', async (args, words) => {
    const res = await call(SOLO, 'alerts_settings_update', args)
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain(words)
    expect(seen).toEqual([])
  })

  it('words an org lock and a stale revision, and writes nothing else', async () => {
    platformRoutes()
    route('PATCH', /alert-policy$/, () => ({ status: 403, json: { code: 'rule_locked_by_org', message: 'Your organization has locked this alert setting.', locked_paths: ['rules.hearings.email'] } }))
    const locked = await call(MEMBER, 'alerts_settings_update', { rules: { hearings: { email: 'off' } }, watch_lists: [{ watch_list_id: 'my-roads', mode: 'off' }] })
    expect(locked.isError).toBe(true)
    expect(locked.content[0].text).toContain('organization has locked')
    expect(seen.some((s) => s.method === 'PUT')).toBe(false)

    routes = []
    platformRoutes()
    route('PATCH', /alert-policy$/, () => ({ status: 409, json: { detail: { code: 'stale', message: 'Someone else saved this first.', revision: 9 } } }))
    const stale = await call(SOLO, 'alerts_settings_update', { preset: 'quiet', revision: 1 })
    expect(stale.content[0].text).toContain('Read them again with alerts_settings_get')
  })

  it('says per-list alerts are not connected when platform-api has no service twin for them', async () => {
    platformRoutes()
    route('PATCH', /alert-policy$/, () => ({ json: policy() }))
    const res = await call(SOLO, 'alerts_settings_update', { preset: 'quiet', watch_lists: [{ watch_list_id: 'my-roads', mode: 'off' }] })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('The other changes were saved, but watch list alert settings are not connected')
  })

  it('planAlertsUpdate applies reset first and drops a revision when only lists change', () => {
    expect(planAlertsUpdate({ reset: true, revision: 2 })).toEqual({ policyPatch: { reset: true, revision: 2 }, lists: [] })
    expect(planAlertsUpdate({ revision: 2, watch_lists: [{ watch_list_id: 'my-a', mode: 'all' }] })).toEqual({
      policyPatch: null,
      lists: [{ id: 'my-a', mode: 'all', stages: [] }],
    })
  })

  it('flags resets and overwrites of personal alert settings', () => {
    const def = TOOL_DEFS.find((d) => d.name === 'alerts_settings_update')!
    expect(def.writes).toBe(true)
    expect(def.destructive).toBe(true)
    expect(TOOL_DEFS.find((d) => d.name === 'alerts_settings_get')!.writes).toBeUndefined()
  })
})

/* ── Security review (W106C) P2 #3 ────────────────────────────────────────── */

describe('alert settings hardening (W106C)', () => {
  const BAD_IDS = ['.', '..', 'my-..', 'my-.', 'my-a.b', 'my-a:b', 'my-', 'sg1-follows', '../my-water', 'my-' + 'a'.repeat(97)]

  it.each(BAD_IDS)('refuses watch_list_id %j in the schema and in run, before any request', async (id) => {
    const def = TOOL_DEFS.find((d) => d.name === 'alerts_settings_update')!
    const listSchema = (def.inputSchema.watch_lists as any).unwrap().element.shape.watch_list_id
    expect(listSchema.safeParse(id).success).toBe(false)
    expect(WATCH_LIST_ID_RE.test(id)).toBe(false)

    const res = await call(SOLO, 'alerts_settings_update', { watch_lists: [{ watch_list_id: id, mode: 'off' }] })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('watch_list_id must be a watch list id')
    expect(seen).toEqual([])
  })

  it('still accepts a real watch list id', () => {
    expect(WATCH_LIST_ID_RE.test('my-water')).toBe(true)
    expect(WATCH_LIST_ID_RE.test('my-abc_123-XYZ')).toBe(true)
  })

  it.each(['   ', '\t', 'org_testfirm\r\nx-evil: 1', 'not an org'])(
    'fails closed on a malformed org %j instead of dropping the org',
    async (clerkOrgId) => {
      platformRoutes()
      for (const name of ['alerts_settings_get', 'alerts_settings_update']) {
        const res = await call({ clerkOrgId, clerkUserId: 'user_tester' }, name, { preset: 'quiet' })
        expect(res.isError).toBe(true)
        expect(res.content[0].text).toContain('could not confirm your organization')
      }
      expect(seen).toEqual([])
    },
  )
})


describe('org team, private and UUID watch list alerts', () => {
  const UUID_ID = '002eb290-c7bf-5c09-a123-000000000055'

  it('reads team and private watch lists and routes alert updates to the owning scope', async () => {
    route('GET', /^https:\/\/platform\.test\/api\/service\/alert-policy$/, () => ({ json: policy({ tenant_key: 'org:org_testfirm' }) }))
    route('GET', /^https:\/\/platform\.test\/api\/service\/follows$/, (req) => {
      if (req.url.searchParams.get('scope') === 'org') {
        return {
          json: {
            owner: 'org:org_testfirm',
            groups: [
              { id: UUID_ID, label: 'Carried Client', items: [], alerts: { mode: 'stages', stages: ['hearing'], campuses: ['Main'], excluded: [] } },
              { id: 'list-prom', label: 'Promoted List', items: [], alerts: null },
            ],
          },
        }
      }
      return {
        json: {
          owner: 'user:user_tester',
          groups: [
            { id: 'priv-solo', label: 'Private List', items: [], alerts: null },
            { id: 'sg1-follows', label: 'Following', items: [] },
          ],
        },
      }
    })
    route('PUT', /\/api\/service\/follows\/groups\/[^/]+\/alerts$/, (req) => ({ json: { ...req.body } }))

    const got = body(await call(MEMBER, 'alerts_settings_get'))
    expect(got.result.watch_lists.map((w: any) => ({ id: w.watch_list_id, scope: w.scope }))).toEqual([
      { id: UUID_ID, scope: 'team' },
      { id: 'list-prom', scope: 'team' },
      { id: 'priv-solo', scope: 'private' },
    ])

    await call(MEMBER, 'alerts_settings_update', {
      watch_lists: [
        { watch_list_id: UUID_ID, mode: 'stages', stages: ['final'] },
        { watch_list_id: 'priv-solo', mode: 'off' },
      ],
    })
    const puts = seen.filter((s) => s.method === 'PUT')
    expect(puts.map((p) => `${p.url.pathname}${p.url.search}`)).toEqual([
      `/api/service/follows/groups/${UUID_ID}/alerts?scope=org`,
      '/api/service/follows/groups/priv-solo/alerts',
    ])
    // Preserved campus filter on the org UUID list.
    expect(puts[0].body.campuses).toEqual(['Main'])
  })
})
