---
name: source-watch
description: Follow web sources on a schedule and report only what is new, by Telegram and on a web page. Use when the user wants to watch, follow, monitor or track sources over time (investor letters, blogs, conference talks, filings, an organisation's website), get a recurring digest of new material, add or remove a watched source, change when or how often sources are checked, change the models it uses, or asks what a routine found or why it was silent. Not for one-off research, or for recurring work that isn't watching sources (agent-orchestrator).
---

# Source watch

A **routine** is one schedule with a list of sources. The box's `source-watch` service checks each
source when it is due, archives everything it has seen, has new items analysed against the user's
interests, updates the routine's web page and sends **one** Telegram message linking to it.
Nothing relevant means no message. You set routines up and answer questions; the service runs them.

`watch` below is `<this skill>/bin/watch` (call it by full path: `watch` alone is another program).

```
~/source-watch/config.toml            settings and models; only the lines that differ from templates/config.toml
~/source-watch/routines/<name>.toml   one file per routine (templates/routine.toml explains every field)
~/source-watch/data/<name>/           archive and state, written by the service: don't edit
~/logs/source-watch.log               what each check did
```

## What the user asks → what to do

| Request | Do |
|---|---|
| Follow these sources | Add or edit a routine, following the steps below |
| Change the time, frequency or interests | Edit `at`, `every` / `on` / `from_day`, `interests` in the routine |
| Change a model or effort | `[models.scrape]` or `[models.analyse]` in `config.toml`; in a routine file for that routine only |
| What's scheduled, is it working, what does it cost? | `watch status` |
| Check now | `watch run NAME` (due sources) or `watch run NAME --all` |
| What did it find? | `data/<name>/runs.json` and `items.json`; full texts are in `text/<id>.txt` |
| Pause / delete | `enabled = false` / delete the routine file. Ask before deleting `data/<name>`: that is the archive |
| Set up Telegram | The token goes in the host's `.env`, never in the chat; then `watch telegram connect` |

Edits apply within a minute. Always run `watch validate` after one. Keep these model roles unless
the user changes them: `scrape` extracts data, `analyse` judges and writes for the user.

## Adding sources

1. **Find the most direct address.** Look for a feed first (`<link rel="alternate">`, `/feed`, `/rss`).
   Then pick the cheapest `kind` that works; only `ai` and `search` cost money on every check:
   `feed` → `links` → `changes` → `sec` (US filings) → `ai` → `search`.
   - YouTube channel: `https://www.youtube.com/feeds/videos.xml?channel_id=…`. Transcripts are not
     read, only descriptions, so prefer an event's own page or a published transcript when one exists.
   - `sec`: filings are easier to read with `contact` set. Ask the user before putting their address there.
     A 13F gives only its cover page, not the holdings.
2. **Choose how often** from how often it publishes. Letters come out weeks after a quarter ends:
   use `from_day`, and it looks again weekly until one appears.
3. **Test:** `watch test NAME ["Source name"]`. Check that the items are the right ones, newest
   included, and that the text of the first is long enough to be the real thing. Fix or drop what fails.
   If a site refuses scripts, look for another address of the same material; don't disguise the
   request or get around its block. Tell the user which sources can't be followed.
4. **Write `interests` in the user's words**, including what to skip. It decides what they are told about.
5. The first check only fills the archive. To show the user a real update at once:
   `watch run NAME --sample 1` (one AI call per source, about $0.10 each, and it does send the message).
6. Tell the user what is watched, when, what couldn't be, and the page's address.

One routine per topic and time of day. Two topics in one routine blur the message.

## Things to know

- Checks missed while the box was off happen when it is back.
- A source that fails is retried daily and reported on the second failure. AI failures are retried
  hourly; after six tries the item is sent as a bare title and link.
- `heartbeat_days` without any message sends "still working".
- Pages go through `create-report` and are as public as the user's other reports. They show the
  sources and summaries, not the `interests` text.
- Never read or print `SOURCE_WATCH_TELEGRAM_TOKEN`.
