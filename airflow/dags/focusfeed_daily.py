"""
### FocusFeed daily pipeline: collect → score → build

The same three steps the GitHub Actions workflow runs (`python -m focusfeed …`), from their own
virtualenv inside the image, so Airflow's dependencies and dbt's never clash. The pipeline code
doesn't change: Airflow decides when each step runs, retries it, and keeps its logs.

- **collect**: YouTube searches → `raw_videos`. One retry at most, because each run spends
  YouTube quota (the job itself stops before the daily quota runs out).
- **score**: Gemini scores the new videos → `scored_videos`.
- **build**: dbt builds `feed` and the other models, updates the `snap_video_stats` snapshot,
  and runs its tests.

Like the GitHub workflow, *score* and *build* run even when the step before failed
(`trigger_rule="all_done"`): leftovers still get scored, and the feed is rebuilt from what there is.
Every step is idempotent, so a retry or a second run in a day never duplicates data.

Airflow judges a run by its last tasks, so `all_steps_ok` waits on all three steps: the run is
marked failed when any step failed, even though *score* and *build* carried on.

**Schedule:** none by default, so the DAG runs only when you trigger it and doesn't double up with
GitHub Actions. Set `FOCUSFEED_SCHEDULE` in `.env` to make Airflow the scheduler.
"""
from __future__ import annotations

import os
from datetime import datetime, timedelta

from airflow.providers.standard.operators.bash import BashOperator
from airflow.providers.standard.operators.empty import EmptyOperator
from airflow.sdk import DAG

PYTHON = os.environ.get("FOCUSFEED_PYTHON", "/opt/focusfeed/venv/bin/python")
SCHEDULE = os.environ.get("FOCUSFEED_SCHEDULE", "").strip() or None


def step(command: str, timeout_minutes: int, retries: int, trigger_rule: str = "all_success") -> BashOperator:
    """One pipeline command as a task. The environment (.env) is inherited by the command."""
    return BashOperator(
        task_id=command,
        bash_command=f"{PYTHON} -m focusfeed {command}",
        execution_timeout=timedelta(minutes=timeout_minutes),
        retries=retries,
        trigger_rule=trigger_rule,
    )


with DAG(
    dag_id="focusfeed_daily",
    description="Collect YouTube Shorts, score them with Gemini, build the feed with dbt",
    schedule=SCHEDULE,
    start_date=datetime(2026, 12, 1),
    catchup=False,
    max_active_runs=1,
    default_args={"owner": "focusfeed", "retry_delay": timedelta(minutes=5), "retry_exponential_backoff": True},
    tags=["focusfeed"],
    doc_md=__doc__,
):
    collect = step("collect", timeout_minutes=15, retries=1)
    score = step("score", timeout_minutes=35, retries=1, trigger_rule="all_done")
    build = step("build", timeout_minutes=10, retries=2, trigger_rule="all_done")

    all_steps_ok = EmptyOperator(task_id="all_steps_ok")  # default rule: every step succeeded

    collect >> score >> build
    [collect, score, build] >> all_steps_ok
