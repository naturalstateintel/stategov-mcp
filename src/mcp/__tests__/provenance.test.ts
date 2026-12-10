import { describe, expect, it } from 'vitest'

import {
  MCP_SOURCE_TYPES,
  MCP_SUBSTRATE_SYSTEMS,
  assertProvenanceEntries,
  cited,
  citedTranscript,
  isAbsoluteHttpUrl,
  isMcpSourceType,
  preferUrl,
  substratePath,
  unavailable,
  urlLocator,
} from '../provenance'
import type { McpProvenanceEntry } from '../provenance'

const PATH = substratePath('platform', '/api/bills/HB1001')

/** Entry-shaped objects the type system would reject; cast to reach the guard. */
function bad(entry: unknown): Array<McpProvenanceEntry> {
  return [entry] as Array<McpProvenanceEntry>
}

describe('frozen taxonomies', () => {
  it('freezes the source-type list (as const does not survive runtime)', () => {
    expect(Object.isFrozen(MCP_SOURCE_TYPES)).toBe(true)
    expect(() => (MCP_SOURCE_TYPES as unknown as Array<string>).push('vibes')).toThrow()
  })

  /**
   * The taxonomy is a published contract (`docs/stateleg-mcp-clients.md` names
   * every member for client authors), so it is pinned exactly rather than
   * spot-checked: growing it is a deliberate act that has to update the doc too,
   * and a member silently renamed or dropped breaks every client that switched
   * on it.
   */
  it('pins the exact source-type taxonomy', () => {
    expect([...MCP_SOURCE_TYPES]).toEqual([
      'bill',
      // Story 3.3: one published TEXT VERSION of a measure, cited per side of a
      // redline. Distinct from `bill` because a compared document is not the
      // measure — two sides typed as `bill` would collide on one source_id.
      'bill_version',
      'vote',
      'legislator',
      'hearing',
      'transcript',
      'committee',
      'agenda_change',
      'anomaly',
      'change_event',
      // Story 3.2: the two campaign-finance records. A filer is neither a
      // `legislator` (it is a registered committee, linked to a member only by a
      // fuzzy name match) nor any legislative record, and a donor identity is a
      // different record on a different path with its own id scheme.
      'money_filer',
      'money_donor',
      // Server 3.1.0: firm workspace records (The Whip, The Clip) and The
      // Square's local government records.
      'whip_count',
      'whip_note',
      'clip',
      'local_body',
      'local_meeting',
      'local_item',
      // Server 3.7.0: the caller's own settings (alert policy, a watch list's
      // alert setting, the after-meeting clip digest).
      'account_setting',
    ])
  })

  /**
   * The system list is published too (`docs/stateleg-mcp-clients.md` tells client
   * authors which values a `substrate_path` can name), so it is pinned exactly for
   * the same reason the source types are: a client that switched on `platform` vs
   * `media` has to be told a third service exists.
   */
  it('pins the exact substrate-system list', () => {
    expect([...MCP_SUBSTRATE_SYSTEMS]).toEqual([
      'platform',
      'media',
      // Story 3.2: the Arkansas Watch disclosure API. Its own base URL and its own
      // id schemes — a `/api/filers/1234` path 404s against platform-api, so the
      // path alone would be a citation pointing at the wrong service.
      'watch',
      // Server 3.1.0: The Whip's and The Clip's own backends, whose ids mean
      // nothing to the substrate.
      'whip',
      'clip',
    ])
  })

  it('accepts a watch substrate path for a money record', () => {
    // The money scope has NO url branch: the disclosure API publishes no public
    // page per filing, so the record path is the only honest locator it can carry.
    // No `?limit=` on it: one filer record has ONE locator, and the transaction
    // window a tool read is metadata in that result's `coverage`, not identity.
    const locator = substratePath('watch', '/api/filers/1234')
    expect(locator).toEqual({
      kind: 'substrate_path',
      system: 'watch',
      path: '/api/filers/1234',
    })
    expect(() =>
      assertProvenanceEntries(
        [
          cited('filer:1234', 'money_filer', locator),
          cited(
            'entity_group:g-1',
            'money_donor',
            substratePath('watch', '/api/entity-groups/g-1'),
          ),
        ],
        'list_money_filer_contributions',
      ),
    ).not.toThrow()
  })

  it('accepts an unavailable money entry, and still demands its reason', () => {
    // A filer row with no usable id is the money scope's uncitable case: there is
    // no path to build, and no id to claim one with.
    expect(() =>
      assertProvenanceEntries(
        [
          unavailable(
            'search_money_filers#0',
            'money_filer',
            'This record carries no usable filer_id, so there is no source record to cite.',
          ),
        ],
        'search_money_filers',
      ),
    ).not.toThrow()
    expect(() =>
      assertProvenanceEntries(
        bad({
          source_id: 'entity_group:g-1',
          source_type: 'money_donor',
          locator: null,
          provenance_status: 'unavailable',
        }),
        'get_money_donor',
      ),
    ).toThrow(/unavailable with no reason/)
  })

  it.each(['money_filer', 'money_donor'] as const)(
    'accepts %s as a plain (non-transcript) source type',
    (sourceType) => {
      expect(isMcpSourceType(sourceType)).toBe(true)
      // A timestamp anchor on a money entry reads as a moment a client can seek
      // to, and there is nothing behind it.
      expect(() =>
        assertProvenanceEntries(
          bad({ source_id: 'x', source_type: sourceType, start_ms: 5, locator: PATH }),
          'get_money_filer',
        ),
      ).toThrow(/belong only to transcript entries/)
    },
  )

  it('accepts bill_version as a plain (non-transcript) source type', () => {
    expect(isMcpSourceType('bill_version')).toBe(true)
    expect(cited('doc:12', 'bill_version', PATH).source_type).toBe('bill_version')
    expect(unavailable('doc:12', 'bill_version', 'no stored link').locator).toBeNull()
  })

  it('freezes the substrate-system list', () => {
    expect(Object.isFrozen(MCP_SUBSTRATE_SYSTEMS)).toBe(true)
  })

  it('isMcpSourceType fails closed on anything outside the set', () => {
    expect(isMcpSourceType('bill')).toBe(true)
    expect(isMcpSourceType('vibes')).toBe(false)
    expect(isMcpSourceType(undefined)).toBe(false)
  })
})

describe('isAbsoluteHttpUrl', () => {
  it.each([
    'https://www.arkleg.state.ar.us/HB1001.pdf',
    'http://localhost:3000/x',
  ])('accepts %s', (url) => {
    expect(isAbsoluteHttpUrl(url)).toBe(true)
  })

  it.each([
    ['a relative path', '/api/bills/HB1001'],
    ['a bare host', 'www.arkleg.state.ar.us'],
    ['a non-http scheme', 'javascript:alert(1)'],
    ['a data url', 'data:text/html,hi'],
    ['blank', '   '],
    ['a non-string', 42],
    ['null', null],
  ])('rejects %s', (_label, value) => {
    expect(isAbsoluteHttpUrl(value)).toBe(false)
  })
})

describe('locator builders', () => {
  it('urlLocator echoes the substrate string verbatim', () => {
    const url = 'https://www.arkleg.state.ar.us/Bills/Detail?id=HB1001&session=2025R'
    expect(urlLocator(url)).toEqual({ kind: 'url', url })
  })

  it('urlLocator refuses anything that is not an absolute http(s) URL', () => {
    expect(() => urlLocator('/api/bills/HB1001')).toThrow(/read verbatim from a substrate field/)
  })

  it('substratePath refuses a full URL masquerading as a path', () => {
    expect(() => substratePath('platform', 'https://evil.example/api')).toThrow(
      /must be an absolute path/,
    )
  })

  // `//evil.example/api/bills/HB1001` passes a naive startsWith('/') check while
  // resolving against a FOREIGN origin — the one shape that could launder
  // someone else's host into a locator we call "a path on our own substrate".
  it.each([['//evil.example/api/bills/HB1001'], ['/\\evil.example/api']])(
    'substratePath refuses the network-path reference %j',
    (path) => {
      expect(() => substratePath('platform', path)).toThrow(/must be an absolute path/)
    },
  )

  it('assertProvenanceEntries also refuses a network-path reference', () => {
    expect(() =>
      assertProvenanceEntries(
        [
          {
            source_id: 'HB1001',
            source_type: 'bill',
            locator: { kind: 'substrate_path', system: 'platform', path: '//evil.example/x' },
          },
        ],
        'search_bills',
      ),
    ).toThrow(/not an absolute path on that system/)
  })

  it('preferUrl takes the real URL when the substrate supplied one', () => {
    expect(preferUrl('https://www.arkleg.state.ar.us/HB1001.pdf', PATH)).toEqual({
      kind: 'url',
      url: 'https://www.arkleg.state.ar.us/HB1001.pdf',
    })
  })

  it.each([[null], [undefined], [''], ['/relative/only']])(
    'preferUrl falls back to the record path when the field is %j',
    (value) => {
      expect(preferUrl(value, PATH)).toEqual(PATH)
    },
  )
})

describe('entry builders', () => {
  it('citedTranscript keys identity on (hearing, timestamp)', () => {
    expect(citedTranscript('h-1', 412000, PATH)).toEqual({
      source_id: 'h-1:412000',
      source_type: 'transcript',
      hearing_id: 'h-1',
      start_ms: 412000,
      locator: PATH,
    })
  })

  it('citedTranscript disambiguates a LIST by row index', () => {
    // Two turns in one hearing can share a start_ms (an interjection over a
    // speaker), so the pair alone is not an identity in a list context.
    const a = citedTranscript('h-1', 412000, PATH, 0)
    const b = citedTranscript('h-1', 412000, PATH, 1)
    expect(a.source_id).toBe('h-1:412000#0')
    expect(b.source_id).toBe('h-1:412000#1')
    expect(a.source_id).not.toBe(b.source_id)
    // The anchor itself is untouched — only the id disambiguates.
    expect(a.start_ms).toBe(412000)
    expect(b.start_ms).toBe(412000)
  })

  it('unavailable carries the reason, never a bare null', () => {
    const entry = unavailable('anom-77', 'anomaly', 'No bill reference on this row.')
    expect(entry).toEqual({
      source_id: 'anom-77',
      source_type: 'anomaly',
      locator: null,
      provenance_status: 'unavailable',
      reason: 'No bill reference on this row.',
    })
  })
})

describe('assertProvenanceEntries', () => {
  it('accepts an empty array — nothing returned means nothing to cite', () => {
    expect(() => assertProvenanceEntries([], 'search_bills')).not.toThrow()
  })

  it('accepts the shapes the builders produce', () => {
    expect(() =>
      assertProvenanceEntries(
        [
          cited('HB1001', 'bill', urlLocator('https://www.arkleg.state.ar.us/HB1001.pdf')),
          cited('HB1001', 'bill', PATH),
          citedTranscript('h-1', 0, substratePath('media', '/api/modules/media/hearings/h-1/transcript')),
          unavailable('anom-77', 'anomaly', 'No bill reference on this row.'),
        ],
        'mixed',
      ),
    ).not.toThrow()
  })

  it('rejects a non-array', () => {
    expect(() => assertProvenanceEntries(undefined, 'get_bill')).toThrow(
      /instead of a provenance array/,
    )
  })

  it('rejects an entry with no source_id', () => {
    expect(() =>
      assertProvenanceEntries(bad({ source_type: 'bill', locator: PATH }), 'get_bill'),
    ).toThrow(/has no source_id/)
  })

  it('rejects a source_type outside the frozen taxonomy', () => {
    expect(() =>
      assertProvenanceEntries(bad({ source_id: 'x', source_type: 'vibes', locator: PATH }), 'get_bill'),
    ).toThrow(/outside MCP_SOURCE_TYPES/)
  })

  it('rejects a transcript entry missing start_ms', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({ source_id: 'h-1:0', source_type: 'transcript', hearing_id: 'h-1', locator: PATH }),
        'search_transcripts',
      ),
    ).toThrow(/start_ms is undefined/)
  })

  it('rejects a transcript entry missing hearing_id', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({ source_id: 'h-1:0', source_type: 'transcript', start_ms: 0, locator: PATH }),
        'search_transcripts',
      ),
    ).toThrow(/transcript entry with no hearing_id/)
  })

  it.each([[-1], [1.5], ['412000']])(
    'rejects a transcript start_ms of %j',
    (startMs) => {
      expect(() =>
        assertProvenanceEntries(
          bad({
            source_id: 'h-1:x',
            source_type: 'transcript',
            hearing_id: 'h-1',
            start_ms: startMs,
            locator: PATH,
          }),
          'search_transcripts',
        ),
      ).toThrow(/start_ms/)
    },
  )

  it('rejects a timestamp anchor on a non-transcript entry', () => {
    // It reads as something a client can seek to, and there is nothing behind it.
    expect(() =>
      assertProvenanceEntries(
        bad({ source_id: 'HB1001', source_type: 'bill', start_ms: 5, locator: PATH }),
        'get_bill',
      ),
    ).toThrow(/belong only to transcript entries/)
  })

  it('rejects a relative url locator', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({ source_id: 'HB1001', source_type: 'bill', locator: { kind: 'url', url: '/api/bills/HB1001' } }),
        'get_bill',
      ),
    ).toThrow(/read verbatim from a substrate field/)
  })

  it('rejects a non-http url locator', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({
          source_id: 'HB1001',
          source_type: 'bill',
          locator: { kind: 'url', url: 'ftp://arkleg.state.ar.us/HB1001.pdf' },
        }),
        'get_bill',
      ),
    ).toThrow(/only an absolute http\(s\) URL/)
  })

  it('rejects a locator kind that does not exist', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({ source_id: 'HB1001', source_type: 'bill', locator: { kind: 'vibes' } }),
        'get_bill',
      ),
    ).toThrow(/only 'url' and 'substrate_path' exist/)
  })

  it('rejects a substrate path on an unknown system', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({
          source_id: 'HB1001',
          source_type: 'bill',
          locator: { kind: 'substrate_path', system: 'legiscan', path: '/api/bills/HB1001' },
        }),
        'get_bill',
      ),
    ).toThrow(/a path without a known system is ambiguous/)
  })

  it('rejects a substrate path that is not absolute', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({
          source_id: 'HB1001',
          source_type: 'bill',
          locator: { kind: 'substrate_path', system: 'platform', path: 'api/bills/HB1001' },
        }),
        'get_bill',
      ),
    ).toThrow(/not an absolute path on that system/)
  })

  it('rejects a null locator that does not declare itself unavailable', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({ source_id: 'anom-77', source_type: 'anomaly', locator: null }),
        'get_anomalies',
      ),
    ).toThrow(/an absent citation must say so/)
  })

  it.each([[''], ['   '], [undefined]])(
    'rejects an unavailable entry whose reason is %j',
    (reason) => {
      expect(() =>
        assertProvenanceEntries(
          bad({
            source_id: 'anom-77',
            source_type: 'anomaly',
            locator: null,
            provenance_status: 'unavailable',
            reason,
          }),
          'get_anomalies',
        ),
      ).toThrow(/unavailable with no reason/)
    },
  )

  it('rejects an entry claiming both a locator and unavailability', () => {
    expect(() =>
      assertProvenanceEntries(
        bad({
          source_id: 'HB1001',
          source_type: 'bill',
          locator: PATH,
          provenance_status: 'unavailable',
          reason: 'both',
        }),
        'get_bill',
      ),
    ).toThrow(/must be one or the other/)
  })

  it('names the offending tool and index so an operator can find the extractor', () => {
    expect(() =>
      assertProvenanceEntries(
        [cited('HB1001', 'bill', PATH), ...bad({ source_id: 'x', source_type: 'vibes' })],
        'search_bills',
      ),
    ).toThrow(/search_bills provenance\[1\]/)
  })
})
