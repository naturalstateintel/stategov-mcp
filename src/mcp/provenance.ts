/**
 * The MCP provenance contract (AD-9 + AD-21).
 *
 * Every tool result leaves this server wrapped as `{ result, provenance }`, and
 * this module is the ONE place that defines what a provenance entry may look
 * like. It exists for the same reason `mcp-commerce/scopes.ts` exists: a
 * vocabulary that every call site invents for itself is a vocabulary that drifts.
 *
 * The rule that matters most (AD-21): **a locator is real or it is absent.**
 *   - `kind: 'url'` carries a string read VERBATIM out of a substrate response
 *     field (`pdf_url`, `agenda_pdf_url`, `source_url`, `video_url`,
 *     `arkleg_bill_url`). It is never assembled from an identifier.
 *   - `kind: 'substrate_path'` carries a record path one of the
 *     `src/server/stateleg-*.ts` clients actually calls today, so anything that
 *     can resolve a citation can resolve this too.
 *   - Neither available → an explicit `unavailable` entry with a reason. An
 *     empty `provenance` array is only ever correct when the result cites
 *     nothing because it CONTAINS nothing.
 *
 * There is deliberately NO host constant, base URL, or URL template anywhere in
 * this module. `urlLocator` can only echo a string it was handed, so the
 * fabricated-citation failure mode (string-building a plausible arkleg URL from
 * a bill id, which formally satisfies the contract while inventing the source)
 * has nowhere to live.
 *
 * KEEP THIS MODULE DEPENDENCY-FREE, like `scopes.ts` — `stateleg-tools.ts`
 * imports it and esbuild bundles that into the standalone `stateleg-mcp`
 * binary.
 */

/**
 * Closed set. A source type names WHAT KIND of record is being cited, so a
 * client can decide how to render the citation without parsing the payload.
 *
 * `Object.freeze` is not redundant with `as const` for the same reason it isn't
 * in `scopes.ts`: `as const` is erased at compile time, and this list is the
 * allowlist `assertProvenanceEntries` checks untyped values against inside a
 * bundle that skipped the typecheck.
 */
export const MCP_SOURCE_TYPES = Object.freeze([
  /** A measure: its ArkLeg PDF or its platform bill record. */
  'bill',
  /**
   * ONE published text version of a measure (Introduced / Engrossed / Enrolled
   * …), identified by its LegiScan `doc_id`.
   *
   * Distinct from `bill` because a compared document is not the measure: citing
   * both sides of a redline as `bill` would give two entries the same
   * `source_id` and lose WHICH stage was compared.
   */
  'bill_version',
  /** One recorded roll call. */
  'vote',
  /** A member's canonical platform record. */
  'legislator',
  /** A meeting — platform scheduled, or media recorded. */
  'hearing',
  /** Hearing speech, anchored at a timestamp inside a specific hearing. */
  'transcript',
  /** A committee's canonical platform record. */
  'committee',
  /** One meeting's added/removed agenda differential. */
  'agenda_change',
  /** One surfaced anomaly row. */
  'anomaly',
  /** One fired event on the tenant's canonical alert outbox. */
  'change_event',
  /**
   * One campaign-finance FILER record — a committee or candidate as the Arkansas
   * Watch disclosure API returns it (`getFiler`/`searchFilers`/`topFilers` in
   * `src/server/arkansas-watch-api.ts`).
   *
   * No existing member fits: a filer is not a `legislator` (a filer is a
   * registered committee, and the two are linked only by a fuzzy name match that
   * `pickCandidateFiler` deliberately reports as exact-or-partial), and it is not
   * a `bill`, `vote` or any other legislative record. It is also the citation a
   * CONTRIBUTION carries: the disclosure API has no addressable transaction
   * endpoint, so a receipt is cited by the filer record that contains it.
   */
  'money_filer',
  /**
   * One DONOR IDENTITY — an Arkansas Watch entity group, the set of SoS name
   * spellings the dataset resolved to one giver (`searchEntityGroups`/
   * `getEntityGroup`).
   *
   * Distinct from `money_filer` because the two are different records on
   * different paths with independent id schemes (a numeric filer id and a string
   * group id), and a donor is frequently not a filer at all — an individual or a
   * business that gives but never registers a committee.
   */
  'money_donor',
  /**
   * One whip COUNT in The Whip: a firm's tracker on one bill, with its roster,
   * positions and tally. Firm data, read through whip-api as the caller.
   */
  'whip_count',
  /** One team note on a legislator in The Whip, written by a firm member. */
  'whip_note',
  /** One clip in The Clip: a person's render of a hearing moment. */
  'clip',
  /**
   * One local government BODY in The Square (a city council, a county quorum
   * court, a school board): its members, meetings and recent votes.
   */
  'local_body',
  /** One local government meeting in The Square, with its agenda and outcomes. */
  'local_meeting',
  /**
   * One agenda item at a local government meeting in The Square, with its
   * outcome and roll call when the minutes record one.
   */
  'local_item',
  /**
   * One of the caller's OWN settings, read where StateGov stores it (server
   * 3.7.0): their alert policy, one watch list's alert setting, or their
   * after-meeting clip digest. Not a public record, and never another person's:
   * the path is a record reference for the person it belongs to.
   */
  'account_setting',
] as const)

export type McpSourceType = (typeof MCP_SOURCE_TYPES)[number]

/** Narrowing guard for values that arrive untyped. Callers fail closed. */
export function isMcpSourceType(value: unknown): value is McpSourceType {
  return (
    typeof value === 'string' &&
    (MCP_SOURCE_TYPES as ReadonlyArray<string>).includes(value)
  )
}

/**
 * Which substrate a record path belongs to. The two services use INDEPENDENT
 * identifier schemes (see the header of `stateleg-tools.ts`), so a path without
 * its system is ambiguous — a media hearing_id 404s against platform.
 */
export const MCP_SUBSTRATE_SYSTEMS = Object.freeze([
  'platform',
  'media',
  /**
   * The Arkansas Watch disclosure API (`src/server/arkansas-watch-api.ts`) — the
   * campaign-finance substrate, a third service with its own base URL
   * (`ARKANSAS_WATCH_API_BASE`) and its own id schemes.
   *
   * It has to be named rather than folded into `platform` or `media` for the
   * reason this list exists at all: a filer id means nothing to platform-api and
   * a `/api/filers/…` path 404s there, so a path without its system is a citation
   * pointing at the wrong service. And it has to exist at all because these
   * records carry NO public URL — the SoS portal publishes no addressable page
   * per filing, and AD-21 forbids inventing one — so the record path is the only
   * honest locator the money scope can have.
   */
  'watch',
  /**
   * whip-api (The Whip's backend). A firm's counts and notes live there under
   * its own ids, never in the substrate, so a count path names this system.
   * These records are firm-private: the path is a record reference for the
   * firm's own members, not something to publish.
   */
  'whip',
  /** clip-api (The Clip's backend). A clip id means nothing to the substrate. */
  'clip',
] as const)

export type McpSubstrateSystem = (typeof MCP_SUBSTRATE_SYSTEMS)[number]

export type McpLocator =
  | { kind: 'url'; url: string }
  | { kind: 'substrate_path'; system: McpSubstrateSystem; path: string }

/**
 * A transcript citation is worthless without the two coordinates that make it
 * openable, so the type — not just the runtime assertion — demands both.
 * `hearing_id` and `start_ms` are declared `never` on every other source type so
 * a stray timestamp on a bill entry is a compile error rather than a field a
 * client learns to half-trust.
 */
type TranscriptAnchor = {
  source_type: 'transcript'
  hearing_id: string
  start_ms: number
}

type PlainAnchor = {
  source_type: Exclude<McpSourceType, 'transcript'>
  hearing_id?: never
  start_ms?: never
}

type AvailableLocator = {
  locator: McpLocator
  provenance_status?: never
  reason?: never
}

type UnavailableLocator = {
  locator: null
  provenance_status: 'unavailable'
  /** Why nothing is citable, in words a human can read. Never blank. */
  reason: string
}

export type McpProvenanceEntry = { source_id: string } & (
  | TranscriptAnchor
  | PlainAnchor
) &
  (AvailableLocator | UnavailableLocator)

/** Every source type except `transcript` — the ones with no timestamp anchor. */
export type McpPlainSourceType = Exclude<McpSourceType, 'transcript'>

/**
 * Absolute http(s) only. A relative path, a `javascript:` string, or a bare
 * host is not something a human can open from an agent transcript, and a
 * substrate field that contains one is a substrate bug we must not launder into
 * a citation.
 */
export function isAbsoluteHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Wrap a REAL upstream URL.
 *
 * The argument must be a value read verbatim out of a substrate response field.
 * This function cannot check that (a string is a string), which is exactly why
 * it takes no id, no host and no template: there is no shape of call to it that
 * builds a URL.
 */
export function urlLocator(url: string): McpLocator {
  if (!isAbsoluteHttpUrl(url)) {
    throw new Error(
      `[mcp-provenance] refusing a locator for ${JSON.stringify(url)} — a url ` +
        'locator must be an absolute http(s) URL read verbatim from a substrate field.',
    )
  }
  return { kind: 'url', url }
}

/**
 * True for a path that is really a network-path reference — `//host/thing`.
 *
 * It passes a naive `startsWith('/')` check while a browser, `fetch`, and
 * `new URL(p, base)` all resolve it against a FOREIGN host. Letting one through
 * would launder someone else's origin into a locator the contract promises is
 * "a record path on our own substrate", so it is refused at both the
 * constructor and the assertion.
 */
function isNetworkPathReference(path: string): boolean {
  return path.startsWith('//') || path.startsWith('/\\')
}

/** Wrap a substrate record path — one our own `stateleg-*` clients call. */
export function substratePath(system: McpSubstrateSystem, path: string): McpLocator {
  if (!path.startsWith('/') || isNetworkPathReference(path)) {
    throw new Error(
      `[mcp-provenance] substrate path ${JSON.stringify(path)} must be an ` +
        'absolute path on the named system, not a full URL, a protocol-relative ' +
        'reference, or a relative fragment.',
    )
  }
  return { kind: 'substrate_path', system, path }
}

/**
 * The preference order AD-21 fixes: the substrate's own public URL when the
 * record genuinely carries one, otherwise the record path.
 *
 * A malformed or relative value in the URL field falls through to the path
 * instead of throwing — the record is still citable, just not by that link.
 */
export function preferUrl(
  substrateUrl: string | null | undefined,
  fallback: McpLocator,
): McpLocator {
  return isAbsoluteHttpUrl(substrateUrl) ? urlLocator(substrateUrl) : fallback
}

/** A citable non-transcript record. */
export function cited(
  sourceId: string,
  sourceType: McpPlainSourceType,
  locator: McpLocator,
): McpProvenanceEntry {
  return { source_id: sourceId, source_type: sourceType, locator }
}

/**
 * A citable moment of hearing speech, anchored at its timestamp.
 *
 * `rowIndex` disambiguates a LIST of moments. `(hearing_id, start_ms)` reads
 * unique but is not: overlapping or interjected turns in one hearing can share
 * a start_ms, and the same moment can surface twice in one payload. Two entries
 * with one source_id silently collapse in any client that keys citations by id,
 * which is the collision this contract refuses everywhere else. Omit it for a
 * single-entry payload, where there is nothing to collide with.
 */
export function citedTranscript(
  hearingId: string,
  startMs: number,
  locator: McpLocator,
  rowIndex?: number,
): McpProvenanceEntry {
  return {
    // Composite so two moments in one hearing are distinct source records —
    // the pair IS the identity of a quote.
    source_id:
      rowIndex === undefined
        ? `${hearingId}:${startMs}`
        : `${hearingId}:${startMs}#${rowIndex}`,
    source_type: 'transcript',
    hearing_id: hearingId,
    start_ms: startMs,
    locator,
  }
}

/**
 * Nothing citable, said out loud.
 *
 * This is the honest alternative to both an omitted entry and a guessed URL:
 * the record is named, and the reason says why it cannot be opened.
 */
export function unavailable(
  sourceId: string,
  sourceType: McpPlainSourceType,
  reason: string,
): McpProvenanceEntry {
  return {
    source_id: sourceId,
    source_type: sourceType,
    locator: null,
    provenance_status: 'unavailable',
    reason,
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * The runtime half of the contract, mirroring `assertToolScopes`.
 *
 * The typecheck is the primary gate, but `pnpm build` bundles with esbuild,
 * which does not typecheck — so a bundle that lost the types must refuse to
 * answer rather than serve an uncitable result. This runs per call inside the
 * try that classifies tool failure, so a violation is metered as the rejection
 * the caller actually receives, never as a silent success.
 *
 * `label` names the tool, because the operator reading the log needs to know
 * which extractor produced the bad entry.
 */
export function assertProvenanceEntries(
  entries: unknown,
  label: string,
): asserts entries is ReadonlyArray<McpProvenanceEntry> {
  if (!Array.isArray(entries)) {
    throw new Error(
      `[mcp-provenance] ${label} produced ${typeof entries} instead of a ` +
        'provenance array.',
    )
  }
  for (const [i, entry] of entries.entries()) {
    const where = `${label} provenance[${i}]`
    if (typeof entry !== 'object' || entry === null) {
      throw new Error(`[mcp-provenance] ${where} is not an object.`)
    }
    const e = entry as Record<string, unknown>
    if (!isNonBlankString(e.source_id)) {
      throw new Error(
        `[mcp-provenance] ${where} has no source_id — a citation with no ` +
          'source record identifier cannot be verified.',
      )
    }
    if (!isMcpSourceType(e.source_type)) {
      throw new Error(
        `[mcp-provenance] ${where} declares source_type ` +
          `${JSON.stringify(e.source_type)}, which is outside MCP_SOURCE_TYPES.`,
      )
    }
    if (e.source_type === 'transcript') {
      if (!isNonBlankString(e.hearing_id)) {
        throw new Error(
          `[mcp-provenance] ${where} is a transcript entry with no hearing_id.`,
        )
      }
      if (
        typeof e.start_ms !== 'number' ||
        !Number.isInteger(e.start_ms) ||
        e.start_ms < 0
      ) {
        throw new Error(
          `[mcp-provenance] ${where} is a transcript entry whose start_ms is ` +
            `${JSON.stringify(e.start_ms)} — a quote with no timestamp cannot be ` +
            'jumped to, which is the whole point of citing it.',
        )
      }
    } else if ('hearing_id' in e || 'start_ms' in e) {
      // A timestamp on a non-transcript entry reads as an anchor a client can
      // seek to, and there is nothing behind it.
      throw new Error(
        `[mcp-provenance] ${where} is a ${e.source_type} entry carrying ` +
          'hearing_id/start_ms — those belong only to transcript entries.',
      )
    }
    if (e.locator === null) {
      if (e.provenance_status !== 'unavailable') {
        throw new Error(
          `[mcp-provenance] ${where} has a null locator without ` +
            "provenance_status 'unavailable' — an absent citation must say so.",
        )
      }
      if (!isNonBlankString(e.reason)) {
        throw new Error(
          `[mcp-provenance] ${where} is unavailable with no reason — "no ` +
            'citation, no explanation" is the shape this contract exists to prevent.',
        )
      }
      continue
    }
    if ('provenance_status' in e || 'reason' in e) {
      throw new Error(
        `[mcp-provenance] ${where} carries both a locator and an unavailable ` +
          'status — it must be one or the other.',
      )
    }
    assertLocator(e.locator, where)
  }
}

function assertLocator(locator: unknown, where: string): void {
  if (typeof locator !== 'object' || locator === null) {
    throw new Error(`[mcp-provenance] ${where} has a malformed locator.`)
  }
  const l = locator as Record<string, unknown>
  if (l.kind === 'url') {
    if (!isAbsoluteHttpUrl(l.url)) {
      throw new Error(
        `[mcp-provenance] ${where} has a url locator of ${JSON.stringify(l.url)} — ` +
          'only an absolute http(s) URL read verbatim from a substrate field qualifies.',
      )
    }
    return
  }
  if (l.kind === 'substrate_path') {
    if (!(MCP_SUBSTRATE_SYSTEMS as ReadonlyArray<string>).includes(l.system as string)) {
      throw new Error(
        `[mcp-provenance] ${where} names substrate system ` +
          `${JSON.stringify(l.system)}; a path without a known system is ambiguous.`,
      )
    }
    if (
      !isNonBlankString(l.path) ||
      !l.path.startsWith('/') ||
      isNetworkPathReference(l.path)
    ) {
      throw new Error(
        `[mcp-provenance] ${where} has substrate path ${JSON.stringify(l.path)}, ` +
          'which is not an absolute path on that system.',
      )
    }
    return
  }
  throw new Error(
    `[mcp-provenance] ${where} has locator kind ${JSON.stringify(l.kind)}; ` +
      "only 'url' and 'substrate_path' exist.",
  )
}
