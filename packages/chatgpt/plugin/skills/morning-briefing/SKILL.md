---
name: morning-briefing
description: StateGov morning briefing for the Arkansas legislature. What moved on watched bills, hearings coming up, fresh transcripts and open questions, cited, with StateGov links. Use when the person asks what is happening today, for a morning briefing, or what moved overnight.
---

# Morning briefing

Give the person their StateGov morning briefing for the Arkansas legislature. If they named a bill,
committee, topic or watch list, put anything about it first. Cover hearings in the next 12 hours
unless they asked for a different window (1 to 72 hours).

## Steps

1. Call `get_today_pulse` first. It is one call for the day: changes on what they watch, hearings
   and fresh transcripts. Pass `hours_ahead` when they asked for a window.
2. If `get_today_pulse` is not available or a section of it is missing, call
   `list_upcoming_hearings` and `get_recent_changes` instead.
3. For a hearing that has an agenda, call `get_hearing_agenda` only when you need the bills on it.
   Upcoming meeting ids are platform meeting ids; pass them as `meeting_id`.

## Output

Four sections, in this order. Keep a section and say "Nothing" when it is empty; say
"Not available" with the reason when a tool could not answer.

(a) **Moved since last check:** each bill that changed, with its new status, the date, and what
changed.
(b) **Upcoming hearings:** committee, time (Central), room or stream, and the watched bills on the
agenda.
(c) **Fresh transcripts and provisional captures:** which hearings have a new transcript, and whether
each one is provisional.
(d) **Open questions:** what the data cannot settle yet and what to check by hand.

Keep it under 300 words unless a section needs more. The change feed can miss or mis-time a change:
say so once, under (a), when (a) has rows.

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
