# Capitol menu bar ticker

An installable Claude Desktop artifact ("Install as app", Mac or Windows) that shows what moved on
the member's watched bills and how long until the next hearing. It polls one tool,
`get_today_pulse` (server 3.5.0, `src/mcp/pulse-tool.ts`).

Reference mockup: [`capitol-menubar-ticker.html`](./capitol-menubar-ticker.html). Open it in a
browser and it shows the disabled state, because a plain browser has no StateGov connector. It
never shows sample data.

## How to build it in Claude Desktop

1. Connect StateGov as a custom connector: `https://mcp.stategov.io/mcp`, then sign in.
2. Open the prompt menu and run **Build: Capitol status app** (`capitol-menubar-app`).
   Arguments:
   - `watch_list` (optional): a watch list name. Default: all of the member's lists.
   - `poll_minutes` (optional): minutes between checks, 2 to 60. Default 5.
3. When the artifact renders, choose "Install as app".

The built-in prompt is the source of truth for the build instructions. Do not paste a copy of it
here: a copy would drift from `src/mcp/prompts.ts`. If the host has no prompt menu, ask Claude:
"Use the StateGov `capitol-menubar-app` prompt and build the artifact it describes."

### Extra instructions to paste after the prompt (optional)

These tighten the build to the reference mockup. Each one restates server behavior; none adds a
feature the server lacks.

```text
Also:
- Keep `since`, the seen event ids (cap 500), and the notified hearing ids in local storage so a restart does not re-notify.
- Drain at most 10 cursor pages per check. If more remain, show "More changes than one check could read" and open get_recent_changes in StateGov.
- Count "moved" as change events whose id I have not seen since I last opened the full view.
- A provenance entry is a link only when locator.kind is "url". Never show a substrate_path.
- Upcoming hearing times are Central. If time_posted is false, show the date and "time not posted".
```

## Artifact spec

### Data contract

One call per check:

```json
{ "name": "get_today_pulse", "arguments": { "since": "<checked_at from the last good call>", "hours_ahead": 24 } }
```

| Argument | Type | Rule |
|---|---|---|
| `since` | string | Omit on the first check. After that, the previous `checked_at` (strictly after) |
| `cursor` | string | Only while draining a burst: `recent_changes.next_cursor`, with the same `since` |
| `hours_ahead` | int 1 to 168 | Default 24 |
| `jurisdiction` | `AR`, `MS`, `ALL` | Default `AR` |
| `recent_hearings_limit` | int 0 to 15 | Default 5 |
| `changes_limit` | int 1 to 50 | Default 20 |

The result is `{ result, provenance }`. `result` holds:

- `checked_at`: the next watermark. It is set back by the firm read cache TTL, so overlap is
  expected. Drop events whose `id` you have already seen.
- `upcoming_hearings`: rows with `meeting_id`, `starts_at`, `date`, `time_posted`, `committee`,
  `location`, `cancelled`, `bills[]` (each with `app_url`), `app_url`. Or `{ available: false, reason }`.
- `recent_hearings`: rows with `hearing_id`, `title`, `date`, `transcript_ready`,
  `transcript_provisional` (when known), `official`, `app_url`. Or absent.
- `recent_changes`: `{ watching, count, events[], has_more, next_cursor, coverage_note }`. Each event
  has `id`, `event_type`, `occurred_at`, `bill` (with `app_url`), `committee`, `watch_list`,
  `source`. Or absent.
- `watch_lists`: `{ count, lists[], app_url }` with `name`, `bill_count`, `app_url`. Or absent.

### Burst drain

```text
page = pulse({ since })
events = page.recent_changes.events
while page.recent_changes.has_more and pages < 10:
    page = pulse({ since, cursor: page.recent_changes.next_cursor })
    events += page.recent_changes.events
since = first_page.checked_at        # advance only after the drain
```

### Failure and backoff

A refused call has `isError: true` and a text body `{ "error": { "code", "message", "retry_after"? } }`.

| Code | Behavior |
|---|---|
| `rate_limited`, `service_unavailable` | Wait `retry_after` seconds (60 when absent), then double on each further failure, cap 30 minutes. Show the wait in the status line. Reset after one good call |
| `scope_not_in_tier` | Not a retry case. Show the message. Pulse sections outside the plan already arrive as absent objects |
| `unauthenticated`, `credential_revoked`, `subscription_lapsed` | Stop polling. Disabled state with the message and "Reconnect StateGov in Claude settings" |
| No host bridge | Disabled state: "StateGov tools are not reachable from this window." No data |

### Notifications

- Ask once for permission. Store that you asked.
- Denied: a muted bell in the header, no error.
- Fire for each new change event with a bill: `HB1001 · status_changed`, body is the bill status.
- Fire once per hearing when it is under 30 minutes away (`MENUBAR_HEARING_ALERT_MINUTES`).

### Layout

- Compact strip: count moved since last opened, time to next hearing, bell state.
- Full view: Moved, Hearings today, Fresh transcripts. Each row links to its `app_url` and shows a
  source link when provenance has a `url` locator.
- Footer: last good check time, next check time.
- Colors: light `#F4EFE7`, dark `#16110D`, brass `#D9A23C`. Follow the system setting. Tabular
  numerals for times, counts and bill numbers.

### Honesty

- An absent section shows "Not available" and the reason. Never a zero, never hidden.
- `recent_changes.coverage_note` sits under the Moved section as a tooltip on the section title.
- Recent hearings with `official: false` carry a "Non-official" badge. Provisional transcripts carry
  "Provisional".
- The pulse carries no transcript text. If a later build adds excerpts, show the speaker note from
  `SPEAKER_CAVEAT` under each one and never a speaker name.

## Test on a real machine

From `docs/claude-directory-checklist.md`, on a Mac and on Windows:

- [ ] The installed artifact can call StateGov tools, or it shows the disabled state with no data.
- [ ] Notifications fire when allowed. Denied shows the muted bell and no error.
- [ ] One `get_today_pulse` call per interval. A rate limit waits for `retry_after`.
- [ ] Links open `https://app.stategov.io/...` at the right record.
