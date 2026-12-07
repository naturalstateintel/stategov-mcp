---
name: hearing-prep
description: Build a pre-hearing briefing packet for one Arkansas committee hearing from StateGov - agenda and agenda changes, each bill and what its latest version changed, the committee roster, and prior discussion as verbatim timestamped transcript lines. Use when the person names a committee or hearing and wants to prepare for it.
---

# Hearing prep packet

Build the person's pre-hearing briefing packet for the committee or hearing they named.

## Steps

1. Work out which hearing this is. If it is a committee name, call `resolve_committee`, then
   `list_upcoming_hearings` (it lists the next 14 days; filter by `chamber` if that helps) and take
   the next meeting of that committee. If it is an id, use it. If
   more than one hearing fits, list them and ask which.
2. Call `get_hearing_agenda` for the hearing and `get_committee_agenda_changes` for anything added,
   dropped or moved.
3. Call `get_committee_members` for the roster.
4. For each bill on the agenda, call `get_bill`. If the bill has more than one version with text,
   call `get_bill_version_diff` on the latest two.
5. Call `list_recent_hearings`. When a recent hearing of this committee took up an agenda bill,
   call `search_transcripts` for that bill number (a short exact phrase such as "HB1001") and keep
   the two or three most relevant verbatim lines with timestamps.

## Output

- Header: committee, date, time (Central), room or stream, StateGov link.
- Agenda changes since it was first posted, if any.
- One block per agenda bill: number, title, sponsor as listed, status, what the latest version
  changed, prior discussion (verbatim lines, timestamped, with jump links). Five lines or fewer per
  bill.
- Roster: members as the tool lists them, today. Say it is the current roster, not who will attend.
- Open questions to settle before the hearing.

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
