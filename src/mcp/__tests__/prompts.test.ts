import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { APP_BASE, SPEAKER_CAVEAT } from '../member-tools'
import {
  MENUBAR_DEFAULT_POLL_MINUTES,
  MENUBAR_HEARING_ALERT_MINUTES,
  MORNING_BRIEFING_DEFAULT_HOURS,
  PROMPT_DEFS,
  registerStatelegPrompts,
  WHICH_ROOM_DEFAULT_DAYS,
} from '../prompts'
import { SERVER_INFO, TOOL_DEFS } from '../stateleg-tools'

const EXPECTED = [
  'morning-briefing',
  'friday-client-report',
  'hearing-prep',
  'capitol-menubar-app',
  'hearing-quote-desk-app',
  'which-room',
  'tracked-amendment-radar',
  'campus-review-matrix',
  'association-bill-triage',
]

/** The smallest valid arguments for each prompt that has required ones. */
const REQUIRED_ARGS: Record<string, Record<string, string>> = {
  'hearing-prep': { committee_or_hearing: 'House Education' },
  'which-room': { watch_list: 'Higher Ed' },
  'tracked-amendment-radar': { watch_list: 'Higher Ed', session_code: '2027R', since: '2027-02-01' },
  'campus-review-matrix': { watch_list: 'Higher Ed', session_code: '2027R', since: '2027-02-01' },
  'association-bill-triage': { bill_id: 'HB1001', session_code: '2027R' },
}

/** Same bans as the published-claims guard, applied to prompt text. */
function assertHonest(text: string): void {
  // Retired app names. "StateGov" is the only product.
  expect(text).not.toMatch(/\bThe Floor\b/i)
  expect(text).not.toMatch(/\bThe Gavel\b/i)
  expect(text).not.toMatch(/floor[-.]today|floor\.stategov\.io/i)
  // No availability figure.
  expect(text).not.toMatch(/\d+(\.\d+)?\s*%/)
  expect(text).not.toMatch(/\d+(\.\d+)?\s*percent/i)
  const term = '\\b(uptime|availability|SLA|service level)\\b'
  expect(text).not.toMatch(new RegExp(`${term}[^.\\n]{0,60}\\d`, 'i'))
  expect(text).not.toMatch(new RegExp(`\\d[^.\\n]{0,60}${term}`, 'i'))
  expect(text).not.toMatch(/\b(three|four|five)\s+nines?\b/i)
  expect(text).not.toMatch(/\b(always\s+(on|available|up)|never\s+goes?\s+down)\b/i)
}

describe('PROMPT_DEFS', () => {
  it('lists the nine prompts in order', () => {
    expect(PROMPT_DEFS.map((p) => p.name)).toEqual(EXPECTED)
  })

  it('has non-empty, unique names, titles and descriptions', () => {
    for (const field of ['name', 'title', 'description'] as const) {
      const values = PROMPT_DEFS.map((p) => p[field])
      for (const v of values) expect(v.trim().length).toBeGreaterThan(0)
      expect(new Set(values).size).toBe(values.length)
    }
    for (const p of PROMPT_DEFS) {
      expect(p.name).toMatch(/^[a-z][a-z0-9-]*$/)
      expect(p.description.length).toBeLessThanOrEqual(200)
    }
  })

  it('makes no retired-name or availability claim in its metadata', () => {
    for (const p of PROMPT_DEFS) assertHonest(`${p.name}\n${p.title}\n${p.description}`)
  })

  it('is frozen', () => {
    expect(Object.isFrozen(PROMPT_DEFS)).toBe(true)
    for (const p of PROMPT_DEFS) {
      expect(Object.isFrozen(p)).toBe(true)
      expect(Object.isFrozen(p.arguments)).toBe(true)
      expect(Object.isFrozen(p.tools)).toBe(true)
    }
  })

  it('names only tools that exist', () => {
    const real = new Set(TOOL_DEFS.map((t) => t.name))
    for (const p of PROMPT_DEFS) {
      expect(p.tools.length).toBeGreaterThan(0)
      for (const tool of p.tools) {
        expect(real.has(tool), `${p.name} names unknown tool ${tool}`).toBe(true)
      }
    }
  })

  it('declares the agreed arguments', () => {
    const args = Object.fromEntries(PROMPT_DEFS.map((p) => [p.name, p.arguments]))
    expect(args['morning-briefing']).toEqual([
      { name: 'focus', required: false },
      { name: 'hours_ahead', required: false },
    ])
    expect(args['friday-client-report']).toEqual([
      { name: 'client_or_list', required: false },
      { name: 'since', required: false },
    ])
    expect(args['hearing-prep']).toEqual([{ name: 'committee_or_hearing', required: true }])
    expect(args['capitol-menubar-app']).toEqual([
      { name: 'watch_list', required: false },
      { name: 'poll_minutes', required: false },
    ])
    expect(args['hearing-quote-desk-app']).toEqual([{ name: 'topic_or_bill', required: false }])
    expect(args['which-room']).toEqual([
      { name: 'watch_list', required: true },
      { name: 'days_ahead', required: false },
    ])
    const scan = [
      { name: 'watch_list', required: true },
      { name: 'session_code', required: true },
      { name: 'since', required: true },
    ]
    expect(args['tracked-amendment-radar']).toEqual(scan)
    expect(args['campus-review-matrix']).toEqual(scan)
    expect(args['association-bill-triage']).toEqual([
      { name: 'bill_id', required: true },
      { name: 'session_code', required: true },
      { name: 'topics', required: false },
    ])
  })
})

describe('registerStatelegPrompts over MCP', () => {
  let client: Client
  let server: McpServer

  beforeEach(async () => {
    server = new McpServer(SERVER_INFO)
    registerStatelegPrompts(server)
    client = new Client({ name: 'prompts-test', version: '0.0.0' })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  })

  afterEach(async () => {
    await client.close()
    await server.close()
  })

  async function text(name: string, args?: Record<string, string>): Promise<string> {
    const res = await client.getPrompt({ name, arguments: args })
    expect(res.messages).toHaveLength(1)
    const [msg] = res.messages
    expect(msg.role).toBe('user')
    expect(msg.content.type).toBe('text')
    if (msg.content.type !== 'text') throw new Error('expected text content')
    return msg.content.text
  }

  it('advertises the prompts capability', () => {
    expect(client.getServerCapabilities()?.prompts).toBeDefined()
  })

  it('lists every prompt with its title, description and arguments', async () => {
    const { prompts } = await client.listPrompts()
    expect(prompts.map((p) => p.name)).toEqual(EXPECTED)
    for (const def of PROMPT_DEFS) {
      const listed = prompts.find((p) => p.name === def.name)
      expect(listed?.title).toBe(def.title)
      expect(listed?.description).toBe(def.description)
      expect((listed?.arguments ?? []).map((a) => ({ name: a.name, required: a.required ?? false }))).toEqual(def.arguments)
    }
  })

  it('serves every prompt with default arguments, honestly and with the house rules', async () => {
    for (const def of PROMPT_DEFS) {
      const t = await text(def.name, REQUIRED_ARGS[def.name])
      assertHonest(t)
      expect(t).toContain('StateGov')
      expect(t).toContain('provenance')
      expect(t).toContain('{ available: false, reason }')
      expect(t).toContain(SPEAKER_CAVEAT)
      expect(t).toMatch(/Never say who said a line/)
      expect(t).not.toContain('undefined')
      expect(t).not.toContain('null')
      for (const tool of def.tools) expect(t).toContain(tool)
    }
  })

  it('morning-briefing: pulse first, four sections, default window', async () => {
    const t = await text('morning-briefing')
    expect(t.indexOf('get_today_pulse')).toBeLessThan(t.indexOf('list_upcoming_hearings'))
    for (const s of ['(a) Moved since last check', '(b) Upcoming hearings', '(c) Fresh transcripts and provisional captures', '(d) Open questions']) {
      expect(t).toContain(s)
    }
    expect(t).toContain(`next ${MORNING_BRIEFING_DEFAULT_HOURS} hours`)
    expect(t).not.toContain('Put anything about')
  })

  it('morning-briefing: custom focus and window, clamped', async () => {
    const t = await text('morning-briefing', { focus: 'HB1001', hours_ahead: '24' })
    expect(t).toContain('Put anything about "HB1001" first.')
    expect(t).toContain('next 24 hours')
    expect(await text('morning-briefing', { hours_ahead: '500' })).toContain('next 72 hours')
    expect(await text('morning-briefing', { hours_ahead: 'soon' })).toContain(`next ${MORNING_BRIEFING_DEFAULT_HOURS} hours`)
  })

  it('morning-briefing: an empty optional argument reads as absent', async () => {
    const t = await text('morning-briefing', { focus: '  ', hours_ahead: '' })
    expect(t).not.toContain('Put anything about')
    expect(t).toContain(`next ${MORNING_BRIEFING_DEFAULT_HOURS} hours`)
  })

  it('friday-client-report: defaults and a review checklist', async () => {
    const t = await text('friday-client-report')
    expect(t).toContain('over the last 7 days')
    expect(t).toContain('Report on each of my watch lists.')
    expect(t).toContain('Needs human review before sending')
    expect(t).toContain('Draft only.')
  })

  it('friday-client-report: custom client and date; a bad date falls back', async () => {
    const t = await text('friday-client-report', { client_or_list: 'Acme Utilities', since: '2027-01-11' })
    expect(t).toContain('since 2027-01-11')
    expect(t).toContain('"Acme Utilities"')
    expect(await text('friday-client-report', { since: '2027-02-30' })).toContain('over the last 7 days')
    expect(await text('friday-client-report', { since: 'last week' })).toContain('over the last 7 days')
  })

  it('hearing-prep: requires its argument', async () => {
    await expect(client.getPrompt({ name: 'hearing-prep' })).rejects.toThrow()
    await expect(client.getPrompt({ name: 'hearing-prep', arguments: { committee_or_hearing: '   ' } })).rejects.toThrow()
  })

  it('hearing-prep: names the target and resolves before reading', async () => {
    const t = await text('hearing-prep', { committee_or_hearing: ' Senate Judiciary ' })
    expect(t).toContain('"Senate Judiciary"')
    expect(t.indexOf('resolve_committee')).toBeLessThan(t.indexOf('get_hearing_agenda'))
    expect(t).toContain('current roster, not who will attend')
  })

  it('capitol-menubar-app: one-call polling, watermark, backoff, palette, alerts', async () => {
    const t = await text('capitol-menubar-app')
    expect(t).toContain('Install as app')
    expect(t).toContain(`once every ${MENUBAR_DEFAULT_POLL_MINUTES} minutes`)
    expect(t).toContain('One call per check')
    expect(t).toContain('checked_at')
    expect(t).toContain('Refresh')
    expect(t).toContain('retry_after')
    expect(t).toContain(`under ${MENUBAR_HEARING_ALERT_MINUTES} minutes`)
    for (const color of ['#F4EFE7', '#16110D', '#D9A23C']) expect(t).toContain(color)
    expect(t).toContain('Tabular numerals')
    expect(t).toContain('open_in_app')
    expect(t).toMatch(/Never show it as 0/)
    expect(t).toContain('Track all of my watch lists.')
  })

  it('capitol-menubar-app: custom list and interval, clamped', async () => {
    const t = await text('capitol-menubar-app', { watch_list: 'Energy', poll_minutes: '15' })
    expect(t).toContain('"Energy"')
    expect(t).toContain('once every 15 minutes')
    expect(await text('capitol-menubar-app', { poll_minutes: '0' })).toContain('once every 2 minutes')
  })

  it('hearing-quote-desk-app: verbatim lines, jump links, provisional badge, no speaker', async () => {
    const t = await text('hearing-quote-desk-app')
    expect(t).toContain('Install as app')
    expect(t).toContain(`${APP_BASE}/#/hearing/<hearing_id>?t=<seconds>`)
    expect(t).toContain('verbatim')
    expect(t).toContain('Provisional')
    expect(t).toContain('Never name a speaker')
    expect(t).toContain('Open on the most recent hearings.')
    const seeded = await text('hearing-quote-desk-app', { topic_or_bill: 'school choice' })
    expect(seeded).toContain('Open with a search for "school choice".')
  })

  it('which-room: requires a list; agenda first, then late changes; unreadable agendas kept', async () => {
    await expect(client.getPrompt({ name: 'which-room' })).rejects.toThrow()
    await expect(client.getPrompt({ name: 'which-room', arguments: { watch_list: '  ' } })).rejects.toThrow()
    const t = await text('which-room', { watch_list: ' Higher Ed ' })
    expect(t).toContain('watch_list_id "Higher Ed"')
    expect(t).toContain(`days_ahead ${WHICH_ROOM_DEFAULT_DAYS}`)
    expect(t.indexOf('get_watched_agenda')).toBeLessThan(t.indexOf('get_committee_agenda_changes'))
    expect(t).toContain('indeterminate_meetings')
    expect(t).toContain('Never describe these meetings as having no tracked bills')
    expect(t).toContain('CANCELLED')
    expect(t).toContain('side by side')
    expect(t).toContain('time not posted')
    expect(await text('which-room', { watch_list: 'x', days_ahead: '5' })).toContain('days_ahead 5')
    expect(await text('which-room', { watch_list: 'x', days_ahead: '9' })).toContain('days_ahead 7')
    expect(await text('which-room', { watch_list: 'x', days_ahead: '' })).toContain(`days_ahead ${WHICH_ROOM_DEFAULT_DAYS}`)
  })

  it('tracked-amendment-radar and campus-review-matrix: require list, session and a real date', async () => {
    for (const name of ['tracked-amendment-radar', 'campus-review-matrix']) {
      const ok = REQUIRED_ARGS[name]
      await expect(client.getPrompt({ name })).rejects.toThrow()
      for (const key of Object.keys(ok)) {
        await expect(client.getPrompt({ name, arguments: { ...ok, [key]: ' ' } })).rejects.toThrow()
      }
      await expect(client.getPrompt({ name, arguments: { ...ok, since: '2027-02-30' } })).rejects.toThrow()
      await expect(client.getPrompt({ name, arguments: { ...ok, since: 'last week' } })).rejects.toThrow()
      await expect(client.getPrompt({ name, arguments: { ...ok, session_code: 'spring' } })).rejects.toThrow()
    }
  })

  it('tracked-amendment-radar: scan limits, no redline without text, no all clear on a partial scan', async () => {
    const t = await text('tracked-amendment-radar', { watch_list: 'Higher Ed', session_code: '2027r', since: '2027-02-01' })
    expect(t).toContain('session_code "2027R"')
    expect(t).toContain('since "2027-02-01"')
    expect(t).toContain('coverage_note')
    expect(t).toContain('diff_ready')
    expect(t).toContain('A filed amendment is not an engrossed version')
    expect(t).toContain('undated_amendments')
    expect(t).toContain('failed_bills')
    expect(t).toMatch(/Never write "all clear"/)
    expect(t.indexOf('get_watchlist_amendments')).toBeLessThan(t.indexOf('get_bill_version_diff'))
  })

  it('campus-review-matrix: public sources, blank cells are not assent, campus privacy', async () => {
    const t = await text('campus-review-matrix', REQUIRED_ARGS['campus-review-matrix'])
    expect(t).toContain('read-only public source packet')
    expect(t).toContain('Do not send, share or post it')
    expect(t).toContain('A blank review cell means nothing was collected')
    expect(t).toContain('never means the campus agrees')
    expect(t).toContain('Do not add names, emails or notes about faculty')
    expect(t).toContain('Keep each campus apart')
    expect(t).toContain('Suggested question for the campus expert')
  })

  it('association-bill-triage: statutory context paged, topics optional, no legal advice', async () => {
    await expect(client.getPrompt({ name: 'association-bill-triage' })).rejects.toThrow()
    await expect(client.getPrompt({ name: 'association-bill-triage', arguments: { bill_id: 'HB1001' } })).rejects.toThrow()
    const t = await text('association-bill-triage', { bill_id: ' hb1001 ', session_code: '2027R' })
    expect(t).toContain('bill_id "HB1001"')
    expect(t).toContain('next_offset')
    expect(t).toContain('creates_new')
    expect(t).toContain('source_version.check')
    expect(t).toContain('not legal advice')
    expect(t).toContain('Never conclude that it changes none')
    expect(t).toContain('by the Arkansas Code title')
    const grouped = await text('association-bill-triage', { bill_id: 'HB1001', session_code: '2027R', topics: 'Probate, Courts' })
    expect(grouped).toContain('these staff topics, in this order: Probate, Courts')
    expect(grouped).not.toContain('by the Arkansas Code title')
  })

  it('rejects an over-long argument', async () => {
    await expect(client.getPrompt({ name: 'morning-briefing', arguments: { focus: 'x'.repeat(201) } })).rejects.toThrow()
  })

  it('rejects an unknown prompt', async () => {
    await expect(client.getPrompt({ name: 'not-a-prompt' })).rejects.toThrow()
  })
})
