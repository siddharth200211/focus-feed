# FocusFeed on Airflow

The same pipeline, with a second orchestrator. GitHub Actions runs FocusFeed every day in the
cloud; this folder runs the same three steps as an **Airflow DAG** on your own computer, in Docker.

```text
collect ──▶ score ──▶ build
   │          │          │
   └──────────┴──────────┴──▶ all_steps_ok
```

| Task | Runs | Retries | Runs when |
|---|---|---|---|
| `collect` | `python -m focusfeed collect`: YouTube → `raw_videos` | 1 (each run spends YouTube quota) | always |
| `score` | `python -m focusfeed score`: Gemini → `scored_videos` | 1 | after collect, **even if it failed** (`all_done`) |
| `build` | `python -m focusfeed build`: dbt models and tests | 2 | after score, even if it failed (`all_done`) |
| `all_steps_ok` | nothing | | only if all three succeeded |

Retries wait 5 minutes, then longer each time (exponential backoff). Only one run at a time.
Airflow judges a run by its last tasks: `all_steps_ok` makes the run **failed** whenever any step
failed, even though score and build carried on.

The pipeline code is unchanged. The DAG only decides when each command runs, retries it and keeps
its logs. Every step is idempotent, so a retry or a second run on the same day never duplicates
data: the collect job checks the day's YouTube quota, and scoring skips videos already scored.

## One-time setup

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/) (on Windows, with the
WSL 2 backend) and the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), signed in
with `gcloud init` to the account that owns the FocusFeed project.

**1. Allow your account to act as the pipeline's service account.**
Cloud Console → IAM & Admin → Service Accounts → `focusfeed-pipeline` → **Principals with access**
→ **Grant access** → your account → role **Service Account Token Creator**.

**2. Sign in for the container, without a key file.**

```bash
gcloud auth application-default login --impersonate-service-account=focusfeed-pipeline@YOUR_PROJECT_ID.iam.gserviceaccount.com
```

This saves a sign-in that turns into short-lived tokens for the service account, in
`%APPDATA%\gcloud` on Windows (`~/.config/gcloud` on macOS and Linux). Docker mounts that folder
read-only. The DAG then runs as the same service account GitHub Actions uses, with the same
limited roles (BigQuery jobs and data, read-only on the sheet).

**3. Fill in your settings.** In this folder, copy `.env.example` to `.env` and fill it in:

| Key | Where to find it |
|---|---|
| `GCP_PROJECT_ID` | your project ID |
| `SHEET_ID` | the long part of the sheet's URL, between `/d/` and `/edit` |
| `BQ_DATASET` | `focus_feed` |
| `YOUTUBE_API_KEY` | Cloud Console → APIs & Services → Credentials → your key → **Show key** |
| `GEMINI_API_KEY` | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) → copy your key |

`.env` is git-ignored. Type the keys only into this file.

**4. Start Airflow.** From this folder:

```bash
docker compose up --build -d
```

The first build takes a few minutes. Then open **http://localhost:8080** (no login: the port only
listens on your computer).

**5. Run the DAG.** Open `focusfeed_daily`, switch it on with the toggle (new DAGs start paused),
then press **Trigger**. Watch it in the **Graph** view; click a task, then **Logs**, to read the
same output the GitHub workflow prints.

## Everyday use

| To… | Run (in this folder) |
|---|---|
| start / stop | `docker compose up -d` / `docker compose down` |
| follow Airflow's own logs | `docker compose logs -f` |
| use the Airflow command line | `docker compose exec airflow bash`, then e.g. `airflow dags list` |
| use new pipeline code (after a `git pull`) | `docker compose up --build -d` |
| start again from an empty Airflow | `docker compose down -v` (deletes run history, not your data) |

Changes to `dags/focusfeed_daily.py` are picked up without a rebuild: the folder is mounted.

**Schedule.** The DAG has no schedule by default, so it runs only when you trigger it and doesn't
double up with GitHub Actions. To make Airflow the scheduler, set `FOCUSFEED_SCHEDULE=15 9 * * *`
in `.env` (UTC), run `docker compose up -d`, and turn off the GitHub schedule. Airflow only runs
while your computer and Docker are on, which is why GitHub Actions stays the default.

## What's inside the container

The Docker setup does what you would do by hand on a Linux server. Knowing these steps helps in
interviews:

```bash
# Airflow, pinned with the project's constraints file so its dependencies match a tested set
python -m venv ~/airflow-venv
~/airflow-venv/bin/pip install "apache-airflow==3.3.2" \
  --constraint https://raw.githubusercontent.com/apache/airflow/constraints-3.3.2/constraints-3.12.txt
export AIRFLOW_HOME=~/airflow           # config, metadata database (SQLite here) and logs
airflow db migrate                      # creates or upgrades the metadata database
airflow standalone                      # scheduler + API server and UI + DAG processor + triggerer

# The pipeline in its own virtualenv, so Airflow's and dbt's dependencies never clash
python -m venv /opt/focusfeed/venv
/opt/focusfeed/venv/bin/pip install "./pipeline[dbt]"
```

`airflow standalone` is the one-machine setup for development. A production Airflow runs the
scheduler, API server, DAG processor and workers as separate services, with Postgres or MySQL
instead of SQLite (Airflow's own `docker-compose.yaml`, Kubernetes, or a managed service such as
Cloud Composer).

Useful commands inside the container (`docker compose exec airflow bash`):

```bash
airflow dags list                       # DAGs Airflow found
airflow dags list-import-errors         # why a DAG file didn't load
airflow tasks list focusfeed_daily      # its tasks
airflow dags test focusfeed_daily       # one full run in the foreground, without the scheduler (real run!)
airflow config get-value core executor  # LocalExecutor in standalone mode
```

## GitHub Actions or Airflow?

| | GitHub Actions (default) | Airflow (this folder) |
|---|---|---|
| Runs on | GitHub's servers, free for public repos | your computer, while Docker is on |
| Sign-in to Google | Workload Identity Federation | service-account impersonation |
| Steps | a workflow with three steps | a DAG with three tasks and a final check |
| Retries | the pipeline's own (Gemini, quotas) | those, plus Airflow's task retries with backoff |
| Rerun one step | rerun the workflow with one command | **Clear** a single task in the UI |
| History | workflow runs and their logs | runs, task durations, logs, Gantt and Graph views |
| Grows into | not much more | many DAGs, sensors, backfills, pools |

## Tested in CI

`tests/test_dag.py` loads `dags/` with Airflow's own `DagBag`, on the same Airflow and Python
versions as the image, and checks there are no import errors, the four tasks and their
dependencies, the retries, timeouts and trigger rules, that each task runs the right
`python -m focusfeed` command, that there's no schedule unless `FOCUSFEED_SCHEDULE` is set, and
that the file parses in under 2 seconds. `.github/workflows/dag-check.yml` runs it on every push
that touches `airflow/`. To run it yourself, install Airflow in a virtualenv as in "What's inside
the container", add `pytest`, then run `python -m pytest airflow/tests` from the repository root.

## When something goes wrong

| Message | Fix |
|---|---|
| `env file … .env not found` | Step 3: create `.env` in this folder. |
| `Permission 'iam.serviceAccounts.getAccessToken' denied` | Step 1, then wait a minute for the role to apply. |
| `File … application_default_credentials.json was not found` | Step 2, then `docker compose up -d` again. |
| `… is the dataset the Apps Script writes to, and PIPELINE in Settings is still apps_script` | In the sheet, set `PIPELINE` to `github` and run Setup (docs/phase2-setup.md, step 9). |
| Port 8080 is already in use | In `docker-compose.yml`, change `127.0.0.1:8080:8080` to e.g. `127.0.0.1:8081:8080`. |
