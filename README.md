<img src="assets/icon-192.png" width="72" alt="FocusFeed icon">

# FocusFeed

**A Shorts feed that only teaches what you chose to learn.** Pick a topic, swipe like you would on YouTube Shorts, and every video in front of you has been scored by Gemini for how well it teaches that topic. No account needed to watch.

**Try it:** [open FocusFeed](https://script.google.com/macros/s/AKfycbyEXaE6XSO1M19Ysc5qvgzly9RCjulKhFxSiyHVWxOG5W5vvq1V7HGb8jA57TZDF77XuQ/exec) on your phone, or anywhere.

| The feed | Topics | Ask for a topic |
|---|---|---|
| <img src="docs/img/feed.png" width="240" alt="A video in the feed with Gemini's score and reason"> | <img src="docs/img/topics.png" width="240" alt="The list of topics"> | <img src="docs/img/ask.png" width="240" alt="Asking for a new topic"> |

<sub>Screens with sample data.</sub>

Under the hood it's a small data pipeline: a daily job collects Shorts from the YouTube Data API, Gemini scores each one, and dbt builds the feed in BigQuery. A mobile web app serves the feed and logs what you watch, like or skip, and that flows back into the ranking. It runs on free tiers, and anyone can run their own copy. [How it was built, phase by phase](docs/history.md).

## Using FocusFeed

**Watch.** Open the link. You start on the featured topic, best-scored videos first, one per screen, each with Gemini's score out of 10 and a one-line reason. Swipe up for the next one.

**Shape your feed.** **Like** a video you found useful; **Not for me** removes it for good (with Undo). Videos you've watched or skipped stay hidden for 14 days. Your likes, skips and longer watches move a channel up or down in *your* feed, and a video that several viewers liked or disliked moves a little for everyone. Gemini's score still leads.

**Switch topics.** The button at the top right opens the topic list. Tap **Watch** on any topic.

**Ask for your own topic.** Tap **+ Ask for a topic**, describe what you want to learn in plain words and give your email.

1. Gemini turns it into a topic, search phrases and scoring rules, and shows them to you. It only takes learning topics that suit a general audience. If a public topic already covers it, you're offered that one straight away.
2. The first time on a phone or computer, you confirm your email with a 6-digit code.
3. Your topic joins a queue. YouTube's search quota is limited, so new topics start one at a time, as quota allows, and some wait until the next day.
4. You get an email when your feed is ready. Your topic then appears under **My topics** in that browser. It stays private to you unless the owner makes it public.

**Add it to your home screen** for a full-screen app with the FocusFeed icon: Android Chrome → ⋮ → **Add to Home screen**. (iPhones show a generic tile, because Apps Script pages can't set the iOS icon.)

**Privacy.** Watching needs no sign-in. Each browser gets a random viewer ID so it has its own seen and liked lists; nothing personal is attached to it. An email address is only asked for when you request a topic, and it's used for the code and the "ready" email.

## For the owner

Signing in as admin is done from the topic list (**Admin sign-in**): your password, then a 6-digit code emailed to the Google account that owns the script. The device stays signed in for 30 days. As admin you can:

- **Add and edit topics.** Describe a topic and Gemini fills in the search phrases and scoring rules for you to check. Edit any topic's rules.
- **Choose what visitors see.** Topics start private. Tick **Visitors can watch this topic** to make one public, and **Feature** one public topic as the starting feed for new visitors.
- **Run the pipeline.** **Collect daily** makes a topic the one the daily run collects new videos for. **Set up this feed** runs the pipeline now for a topic that has no videos yet.
- **Manage visitors' requests.** **Visitors' requests** shows today's YouTube quota room and every request. Move one up, cancel it, run it again, or block an email.
- **See who did what.** Every sign-in step and every change is written to the **access_log** tab (time, who, what, result, device).

## How it works

```mermaid
flowchart LR
  YT[YouTube Data API] --> C([collect])
  C --> R[(raw_videos)]
  R --> S([score])
  GM[Gemini API] <--> S
  S --> SC[(scored_videos)]
  R --> B([dbt build])
  SC --> B
  TP[Topics tab] --> B
  B --> F[(feed: every topic)]
  B --> M[(marts: dim_videos · fct_events<br/>viewing_daily · visitors_daily<br/>engagement_by_score · pipeline_daily<br/>snap_video_stats)]
  F --> W[Web app]
  W --> ET[events tab]
  ET -->|hourly load| EV[(events)]
  EV --> B
  W -->|topic requests| Q[queue] -->|workflow_dispatch| C
```

Rounded boxes run in **GitHub Actions** (Python, then dbt) every day at 14:45 IST, and on demand for a new topic. Cylinders are **BigQuery** tables. The web app, the Settings and Topics tabs and the request queue live in **Google Apps Script** and a Google Sheet.

| Step | What happens |
|---|---|
| **Collect** | Searches YouTube for the topic (short, embeddable videos; the day's searches rotate through phrasings and sort orders) and fetches each video's duration, embeddability and stats. Stops early rather than go over the daily quota |
| **Score** | Gemini rates each new video 0–10 for how well it teaches the topic, 25 per call, with a one-line reason. Each video is scored once per set of rules, so the feed doesn't shift from day to day. The owner's likes and dislikes are passed as taste examples |
| **Build** | dbt builds the `feed` table for every topic in the Topics tab, each under its own rules (lowest score, maximum age, language), plus the marts below |
| **Show** | The web app reads the feed, ranks it for each viewer (Gemini's score, plus at most ±2 points from channels you like or skip and ±1 from other viewers' likes), and logs events. Events reach BigQuery every hour |
| **Requests** | A visitor's topic is queued in the sheet. Every 15 minutes the queue checks today's YouTube quota (10,000 units a day, reset at midnight Pacific, with room kept for the daily run) and starts the next request as a GitHub Actions run of the pipeline for that topic alone. When it finishes, the visitor gets an email |

What makes it more than a script:

- **dbt models with tests.** Staging views; an incremental `dim_videos` (merge with a lookback window for late rows); an incremental `fct_events`; the multi-topic `feed`; a `pipeline_daily` health table; `viewing_daily` and `engagement_by_score` for the owner's viewing (does a higher Gemini score mean a video you actually watch?); `visitors_daily` for everyone else. Data tests and source-freshness checks run on every daily build. CI runs the whole project on DuckDB with dbt unit tests.
- **History as a slowly changing dimension.** The `snap_video_stats` snapshot keeps one row per *change* in a video's views, likes, title or embeddability, with the period it was true (SCD type 2), so "how many views did it have on 1 December?" doesn't need every collection's rows.
- **One contract, two runners.** The same pipeline also runs entirely in Apps Script (no Google Cloud needed) and as an Airflow DAG. Parity tests run the real Apps Script files next to the Python and dbt code and require identical search plans, prompts, rows and feeds.
- **Alerts for silence, not just failures.** A daily check reads `pipeline_runs` and emails the owner when a step failed *or didn't run at all* in the last 26 hours, which catches a turned-off trigger or GitHub pausing a schedule.
- **Idempotent loads.** Raw data arrives through BigQuery batch load jobs whose job IDs come from run IDs, so a retried run can't load twice. Schema changes are additive only.
- **Resilient scoring.** Gemini calls fall back across models, step down settings a model rejects, honour `retryDelay` on rate limits, and retry overloads and timeouts.
- **Secure by default.** Admin sign-in uses a salted password hash plus an emailed code, with lockouts and rate limits. Pipeline jobs only run from the owner's menu, the script editor or the project's own triggers. GitHub Actions signs in to Google Cloud through Workload Identity Federation, with no key files; API keys live in GitHub secrets and Script Properties.
- **Cost guards.** Any dbt query that would scan over 1 GB is refused, the project has a 30 GB/day query quota and a budget alert, and the Gemini key sits in a project without billing. Typical cost: ₹0.

## Run your own copy

The simplest setup runs everything in Apps Script with a Google Sheet as storage, so it needs only a Google account. Add BigQuery and GitHub Actions when you want the full pipeline.

1. **Create the sheet and script.** Make a new Google Sheet, then open **Extensions → Apps Script**.
2. **Add the code.** Pick one way:
   - *Copy and paste:* in the editor, open **Project Settings** and tick *Show "appsscript.json"*. Paste [`apps-script/appsscript.json`](apps-script/appsscript.json), then each `.gs` file and `Index.html` from [`apps-script/`](apps-script) into a file with the same name. The manifest turns on the YouTube and BigQuery services. Change `timeZone` in it if you like: daily jobs run on that clock.
   - *clasp:* `npm i -g @google/clasp`, `clasp login`, copy `.clasp.json.example` to `.clasp.json`, paste your Script ID into it (**Project Settings → IDs**), then run `clasp push`.
3. **Run Setup.** Reload the sheet and choose **FocusFeed → Setup**. Approve the permissions and type your first topic. Setup creates the **Settings** and **Topics** tabs, the data tabs and the triggers.
4. **Add a Gemini key.** Create one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey), ideally in a Cloud project **with no billing**, so it can never cost money. Then **FocusFeed → Set Gemini API key…**. It's checked, then stored in Script Properties, never in the sheet or the code.
5. **Set the admin password.** **FocusFeed → Set admin password…** (at least 10 characters).
6. **(Optional) Use BigQuery.** In **Settings**, set `STORAGE` to `bigquery` and fill in `BQ_PROJECT_ID`, then run **Setup** again. It creates the dataset and tables. The free [sandbox](https://cloud.google.com/bigquery/docs/sandbox) works, but its tables expire after 60 days; Setup emails you 15 days before. Enable billing to keep them (the free tier still applies).
7. **Check it.** **FocusFeed → Check setup** shows which Google account the script runs as, and whether the settings, tabs or tables, YouTube API and Gemini key all work.
8. **Fill the feed.** Collect and score run daily on their own. To start now: **FocusFeed → Run collect now** (about a minute and 5,000 YouTube units), then **Run score now** (it shows the score spread plus the best and worst video).
9. **Deploy the web app.** **Deploy → New deployment → Web app**, *Execute as:* **Me**, *Who has access:* **Anyone**. Open the **/exec** link (or **FocusFeed → Open feed**) on your phone.
10. **(Optional) Python + dbt on GitHub Actions.** Follow [docs/phase2-setup.md](docs/phase2-setup.md) (about 20 minutes, needs billing on the BigQuery project), then set `PIPELINE` to `github` and run Setup. To let the app start runs, and to take visitors' topic requests, use **FocusFeed → Connect GitHub…** with a fine-grained token for this repository only, with one permission, **Actions: Read and write**.

> Keep the sheet, the script, the BigQuery project and the Gemini key on **one Google account**.

### Settings

Everything is set in the **Settings** tab; Setup adds new settings without overwriting yours. The topic rows (`TOPIC`, `SEARCH_TERMS`, `SCORING_GUIDANCE`, `MAX_VIDEO_AGE_DAYS`, `LANGUAGE_FILTER`, `MIN_SCORE`) are saved per topic in the **Topics** tab, and the app writes them for you. `TOPIC` in Settings is the topic the daily run collects for.

| Key | Default | Meaning |
|---|---|---|
| `TOPIC` | (asked on first Setup) | The daily topic |
| `SEARCH_TERMS` | | Extra search phrases, comma-separated. Blank builds searches from `TOPIC` |
| `SEARCH_LANGUAGE` | `en` | Language for YouTube search results |
| `SEARCHES_PER_DAY` | `50` | Searches in the daily run, 100 quota units each out of 10,000 a day. At 30, about two visitor topics fit in a day |
| `SETUP_SEARCHES` | `30` | Searches in the first run of a new topic |
| `COLLECT_HOUR` | `14` | Hour of the daily collect in Apps Script mode, in the script's time zone |
| `MIN_SCORE` | `7` | Lowest Gemini score (0–10) that reaches the feed |
| `MAX_VIDEO_AGE_DAYS` | `0` | Only videos from the last N days; 0 = any age |
| `LANGUAGE_FILTER` | | e.g. `en`: only videos in that language |
| `EXCLUDE_ADS` | `yes` | Videos that mainly advertise a course, app or discount score 2 or less |
| `SCORING_GUIDANCE` | | Your own rules for Gemini in plain words. Changing it re-scores every video once |
| `SCORE_BATCH_SIZE` | `25` | Videos per Gemini call |
| `GEMINI_MODEL` | `gemini-flash-latest` | The newest Flash model; put a model name here to pin one |
| `GEMINI_FALLBACK_MODELS` | `gemini-flash-lite-latest` | Tried in order when the main model is overloaded, rate-limited or out of quota. `none` turns fallback off |
| `APP_ICON_URL` | | A public https link to a square PNG, to replace the home-screen icon |
| `FEED_PAGE_SIZE` | `50` | Videos the web app loads at a time |
| `STORAGE` | `sheets` | `sheets` or `bigquery` |
| `LITE_MAX_ROWS` | `100000` | Sheets mode: row cap per data tab |
| `BQ_PROJECT_ID`, `BQ_DATASET`, `BQ_LOCATION` | `focus_feed`, `US` | BigQuery mode: project ID, dataset and its location |
| `PIPELINE` | `apps_script` | Who runs collect, score and build: `apps_script` or `github` |

### Quotas and cost

| Service | Free allowance | FocusFeed uses |
|---|---|---|
| YouTube Data API | 10,000 units a day | 100 per search: the daily run, plus about 3,000 for each new topic |
| Gemini API | Free tier on a no-billing project | About one call per 25 new videos |
| BigQuery | 10 GB storage and 1 TB queries a month | About 60 MB of queries a day |
| Apps Script | Consumer account limits | The web app, the hourly events load and the queue check every 15 minutes |
| GitHub Actions | Free for public repositories | One daily run of a few minutes, one run per new topic, and tests on each push |

### Deploy from GitHub (optional)

[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) runs the tests on every push and pull request, and on a push to `main` runs `clasp push`. In **Settings → Secrets and variables → Actions** add the secret `CLASPRC_JSON` (the contents of `~/.clasprc.json` after `clasp login`), the variable `SCRIPT_ID`, and optionally `DEPLOYMENT_ID` so each push also updates the web app. `CLASPRC_JSON` works like a password: if it leaks, remove **clasp – The Apps Script CLI** at [myaccount.google.com/connections](https://myaccount.google.com/connections) and log in again.

## Development

```text
apps-script/          the web app, Settings and Topics tabs, request queue, and the Apps Script runner
  Index.html          the swipe page: scroll-snap cards, YouTube player, events, topics, requests, admin screens
  Feed.gs             doGet, the feed for each viewer, events
  Learn.gs            per-viewer signals, channel and crowd ranking, taste examples, hourly events load
  Topics.gs           Topics tab, public/private/featured topics, Gemini topic suggestions, starting pipeline runs
  Requests.gs         visitors' topic requests: moderation, email codes, the queue and the quota, "ready" emails
  Admin.gs            admin sign-in (password + emailed code), sessions, access log
  Collect.gs, Score.gs, Gemini.gs, Pipeline.gs   the pipeline in Apps Script
  Config.gs, Schema.gs, SheetsStore.gs, BigQueryStore.gs, Setup.gs, Alerts.gs
pipeline/             Python 3.11+: python -m focusfeed {check|setup|seed|collect|score|build|compare|adopt}
  tests/              pytest, including parity tests that run the real .gs files with Node
dbt/                  staging, intermediate and mart models, tests and unit tests; snapshots/ for video stats history
airflow/              optional: the pipeline as an Airflow DAG in Docker
tests/gas.test.js     runs the real .gs files against in-memory fakes of Google services
docs/                 history.md, the phase plans, phase2-setup.md
.github/workflows/    pipeline.yml (tests + the daily and on-demand runs), deploy.yml (tests + clasp), dag-check.yml
```

- Apps Script tests: `npm test` (Node 20 or later, no install needed).
- Python and dbt tests: `pip install -e "pipeline[dev]"`, then `python -m pytest pipeline`. This builds the dbt project on DuckDB, so no Google account is needed.

Schema changes are **additive only**: add columns at the end; Setup and `python -m focusfeed setup` add them to existing tabs and tables.

## License

[MIT](LICENSE)
