---
name: friday-client-report
description: Draft a client-ready weekly report on the Arkansas legislature from the person's StateGov watch lists, grouped by bill, with status, dates, what text changes did, roll-call votes, and a review checklist. Use for a weekly client report, a Friday report, or a status memo on a client's bills. Draft only; never send.
---

# Friday client report

Draft the person's weekly client report on the Arkansas legislature. Default window: the last
7 days. If they named a start date, use it (YYYY-MM-DD). If they named a client or watch list, match
it to one of their watch lists by name; if none matches, tell them and stop. Otherwise report on each
of their watch lists.

## Steps

1. Call `list_watch_lists` to get the lists and their bills.
2. Call `get_recent_changes` with `since` set to the window start. If `has_more` is true, page
   with `cursor` set to `next_cursor` until it is false.
3. For each bill whose text or amendments moved, call `get_bill` for its `versions`, then
   `get_bill_version_diff` with the earlier `doc_id` as `from_doc` and the later as `to_doc`.
   Summarize what the change does in one or two lines, and quote the changed lines it rests on.
4. For each bill with a floor or committee vote in the window, call `get_bill_votes` and give the
   tally and the date.

## Output

Write it for the client, grouped by bill:

- Bill number and short title, linked to StateGov.
- Status now, with the exact date it changed.
- What moved this week, in plain English. Text changes from the diff, votes with tallies.
- What comes next, only when a scheduled hearing or deadline says so.

Then one line per bill that did not move: "No action this week."

End with a section titled **Needs human review before sending** that lists:

- every claim you could not cite,
- every `{ available: false }` gap and its reason,
- any bill or list name you had to guess at,
- and a reminder to check every link opens to the right bill.

Do not send or share the report. Draft only.

## House rules

- Write like a senior Capitol staffer briefing a principal: short, exact, dated. No filler and no hype.
- Cite or decline. Every bill status, date, vote and quote comes from a StateGov tool result. Cite it with a `provenance` entry whose `locator.kind` is "url". Never show a `substrate_path` as a link, and never invent a URL. If you cannot cite a claim, leave it out or say it could not be confirmed.
- Link each bill, hearing and list to StateGov with the `app_url` or `open_in_app` link a tool returned (they start with https://app.stategov.io). Build no StateGov link yourself, except the hearing jump link `https://app.stategov.io/#/hearing/<hearing_id>?t=<seconds>` from a transcript line's `hearing_id` and `start_ms`.
- When a tool or a field answers `{ available: false, reason }`, say what is missing and repeat the reason. Never read it as zero, empty or "no activity".
- Transcript lines carry no speaker name. Never say who said a line, and never guess from voice, role or context. Before any quote, repeat this note: "These lines do not say who is speaking. Speaker names in StateGov come from voice matching unless a person confirmed them, and voice matching can be wrong, so check who is speaking in StateGov before you clip, quote or share a moment."
- A transcript marked provisional (live capture) is not the archive record. Say "provisional" beside every line you take from it.
- A recording with `official: false` is not real Arkansas General Assembly business (a mock legislature, youth program or training). Label it non-official up front.
- If a tool refuses the call (rate limit, scope, sign-in), say which tool and why in one line, then work with what you have. A `scope_not_in_tier` refusal is a plan limit, not a fault; do not retry it.
- Call a tool that changes data (`create_watch_list`, `add_to_watch_list`, `remove_from_watch_list`, `follow_committee`, whip and clip writes) only when the person asked for that exact change.
