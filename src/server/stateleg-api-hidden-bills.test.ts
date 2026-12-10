// TEST DATA. Every record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  INVALID_BILL_REF_MESSAGE,
  billDiffPath,
  billIsHidden,
  billNotFoundError,
  billPath,
  billRefKey,
  getBill,
  getBillCodeContext,
  getBillDiff,
  getBillVersionText,
  getBillVotes,
  hiddenBillRefs,
  isBillRef,
  normalizeHiddenRef,
  resetHiddenBillRefsForTesting,
} from './stateleg-api'

let answer: () => Response

beforeEach(() => {
  resetHiddenBillRefsForTesting()
  vi.stubEnv('STATELEG_API_BASE', 'https://platform.test')
  answer = () => new Response(JSON.stringify({ refs: ['2027R:SB1', 'bill:2027r:hb 0002', '2025R:HB1001'] }), { status: 200 })
  vi.stubGlobal('fetch', vi.fn(async () => answer()))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('operator-hidden bills (stateleg-v2 W106E)', () => {
  it('reads GET /api/bills/hidden and normalizes every ref form', async () => {
    const refs = await hiddenBillRefs()
    expect([...refs].sort()).toEqual(['2025R:HB1001', '2027R:HB2', '2027R:SB1'])
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('https://platform.test/api/bills/hidden')
  })

  it('reads as empty, not as a failure, when the list cannot be read', async () => {
    answer = () => new Response('not found', { status: 404 })
    expect((await hiddenBillRefs()).size).toBe(0)
  })

  it('billRefKey matches the hidden list form', () => {
    expect(billRefKey('2027r', 'SB 1')).toBe('2027R:SB1')
    expect(billRefKey(' 2027R ', 'hb1001')).toBe('2027R:HB1001')
  })

  it('hides a bill on the list, a flagged row, and a clerk test bill; nothing else', () => {
    const hidden = new Set(['2027R:SB1'])
    expect(billIsHidden({ bill_id: 'SB1', session_code: '2027R', title: 'AN ACT' }, hidden)).toBe(true)
    // Detail records carry the session nested.
    expect(billIsHidden({ bill_id: 'SB1', session: { code: '2027R' }, title: 'AN ACT' }, hidden)).toBe(true)
    // Same number, other session: a different bill.
    expect(billIsHidden({ bill_id: 'SB1', session_code: '2025R', title: 'AN ACT' }, hidden)).toBe(false)
    expect(billIsHidden({ bill_id: 'HB9', session_code: '2027R', hidden: true }, hidden)).toBe(true)
    expect(billIsHidden({ bill_id: 'HB9', session_code: '2027R', is_hidden: true }, hidden)).toBe(true)
    expect(billIsHidden({ bill_id: 'SB1', session_code: '2029R', title: 'TEST BILL FOR ENGROSSING' }, new Set())).toBe(true)
    expect(billIsHidden({ bill_id: 'SB1', session_code: '2029R', title: 'Test bill' }, new Set())).toBe(true)
    expect(billIsHidden({ bill_id: 'HB2', session_code: '2027R', title: 'AN ACT TO TEST BILL PAY SYSTEMS FOR STATE VENDORS' }, new Set())).toBe(false)
    expect(billIsHidden({ bill_id: 'HB2', session_code: '2027R', title: 'AN ACT CONCERNING WATER', hidden: false }, hidden)).toBe(false)
  })
})

/* ── Security review (W106C) P1 #1: bill ids are checked before any request ── */

describe('bill route ids are measure numbers or UUIDs, refused locally otherwise', () => {
  const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e'

  it.each(['hidden', '.', '..', '../hidden', 'HB1001/votes', 'HB1001?x=1', 'SB1%2F..', '', '   ', 'HB', '1001', 'ABCDE1', 'HB1234567'])(
    'refuses %j on every bill route without calling upstream',
    async (bad) => {
      expect(isBillRef(bad)).toBe(false)
      for (const p of [
        getBill(bad),
        getBill(bad, '2027R'),
        getBillVotes(bad),
        getBillDiff(bad, 1, 2),
        getBillCodeContext(bad),
        getBillVersionText(bad, 1),
      ]) {
        await expect(p).rejects.toThrow(INVALID_BILL_REF_MESSAGE)
      }
      expect(() => billPath(bad, '')).toThrow(INVALID_BILL_REF_MESSAGE)
      expect(() => billDiffPath(bad, 1, 2)).toThrow(INVALID_BILL_REF_MESSAGE)
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it.each(['HB1001', 'hb1001', 'SB 12', 'H.1', 'HJR-1', 'SCR1001', ' HB1001 ', UUID, UUID.toUpperCase()])('accepts %j', (good) => {
    expect(isBillRef(good)).toBe(true)
  })

  it('reads a measure number and a UUID on their bill routes', async () => {
    answer = () => new Response(JSON.stringify({ bill_id: 'HB1001' }), { status: 200 })
    await getBill(' HB1001 ', '2027R', undefined, 'AR')
    await getBill(UUID)
    await getBillVotes('SB 12')
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).toEqual([
      'https://platform.test/api/bills/HB1001?session_code=2027R&jurisdiction=AR',
      `https://platform.test/api/bills/${UUID}`,
      'https://platform.test/api/bills/SB%2012/votes',
    ])
  })
})

/* ── Security review (W106C) P2 #4: a hidden bill's 404 is platform-api's 404 ── */

describe('billNotFoundError is exactly what getBill throws for an unknown bill', () => {
  it.each([
    ['SB1', undefined, undefined],
    ['SB1', '2027R', undefined],
    ['SB1', '2027R', 'AR'],
  ])('%s session=%s jurisdiction=%s', async (bill, session, juris) => {
    // FastAPI: HTTPException(404, f"Bill {bill_id} not found") as compact JSON.
    answer = () => new Response(JSON.stringify({ detail: `Bill ${bill} not found` }), { status: 404 })
    const real = await getBill(bill, session, undefined, juris).catch((e: Error) => e)
    const ours = billNotFoundError(billPath(bill, '', session, juris), bill)
    expect(real).toBeInstanceOf(Error)
    expect(ours.message).toBe((real as Error).message)
    expect(ours.name).toBe((real as Error).name)
  })
})

/* ── Security review (W106C) P1 #3: the hidden list is fail-safe and normalized ── */

describe('hidden list reads keep the last-known-good list through an outage', () => {
  it.each([
    ['a 503', () => new Response('upstream down', { status: 503 })],
    ['a 500', () => new Response('boom', { status: 500 })],
    ['a network error', () => { throw new TypeError('fetch failed') }],
    ['a timeout', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') }],
    ['a malformed 200', () => new Response('<html>proxy</html>', { status: 200 })],
    ['a 200 without refs', () => new Response(JSON.stringify({ nope: true }), { status: 200 })],
  ])('serves the last list through %s', async (_label, failure) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect([...(await hiddenBillRefs())].sort()).toEqual(['2025R:HB1001', '2027R:HB2', '2027R:SB1'])
    answer = failure as () => Response
    const refs = await hiddenBillRefs()
    expect(refs.has('2027R:SB1')).toBe(true)
    expect(billIsHidden({ bill_id: 'SB1', session_code: '2027R' }, refs)).toBe(true)
  })

  it('treats an explicit 404 (a platform deploy before W106E) as an empty list, replacing the last one', async () => {
    expect((await hiddenBillRefs()).size).toBe(3)
    answer = () => new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 })
    expect((await hiddenBillRefs()).size).toBe(0)
  })

  it('answers empty before any list was read, and still rethrows a caller abort', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    answer = () => new Response('down', { status: 503 })
    expect((await hiddenBillRefs()).size).toBe(0)
    const ac = new AbortController()
    ac.abort()
    await expect(hiddenBillRefs(ac.signal)).rejects.toBeTruthy()
  })
})

describe('hidden refs and bills normalize the same way', () => {
  const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e'

  it.each([
    ['2027R:SB1', '2027R:SB1'],
    ['2027R:SB01', '2027R:SB1'],
    ['2027R:SB-1', '2027R:SB1'],
    ['2027r:s.b. 001', '2027R:SB1'],
    ['AR:2027R:SB1', '2027R:SB1'],
    ['bill:ar:2027R:SB 0001', '2027R:SB1'],
    [UUID, UUID.toUpperCase()],
    ['bill:' + UUID.toUpperCase(), UUID.toUpperCase()],
    ['', null],
    ['nonsense', null],
    ['a:b:c:d', null],
  ])('normalizeHiddenRef(%j) = %j', (raw, want) => {
    expect(normalizeHiddenRef(raw)).toBe(want)
  })

  it('matches however either side spells the measure', async () => {
    answer = () => new Response(JSON.stringify({ refs: ['AR:2027R:SB01', 'bill:2027R:HB-0002', UUID] }), { status: 200 })
    const refs = await hiddenBillRefs()
    for (const bill_id of ['SB1', 'SB 1', 'SB-01', 's.b.1']) {
      expect(billIsHidden({ bill_id, session_code: '2027R' }, refs)).toBe(true)
    }
    expect(billIsHidden({ bill_id: 'HB2', session_code: '2027r ' }, refs)).toBe(true)
    expect(billIsHidden({ bill_id: 'SB10', session_code: '2027R' }, refs)).toBe(false)
  })

  it('matches a hidden UUID against the bill record id, whatever its case', () => {
    const refs = new Set([UUID.toUpperCase()])
    expect(billIsHidden({ id: UUID, bill_id: 'HB77', session_code: '2027R' }, refs)).toBe(true)
    expect(billIsHidden({ id: UUID.toUpperCase(), bill_id: null }, refs)).toBe(true)
    expect(billIsHidden({ id: '11111111-1111-4111-8111-111111111111', bill_id: 'HB77', session_code: '2027R' }, refs)).toBe(false)
  })

  it('falls back to the nested session when session_code is blank', () => {
    const refs = new Set(['2027R:SB1'])
    expect(billIsHidden({ bill_id: 'SB1', session_code: '', session: { code: '2027R' } }, refs)).toBe(true)
    expect(billIsHidden({ bill_id: 'SB1', session_code: '   ', session: { code: ' 2027r ' } }, refs)).toBe(true)
    expect(billIsHidden({ bill_id: 'SB1', session_code: '', session: null }, refs)).toBe(false)
  })
})
