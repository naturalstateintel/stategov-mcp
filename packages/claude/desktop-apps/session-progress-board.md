# Session progress board

An installable Claude Desktop artifact that tracks one watch list (a client book) through the
session: each bill's status and last action, amendments and their status, published text versions
with an on-demand redline, roll-call votes, and what changed this week.

There is no built-in server prompt for this app yet. The prompt below is the build instruction. It
follows the same house rules as `src/mcp/prompts.ts`. If it later becomes a server prompt, delete
the copy here so the two cannot drift.

Reference mockup: [`session-progress-board.html`](./session-progress-board.html). In a plain
browser it shows the disabled state and no bills.

## Tools and scopes

| Tool | Scope | Free credential |
|---|---|---|
| `list_watch_lists` | `firm` | No: the board shows "Not available" with the reason |
| `get_bill` | `commodity` | Yes |
| `get_bill_votes` | `commodity` | Yes |
| `get_bill_version_diff` | `amendments` | No: `scope_not_in_tier`, shown on the Compare action |
| `get_recent_changes` | `changes` | No: the Moved column shows "Not available" |

A free credential can still use the board by typing bill numbers in by hand. The board then reads
`get_bill` and `get_bill_votes` only.

## Prompt

Paste this into Claude Desktop with the StateGov connector on, then choose "Install as app".

```text
Build me a StateGov session progress board as one self-contained interactive artifact, made to be installed with "Install as app" in Claude Desktop on Mac or Windows. It tracks the bills on one of my watch lists through the Arkansas legislative session.

Data:
- On open, call list_watch_lists. Let me pick one list. Remember my pick. Also let me type bill numbers by hand (for example HB1001), each with an optional session code.
- For each bill, call get_bill (bill_id, session_code) and get_bill_votes. Run at most two calls at a time. Cache each bill's answer for the day and add a Refresh button per bill and one for the board.
- Call get_recent_changes once per board refresh with since set to 7 days ago (YYYY-MM-DD). Match events to bills by bill.bill_id. If has_more is true, page with cursor: next_cursor until it is false or you have read 5 pages.
- Only when I press Compare on a bill: take get_bill's versions with has_text true, sort by filed_date, and call get_bill_version_diff with the older doc_id as from_doc and the newer as to_doc. If result.pair_order_warning is set, call it again with the two swapped. Show summary added, removed and changed line counts, then the changed lines verbatim.
- On a rate-limit or unavailable error, wait the retry_after seconds the error gives, then double the wait on each further failure, up to 30 minutes. Show the wait in the status line.
- If the artifact cannot call StateGov tools in this host, show that as a disabled state with the reason. Never show sample or made-up data.

Layout: one row per bill, tight, with these columns:
- Bill: number and title, linked with the open_in_app link list_watch_lists returned.
- Status: status and disposition as get_bill gives them, and the last action with its date.
- Amendments: each amendment number with its status (filed, adopted, rejected, withdrawn) and its PDF link.
- Text: the latest version label and filed date, and a Compare button when two versions have text.
- Votes: the latest roll call: chamber, date, yeas, nays, present, non-voting, excused, linked to its source_url.
- Moved: this week's change events for the bill, newest first, with event type and date.
Sort by last action date, newest first. A filter for "Moved this week".

Look:
- Warm paper and brass. Light background #F4EFE7, dark background #16110D, brass accent #D9A23C. Follow the system light or dark setting.
- Tabular numerals for dates, counts and bill numbers. No onboarding text, no captions that explain the app, no marketing copy.

Honesty:
- When a tool or a field answers { available: false, reason }, show "Not available" and the reason in that cell. Never show it as 0 or blank.
- A refused call (scope_not_in_tier, rate_limited) shows the tool name and the message in the cell it would have filled.
- When get_bill_version_diff answers available: false, show its reason. Never describe changes you did not receive, and never read an absent diff as "nothing changed".
- Add get_recent_changes' caveat as a tooltip on the Moved header: alerts can miss or mis-time a change.
- Show the last good refresh time in the footer.

House rules:
- Write like a senior Capitol staffer briefing a principal: short, exact, dated. No filler and no hype.
- Cite or decline. Every bill status, date, vote and quote comes from a tool result. Cite it with a `provenance` entry whose `locator.kind` is "url". Never show a `substrate_path` as a link, and never invent a URL.
- Link each bill, hearing and list to StateGov with the `app_url` or `open_in_app` link a tool returned (they start with https://app.stategov.io). Build no StateGov link yourself.
- When a tool or a field answers `{ available: false, reason }`, say what is missing and repeat the reason. Never read it as zero, empty or "no activity".
- Transcript lines carry no speaker name. Never say who said a line, and never guess from voice, role or context. Before any quote, repeat this note: "These lines do not say who is speaking. Speaker names in StateGov come from voice matching unless a person confirmed them, and voice matching can be wrong, so check who is speaking in StateGov before you clip, quote or share a moment."
- A transcript marked provisional (live capture) is not the archive record. Say "provisional" beside every line you take from it.
- If a tool refuses the call (rate limit, scope, sign-in), say which tool and why in one line, then work with what you have.
```

## Artifact spec

### Fields used

- `list_watch_lists` result: `lists[]` with `id`, `name`, `bills[]` (`bill`, `session_code`,
  `title`, `open_in_app`), `open_in_app`. A `note` when the person has no lists.
- `get_bill` result: `bill_id`, `title`, `status`, `disposition`, `last_action_date`,
  `session_code`, `actions[]` (`action_date`, `action_description`), `amendments[]`
  (`amendment_number`, `chamber`, `filed_date`, `status`, `pdf_url`), `versions[]`
  (`version_label`, `filed_date`, `doc_id`, `has_text`, `pdf_url`), `pdf_url`.
- `get_bill_votes` result: `votes[]` with `chamber`, `vote_date`, `yeas`, `nays`, `present`,
  `non_voting`, `excused`, `source_url`.
- `get_bill_version_diff` result: `available`, `reason`, `summary` (`added`, `removed`, `changed`),
  `segments[]` (`op`, `old_lines`, `new_lines`), `pair_order_warning`.
- `get_recent_changes` result: `events[]` (`event_type`, `occurred_at`, `bill`, `source`),
  `has_more`, `next_cursor`, `watching`, `summary`. These events carry no `id` (the pulse's do), so
  the board replaces the Moved column on each refresh rather than merging.

### Call budget

A board of N bills costs `2N + 1` calls on refresh plus one per Compare. A free credential is capped
at 250 calls a day, so the daily cache matters. Never refresh on a timer.

### Session timing

The 2027 regular session opens January 11, 2027. Pass the `session_code` that `list_watch_lists`
or `search_bills` returns for each bill; do not guess one.

## Test on a real machine

- [ ] A free credential shows "Not available" in the Moved column and on Compare, with the reason.
- [ ] A builder credential with a sample list shows every column.
- [ ] Compare on a bill with one text version shows no Compare button.
- [ ] Outside a StateGov-connected host, the disabled state shows and no bills appear.
