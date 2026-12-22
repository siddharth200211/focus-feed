# Phase 4 plan: open FocusFeed to anyone with the link

**Status (23 Dec 2026):** 4a (Gemini timeouts), 4b (admin sign-in, guards, public/private topics), 4c (a feed per viewer) and 4d (topic requests and the queue) are done. Left: 4e (load test, LinkedIn launch post).

How 4c turned out, where it differs from the plan below:
- The topics' rules reach dbt as a `topics` var (one entry per Topics row) instead of a `topic_settings` table: nothing new to create in BigQuery, and each build is reproducible from its vars.
- The crowd boost is computed in the app from the events tab, so it's live, not daily: it needs no `video_crowd` model.
- Settings → TOPIC stays, as the *daily* topic (the one the pipeline collects for). Watching any topic needs no run.

How 4d turned out:
- A request's run is the usual `daily` command with two new workflow inputs, `topic` and `request_id`; Python takes that topic's row from the Topics tab and searches `SETUP_SEARCHES` times. The run is named `Request <id>` so the app can follow it.
- The daily run stays on GitHub's schedule. Instead of moving it, the queue keeps room for it in the quota until it has started that day.
- A visitor's private topic is theirs through their request (by email), not through an owner check on every topic, so a visitor who asks for a topic that already exists simply gets it.

**The idea.** I post the app link on LinkedIn. Anyone who clicks it lands in the app, with no sign-in needed to watch. They can:
- watch my public topics (PySpark, Power Query, SQL…)
- request a feed for their own topic

They can't edit or delete any existing topic. Their likes and dislikes count, and are stored in BigQuery. A new topic starts on its own when the daily YouTube limit has room, otherwise it waits in a queue. The person gets an email when it's ready. Only I can manage topics: admin password plus a code sent to my email.

**Changes since v1.** v1 assumed a few friends, each with an access code. A public link needs:
- no codes for watching
- email verification only when someone requests a topic, which also gives the address for the "ready" email
- a public/private flag on topics
- protection against spam and traffic spikes

## 1. Who can do what

| Can… | Visitor | Visitor with a verified email | Admin (password + email code) |
|---|---|---|---|
| Watch any public topic, switch between them | ✓ | ✓ | ✓ |
| Like / "not for me" (stored per visitor) | ✓ | ✓ | ✓ |
| Request a new topic | | ✓ one waiting at a time | ✓ jumps the queue |
| Cancel their own waiting request | | ✓ | ✓ |
| Edit or delete topics; set public/private/featured | | | ✓ |
| Queue, quota, block an email, access log, run now | | | ✓ |

Every rule is enforced on the server. Any public Apps Script function can be called directly, so a hidden button isn't a guard.

## 2. What a visitor sees

1. **First visit.** The featured public topic plays straight away. The browser gets a random visitor ID, kept in `localStorage`. A one-line note says what's stored (step 4).
2. **Topics.** The list of public topics, plus "My topics". Tapping one switches only their own feed.
3. **New topic.**
   1. They describe it and Gemini suggests the search phrases.
   2. They tap "Request this feed" and enter their email.
   3. A 6-digit code arrives by email; they enter it.
4. **Then, one of three things:**
   - **Already set up:** the topic exists under the same rules, so it's ready at once.
   - **Room today:** the run starts and they see the progress screen.
   - **No room:** they see *"Two topics are already being set up today. You're #1 in line: yours starts after YouTube's daily limit resets at 1:30 PM IST. We'll email you when it's ready."*
5. **Ready email.** It has a link to the app. Their topic shows under "My topics" on that device, and on any other device once they verify the same email there.

## 3. Likes and dislikes

Each swipe goes to `events` with a `viewer_id`, the random ID or the verified email's ID. Today, events are buffered in the Sheet and loaded into BigQuery nightly. This moves to hourly: load jobs are free, and streaming inserts aren't on the free tier. The app reads the last hour from the buffer, so a like counts straight away.

Swipes count in three ways:
1. **The viewer's own feed:** seen videos are skipped, liked channels rank higher, and "not for me" videos are hidden for them.
2. **Everyone's ranking on shared topics:** videos many viewers like move up a little, and videos many mark "not for me" move down. It needs at least 3 different viewers, so one person can't swing it.
3. **Gemini's scoring of a topic:** uses only the likes of whoever owns that topic. For my topics that's me, for a visitor's topic it's that visitor. Strangers can't steer how my topics are scored.

My viewing dashboard filters to my own `viewer_id` by default, and gets a new "visitors" view.

## 4. What stays private

- Each topic gets `visibility`: public or private. TOEFL and GRE are set to private, so LinkedIn visitors never see them or their feeds. My own device, signed in as admin, still has them.
- `featured` sets the default feed for new visitors, for example PySpark.
- **Visitor-made topics are private to the requester** until I mark them public. They run automatically, but they don't land in the public list unless I choose. That keeps the list clean.
- A short privacy note in the app covers what's stored: a random visitor ID, swipes, and the email if given, only to send codes and the ready notice. It also says how to ask for deletion. Emails and IDs live only in the Sheet and BigQuery, never in the repo.
- **The emails come from the Gmail that owns the script.** Visitors will see that address. A separate FocusFeed Gmail would mean moving the Sheet, script and BigQuery access to it (decision 2).

## 5. Protection for a public link

| Risk | Guard |
|---|---|
| Spam requests eat the YouTube quota | A verified email is needed to request; one waiting request per email; at most 3 per email per week; at most 15 waiting in all; I can block an email |
| Junk or offensive topics | Gemini checks that the description is a learning topic and safe for work, and refuses if not. Visitor topics stay private until I approve them for the public list |
| "Suggest with Gemini" spammed | 5 a day per visitor, 100 a day in all |
| Email limit (Gmail via Apps Script: about 100 recipients a day) | Codes: 3 an hour per email, about 60 a day in all, with the rest kept for ready emails and my alerts. Past that: "try again tomorrow" |
| Code guessing | 5 wrong tries, then a 15-minute lock per email and for the admin sign-in |
| Traffic spike from LinkedIn | Apps Script limits how many requests run at once. Each public topic's feed rows are cached in `CacheService` for 10 minutes, so most page loads skip BigQuery. Event saves stay batched |
| Server functions anyone can call | Pipeline trigger handlers (`topicCollect`, `topicScore`, `topicBuild`, `continueScore`, `continueBuildFeed`) do nothing unless the server queued a job; `checkPipelineHealth`, `sendExpiryReminder` get the same guard |

## 6. Data

**Admin sessions:** salted hashes in Script Properties (at most 10, newest kept).

**Sheet (control plane):**
- `viewers`: viewer_id, email (once verified), first_seen, last_seen, blocked
- `requests`: request_id, viewer_id, email, topic, status (queued, running, ready, failed, cancelled, refused), times, github_run_id, units, note
- `access_log`: time, viewer/admin, action, result, device (user agent). Apps Script doesn't give the IP address.
- `Topics`: plus owner, visibility, featured, status

**BigQuery:**
- `events` + `viewer_id` (NULL on old rows means me)
- new `topic_settings` (topic, prompt_version, min_score, min_published, language, active), written by the pipeline before dbt
- `pipeline_runs` + `topic`, `request_id`

**dbt:**
- `feed` built for every active topic by joining `topic_settings`; the `[topic, video_id]` test is already there
- `int_latest_scores` per topic prompt version
- new `video_crowd` model (likes, "not for me", distinct viewers per topic and video), used by ranking
- `fct_events` and viewing marts get `viewer_id`

**Pipeline:** the workflow takes `topic` and `request_id` inputs (staged in `Claude outputs`, since I copy workflow files in myself). Python loads that topic's row from `Topics`. Runs already queue one at a time.

## 7. Queue and quota

- The budget is 9,700 YouTube units per Pacific day. It resets at 13:30 IST in winter and 12:30 in summer.
- The daily refresh drops from 50 to 30 searches, about 3,000 units, spread over the topics I mark "refresh daily".
- A new topic's first run takes 30 searches, about 3,000 units, so **about 2 new topics a day**.
- The numbers live in `Settings`, and the admin page shows the capacity they give.

**Dispatcher.** An Apps Script trigger every 15 minutes, also called right after each request. It works in this order:
1. Update the running request from GitHub.
2. Start the daily refresh at 14:45 IST if it hasn't run today.
3. If nothing is running and today's units allow, start the next request.
4. When a request finishes, email the requester.

GitHub's cron stays as a backup and skips itself if the refresh already ran. Last week the cron started 5 to 10 hours late every day.

## 8. Admin

- **Sign-in:** password (set from the spreadsheet menu), then a 6-digit code to my email, valid for 10 minutes. The session lasts 30 days on that device; a new password signs out every device.
- **Panel tabs:**
  - Queue: reorder, cancel, refuse
  - Topics: public/private, featured, refresh daily, edit, delete
  - Visitors: count, block email
  - Quota today
  - Access log
- The current PIN is replaced.

## 9. The 21 Dec alert (fix first)

**What happened.** Gemini was overloaded, then one request hung for 2 minutes. `gemini.py` retries HTTP 429/5xx and falls back to the other model, but a hung request raises a timeout exception instead. That path isn't handled, so Score stopped. The scored batches were saved, the feed stayed up, and the 22 Dec run scored the rest.

**Fix:**
- Treat `requests.Timeout` and `ConnectionError` like a 503: retry until the deadline, then `GeminiError("server")`, then the fallback model.
- Test with a fake session that times out once.
- The alert email says what happens next.

## 10. Build order

| Step | What | Size | Done when |
|---|---|---|---|
| 4a | Timeout fix | small | test passes; pushed |
| 4b | Admin sign-in (password + email code); guards on every public function; topic visibility (TOEFL/GRE private), featured topic; visitors can't edit or delete | medium | a visitor can't change anything; TOEFL/GRE are invisible without admin |
| 4c | Visitor IDs; `viewer_id` on events, hourly load; per-viewer feed and topic choice; multi-topic `feed`, `topic_settings`; crowd ranking; Gemini taste by topic owner | large | two phones watch two topics at once; my taste ignores strangers |
| 4d | Topic requests with email codes, Gemini topic check, queue, dispatcher, ready emails, limits from step 5 | medium | a third request in a day waits, starts by itself after the reset, and emails its owner |
| 4e | Cache for spikes, privacy note, tests, README, LinkedIn launch post with the link | small | CI green; load test of 30 quick page loads passes |

**Posting the link:** from 4c on, visitors can watch every public topic with their own history. Requests for new topics come with 4d.

## 11. Tests to add

- `tests/gas.test.js`:
  - visitors are refused every admin function
  - trigger handlers do nothing without a queued job
  - a private topic is never returned to a visitor
  - email codes expire after 10 minutes and lock after 5 tries
  - per-email and global limits work
  - the queue gives a position and an ETA
  - an existing topic skips the queue
- `pipeline/tests`: timeout retry; topic loaded by name; `topic_settings`; taste filtered by owner.
- dbt:
  - `feed` with two topics under different rules
  - `video_crowd` ignores a video with fewer than 3 viewers

## 12. Decisions

- New topics start automatically when there's room, and the requester gets an email when it's ready.
- Visitors watch without signing in and can't edit or delete topics.
- Visitor-made topics stay private to the requester until I approve them for the public list.
- Codes and ready emails come from the Gmail that owns the script.
- Crowd likes change the ranking only, never Gemini's scoring of my topics.
