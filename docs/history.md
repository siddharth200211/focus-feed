# How FocusFeed was built

FocusFeed grew in phases. The [README](../README.md) describes the app as it is now; this page keeps the order things were built in, the switch from Apps Script to Python + dbt, and what's next.

## Phases

| Phase | When | What it added |
|---|---|---|
| **1** | Up to Nov 2026 | The whole pipeline in Google Apps Script: collect → score → feed, the swipe web app, learning from likes and skips, a nightly `events` load, and Lite mode on Google Sheets. Needs nothing but a Google account |
| **2** | Nov 2026 | Collect, score and the feed build moved to **Python + dbt on GitHub Actions**, against the same tables, settings and web app. Ran beside Phase 1 for four days, then took over on 18 November ([how it was checked](#validating-the-migration), [setup](phase2-setup.md)) |
| **Monitoring** | Nov 2026 | A Looker Studio dashboard on `pipeline_daily` and the feed: runs, failures and rows written per day, and the feed with Gemini's reasons |
| **Airflow** | Dec 2026 | The same three steps as an Airflow DAG, run locally in Docker with service-account impersonation ([airflow/](../airflow/README.md)). GitHub Actions stays the daily scheduler |
| **3** | Dec 2026 | Switching topics from the phone: saved topics behind admin sign-in, Gemini-suggested search phrases and scoring rules, and a pipeline run started from the app ([plan](phase3-plan.md)) |
| **Finishing touches** | Dec 2026 | Video stats history as a dbt snapshot (SCD type 2), a daily email when the pipeline failed or didn't run, viewing marts and a "Viewing" dashboard page, and a DAG integrity check in CI |
| **4** | Dec 2026 | Open to anyone with the link: admin sign-in with a password and an emailed code, an access log, public and private topics, a feed per viewer, crowd likes in the ranking, and topic requests from visitors with a queue that shares out the YouTube quota ([plan](phase4-plan.md)) |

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

## Next

- For broad topics, a few Gemini-written multiple-choice questions that narrow the topic down before the first collect.
