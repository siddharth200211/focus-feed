"""Step 3: dbt builds the feed (and the rest of the models) from the raw tables.

The Settings tab decides the rules, so they reach dbt as vars computed here: the same topic,
prompt version, minimum score, age limit and language that Score and the Apps Script use.
The feed is built for every topic in the Topics tab (var `topics`), each under its own rules,
so anyone watching the app can switch topics without a pipeline run.
The run is logged to pipeline_runs as step build_feed, like Phase 1's feed rebuild.
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path

from .collect import new_run_id
from .rules import iso, min_published, prompt_version
from .score import SHORTS_MAX_SEC

DBT_DIR = Path(os.environ.get("FOCUSFEED_DBT_DIR") or Path(__file__).resolve().parents[3] / "dbt")
FAILED = {"error", "fail", "runtime error"}


TOPIC_KEYS = ("TOPIC", "SEARCH_TERMS", "SCORING_GUIDANCE", "MAX_VIDEO_AGE_DAYS", "LANGUAGE_FILTER", "MIN_SCORE")


def topic_rule(cfg: dict, now: datetime | None = None) -> dict:
    return {
        "topic": cfg["TOPIC"],
        "prompt_version": prompt_version(cfg),
        "min_score": cfg["MIN_SCORE"],
        "min_published": min_published(cfg, now),
        "language": cfg["LANGUAGE_FILTER"],
    }


def dbt_vars(cfg: dict, now: datetime | None = None, topics: list[dict] | None = None) -> dict:
    """topics: one settings dict per topic to build (topic_configs); default: the Settings topic only."""
    return {
        **{k: v for k, v in topic_rule(cfg, now).items()},
        "max_duration_sec": SHORTS_MAX_SEC,
        "topics": [topic_rule(t, now) for t in (topics or [cfg])],
    }


def topic_config(cfg: dict, row: dict) -> tuple[dict, list[str]]:
    """The Settings tab with one Topics row's phrases, rules and filters (blank cells: the defaults)."""
    from .config import SETTINGS, coerce, validate

    kinds = {key: (default, kind) for key, default, kind, _ in SETTINGS}
    t = dict(cfg)
    for k in TOPIC_KEYS:
        default, kind = kinds[k]
        v = row.get(k)
        t[k] = coerce(kind, default if v is None or str(v).strip() == "" else v)
    t["TOPIC"] = str(row.get("TOPIC") or "").strip()
    return t, validate(t, TOPIC_KEYS)


def requested_topic(cfg: dict, rows: list[dict], name: str) -> dict:
    """Settings for a run started for one topic (FOCUSFEED_TOPIC: a visitor's request): that topic's
    row of the Topics tab, searched with SETUP_SEARCHES instead of SEARCHES_PER_DAY."""
    row = next((r for r in rows if str(r.get("TOPIC") or "").strip() == name.strip()), None)
    if row is None:
        raise SystemExit(f'There is no topic called "{name}" in the Topics tab.')
    t, errors = topic_config(cfg, row)
    if errors:
        raise SystemExit(f'The topic "{name}" needs fixing in the Topics tab: {" ".join(errors)}')
    t["SEARCHES_PER_DAY"] = cfg["SETUP_SEARCHES"]
    return t


def topic_configs(cfg: dict, rows: list[dict]) -> tuple[list[dict], list[str]]:
    """Settings for every topic in the Topics tab: the Settings tab with that topic's own phrases,
    rules and filters. The topic in Settings comes first and always uses Settings itself (the app
    keeps its Topics row in step). Rows that don't pass the Settings checks are skipped with a note."""
    out, notes, seen = [cfg], [], {cfg["TOPIC"]}
    for row in rows:
        name = str(row.get("TOPIC") or "").strip()
        if not name or name in seen:
            continue
        t, errors = topic_config(cfg, row)
        if errors:
            notes.append(f'topic "{name}" skipped: {" ".join(errors)}')
            continue
        seen.add(name)
        out.append(t)
    return out, notes


def dbt_args(command: list[str], cfg: dict, now: datetime | None = None, target: str = "prod",
             topics: list[dict] | None = None) -> list[str]:
    return [*command, "--project-dir", str(DBT_DIR), "--profiles-dir", str(DBT_DIR), "--target", target,
            "--vars", json.dumps(dbt_vars(cfg, now, topics))]


def dbt_env(cfg: dict) -> dict[str, str]:
    """What profiles.yml reads: where to build."""
    return {"FOCUSFEED_PROJECT": cfg["BQ_PROJECT_ID"], "FOCUSFEED_DATASET": cfg["BQ_DATASET"],
            "FOCUSFEED_LOCATION": cfg["BQ_LOCATION"]}


def results(res) -> list:
    """The node results of a dbtRunner call (empty when dbt failed before running anything)."""
    return list(getattr(getattr(res, "result", None), "results", None) or [])


def status(r) -> str:
    return str(getattr(r.status, "value", r.status)).lower()


def build(cfg: dict, store, runner=None, now: datetime | None = None, target: str = "prod",
          topics: list[dict] | None = None) -> dict:
    """dbt build (models + data tests; unit tests run in CI), then source freshness.
    topics: settings per topic (topic_configs); default: the Settings topic only."""
    if runner is None:
        from dbt.cli.main import dbtRunner

        runner = dbtRunner()
    now = now or datetime.now(timezone.utc)
    run = {"run_id": new_run_id(now), "step": "build_feed", "started_at": iso(now), "finished_at": None,
           "status": "ok", "rows_in": 0, "rows_out": 0, "quota_units": 0, "message": ""}
    out = {"run": run, "failed": [], "warned": [], "stale": [], "models": 0, "tests": 0, "mb_billed": 0.0,
           "feed_rows": None, "topics": [t["TOPIC"] for t in (topics or [cfg])]}
    os.environ.update(dbt_env(cfg))
    try:
        res = runner.invoke(dbt_args(["build", "--exclude-resource-type", "unit_test"], cfg, now, target, topics))
        for r in results(res):
            kind = str(getattr(r.node.resource_type, "value", r.node.resource_type))
            st = status(r)
            if kind in ("model", "snapshot"):  # snapshots are tables too (snap_video_stats)
                out["models"] += 1
                billed = getattr(r, "adapter_response", None) or {}
                out["mb_billed"] += (billed.get("bytes_billed") or 0) / 1e6
            elif kind == "test":
                out["tests"] += 1
            if st in FAILED:
                out["failed"].append(f"{r.node.name}: {str(r.message or st)[:200]}")
            elif st == "warn":
                out["warned"].append(r.node.name)
        if not res.success and not out["failed"]:
            out["failed"].append(f"dbt build: {res.exception or 'failed'}")
        run["rows_in"] = out["models"]

        fresh = runner.invoke(dbt_args(["source", "freshness"], cfg, now, target, topics))
        for r in results(fresh):
            st = status(r)
            if st != "pass":
                out["stale"].append(f"{getattr(r.node, 'name', '?')}: {st}")
        if not fresh.success and not out["stale"]:
            out["stale"].append(f"source freshness: {fresh.exception or 'failed'}")

        rows = store.query(f"-- focusfeed: feed size\nSELECT COUNT(*) AS n FROM `{store.ref('feed')}` WHERE topic = @topic",
                           {"topic": cfg["TOPIC"]})
        out["feed_rows"] = int(rows[0]["n"]) if rows else 0
        run["rows_out"] = out["feed_rows"]
    except Exception as e:  # noqa: BLE001 - logged below, then raised
        out["failed"].append(f"{type(e).__name__}: {e}")
    stale_errors = [s for s in out["stale"] if not s.endswith(": warn")]
    if out["failed"] or stale_errors:
        run["status"] = "error"
    notes = [f"dbt: {out['models']} models, {out['tests']} tests, {out['mb_billed']:.1f} MB billed; "
             f"{len(out['topics'])} {'topic' if len(out['topics']) == 1 else 'topics'}"]
    notes += [f"failed {x}" for x in out["failed"]] + [f"stale {x}" for x in out["stale"]]
    notes += [f"warning {x}" for x in out["warned"]]
    run["message"] = "; ".join(notes)[:1000]
    run["finished_at"] = iso(datetime.now(timezone.utc))
    store.log_run(run)
    return out


def summary(out: dict, cfg: dict) -> list[str]:
    run = out["run"]
    lines = []
    if out["feed_rows"] is not None:
        lines.append(f"Feed built: {out['feed_rows']:,} videos for {cfg['TOPIC']} in {cfg['BQ_DATASET']}.feed")
    if len(out.get("topics") or []) > 1:
        lines.append(f"Topics in the feed: {', '.join(out['topics'])}")
    lines.append(f"dbt: {out['models']} models and {out['tests']} data tests; {out['mb_billed']:.1f} MB billed by BigQuery")
    lines += [f"FAILED {x}" for x in out["failed"]]
    lines += [f"stale source {x}" for x in out["stale"]]
    lines += [f"warning {x}" for x in out["warned"]]
    lines.append(f"Run ID: {run['run_id']}")
    return lines
