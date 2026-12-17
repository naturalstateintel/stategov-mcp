import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FollowsApiError, followsFetch } from '../stateleg-follows'

const fetchMock = vi.fn()
const saved = { ...process.env }

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ owner: 'user:u', groups: [] }), { status: 200 }))
  process.env.STATELEG_FOLLOWS_SERVICE_TOKEN = 's'.repeat(40)
  process.env.STATELEG_API_BASE = 'http://platform.test'
})

afterEach(() => {
  vi.unstubAllGlobals()
  process.env = { ...saved }
})

function sentHeaders(): Record<string, string> {
  return fetchMock.mock.calls[0][1].headers as Record<string, string>
}

describe('followsFetch acting org (SG-59)', () => {
  it('sends x-stategov-acting-org when the principal has a Clerk org', async () => {
    await followsFetch('user_abc', '', { actingOrgId: 'org_firm1' })
    const headers = sentHeaders()
    expect(fetchMock.mock.calls[0][0]).toBe('http://platform.test/api/service/follows')
    expect(headers['x-stategov-acting-user']).toBe('user_abc')
    expect(headers['x-stategov-acting-org']).toBe('org_firm1')
  })

  it('sends it on writes too', async () => {
    await followsFetch('user_abc', '/groups/my-1', { method: 'PUT', body: { label: 'x', items: [] }, actingOrgId: 'org_firm1' })
    expect(sentHeaders()['x-stategov-acting-org']).toBe('org_firm1')
  })

  it.each([
    ['absent', undefined],
    ['null', null],
  ])('omits the header when the org is %s', async (_label, orgId) => {
    await followsFetch('user_abc', '', { actingOrgId: orgId as string | null | undefined })
    expect(sentHeaders()).not.toHaveProperty('x-stategov-acting-org')
    expect(sentHeaders()['x-stategov-acting-user']).toBe('user_abc')
  })

  it('accepts real Clerk org id shapes, and strips an org: tenant-key prefix', async () => {
    await followsFetch('user_abc', '', { actingOrgId: 'org:org_2aB3c_d-4' })
    expect(sentHeaders()['x-stategov-acting-org']).toBe('org_2aB3c_d-4')
  })

  it.each([
    ['empty string', ''],
    ['blank whitespace', '   '],
    ['raw text', 'acme corp'],
    ['a header injection attempt', 'org_firm1\r\nx-evil: 1'],
    ['a missing org_ prefix', 'firm1'],
    ['a bare prefix', 'org_'],
    ['a tenant uuid', '7f1b9a52-1d2c-4c3e-9a8b-0c1d2e3f4a5b'],
    ['a non-string', 123 as unknown as string],
  ])('refuses %s as the acting org and never calls platform-api', async (_label, orgId) => {
    const err = await followsFetch('user_abc', '', { actingOrgId: orgId }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FollowsApiError)
    expect((err as FollowsApiError).code).toBe('invalid_acting_org')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('followsFetch refusals', () => {
  it.each([
    ['a top-level code', { code: 'ai_connectors_blocked', detail: 'AI connectors are disabled.' }],
    ['a FastAPI detail object', { detail: { code: 'ai_connectors_blocked', error: 'ai_connectors_blocked' } }],
  ])('keeps ai_connectors_blocked from a 403 with %s', async (_label, body) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status: 403 }))
    const err = await followsFetch('user_abc', '', { actingOrgId: 'org_firm1' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FollowsApiError)
    expect((err as FollowsApiError).status).toBe(403)
    expect((err as FollowsApiError).code).toBe('ai_connectors_blocked')
    expect((err as FollowsApiError).message).toBe('AI connectors are disabled by your organization administrator.')
  })

  it('treats any other 403 as an ordinary refusal', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ detail: 'forbidden' }), { status: 403 }))
    const err = (await followsFetch('user_abc', '').catch((e: unknown) => e)) as FollowsApiError
    expect(err.code).toBe('forbidden')
    expect(err.message).toBe('StateGov watch lists refused the request (403).')
  })

  it('does not read the blocked code from a non-403', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: 'ai_connectors_blocked' }), { status: 500 }))
    const err = (await followsFetch('user_abc', '').catch((e: unknown) => e)) as FollowsApiError
    expect(err.status).toBe(500)
    expect(err.message).not.toContain('administrator')
  })
})


describe('followsFetch scope=org and org-scoped refusals', () => {
  it('appends ?scope=org for org-scoped reads and writes when actingOrgId is present', async () => {
    await followsFetch('user_abc', '', { actingOrgId: 'org_firm1', scope: 'org' })
    expect(fetchMock.mock.calls[0][0]).toBe('http://platform.test/api/service/follows?scope=org')
    expect(sentHeaders()['x-stategov-acting-org']).toBe('org_firm1')

    await followsFetch('user_abc', '/groups/my-1', { method: 'PUT', body: { label: 'x', items: [] }, actingOrgId: 'org_firm1', scope: 'org' })
    expect(fetchMock.mock.calls[1][0]).toBe('http://platform.test/api/service/follows/groups/my-1?scope=org')
  })

  it('fails closed when scope=org is requested without a valid actingOrgId', async () => {
    for (const orgId of [undefined, null, '', '   ', 'bad']) {
      const err = await followsFetch('user_abc', '', { actingOrgId: orgId as string | null | undefined, scope: 'org' }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(FollowsApiError)
      expect((err as FollowsApiError).code).toBe('invalid_acting_org')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('surfaces clean sentences for 403 role and org_membership_required', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: { code: 'role', message: 'Your role in this organization (viewer) cannot make this change.' } }), { status: 403 }),
    )
    const roleErr = (await followsFetch('user_abc', '/groups/my-1', { method: 'PUT', actingOrgId: 'org_firm1', scope: 'org' }).catch((e: unknown) => e)) as FollowsApiError
    expect(roleErr.status).toBe(403)
    expect(roleErr.code).toBe('role')
    expect(roleErr.message).toBe('Your role in this organization (viewer) cannot make this change.')

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: { code: 'org_membership_required', message: 'not a member' } }), { status: 403 }),
    )
    const memErr = (await followsFetch('user_abc', '', { actingOrgId: 'org_firm1', scope: 'org' }).catch((e: unknown) => e)) as FollowsApiError
    expect(memErr.status).toBe(403)
    expect(memErr.code).toBe('org_membership_required')
    expect(memErr.message).toMatch(/membership in this organization/i)
  })
})
