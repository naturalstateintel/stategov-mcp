import { afterEach, describe, expect, it, vi } from 'vitest'
import { getBillDiff, isAvailableBillDiff } from './stateleg-api'
import type { BillDiff } from './stateleg-api'

afterEach(() => vi.restoreAllMocks())

/**
 * A full available envelope, exactly as the substrate serves one — INCLUDING a
 * real segment. It matters that the baseline fixture is a shape the code calls
 * valid: `segments: []` alongside non-zero counters is the self-contradiction
 * every consumer converts to unavailable, so using it as "a full envelope" would
 * make this file's notion of valid the one shape that is not.
 */
const AVAILABLE: BillDiff = {
  available: true,
  reason: null,
  message: null,
  from_version: {
    doc_id: 1,
    version_label: 'Introduced',
    filed_date: '2025-01-15',
    pdf_url: 'https://www.arkleg.state.ar.us/HB1001.pdf',
    source_url: 'https://www.arkleg.state.ar.us/HB1001.pdf',
    retrieved_at: '2025-01-16T00:00:00Z',
    char_count: 900,
  },
  to_version: {
    doc_id: 2,
    version_label: 'Engrossed',
    filed_date: '2025-01-27',
    pdf_url: 'https://www.arkleg.state.ar.us/HB1001_engrossed.pdf',
    source_url: 'https://www.arkleg.state.ar.us/HB1001_engrossed.pdf',
    retrieved_at: '2025-01-28T00:00:00Z',
    char_count: 950,
  },
  summary: { added: 1, removed: 0, changed: 1, unchanged: 5, changed_pct: 1.7 },
  segments: [{ op: 'insert', old_lines: [], new_lines: ['EMERGENCY CLAUSE'] }],
}

describe('getBillDiff', () => {
  it('builds the diff URL with doc ids + session_code and returns the body', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(AVAILABLE), { status: 200 }))

    const result = await getBillDiff('HB1001', 1, 2, '2025R')

    const calledUrl = String(fetchMock.mock.calls[0][0])
    expect(calledUrl).toContain('/api/bills/HB1001/diff')
    expect(calledUrl).toContain('from_doc=1')
    expect(calledUrl).toContain('to_doc=2')
    expect(calledUrl).toContain('session_code=2025R')
    expect(isAvailableBillDiff(result)).toBe(true)
    expect(result?.summary?.changed_pct).toBe(1.7)
  })

  /**
   * The substrate answers 200 with an availability envelope, so the client type
   * has to survive one. Before the type fix this body deserialized into a shape
   * every consumer treated as a successful diff.
   */
  it('returns an unavailable envelope as data, not an error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          available: false,
          reason: 'text_not_extracted',
          message: 'No extracted text for version doc_id=2',
          from_version: null,
          to_version: null,
          summary: null,
          segments: null,
        }),
        { status: 200 },
      ),
    )

    const result = await getBillDiff('HB1001', 1, 2, '2025R')

    expect(result?.available).toBe(false)
    expect(result?.reason).toBe('text_not_extracted')
    expect(isAvailableBillDiff(result)).toBe(false)
  })
})

/**
 * The ONE narrowing guard. Its whole value is that three consumers cannot
 * disagree about what "usable" means, so each rule it enforces is pinned here.
 */
describe('isAvailableBillDiff', () => {
  it('accepts a full available envelope', () => {
    expect(isAvailableBillDiff(AVAILABLE)).toBe(true)
  })

  it('accepts an empty segment list — emptiness is the consumer’s call, not the guard’s', () => {
    expect(isAvailableBillDiff({ ...AVAILABLE, segments: [] })).toBe(true)
  })

  it('tolerates a substrate deploy predating the `available` field', () => {
    const { available: _dropped, ...noFlag } = AVAILABLE
    expect(isAvailableBillDiff(noFlag as BillDiff)).toBe(true)
  })

  it.each([
    ['an explicit false, even with a payload', { ...AVAILABLE, available: false }],
    ['a null summary', { ...AVAILABLE, summary: null }],
    ['null segments', { ...AVAILABLE, segments: null }],
    // Every consumer renders these three counters straight into a sentence, so a
    // partial summary would put "+undefined added" in front of a reader or into a
    // model's context — a fabricated claim about the bill, which is worse than a
    // missing line.
    [
      'a summary missing a counter',
      { ...AVAILABLE, summary: { added: 4, removed: 1, unchanged: 310, changed_pct: 2.2 } },
    ],
    [
      'a non-numeric counter',
      { ...AVAILABLE, summary: { ...AVAILABLE.summary, changed: '2' } },
    ],
    // `changed_pct` is rendered by BOTH consumers (the reader's meta strip and
    // the scoped-chat record), so it is exactly as load-bearing as the three
    // line counters — a missing one would print "undefined% changed".
    [
      'a missing changed_pct',
      { ...AVAILABLE, summary: { added: 4, removed: 1, changed: 2, unchanged: 310 } },
    ],
    [
      'a null changed_pct',
      { ...AVAILABLE, summary: { ...AVAILABLE.summary, changed_pct: null } },
    ],
    // `NaN` and `Infinity` are both typed `number` and both reach a sentence
    // intact — "NaN% changed" is the same fabrication as "undefined% changed",
    // which is why the check is `Number.isFinite` and not `typeof`.
    ['a NaN counter', { ...AVAILABLE, summary: { ...AVAILABLE.summary, changed_pct: Number.NaN } }],
    [
      'an infinite counter',
      { ...AVAILABLE, summary: { ...AVAILABLE.summary, added: Number.POSITIVE_INFINITY } },
    ],
    // "−(−1) removed" is not a fact about a bill.
    ['a negative counter', { ...AVAILABLE, summary: { ...AVAILABLE.summary, removed: -1 } }],
    // Segments reach a sentence as directly as the counters do: both renderers
    // iterate `old_lines`/`new_lines`, so one malformed element throws inside the
    // reader's `useMemo` and takes the bill page down. "Usable" has to mean the
    // payload can actually be walked.
    ['a null segment element', { ...AVAILABLE, segments: [null] }],
    ['a segment missing its line arrays', { ...AVAILABLE, segments: [{ op: 'insert' }] }],
    [
      'a segment whose op is not a string',
      { ...AVAILABLE, segments: [{ op: 3, old_lines: [], new_lines: [] }] },
    ],
    // Wider tolerance than a missing field needs: only a real boolean (or the
    // key being absent) may pass.
    ['a stringy available flag', { ...AVAILABLE, available: 'false' }],
    ['a stringy truthy available flag', { ...AVAILABLE, available: 'true' }],
  ])('rejects %s', (_label, diff) => {
    expect(isAvailableBillDiff(diff as BillDiff)).toBe(false)
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('rejects %s', (_label, diff) => {
    expect(isAvailableBillDiff(diff)).toBe(false)
  })
})
