# FocusFeed

A swipe feed of YouTube Shorts about **one topic you choose**, so scrolling becomes study time. The demo runs on TOEFL prep; set any topic you like.

Under the hood it's a small data pipeline, built twice. A daily job collects Shorts from the YouTube Data API, Gemini scores each one for relevance, and the results flow through `raw → scored → feed` tables in BigQuery. A mobile web app serves the feed and logs what you watch, like or skip, and that feeds back into the scoring. It runs on free tiers, and anyone can run their own copy.

- **Phase 1** runs the whole pipeline in Google Apps Script, so it needs nothing but a Google account (with Google Sheets or BigQuery as storage).
- **Phase 2** moves collect, score and the feed build to **Python + dbt on GitHub Actions**, against the same tables, settings and web app.
- **Phase 3** lets you switch topics from your phone: saved topics behind admin sign-in, Gemini-suggested search phrases and rules, and a pipeline run started from the app ([below](#switch-topics-from-the-app-phase-3)).
- **Phase 4** opens the app to anyone with the link: public and private topics, admin sign-in with a password and an emailed code, an access log, a feed per viewer, and topic requests from visitors with a queue that shares out the YouTube quota ([below](#visitors-ask-for-topics-phase-4), [plan](docs/phase4-plan.md)).
- **Airflow (optional):** the same three steps as an Airflow DAG on your own computer, in Docker ([airflow/](airflow/README.md)).

> **Status (November 2026):** Phase 2 runs FocusFeed. It ran every day beside Phase 1 in its own dataset for four days, the two feeds were compared, and on 18 November it took over the main dataset. Apps Script still serves the web app, holds the Settings tab and loads events every night. See [Validating the migration](#validating-the-migration) for how the switch was checked.

## Phase 2 architecture

```mermaid
flowchart LR
  YT[YouTube Data API] --> C([collect])
  C --> R[(raw_videos)]
  R --> S([score])
  GM[Gemini API] <--> S
  S --> SC[(scored_videos)]
  R --> B([dbt build])
  SC --> B
  B --> F[(feed)]
  B --> M[(dim_videos · fct_events<br/>viewing_daily · engagement_by_score<br/>pipeline_daily · snap_video_stats)]
  F --> W[Swipe web app]
  W --> ET[events tab]
  ET -->|hourly load| EV[(events)]
  EV --> B
  ET -. likes and dislikes .-> S
```

Rounded boxes run every day at 14:45 IST in GitHub Actions (Python, then dbt); GitHub can start scheduled runs a few hours late, which a daily batch tolerates. Cylinders are BigQuery tables. The web app and the events tab stay in Apps Script and Google Sheets, and the Settings tab drives both phases.

What makes it more than a script:

- **One contract, two implementations.** Both phases share the schema, the Settings tab and the scoring-prompt version, so a video scored by either counts as scored for both. Parity tests run the real Apps Script files next to the Python and dbt code and require identical search plans, prompts, rows and feeds.
- **dbt models with tests.** Staging views, an incremental `dim_videos` (merge with a lookback window for late rows), an incremental `fct_events`, the `feed`, a `pipeline_daily` health table, and two viewing marts: `viewing_daily` (sessions, watch rate, watch minutes) and `engagement_by_score` (does a higher Gemini score mean a video you actually watch?). Data tests and source-freshness checks run on every daily build. CI runs the whole project on DuckDB with dbt unit tests, plus checks that the dbt feed equals the Apps Script feed and that incremental runs equal a full rebuild.
- **History as a slowly changing dimension.** A dbt snapshot, `snap_video_stats`, keeps one row per *change* in a video's views, likes, title or embeddability, with the period it was true (`dbt_valid_from` / `dbt_valid_to`, SCD type 2). `raw_videos` repeats every video at every collection; the snapshot answers "how many views did it have on 1 December?" from a fraction of the rows.
- **Alerts for silence, not just failures.** A daily check reads `pipeline_runs` and emails you when a step failed *or didn't run at all* in the last 26 hours, which catches what failure emails can't: a turned-off trigger, or GitHub disabling a repository's schedules after 60 days without activity.
- **Idempotent loads.** Raw data arrives through BigQuery batch load jobs whose job IDs come from run IDs, so a retried run can't load twice. Schema changes are additive only.
- **Resilient scoring.** Gemini calls fall back across models, step down the "thinking" settings a model rejects, honour `retryDelay` on rate limits, and wait out overloads instead of failing.
- **Keyless and least-privilege.** GitHub Actions signs in to Google Cloud through Workload Identity Federation; the service account can only run BigQuery jobs and edit BigQuery data. No key files anywhere; API keys live in GitHub secrets.
- **Cost guards.** Any single dbt query that would scan over 1 GB is refused, the project has a 30 GB/day query quota and a budget alert, and the Gemini key sits in a project without billing. Typical cost: ₹0.

## Validating the migration

Phase 2 ran beside Phase 1 for four days, writing to its own dataset (`focus_feed_v2`), which started as a copy of Phase 1's history. Then `python -m focusfeed compare` checked the two against each other:

| Check | Result |
|---|---|
| Same scores in, same feed out (day one) | All 722 videos of the Apps Script feed were in the dbt feed, with identical scores |
| Feed overlap after four days | 847 videos in both feeds: 92% of the larger one (906 vs 923) |
| Same score where a video is in both feeds | 93% |
| Videos each phase scored separately with Gemini | 218: 42% got the same score, 82% were within one point, 28 landed on opposite sides of `MIN_SCORE` |

The pipeline logic agrees; the remaining differences come from the inputs. Gemini scores the same video a little differently when it arrives in a different batch or with different taste examples, and each phase searched YouTube at a different time of day. That measurement is also why every video is scored once per prompt version and keeps its score: the feed doesn't shift from one day to the next.

The switch-over on 18 November 2026: `PIPELINE` set to `github` (which turned off the Apps Script's own collect and score), `BQ_DATASET` pointed at `focus_feed`, `adopt` copied the rows Phase 2 had collected and scored on its own, and dbt rebuilt the feed there. The web app needed no change, because it reads `focus_feed.feed` by name.

## How it works (both phases)

```mermaid
flowchart LR
  YT[YouTube Data API] -->|daily, ~50 searches| C[Collect]
  C --> R[(raw_videos)]
  R -->|25 videos per call| S[Score with Gemini]
  S --> SC[(scored_videos)]
  SC -->|score ≥ 7 and embeddable| F[(feed)]
  F -->|50 at a time| W[Swipe web app]
  W -->|watch / skip| E[events tab]
  E -->|hourly batch load| EV[(events)]
```

| Step | What happens | Runs |
|---|---|---|
| 1. Collect | Searches YouTube for your topic (short, embeddable videos; the day's searches rotate through topic phrasings and sort orders) and fetches each video's duration, embeddability and stats. Stops early rather than exceed the daily quota | Daily trigger |
| 2. Score | Gemini rates each new feed-eligible video (embeddable, ≤ 3 min) 0–10 for how useful it is for learning the topic, 25 per call, with a one-line reason. Each video is scored once per prompt version. If a model is overloaded or out of quota it switches to the next model in `GEMINI_FALLBACK_MODELS`; scores are saved every 2 batches, and a run near Apps Script's 6-minute limit pauses and continues itself a minute later | An hour after collect |
| 3. Store | `raw_videos` → `scored_videos` → `feed`, plus `pipeline_runs` for monitoring | Each run |
| 4. Show | Swipe UI with embedded players. Opens on a phone with no login | On demand |
| 5. Learn | Likes and longer watches lift a channel in your feed, dislikes and quick skips lower it (at most ±2 points, so relevance still leads). New videos are scored with your liked / disliked titles in Gemini's prompt. With BigQuery, new events are batch-loaded into `events` every hour | Page load / score run / hourly |

Each step is a separate job. In Phase 2, steps 1–3 run in GitHub Actions ([`pipeline/`](pipeline) and [`dbt/`](dbt)); steps 4 and 5 stay in Apps Script. The `PIPELINE` setting decides which phase runs steps 1–3.

## Two storage modes, one codebase

| | `sheets` (Lite, default) | `bigquery` |
|---|---|---|
| Needs | Only a Google account | A Google Cloud project (the free [BigQuery sandbox](https://cloud.google.com/bigquery/docs/sandbox) is enough, no card) |
| Where data lives | Tabs in the spreadsheet | Dataset `focus_feed`: tables partitioned by day and clustered by `video_id` |
| Limits | Oldest rows are pruned above `LITE_MAX_ROWS` to stay under the 10M-cell limit | Sandbox tables expire after 60 days unless you enable billing (see below) |

Both modes use one schema ([`Schema.gs`](apps-script/Schema.gs)), so switching modes means changing one setting and running Setup again.

## Set up your own copy

1. **Create the sheet and script.** Make a new Google Sheet, then open **Extensions → Apps Script**.
2. **Add the code.** Pick one way:
   - *Copy and paste:* in the editor, open **Project Settings** and tick *Show "appsscript.json"*. Then paste [`apps-script/appsscript.json`](apps-script/appsscript.json), and paste each `.gs` file from [`apps-script/`](apps-script) into a script file with the same name. The manifest turns on the YouTube and BigQuery services for you. You may want to change `timeZone` in the manifest, because daily jobs run on that clock.
   - *clasp:* `npm i -g @google/clasp`, `clasp login`, copy `.clasp.json.example` to `.clasp.json`, paste your Script ID into it (**Project Settings → IDs**), then run `clasp push`.
3. **Run Setup.** Reload the sheet and choose **FocusFeed → Setup**. Approve the permissions and type your topic. Setup creates the **Settings** tab and the data tabs.
4. **Add a Gemini key.** Create one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey), ideally in a Cloud project **with no billing**, so it can never cost money. Then use **FocusFeed → Set Gemini API key…**. The key is checked, then stored in Script Properties. It never goes in the sheet or the code.
5. **(Optional) Use BigQuery.** In **Settings**, set `STORAGE` to `bigquery` and fill in `BQ_PROJECT_ID`, then run **Setup** again. It creates the dataset and tables.
6. **Check it.** **FocusFeed → Check setup** shows which Google account the script runs as, and whether the settings, tabs or tables, YouTube API and Gemini key all work.
7. **Collect.** Setup schedules the daily collect at `COLLECT_HOUR`. To fill the feed straight away, run **FocusFeed → Run collect now**: about a minute, roughly 5,000 YouTube units, and the result is a few hundred to a thousand-plus new rows in `raw_videos`.
8. **Score.** Setup also schedules scoring an hour after collect. Run **FocusFeed → Run score now** to score straight away; the summary shows the score spread plus the best and worst video so you can judge the model's taste.
9. **(Optional) Phase 2.** To run collect, score and the feed build in GitHub Actions with Python and dbt, follow [docs/phase2-setup.md](docs/phase2-setup.md): about 20 minutes, needs billing enabled on the BigQuery project (the free tier still applies).

> Keep the sheet, the script, the BigQuery project and the Gemini key on **one Google account**. Check setup shows which account the script runs as.

## Deploy the web app

1. In the Apps Script editor: **Deploy → New deployment → Select type: Web app**.
2. *Execute as:* **Me** · *Who has access:* **Anyone** → **Deploy**, and approve the permissions.
3. Open the **/exec** link (or **FocusFeed → Open feed**) on your phone. No login is needed; the page reads the feed through your script.
4. Optional: copy the **Deployment ID** into the GitHub variable `DEPLOYMENT_ID`, so every push to `main` updates the web app too.
5. **Add to Home screen** (Android Chrome: ⋮ → Add to Home screen) gives you the FocusFeed logo ([`assets/icon-512.png`](assets/icon-512.png)) and opens full-screen. To use your own logo, put a public https link to a square PNG in `APP_ICON_URL`. iPhones ignore page icons that Apps Script can set, so iOS shows a generic tile.

The page shows the best-scored videos first, one per screen, with Gemini's score and reason. Swipe up for the next one. What you watch (3 s or more) or skip is logged to the `events` tab, and those videos are hidden for 14 days. **Not for me** removes a video for good (with Undo); **Like** saves it, and liked videos come first when you replay the feed. Both are logged as events for the learning step.

## Switch topics from the app (Phase 3)

The gear button at the top of the feed opens your saved topics. Pick one and the feed follows; add a new one by describing it in plain words, and Gemini fills in the search phrases and scoring rules for you to check before saving.

**One-time setup** (in the sheet, after updating the code and running **FocusFeed → Setup** once, which adds the **Topics** tab):

1. **FocusFeed → Set admin password…**: at least 10 characters. In the app, the gear asks for it, then emails a 6-digit code to the account that owns the script; the device then stays signed in for 30 days. Only salted SHA-256 hashes of the password, the codes and the sessions are stored, in Script Properties. 5 wrong passwords lock sign-in for 15 minutes, 5 wrong tries end a code, a code lasts 10 minutes and at most 5 are sent an hour. Saving a new password signs out every device.
2. With `PIPELINE = github`: **FocusFeed → Connect GitHub…** with your repository (`owner/name`) and a fine-grained personal access token. Create it in GitHub → Settings → Developer settings → Fine-grained tokens, with access to **this repository only** and one permission, **Actions: Read and write**. It is checked against the Pipeline workflow before it is saved, it lives in Script Properties, and the page never sees it. Without it, a switch is saved and shows up after the next daily run.
3. In the app, open **Edit** on each topic visitors may watch and tick **Visitors can watch this topic**. Topics start private: anyone with the link sees a private feed as "not public yet", and only a signed-in admin sees private topics.

**What a switch does:** it copies the topic's row from the Topics tab into Settings (which both pipelines still read), then starts a run: `build` only (a few minutes, no YouTube quota) when the topic already has scores under the same rules, or the full `daily` run (collect, score, build) for a new topic or new rules. In GitHub mode that's a `workflow_dispatch` of [`pipeline.yml`](.github/workflows/pipeline.yml); in Apps Script mode, one-off triggers. The app shows Find videos → Score them → Build your feed as the run goes, and reloads the feed when it's done. Events are flushed before a switch, because each event is stamped with the topic showing at the time.

The row of the topic you're watching always mirrors Settings, so edits made in the sheet are kept when you switch away. Videos and scores of other topics stay in storage, which is why switching back is quick.

**Who can do what:** visitors (anyone with the link) pick any public topic and watch it; the featured one is where new visitors start. Each browser gets a random viewer ID (nothing personal), so every viewer has their own seen, liked and "not for me" lists, and their swipes are logged with that ID. A video that at least 3 viewers marked moves up (liked) or down (disliked) by up to one point in everyone's feed; that's ranking only, and only the owner's marks reach Gemini's taste examples. Everything that changes a topic needs an admin session. Every sign-in step and every change is written to the **access_log** tab: time, who, what, the result and the browser's description of the device (Apps Script doesn't give a web app the visitor's IP address).

**The feed holds every topic.** The dbt build makes the `feed` table for every row of the Topics tab, each under its own rules, so switching what you watch needs no pipeline run. The topic in Settings is the *daily* topic: the one the pipeline collects and scores new videos for. In the app, **Watch** switches what you watch, **Collect daily** makes a topic the daily one, and **Set up this feed** runs the pipeline for a topic that has no videos yet. Visitors' events are kept apart in the marts: `viewing_daily` and `engagement_by_score` are yours, `visitors_daily` counts visitors.

**Security notes:** every public function of an Apps Script web app can be called from the browser with `google.script.run`. The settings functions check the admin session first; Setup, Check setup and the key, password and GitHub prompts refuse to run outside the sheet's menu; and the pipeline jobs and emails (`runCollect`, `runScore`, `checkPipelineHealth` and friends) only run for the menu, the script editor, or one of the project's own triggers, whose ID a browser can't know.

## Visitors ask for topics (Phase 4)

Anyone with the link can tap **+ Ask for a topic** under the gear, describe what they want to learn and give an email address.

1. Gemini turns the description into a topic, search phrases and scoring rules, and refuses anything that isn't a learning topic or isn't suitable for a general audience. A public topic with the same name is offered right away instead.
2. The first time on a phone or computer, a 6-digit code goes to that email (from the Gmail that owns the script). After that, the browser is known.
3. The topic is added as **private** (only that visitor and the admin see it) and the request joins the queue in the **requests** tab.
4. **The queue** ([`Requests.gs`](apps-script/Requests.gs)) starts one run at a time in GitHub Actions: `daily` for that topic, with `SETUP_SEARCHES` searches, named `Request <id>`. A new topic's first run costs about 3,000 YouTube units. Until the scheduled daily run has happened, the queue keeps room for it; whatever is left of the day's 9,700 units decides how many requests start today, and the rest start by themselves after the reset at midnight Pacific. A trigger checks every 15 minutes.
5. When the run is done, the visitor gets an email, and the topic appears under **My topics** on their browser. The admin can make it public from its Edit screen.

**Limits:** one request on the way per email, 3 per email a week, 15 waiting in all, 5 Gemini suggestions per browser and 100 in all a day, 3 codes per email an hour, about 60 emails to visitors a day. In the app, the admin's **Visitors' requests** screen shows today's YouTube room and every request, and can move one up, cancel, run again or block an email. With `SEARCHES_PER_DAY` at 30, about two new topics fit in a day.

## Settings

Everything is configured in the **Settings** tab. The six topic rows (`TOPIC`, `SEARCH_TERMS`, `SCORING_GUIDANCE`, `MAX_VIDEO_AGE_DAYS`, `LANGUAGE_FILTER`, `MIN_SCORE`) are also saved per topic in the **Topics** tab, and the app's settings screen writes them for you. Setup adds any new settings without overwriting your values.

| Key | Default | Meaning |
|---|---|---|
| `TOPIC` | (asked on first Setup) | The one topic your feed is about |
| `SEARCH_TERMS` | | Optional extra search phrases, comma-separated. Leave blank to build searches from `TOPIC` |
| `SEARCH_LANGUAGE` | `en` | Language for YouTube search results |
| `SEARCHES_PER_DAY` | `50` | 100 quota units each, out of 10,000 a day. Maximum is 90 |
| `COLLECT_HOUR` | `14` | Hour of the daily collect, in the script's time zone. YouTube's quota resets at midnight Pacific (about 13:30 in India) |
| `MIN_SCORE` | `7` | Lowest Gemini score (0–10) that reaches the feed |
| `MAX_VIDEO_AGE_DAYS` | `0` | Only videos published in the last N days (730 = 2 years); also narrows searches. 0 = any age |
| `LANGUAGE_FILTER` | | e.g. `en`: only videos in that language (YouTube's audio language where known; Gemini checks the rest) |
| `EXCLUDE_ADS` | `yes` | Videos that mainly advertise a course, coaching, app or discount score 2 or less |
| `SCORING_GUIDANCE` | | Your own rules for Gemini in plain words. Changing it (or the two rows above) re-scores every video once |
| `SCORE_BATCH_SIZE` | `25` | Videos per Gemini call |
| `GEMINI_MODEL` | `gemini-flash-latest` | An alias for the newest Flash model. Put a specific model name here to pin one |
| `GEMINI_FALLBACK_MODELS` | `gemini-flash-lite-latest` | Tried in order when the main model is overloaded, rate-limited, out of daily quota or not found. `none` turns fallback off |
| `FEED_PAGE_SIZE` | `50` | Videos the web app loads at a time |
| `STORAGE` | `sheets` | `sheets` or `bigquery` |
| `LITE_MAX_ROWS` | `100000` | Sheets mode only: row cap per data tab |
| `BQ_PROJECT_ID` | | BigQuery mode only: Cloud project **ID** |
| `BQ_DATASET` | `focus_feed` | BigQuery mode only: dataset name |
| `BQ_LOCATION` | `US` | BigQuery mode only: dataset location, which can't change after creation |
| `BQ_SANDBOX_EXPIRY` | (set by Setup) | When sandbox tables will be deleted |
| `PIPELINE` | `apps_script` | Who runs collect, score and the feed build: `apps_script` (this script, daily) or `github` (Phase 2). With `github`, Setup turns off the Apps Script's own collect and score; until then the Python jobs refuse to write into this dataset |

## BigQuery sandbox: what to know

- **Phase 1 is sandbox-safe by design.** Tables are created through the API, and data only arrives through **batch load jobs**. Nothing uses DML or streaming inserts, which the sandbox doesn't allow. (Phase 2's dbt models merge incrementally, which needs billing.)
- **The 60-day clock.** Sandbox tables and partitions are deleted 60 days after creation. Setup reads the real expiration times and schedules a reminder email **15 days before** (day 45). The sheet also shows a notice when you open it in the last 15 days.
- **To keep your data:** enable billing on the project (the free tier of 10 GB storage and 1 TB of queries a month still applies). Then remove the dataset's default expiration and each table's expiration and partition expiration ([guide](https://cloud.google.com/bigquery/docs/sandbox)), and run **Setup** again. Setup re-checks the tables and stops the reminder once nothing expires.

## Quotas and cost

| Service | Free allowance | FocusFeed uses |
|---|---|---|
| YouTube Data API | 10,000 units a day | 50 searches × 100 units, plus about 1 unit per 50 video lookups. Roughly 5,100 a day |
| Gemini API | Free tier on a no-billing project | About 2,500 videos a day ÷ 25 per call. Roughly 100 calls a day |
| BigQuery | Sandbox, or the free tier after billing | A few MB a day |
| Apps Script | Consumer account limits | The web app and the hourly events load (plus the daily jobs while `PIPELINE` is `apps_script`) |
| GitHub Actions | Free for public repositories | Phase 2: one daily run of a few minutes, plus tests on each push |
| BigQuery with billing (Phase 2) | 10 GB storage and 1 TB queries a month | About 60 MB of queries a day, capped by a 1 GB per-query limit and a 30 GB/day project quota |

## Deploy from GitHub (optional)

[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) runs the tests on every push and pull request. On a push to `main` it runs `clasp push` (pinned to `@google/clasp@3.4.1`).

To enable it, open **Settings → Secrets and variables → Actions** in your repo or fork and add:

| Name | Type | Value |
|---|---|---|
| `CLASPRC_JSON` | Secret | Contents of `~/.clasprc.json` after `clasp login` (on Windows: `%USERPROFILE%\.clasprc.json`). Log in with the account that owns the script |
| `SCRIPT_ID` | Variable | Apps Script → **Project Settings → Script ID** |
| `DEPLOYMENT_ID` | Variable, optional | Your web app deployment ID. Each deploy then moves the web app to the new code |

Without the first two, the deploy job is skipped and the tests still run.

`CLASPRC_JSON` works like a password for your Apps Script projects. If it ever leaks, remove **clasp – The Apps Script CLI** at [myaccount.google.com/connections](https://myaccount.google.com/connections), run `clasp login` again and update the secret. With `DEPLOYMENT_ID` set, every deploy creates a script version. Apps Script keeps a limited number of versions, so delete old ones under **Deploy → Manage deployments** now and then.

## Development

```text
apps-script/          Phase 1, and the web app + Settings for both phases
  appsscript.json     manifest: V8, YouTube + BigQuery advanced services, scopes, web app access
  Config.gs           Settings tab: definitions, defaults, validation
  Schema.gs           table definitions shared by both storage modes and both phases
  SheetsStore.gs      sheets backend
  BigQueryStore.gs    BigQuery backend (create, additive migrations, expiry status)
  Pipeline.gs         shared plumbing: run IDs, appends, pipeline_runs log, YouTube quota, PIPELINE guard
  Collect.gs          step 1: rotating searches → video details → raw_videos
  Gemini.gs           Gemini client: JSON-schema output, retries, rate-limit handling
  Score.gs            step 2: unscored candidates → Gemini in batches → scored_videos
  Feed.gs             step 3: latest score ≥ MIN_SCORE → feed; step 4: doGet, getFeedPage, logEvents
  Learn.gs            step 5: per-viewer signals, channel and crowd boost, taste profile, hourly events load
  Index.html          the swipe page: scroll-snap cards, YouTube IFrame API player, event logging, settings panel
  Topics.gs           Phase 3: Topics tab, public/private topics, Gemini topic suggestions, switching + starting the pipeline run
  Admin.gs            Phase 4: admin sign-in (password + emailed code), sessions, access log
  Setup.gs            FocusFeed menu: Setup, Gemini key, admin password, GitHub, Run … now, Open feed, Check setup, sandbox reminder
  Alerts.gs           daily pipeline check: emails you when a step failed or didn't run
pipeline/             Phase 2 jobs (Python 3.11+): python -m focusfeed {check|setup|seed|collect|score|build|compare|adopt}
  src/focusfeed/      config (reads the Settings tab), rules, youtube, collect, gemini, score, store, build (runs dbt), compare
  tests/              pytest, incl. parity tests that evaluate the real .gs files with Node
dbt/                  Phase 2 transformations: staging views, dim_videos, fct_events, feed, pipeline_daily,
                      viewing_daily, engagement_by_score; snapshots/ keeps video stats history (SCD2)
docs/phase2-setup.md  one-time Phase 2 setup, comparison and switch-over
airflow/              optional: the pipeline as an Airflow DAG (Docker, standalone), see airflow/README.md
  tests/test_dag.py   DAG integrity check, run in CI by .github/workflows/dag-check.yml
tests/gas.test.js     runs the real .gs files against in-memory fakes of Google services
.github/workflows/    deploy.yml (tests + clasp deploy), pipeline.yml (tests + the daily Phase 2 run), dag-check.yml
```

- Apps Script tests: `npm test` (Node 20 or later, no install needed).
- Phase 2 tests: `pip install -e "pipeline[dev]"`, then `python -m pytest pipeline`. This also builds the dbt project on DuckDB, so no Google account is needed.

Schema changes are **additive only**: add columns at the end; Setup (Phase 1) and `python -m focusfeed setup` (Phase 2) add them to existing tabs and tables as `NULLABLE`.

## Roadmap

- **Phase 1 (done):** collect → score → feed in Apps Script, the swipe web app, learning from likes and skips, a nightly `events` load, Lite mode on Google Sheets.
- **Phase 2 (done, November 2026):** Python + dbt on GitHub Actions for steps 1–3. Ran beside Phase 1 for four days, then took over on 18 November ([how it was checked](#validating-the-migration)).
- **Monitoring (done):** a Data Studio dashboard on `pipeline_daily` and the feed: runs, failures and rows written per day, and the feed with Gemini's reasons.
- **Airflow (December 2026):** the same pipeline as an Airflow DAG, run locally in Docker with service-account impersonation ([airflow/](airflow/README.md)).
- **Phase 3 (done, December 2026):** change topics from the app instead of the sheet: saved topics, a protected settings screen, Gemini-suggested search phrases and rules, and a pipeline run started from the phone ([plan and design](docs/phase3-plan.md)).
- **Phase 4 (in progress):** open the app to anyone with the link: admin sign-in and public/private topics (done), a feed per viewer with every topic in the feed (done), then topic requests with a queue for the YouTube quota and an email when a requested feed is ready ([plan](docs/phase4-plan.md)).
- **Finishing touches (done, December 2026):** video stats history as a dbt snapshot (SCD2), a daily email when the pipeline failed or didn't run, viewing marts and a "Viewing" dashboard page, and a DAG integrity check in CI.
- **Next:** for broad topics, a few Gemini-written multiple-choice questions that narrow the topic down before the first collect.

## License

[MIT](LICENSE)
