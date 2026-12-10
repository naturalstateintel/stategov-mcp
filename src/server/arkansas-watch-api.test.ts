import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getFiler,
  pickCandidateFiler,
  searchEntityGroups,
  searchFilers,
  rollupByYear,
  stripNameSuffix,
  type WatchFilerSummary,
} from './arkansas-watch-api'

function filer(overrides: Partial<WatchFilerSummary>): WatchFilerSummary {
  return {
    filer_id: 1,
    filer_type: 'Candidate',
    entity_name_raw: null,
    last_name: null,
    first_name: null,
    committee_name: null,
    total_contributions: 0,
    total_expenditures: 0,
    n_contributions: 0,
    n_expenditures: 0,
    min_year: null,
    max_year: null,
    ...overrides,
  }
}

describe('pickCandidateFiler', () => {
  it('matches an exact first+last name as exact confidence', () => {
    const match = pickCandidateFiler(
      [filer({ filer_id: 7, first_name: 'Sarah', last_name: 'Sanders' })],
      'Sarah',
      'Sanders',
    )
    expect(match?.filer.filer_id).toBe(7)
    expect(match?.confidence).toBe('exact')
    expect(match?.alternates).toBe(0)
  })

  it('matches nickname prefixes either direction as partial', () => {
    const match = pickCandidateFiler(
      [filer({ first_name: 'Robert', last_name: 'Jones' })],
      'Rob',
      'Jones',
    )
    expect(match?.confidence).toBe('partial')
  })

  it('requires a last-name match and Candidate filer_type', () => {
    expect(
      pickCandidateFiler([filer({ first_name: 'Sarah', last_name: 'Sander' })], 'Sarah', 'Sanders'),
    ).toBeNull()
    expect(
      pickCandidateFiler(
        [filer({ filer_type: 'Political Action Committee', first_name: 'Sarah', last_name: 'Sanders' })],
        'Sarah',
        'Sanders',
      ),
    ).toBeNull()
  })

  it('prefers exact over partial, then most raised — and counts alternates instead of merging', () => {
    const match = pickCandidateFiler(
      [
        filer({ filer_id: 1, first_name: 'Jon', last_name: 'Smith', total_contributions: 900_000 }),
        filer({ filer_id: 2, first_name: 'Jonathan', last_name: 'Smith', total_contributions: 100 }),
        filer({ filer_id: 3, first_name: 'Jonathan', last_name: 'Smith', total_contributions: 50_000 }),
      ],
      'Jonathan',
      'Smith',
    )
    expect(match?.filer.filer_id).toBe(3)
    expect(match?.confidence).toBe('exact')
    expect(match?.alternates).toBe(2)
  })

  it('matches SoS-recorded quoted goes-by names as exact (Phillip "Justin" Boyd)', () => {
    const match = pickCandidateFiler(
      [filer({ first_name: 'Phillip "Justin"', last_name: 'Boyd' })],
      'Justin',
      'Boyd',
    )
    expect(match?.confidence).toBe('exact')
  })

  it('matches known nicknames as partial (Missy/Melissa, Dave/David, Zack/Zachary)', () => {
    expect(
      pickCandidateFiler([filer({ first_name: 'Melissa', last_name: 'Irvin' })], 'Missy', 'Irvin')
        ?.confidence,
    ).toBe('partial')
    expect(
      pickCandidateFiler([filer({ first_name: 'David', last_name: 'Wallace' })], 'Dave', 'Wallace')
        ?.confidence,
    ).toBe('partial')
    expect(
      pickCandidateFiler([filer({ first_name: 'Zachary', last_name: 'Gramlich' })], 'Zack', 'Gramlich')
        ?.confidence,
    ).toBe('partial')
  })

  it('ignores middle initials and generational suffixes (Alex B. Holladay, Jimmy Hickey, Jr)', () => {
    expect(
      pickCandidateFiler(
        [filer({ first_name: 'Alexander', last_name: 'Holladay' })],
        'Alex B.',
        'Holladay',
      )?.confidence,
    ).toBe('partial')
    expect(
      pickCandidateFiler([filer({ first_name: 'James', last_name: 'Hickey' })], 'Jimmy', 'Hickey, Jr')
        ?.confidence,
    ).toBe('partial')
    expect(stripNameSuffix('Beaty, Jr.')).toBe('Beaty')
    expect(stripNameSuffix('Hickey, Jr')).toBe('Hickey')
    expect(stripNameSuffix('Womack')).toBe('Womack')
  })

  it('matches initials-style first names on the first letter as partial (RJ Hawk)', () => {
    expect(
      pickCandidateFiler([filer({ first_name: 'Robert', last_name: 'Hawk' })], 'RJ', 'Hawk')
        ?.confidence,
    ).toBe('partial')
    // but a mismatched initial stays unmatched
    expect(
      pickCandidateFiler([filer({ first_name: 'Robert', last_name: 'Hawk' })], 'TJ', 'Hawk'),
    ).toBeNull()
  })

  it('does NOT bridge unrelated first names (Blake vs Mark Johnson stays unmatched)', () => {
    expect(
      pickCandidateFiler([filer({ first_name: 'Mark', last_name: 'Johnson' })], 'Blake', 'Johnson'),
    ).toBeNull()
    // an unverified goes-by pairing stays unmatched (hide-not-fake)
    expect(
      pickCandidateFiler([filer({ first_name: 'Lewis', last_name: 'Gilmore' })], 'Sam', 'Gilmore'),
    ).toBeNull()
  })

  it('resolves the verified goes-by crosswalk as exact (Ben=Lewis Gilmore, Blake=Lowell Johnson)', () => {
    expect(
      pickCandidateFiler([filer({ first_name: 'Lewis', last_name: 'Gilmore' })], 'Ben', 'Gilmore')
        ?.confidence,
    ).toBe('exact')
    expect(
      pickCandidateFiler(
        [
          filer({ filer_id: 934, first_name: 'Mark', last_name: 'Johnson' }),
          filer({ filer_id: 648, first_name: 'Lowell', last_name: 'Johnson' }),
        ],
        'Blake',
        'Johnson',
      )?.filer.filer_id,
    ).toBe(648)
  })

  it('normalizes punctuation and case (O\'Neal / ONEAL)', () => {
    const match = pickCandidateFiler(
      [filer({ first_name: 'PAT', last_name: "O'NEAL" })],
      'Pat',
      'ONeal',
    )
    expect(match?.confidence).toBe('exact')
  })
})

describe('rollupByYear', () => {
  it('sums monthly points into calendar years, sorted ascending', () => {
    expect(
      rollupByYear([
        { date: '2024-11', amount: 10 },
        { date: '2023-01', amount: 5 },
        { date: '2024-02', amount: 2.5 },
        { date: 'garbage', amount: 99 },
      ]),
    ).toEqual([
      { year: 2023, total: 5 },
      { year: 2024, total: 12.5 },
    ])
  })
})

describe('arkansas-watch HTTP error classification', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('surfaces Railway edge 404 fallback as 503 unavailable on searchFilers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ status: 'error', code: 404, message: 'Application not found' }),
          { status: 404, headers: { 'content-type': 'application/json', 'x-railway-fallback': 'true' } },
        ),
      ),
    )
    await expect(searchFilers('huck')).rejects.toThrow(/→ 503: campaign-finance disclosure API unavailable/)
  })

  it('surfaces poisoned mirror 404 on collection search endpoints as 503 unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify({ detail: 'Not in Arkansas Watch' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    await expect(searchFilers('smith')).rejects.toThrow(/→ 503: campaign-finance disclosure API unavailable/)
    await expect(searchEntityGroups('acme')).rejects.toThrow(/→ 503: campaign-finance disclosure API unavailable/)
  })

  it('preserves genuine single-record 404 on getFiler while catching Railway fallback 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'Not in Arkansas Watch' }), { status: 404 }),
      ).mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: 'error', code: 404, message: 'Application not found' }),
          { status: 404, headers: { 'x-railway-fallback': 'true' } },
        ),
      ),
    )
    await expect(getFiler(999999)).rejects.toThrow(/→ 404:/)
    await expect(getFiler(999999)).rejects.toThrow(/→ 503: campaign-finance disclosure API unavailable/)
  })
})
