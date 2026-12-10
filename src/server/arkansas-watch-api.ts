/**
 * Read client for the Arkansas Watch API — the campaign-finance substrate
 * (sister product, repo `sos-ethics-disclosure-data`, Express + DuckDB on
 * Railway). GET-only; the app never writes disclosure facts.
 *
 * The dataset's distinguishing feature is per-contribution provenance:
 * source='api' rows are what the Arkansas SoS actually digitized, while
 * source='ocr_paper' rows were recovered by OCR'ing scanned paper filings the
 * SoS system never machine-read. `sourceBreakdown` on the filer detail powers
 * the "SoS baseline $X, +$Y recovered" diff.
 *
 * Aggregation rule from the dataset owners: a committee is the API's
 * `filer_id` AS RETURNED — never regroup by the SoS filerEntityID, which is
 * reissued every time a committee re-registers.
 *
 * Base URL: `ARKANSAS_WATCH_API_BASE` (default: local development server).
 */

const DEFAULT_BASE = 'http://localhost:3003'

export function arkansasWatchBase(): string {
  return process.env.ARKANSAS_WATCH_API_BASE?.trim() || DEFAULT_BASE
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const url = `${arkansasWatchBase()}${path}`
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal,
    cache: 'no-store',
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    const isRailwayFallback =
      res.headers.get('x-railway-fallback')?.toLowerCase() === 'true' ||
      /"message"\s*:\s*"Application not found"/i.test(body)
    const isCollection =
      path.startsWith('/api/filers?') || path.startsWith('/api/entity-groups?')
    if (res.status === 404 && (isRailwayFallback || isCollection)) {
      const reason = isRailwayFallback
        ? 'upstream returned Railway 404 fallback (service not found)'
        : 'upstream mirror returned 404 on collection endpoint'
      throw new Error(
        `arkansas-watch ${path} → 503: campaign-finance disclosure API unavailable (${reason})`,
      )
    }
    throw new Error(
      `arkansas-watch ${path} → ${res.status}: ${body.slice(0, 200) || res.statusText}`,
    )
  }
  return (await res.json()) as T
}

export interface WatchFilerSummary {
  filer_id: number
  filer_type: string
  entity_name_raw: string | null
  last_name: string | null
  first_name: string | null
  committee_name: string | null
  total_contributions: number
  total_expenditures: number
  n_contributions: number
  n_expenditures: number
  min_year: number | null
  max_year: number | null
  /** Warehouse snapshot range (detail endpoint; older API deploys omit). */
  first_seen_snapshot?: string | null
  last_seen_snapshot?: string | null
}

export function searchFilers(
  search: string,
  signal?: AbortSignal,
): Promise<Array<WatchFilerSummary>> {
  return get(`/api/filers?search=${encodeURIComponent(search)}&limit=50`, signal)
}

export interface WatchDonor {
  groupId: string
  name: string
  nParties: number
  total: number
  nContributions: number
  kind: string | null
  primarySourceType: string | null
}

export interface WatchSourceTypeRow {
  source_type: string
  total: number
  n_contributions: number
  n_donors: number
}

export interface WatchTimeseriesPoint {
  date: string // YYYY-MM
  amount: number
}

export interface WatchTransaction {
  id: string | number
  date: string | null
  from_id: string | null
  from_name: string
  amount: number
  funding_source_type: string | null
  /** 'api' (SoS-digitized baseline) | 'ocr_paper' (recovered from paper). */
  source: string | null
  /** SoS report this row was disclosed on (chain of custody; older API
   *  deploys omit these). */
  report_name?: string | null
  report_filed_date?: string | null
}

export interface WatchFundingSummary {
  identified_count: number
  identified_total: number
  non_itemized_count: number
  non_itemized_total: number
  org_donor_count: number
  org_total: number
  individual_donor_count: number
  individual_total: number
}

export interface WatchSourceBreakdown {
  api: number
  ocr_paper: number
  api_n: number
  ocr_paper_n: number
}

export interface WatchFilerDetail {
  filer: WatchFilerSummary
  donors: Array<WatchDonor>
  fundingSummary: WatchFundingSummary
  sourceTypeBreakdown: Array<WatchSourceTypeRow>
  timeseries: Array<WatchTimeseriesPoint>
  expenditureTimeseries: Array<WatchTimeseriesPoint>
  transactions: Array<WatchTransaction>
  sourceBreakdown: WatchSourceBreakdown
  spendingCategories?: Array<{ category: string; categoryGroup: string; total: number; n_transactions: number }>
  expenditureItems?: Array<{ id: string | number; date: string | null; amount: number; category: string | null; payee_name: string | null; payee_group_id: string | null }>
}

export function getFiler(
  filerId: number,
  txnLimit = 25,
  signal?: AbortSignal,
): Promise<WatchFilerDetail> {
  return get(`/api/filers/${filerId}?limit=${txnLimit}`, signal)
}

/** Biggest committees by total raised (Watch default sort). */
export function topFilers(limit = 10, signal?: AbortSignal): Promise<Array<WatchFilerSummary>> {
  return get(`/api/filers?limit=${limit}`, signal)
}

// ── Entity groups (donor identities) ────────────────────────────────────────

export interface WatchEntityGroupSummary {
  group_id: string
  group_name: string | null
  n_parties: number
  total_contributions: number
  total_expenditures: number
  kind: string | null // 'person' | 'organization'
}

export interface WatchEntityGroupDetail {
  group: WatchEntityGroupSummary
  variants: Array<{
    party_id: string
    canonical_name: string | null
    canonical_state: string | null
    canonical_zip5: string | null
  }>
  recipients: Array<{ filerId: number; name: string | null; total: number }>
}

/** Donor identity search (grouped SoS name spellings). */
export function searchEntityGroups(
  search: string,
  limit = 25,
  signal?: AbortSignal,
): Promise<Array<WatchEntityGroupSummary>> {
  return get(
    `/api/entity-groups?search=${encodeURIComponent(search)}&limit=${limit}`,
    signal,
  )
}

/** One donor identity + everyone they fund (ranked recipients). */
export function getEntityGroup(
  groupId: string,
  signal?: AbortSignal,
): Promise<WatchEntityGroupDetail> {
  return get(`/api/entity-groups/${encodeURIComponent(groupId)}`, signal)
}

// ---------------------------------------------------------------------------
// Legislator → filer resolution (pure; unit-tested)
// ---------------------------------------------------------------------------

export type FilerMatchConfidence = 'exact' | 'partial'

export interface FilerMatch {
  filer: WatchFilerSummary
  confidence: FilerMatchConfidence
  /** Other candidate filers that also matched the name (committee splits or
   *  same-named people) — surfaced as a caveat, never silently merged. */
  alternates: number
}

function norm(s: string | null | undefined): string {
  return (s ?? '')
    .toUpperCase()
    .replace(/[^A-Z ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Strip generational suffixes ("Hickey, Jr" / "Beaty, Jr." / "Smith III")
 *  so the SoS search and last-name equality see the real surname. */
export function stripNameSuffix(last: string | null | undefined): string {
  return (last ?? '')
    .replace(/[,.]?\s+(JR|SR|II|III|IV|V)\.?\s*$/i, '')
    .replace(/,\s*$/, '')
    .trim()
}

/**
 * Common English nickname → formal-name table (lowercased canonical form).
 * Only well-established hypocorisms — a nickname the table can't derive
 * stays unmatched (hide-not-fake) rather than guessed. Verified against the
 * live roster misses 2026-07-13 (Missy Irvin, Dave Wallace, Zack Gramlich…).
 */
const NICKNAMES: Record<string, string> = {
  ABBY: 'ABIGAIL',
  ANDY: 'ANDREW',
  BECKY: 'REBECCA',
  BEN: 'BENJAMIN',
  BETH: 'ELIZABETH',
  BILL: 'WILLIAM',
  BILLY: 'WILLIAM',
  BOB: 'ROBERT',
  BOBBY: 'ROBERT',
  CATHY: 'CATHERINE',
  CHRIS: 'CHRISTOPHER',
  CHUCK: 'CHARLES',
  DAN: 'DANIEL',
  DANNY: 'DANIEL',
  DAVE: 'DAVID',
  DEB: 'DEBORAH',
  DEBBIE: 'DEBORAH',
  DICK: 'RICHARD',
  DON: 'DONALD',
  DONNIE: 'DONALD',
  ED: 'EDWARD',
  EDDIE: 'EDWARD',
  GREG: 'GREGORY',
  JEFF: 'JEFFREY',
  JIM: 'JAMES',
  JIMMY: 'JAMES',
  JOE: 'JOSEPH',
  JOEY: 'JOSEPH',
  KATE: 'KATHERINE',
  KATHY: 'KATHERINE',
  KATIE: 'KATHERINE',
  KEN: 'KENNETH',
  KENNY: 'KENNETH',
  LARRY: 'LAWRENCE',
  LIZ: 'ELIZABETH',
  MATT: 'MATTHEW',
  MEG: 'MARGARET',
  MIKE: 'MICHAEL',
  MINDY: 'MELINDA',
  MISSY: 'MELISSA',
  NICK: 'NICHOLAS',
  PEGGY: 'MARGARET',
  RICK: 'RICHARD',
  RICKY: 'RICHARD',
  ROB: 'ROBERT',
  RON: 'RONALD',
  RONNIE: 'RONALD',
  STEVE: 'STEVEN',
  SUE: 'SUSAN',
  TED: 'THEODORE',
  TOM: 'THOMAS',
  TOMMY: 'THOMAS',
  TONY: 'ANTHONY',
  ZACK: 'ZACHARY',
  ZAC: 'ZACHARY',
}

function canonicalFirst(token: string): string {
  return NICKNAMES[token] ?? token
}

/**
 * Members who go by a middle name or nickname the table can't derive, keyed
 * "FIRST LAST" (roster form) → the legal first name the SoS files under.
 * Every entry is VERIFIED against public records before it goes in
 * (LegiStorm bios, the SoS disclosure portal, Wikipedia) — this is a sourced
 * crosswalk, never a guess. Verified 2026-07-13:
 * Gilmore=Lewis Ben Gilmore; Hill=Hiram Richelieu Hill Jr; Tosh=Crandall
 * Dwight Tosh; Duke=Kimberly Hope Duke; Tucker=Everett Clarke Tucker IV;
 * Johnson=Lowell Blake Johnson; Womack=William Richard Womack;
 * Hickey=Milton Jimmy Hickey Jr.
 */
const GOES_BY: Record<string, string> = {
  'JIMMY HICKEY': 'MILTON',
  'BEN GILMORE': 'LEWIS',
  'RICKY HILL': 'HIRAM',
  'DWIGHT TOSH': 'CRANDALL',
  'HOPE DUKE': 'KIMBERLY',
  'CLARKE TUCKER': 'EVERETT',
  'BLAKE JOHNSON': 'LOWELL',
  'RICHARD WOMACK': 'WILLIAM',
}

/**
 * Pick the best Candidate filer for a legislator's name from a search result.
 * Last name (suffix-stripped, normalized) must match exactly. First-name
 * rules, in confidence order:
 * - 'exact': first tokens equal, or either side's recorded extra name tokens
 *   (the SoS quotes goes-by names — `Phillip "Justin" Boyd`) contain the
 *   other's first name (len ≥3).
 * - 'partial': prefix either direction (Rob/Robert, Alex/Alexander), a known
 *   nickname equivalence (Missy→Melissa), or an initials-style roster first
 *   name (≤2 letters, e.g. RJ) whose first letter matches.
 * Ties break exact-first, then most raised. Null when nothing matches — the
 * caller hides the surface (hide-not-fake).
 */
export function pickCandidateFiler(
  filers: Array<WatchFilerSummary>,
  firstName: string,
  lastName: string,
): FilerMatch | null {
  const last = norm(stripNameSuffix(lastName))
  const rTokens = norm(firstName).split(' ').filter(Boolean)
  const first = rTokens[0] ?? ''
  if (!last) return null
  const goesBy = GOES_BY[`${first} ${last}`]

  const scored = filers
    .filter(
      (f) =>
        f.filer_type === 'Candidate' && norm(stripNameSuffix(f.last_name)) === last,
    )
    .map((f) => {
      const fTokens = norm(f.first_name).split(' ').filter(Boolean)
      const ffirst = fTokens[0] ?? ''
      if (!ffirst || !first) return null
      let confidence: FilerMatchConfidence | null = null
      if (
        ffirst === first ||
        ffirst === goesBy ||
        (first.length >= 3 && fTokens.includes(first)) ||
        (ffirst.length >= 3 && rTokens.includes(ffirst))
      ) {
        confidence = 'exact'
      } else if (
        (first.length >= 3 && (ffirst.startsWith(first) || first.startsWith(ffirst))) ||
        canonicalFirst(first) === canonicalFirst(ffirst) ||
        (first.length <= 2 && ffirst[0] === first[0])
      ) {
        confidence = 'partial'
      }
      return confidence ? { filer: f, confidence } : null
    })
    .filter((m): m is { filer: WatchFilerSummary; confidence: FilerMatchConfidence } => m !== null)

  if (scored.length === 0) return null

  scored.sort((a, b) => {
    if (a.confidence !== b.confidence) return a.confidence === 'exact' ? -1 : 1
    return (b.filer.total_contributions ?? 0) - (a.filer.total_contributions ?? 0)
  })

  return {
    filer: scored[0].filer,
    confidence: scored[0].confidence,
    alternates: scored.length - 1,
  }
}

/** Roll monthly timeseries points up to calendar years for the mobile card. */
export function rollupByYear(
  points: Array<WatchTimeseriesPoint>,
): Array<{ year: number; total: number }> {
  const byYear = new Map<number, number>()
  for (const p of points) {
    const year = Number(p.date?.slice(0, 4))
    if (!Number.isFinite(year)) continue
    byYear.set(year, (byYear.get(year) ?? 0) + (p.amount ?? 0))
  }
  return [...byYear.entries()]
    .map(([year, total]) => ({ year, total }))
    .sort((a, b) => a.year - b.year)
}
