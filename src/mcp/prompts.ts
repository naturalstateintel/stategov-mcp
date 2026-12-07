/**
 * Built-in MCP prompts (`prompts/list`, `prompts/get`).
 *
 * Nine starting points a member picks from the client's prompt menu instead of
 * writing the ask themselves. Each one is a single user message that tells the
 * model which tools to call, in what order, and how to write the answer. They
 * call no tool and read no data here: a prompt is text, so registering one adds
 * no scope, no metering and no entitlement. The tools the model then calls go
 * through the same gate as any other call.
 *
 * Voice: a senior Capitol staffer writing for a principal. Short, exact, dated.
 * Every fact is cited from a tool's `provenance` or left out. Absence is said
 * out loud (`{ available: false, reason }` is repeated, never read as zero).
 * Transcript lines carry no speaker identity (server 3.0.0), so no prompt ever
 * lets the model name who said a line.
 *
 * `PROMPT_DEFS` is the frozen metadata the tests and docs read. The builders
 * live beside it so a renamed argument cannot drift from its text.
 */
import { z } from 'zod'

import { APP_BASE, SPEAKER_CAVEAT } from './member-tools'

import type { McpServer, PromptCallback } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js'

/* ── Shared rules ─────────────────────────────────────────────────────────── */

/**
 * Appended to every prompt. One copy, so the rules cannot drift between
 * prompts. Each line is a rule the tools already enforce on their side; the
 * prompt repeats them where the model writes the answer.
 */
const HOUSE_RULES = [
  'House rules:',
  '- Write like a senior Capitol staffer briefing a principal: short, exact, dated. No filler and no hype.',
  '- Cite or decline. Every bill status, date, vote and quote comes from a tool result. Cite it with a `provenance` entry whose `locator.kind` is "url". Never show a `substrate_path` as a link, and never invent a URL.',
  `- Link each bill, hearing and list to StateGov with the \`app_url\` or \`open_in_app\` link a tool returned (they start with ${APP_BASE}). Build no StateGov link yourself except the hearing jump link this prompt describes.`,
  '- When a tool or a field answers `{ available: false, reason }`, say what is missing and repeat the reason. Never read it as zero, empty or "no activity".',
  '- Transcript lines carry no speaker name. Never say who said a line, and never guess from voice, role or context. Before any quote, repeat this note: ' +
    `"${SPEAKER_CAVEAT}"`,
  '- A transcript marked provisional (live capture) is not the archive record. Say "provisional" beside every line you take from it.',
  '- If a tool refuses the call (rate limit, scope, sign-in), say which tool and why in one line, then work with what you have.',
].join('\n')

/* ── Argument helpers ─────────────────────────────────────────────────────── */

/** Clients often send an unfilled optional argument as "". Treat it as absent. */
function given(value: string | undefined): string | null {
  const v = value?.trim()
  return v ? v : null
}

/** A whole number in [min, max], or the fallback when the text is not one. */
function wholeNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  const v = given(value)
  if (!v || !/^\d{1,4}$/.test(v)) return fallback
  return Math.min(max, Math.max(min, Number(v)))
}

/** YYYY-MM-DD that is a real calendar date, else null. */
function isoDate(value: string | undefined): string | null {
  const v = given(value)
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
  const d = new Date(`${v}T00:00:00Z`)
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? null : v
}

const optionalText = (max: number, describe: string) => z.string().max(max).optional().describe(describe)

function userMessage(text: string): GetPromptResult {
  return { messages: [{ role: 'user', content: { type: 'text', text } }] }
}

/* ── The prompts ──────────────────────────────────────────────────────────── */

export const MORNING_BRIEFING_DEFAULT_HOURS = 12
export const MENUBAR_DEFAULT_POLL_MINUTES = 5
/** A hearing this close is the "starting soon" alert in the menu bar app. */
export const MENUBAR_HEARING_ALERT_MINUTES = 30

const morningBriefingArgs = {
  focus: optionalText(200, 'A bill, committee, topic or watch list to put first (optional)'),
  hours_ahead: optionalText(4, `How many hours of upcoming hearings to cover. Default ${MORNING_BRIEFING_DEFAULT_HOURS}`),
}

function morningBriefing(a: { focus?: string; hours_ahead?: string }): string {
  const focus = given(a.focus)
  const hours = wholeNumber(a.hours_ahead, MORNING_BRIEFING_DEFAULT_HOURS, 1, 72)
  return [
    'Give me my StateGov morning briefing for the Arkansas legislature.',
    focus ? `Put anything about "${focus}" first.` : null,
    '',
    'Steps:',
    '1. Call get_today_pulse first. It is one call for the day: changes on what I watch, hearings and fresh transcripts.',
    `2. If get_today_pulse is not available or a section of it is missing, call list_upcoming_hearings and get_recent_changes instead. Cover hearings in the next ${hours} hours.`,
    '3. For a hearing that has an agenda, call get_hearing_agenda only when you need the bills on it.',
    '',
    'Write four sections, in this order. Leave a section in and say "Nothing" when it is empty; say "Not available" with the reason when a tool could not answer.',
    '(a) Moved since last check: each bill that changed, with its new status, the date, and what changed.',
    `(b) Upcoming hearings: committee, time (Central), room or stream, and the watched bills on the agenda. Next ${hours} hours only.`,
    '(c) Fresh transcripts and provisional captures: which hearings have a new transcript, and whether each one is provisional.',
    '(d) Open questions: what the data cannot settle yet and what I should check by hand.',
    '',
    'Keep it under 300 words unless a section needs more.',
    '',
    HOUSE_RULES,
  ]
    .filter((line) => line !== null)
    .join('\n')
}

const fridayReportArgs = {
  client_or_list: optionalText(200, 'A client name or watch list to report on. Default: all of my watch lists'),
  since: optionalText(10, 'Start date, YYYY-MM-DD. Default: the last 7 days'),
}

function fridayReport(a: { client_or_list?: string; since?: string }): string {
  const target = given(a.client_or_list)
  const since = isoDate(a.since)
  const window = since ? `since ${since}` : 'over the last 7 days'
  return [
    `Draft my weekly client report on the Arkansas legislature, ${window}.`,
    target ? `Report on "${target}". Match it to one of my watch lists by name; if none matches, tell me and stop.` : 'Report on each of my watch lists.',
    '',
    'Steps:',
    '1. Call list_watch_lists to get the lists and their bills.',
    `2. Call get_recent_changes for what moved ${window}.`,
    '3. For each bill whose text or amendments moved, call get_bill_version_diff on the two versions and summarize what the change does in one or two lines.',
    '4. For each bill with a floor or committee vote in the window, call get_bill_votes and give the tally and the date.',
    '',
    'Write it for the client, grouped by bill:',
    '- Bill number and short title, linked to StateGov.',
    '- Status now, with the exact date it changed.',
    '- What moved this week, in plain English. Text changes from the diff, votes with tallies.',
    '- What comes next, only when a scheduled hearing or deadline says so.',
    'Then one line per bill that did not move: "No action this week."',
    '',
    'End with a section titled "Needs human review before sending" that lists:',
    '- every claim you could not cite,',
    '- every `{ available: false }` gap and its reason,',
    '- any bill or list name you had to guess at,',
    '- and a reminder to check every link opens to the right bill.',
    '',
    'Do not send or share the report. Draft only.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

const hearingPrepArgs = {
  committee_or_hearing: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('A committee name (e.g. "House Education") or a hearing / meeting id'),
}

function hearingPrep(a: { committee_or_hearing: string }): string {
  const target = a.committee_or_hearing.trim()
  return [
    `Build my pre-hearing briefing packet for "${target}".`,
    '',
    'Steps:',
    '1. Work out which hearing this is. If it is a committee name, call resolve_committee, then list_upcoming_hearings for that committee and take the next one. If it is an id, use it. If more than one hearing fits, list them and ask me which.',
    '2. Call get_hearing_agenda for the hearing and get_committee_agenda_changes for anything added, dropped or moved.',
    '3. Call get_committee_members for the roster.',
    '4. For each bill on the agenda, call get_bill. If the bill has more than one version, call get_bill_version_diff on the latest two.',
    '5. Call list_recent_hearings for this committee. When a recent hearing took up an agenda bill, call search_transcripts for that bill number and keep the two or three most relevant verbatim lines with timestamps.',
    '',
    'The packet:',
    '- Header: committee, date, time (Central), room or stream, StateGov link.',
    '- Agenda changes since it was first posted, if any.',
    '- One block per agenda bill: number, title, sponsor as listed, status, what the latest version changed, prior discussion (verbatim lines, timestamped, with jump links).',
    '- Roster: members as the tool lists them, today. Say it is the current roster, not who will attend.',
    '- Open questions to settle before the hearing.',
    '',
    'Keep each bill block to five lines or fewer.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

const menubarArgs = {
  watch_list: optionalText(200, 'Watch list to track. Default: all of my watch lists'),
  poll_minutes: optionalText(3, `Minutes between checks. Default ${MENUBAR_DEFAULT_POLL_MINUTES}`),
}

function menubarApp(a: { watch_list?: string; poll_minutes?: string }): string {
  const list = given(a.watch_list)
  const minutes = wholeNumber(a.poll_minutes, MENUBAR_DEFAULT_POLL_MINUTES, 2, 60)
  return [
    'Build me a StateGov Capitol status app as one self-contained interactive artifact, made to be installed with "Install as app" in Claude Desktop on Mac or Windows.',
    list ? `Track the watch list "${list}".` : 'Track all of my watch lists.',
    '',
    'Data:',
    `- Poll get_today_pulse once every ${minutes} minutes. One call per check. Keep the \`checked_at\` it returns and pass it back as \`since\` on the next call, dropping any event whose \`id\` you already saw. If \`recent_changes.has_more\` is true during a burst, drain the older pages with \`cursor: next_cursor\` (keeping your previous \`since\`) before advancing \`since\` to \`checked_at\`.`,
    '- Add a Refresh button that checks now.',
    '- On a rate-limit or unavailable error, wait the `retry_after` seconds the error gives, then double the wait on each further failure, up to 30 minutes. Show the wait in the status line. Resume the normal interval after one good call.',
    '- If the artifact cannot call StateGov tools in this host, show that as a disabled state with the reason. Never show sample or made-up data.',
    '',
    'Layout:',
    '- Compact status for the menu bar or system tray: a count of items that moved since I last opened it, and the time to the next watched hearing.',
    '- Open view: three sections, Moved, Hearings today, Fresh transcripts. Each row shows the bill or hearing, the status or time, the cited `provenance` link, and opens StateGov from its `app_url` (or `open_in_app`) link.',
    `- Desktop notification when a watched bill moves, and when a watched hearing is under ${MENUBAR_HEARING_ALERT_MINUTES} minutes away. Ask for notification permission once; if it is denied, show a muted bell, not an error.`,
    '',
    'Look:',
    '- Warm paper and brass. Light background #F4EFE7, dark background #16110D, brass accent #D9A23C. Follow the system light or dark setting.',
    '- Tabular numerals for times, counts and bill numbers. Tight rows. No onboarding text, no captions that explain the app, no marketing copy.',
    '',
    'Honesty:',
    '- When the pulse, or any section or field in it, answers `{ available: false, reason }`, show the section with "Not available" and the reason. Never show it as 0 or hide the section.',
    '- If a row shows a transcript excerpt, show the speaker note under it and never a speaker name. Mark provisional captures "Provisional".',
    '- Show the last good check time in the footer.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

const quoteDeskArgs = {
  topic_or_bill: optionalText(200, 'A topic or bill number to search first (optional)'),
}

function quoteDeskApp(a: { topic_or_bill?: string }): string {
  const seed = given(a.topic_or_bill)
  return [
    'Build me a StateGov hearing quote desk as one self-contained interactive artifact, made to be installed with "Install as app" in Claude Desktop on Mac or Windows. It searches Arkansas committee hearing transcripts.',
    seed ? `Open with a search for "${seed}".` : 'Open on the most recent hearings.',
    '',
    'Data:',
    '- Search box: call search_transcripts with the query. List hearings with list_recent_hearings. Open one with get_hearing_transcript.',
    '- Each hit shows the hearing title and date, the timestamp (h:mm:ss), and the verbatim line exactly as returned. Do not trim words out of the middle of a line or fix its grammar.',
    `- Each hit has a jump link that opens the video at that moment: ${APP_BASE}/#/hearing/<hearing_id>?t=<seconds>. Use the hearing_id the tool returned (URL-encoded) and the line's start time in whole seconds. Prefer an \`open_in_app\` link when the tool gives one.`,
    '- Show the cited `provenance` link beside each hearing.',
    '- If the artifact cannot call StateGov tools in this host, show that as a disabled state with the reason. Never show sample or made-up lines.',
    '',
    'Speaker rule (no exceptions):',
    '- Never name a speaker, and never add a name field, filter or guess. The transcripts do not say who spoke.',
    '- Above the results, and again on the Copy quote action, show this note:',
    `  "${SPEAKER_CAVEAT}"`,
    '- The Copy quote action copies the verbatim line, the hearing, the date, the timestamp and the jump link. No speaker.',
    '',
    'Provisional captures:',
    '- A transcript from the live capture is provisional. Badge every line from it "Provisional" and keep the badge in copied text.',
    '',
    'Look: warm paper and brass (#F4EFE7 light, #16110D dark, #D9A23C accent), follow the system setting, tabular numerals for timestamps. No explainer text.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

/* ── Workflow prompts (server 3.6.0) ──────────────────────────────────────── */

export const WHICH_ROOM_DEFAULT_DAYS = 2

const SESSION_CODE = /^[0-9]{4}[A-Za-z0-9]{1,4}$/

const watchListArg = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('Watch list id or exact name, from list_watch_lists')
const sessionArg = z.string().trim().regex(SESSION_CODE, 'a session code like 2027R').describe("ArkLeg session code, e.g. '2027R'")
const sinceArg = z
  .string()
  .trim()
  .refine((v) => isoDate(v) !== null, 'a date in the form YYYY-MM-DD')
  .describe('Inclusive filing date, YYYY-MM-DD: usually the date of your last review')

const whichRoomArgs = {
  watch_list: watchListArg,
  days_ahead: optionalText(1, `Days past today to cover, 1 to 7. Default ${WHICH_ROOM_DEFAULT_DAYS}`),
}

function whichRoom(a: { watch_list: string; days_ahead?: string }): string {
  const list = a.watch_list.trim()
  const days = wholeNumber(a.days_ahead, WHICH_ROOM_DEFAULT_DAYS, 1, 7)
  return [
    `Tell me which Arkansas committee rooms I need to be in over the next ${days} days for the bills on my watch list "${list}", and why.`,
    '',
    'Steps:',
    `1. Call get_watched_agenda with watch_list_id "${list}" and days_ahead ${days}. If it returns next_cursor, call it again with that cursor until complete is true or you have read three pages; if you stop early, say the scan is partial.`,
    '2. For each meeting in matched_meetings that has a committee id, call get_committee_agenda_changes with that committee_id to see bills added, dropped or moved since the agenda was first posted.',
    '',
    'Write it as a schedule, by day, then by time (Central):',
    '- Each matched meeting: committee, time (or "time not posted" when only a date is given), room, and the tracked bills on its agenda in item order, each with its title and StateGov link. Mark a cancelled meeting CANCELLED and keep it in the list.',
    '- When two matched meetings overlap or sit back to back, put them side by side and say which tracked bills each one carries, so I can choose. Do not choose for me.',
    '- A section titled "Could not check" listing every meeting in indeterminate_meetings: committee, time, room, and the reason. Link the agenda PDF when one is given. Never describe these meetings as having no tracked bills.',
    '- Late agenda changes from get_committee_agenda_changes, one line each.',
    '- One line on scan completeness: meetings scanned, and whether complete is true.',
    '',
    'Agendas change, sometimes the same day. End with a reminder to recheck the posted agenda before leaving for the Capitol.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

const amendmentRadarArgs = {
  watch_list: watchListArg,
  session_code: sessionArg,
  since: sinceArg,
}

function amendmentScanSteps(list: string, session: string, since: string): Array<string> {
  return [
    `1. Call get_watchlist_amendments with watch_list_id "${list}", session_code "${session}" and since "${since}". If it returns next_cursor, call it again with that cursor until complete is true or you have read five pages.`,
    '2. Read coverage_note and repeat its limits in your answer: a filing-date scan cannot see an older amendment that was adopted, rejected or withdrawn since that date.',
  ]
}

function amendmentRadar(a: { watch_list: string; session_code: string; since: string }): string {
  const list = a.watch_list.trim()
  const session = a.session_code.trim().toUpperCase()
  const since = a.since.trim()
  return [
    `Run my tracked amendment radar on the watch list "${list}" for the ${session} Arkansas session: which bills had amendments filed on or after ${since}?`,
    '',
    'Steps:',
    ...amendmentScanSteps(list, session, since),
    '3. For each match where diff_ready is true, call get_bill_version_diff on the two most recent versions that have has_text true, using their doc_id values. Where diff_ready is false, do not call it; say no redline is published yet and point to the amendment PDF.',
    '',
    'Write one row per bill with a new filing, newest filing first:',
    '- Bill number and title, linked to StateGov, with status and last recorded action and its date.',
    '- Each new amendment: number, chamber, filing date, status (filed, adopted, rejected or withdrawn), and its official PDF.',
    '- What the latest published text changes, in one or two lines, only from get_bill_version_diff. A filed amendment is not an engrossed version: never describe an amendment as part of the bill text unless a published version shows it.',
    'Then:',
    '- "Amendments with no filing date": every bill in undated_amendments, to check by hand.',
    '- "Not checked": every bill in failed_bills with its reason.',
    '- Bills with no new filings, one line in total, by number.',
    '',
    'Never write "all clear" or "nothing new" unless complete is true and failed_bills is empty. Otherwise say which part of the list was not checked.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

function campusReviewMatrix(a: { watch_list: string; session_code: string; since: string }): string {
  const list = a.watch_list.trim()
  const session = a.session_code.trim().toUpperCase()
  const since = a.since.trim()
  return [
    `Prepare a campus re-review packet from public sources for the watch list "${list}", ${session} Arkansas session: the bills with amendments filed on or after ${since} that a campus expert may need to look at again.`,
    '',
    'This is a read-only public source packet for the campus government relations lead. It is a local draft. Do not send, share or post it; the lead decides who sees what.',
    '',
    'Steps:',
    ...amendmentScanSteps(list, session, since),
    '3. For each match, call get_bill to confirm the current status and the published versions.',
    '4. Where diff_ready is true, call get_bill_version_diff on the two most recent versions that have has_text true. Carry both version citations. Where it is false, give the reason and send the amendment PDF instead.',
    '',
    'The matrix, one row per bill with a new filing:',
    '- Measure and title, linked to StateGov.',
    '- New filing: amendment number, chamber, filing date, status, official PDF.',
    '- Reviewable text: the published version pair and what changed, or the explicit gap ("no published text with the amendment yet").',
    '- Suggested question for the campus expert: one neutral question about what the change does. No recommendation and no position.',
    '- Review status: leave this column blank for the lead to fill in by hand.',
    '',
    'Rules for the matrix:',
    '- A blank review cell means nothing was collected. It never means the campus agrees, has no concerns, gave feedback before, or was asked.',
    '- Use only public legislative records from the tools. Do not add names, emails or notes about faculty, deans, students or any campus reviewer, and do not guess which campus or office would care. Keep each campus apart: never mix one campus\'s notes into another\'s packet.',
    '- Under the matrix, list undated_amendments and failed_bills as "Check by hand", and say the packet is partial unless complete is true.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

const associationTriageArgs = {
  bill_id: z.string().trim().min(2).max(40).describe('Bill number like "HB1001"'),
  session_code: sessionArg,
  topics: optionalText(500, "Staff-defined review topics to group by, comma separated (optional)"),
}

function associationTriage(a: { bill_id: string; session_code: string; topics?: string }): string {
  const bill = a.bill_id.trim().toUpperCase()
  const session = a.session_code.trim().toUpperCase()
  const topics = given(a.topics)
  return [
    `Draft a staff triage sheet for Arkansas ${bill}, ${session} session: what existing Arkansas Code it would change, and which provisions need counsel review.`,
    topics
      ? `Group the sections under these staff topics, in this order: ${topics}. Put anything that fits none of them under "Other".`
      : 'Group the sections by the Arkansas Code title they fall in.',
    '',
    'Steps:',
    `1. Call get_bill with bill_id "${bill}" and session_code "${session}" for the title, status and versions.`,
    `2. Call get_bill_statutory_context with the same bill_id and session_code. If has_more is true, call it again with offset set to next_offset until every block is read.`,
    '3. If the bill has two published versions with text, call get_bill_version_diff on the latest two and note what the latest version changed.',
    '',
    'The sheet:',
    '- Header: bill, title, status, StateGov link, the bill version the statutory context was read from, and the Code edition. If source_version.check is not "matches", say so first and repeat its note.',
    '- One row per Code section: citation, what the bill does to it (amends, repeals, adds), a short plain-English change summary, and the official statute link when one is given.',
    '- Mark each row by resolution: resolved (current text found), creates_new (new law, nothing to compare), or unavailable (repeat the note; the current text must be read from the official Code by hand). Say when an excerpt was truncated.',
    '- "For counsel review": the exact sections a lawyer should read, listed by citation. Grouping and routing are suggestions for staff to change.',
    '',
    'If code_context answers `{ available: false, reason }`, repeat the reason and say the bill may still change existing law. Never conclude that it changes none.',
    'This is a staff draft, not legal advice. It may not list every cross-reference, and a change takes effect only as the enacted text and its effective date provide.',
    '',
    HOUSE_RULES,
  ].join('\n')
}

/* ── Registry ─────────────────────────────────────────────────────────────── */

export type PromptDef = {
  name: string
  title: string
  description: string
  /** Argument names and whether each is required, for docs and tests. */
  arguments: ReadonlyArray<{ name: string; required: boolean }>
  /** Every tool the prompt tells the model to call. Tests check each exists. */
  tools: ReadonlyArray<string>
}

type Entry = PromptDef & { register: (server: McpServer) => void }

function entry<S extends z.ZodRawShape>(
  def: Omit<PromptDef, 'arguments'>,
  argsSchema: S,
  build: (args: z.objectOutputType<S, z.ZodTypeAny>) => string,
): Entry {
  const args = Object.entries(argsSchema).map(([name, schema]) => ({ name, required: !schema.isOptional() }))
  return {
    ...def,
    arguments: Object.freeze(args.map((x) => Object.freeze(x))),
    tools: Object.freeze([...def.tools]),
    register: (server) => {
      // The SDK's callback type is conditional on the shape, which TypeScript
      // cannot resolve for a generic `S`; the zod schema above is what parses
      // the arguments, so the cast only restates what the SDK guarantees.
      const callback = ((a: z.objectOutputType<S, z.ZodTypeAny>) => userMessage(build(a))) as unknown as PromptCallback<S>
      server.registerPrompt(def.name, { title: def.title, description: def.description, argsSchema }, callback)
    },
  }
}

const ENTRIES: ReadonlyArray<Entry> = [
  entry(
    {
      name: 'morning-briefing',
      title: 'Morning briefing',
      description:
        'What moved on your watched bills, hearings coming up, fresh transcripts and open questions. Cited, with StateGov links.',
      tools: ['get_today_pulse', 'list_upcoming_hearings', 'get_recent_changes', 'get_hearing_agenda'],
    },
    morningBriefingArgs,
    morningBriefing,
  ),
  entry(
    {
      name: 'friday-client-report',
      title: 'Friday client report',
      description:
        'A client-ready weekly summary by bill: status, dates, what the text changes did, votes, and a checklist to review before sending.',
      tools: ['list_watch_lists', 'get_recent_changes', 'get_bill_version_diff', 'get_bill_votes'],
    },
    fridayReportArgs,
    fridayReport,
  ),
  entry(
    {
      name: 'hearing-prep',
      title: 'Hearing prep packet',
      description:
        'A pre-hearing packet for one committee hearing: agenda and changes, each bill and its latest version, roster, prior discussion.',
      tools: [
        'resolve_committee',
        'list_upcoming_hearings',
        'get_hearing_agenda',
        'get_committee_agenda_changes',
        'get_committee_members',
        'get_bill',
        'get_bill_version_diff',
        'list_recent_hearings',
        'search_transcripts',
      ],
    },
    hearingPrepArgs,
    hearingPrep,
  ),
  entry(
    {
      name: 'capitol-menubar-app',
      title: 'Build: Capitol status app',
      description:
        'Builds an installable desktop artifact: menu bar status and notifications when a watched bill moves or a hearing is about to start.',
      tools: ['get_today_pulse'],
    },
    menubarArgs,
    menubarApp,
  ),
  entry(
    {
      name: 'hearing-quote-desk-app',
      title: 'Build: Hearing quote desk',
      description:
        'Builds an installable desktop artifact to search hearing transcripts and copy verbatim, timestamped lines with jump links.',
      tools: ['search_transcripts', 'list_recent_hearings', 'get_hearing_transcript'],
    },
    quoteDeskArgs,
    quoteDeskApp,
  ),
  entry(
    {
      name: 'which-room',
      title: 'Which room?',
      description:
        'Which committee meetings in the next few days carry bills on your watch list, side by side, with agendas StateGov could not read kept visible.',
      tools: ['get_watched_agenda', 'get_committee_agenda_changes'],
    },
    whichRoomArgs,
    whichRoom,
  ),
  entry(
    {
      name: 'tracked-amendment-radar',
      title: 'Tracked amendment radar',
      description:
        'Amendments filed since a date on the bills in one watch list, with official PDFs, status and published redlines. Never all clear on a partial scan.',
      tools: ['get_watchlist_amendments', 'get_bill_version_diff'],
    },
    amendmentRadarArgs,
    amendmentRadar,
  ),
  entry(
    {
      name: 'campus-review-matrix',
      title: 'Campus re-review packet',
      description:
        'A read-only public source packet of amended bills to send back to a campus expert, with a blank review column the lead fills in by hand.',
      tools: ['get_watchlist_amendments', 'get_bill', 'get_bill_version_diff'],
    },
    amendmentRadarArgs,
    campusReviewMatrix,
  ),
  entry(
    {
      name: 'association-bill-triage',
      title: 'Association bill triage',
      description:
        'A staff triage sheet for one bill: each Arkansas Code section it would change, current law beside proposed text, grouped by your topics. Not legal advice.',
      tools: ['get_bill', 'get_bill_statutory_context', 'get_bill_version_diff'],
    },
    associationTriageArgs,
    associationTriage,
  ),
]

/** Frozen prompt metadata for tests and docs. */
export const PROMPT_DEFS: ReadonlyArray<Readonly<PromptDef>> = Object.freeze(
  ENTRIES.map(({ register: _register, ...def }) => Object.freeze(def)),
)

/** Register every built-in prompt on an McpServer. */
export function registerStatelegPrompts(server: McpServer): void {
  for (const e of ENTRIES) e.register(server)
}
