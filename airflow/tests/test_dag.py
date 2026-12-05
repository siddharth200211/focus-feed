"""DAG integrity check: the DAG file loads without errors and has the shape airflow/README.md
describes. A DAG that fails to import doesn't crash Airflow, it just disappears from the UI, so
this catches it before Docker ever starts. Runs in CI (.github/workflows/dag-check.yml) with the
same Airflow version as the image; skipped where Airflow isn't installed.
"""
from __future__ import annotations

import importlib.util
import os
import sys
import warnings
from datetime import timedelta
from pathlib import Path

import pytest

pytest.importorskip("airflow")

DAGS = Path(__file__).resolve().parents[1] / "dags"
DAG_FILE = DAGS / "focusfeed_daily.py"


def dagbag():
    try:
        from airflow.dag_processing.dagbag import DagBag
    except ImportError:  # older Airflow 3 releases
        from airflow.models.dagbag import DagBag
    return DagBag(dag_folder=str(DAGS))


def load_module(**env):
    """The DAG file as a fresh module, with these environment variables set while it loads."""
    old = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        spec = importlib.util.spec_from_file_location(f"focusfeed_daily_{len(env)}", DAG_FILE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


@pytest.fixture(scope="module")
def bag():
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        return dagbag()


@pytest.fixture(scope="module")
def dag(bag):
    return bag.dags["focusfeed_daily"]


def test_dag_files_import_without_errors(bag):
    assert bag.import_errors == {}
    assert sorted(bag.dags) == ["focusfeed_daily"]


def test_tasks_and_dependencies(dag):
    assert sorted(dag.task_ids) == ["all_steps_ok", "build", "collect", "score"]
    t = dag.task_dict
    assert t["collect"].downstream_task_ids == {"score", "all_steps_ok"}
    assert t["score"].downstream_task_ids == {"build", "all_steps_ok"}
    assert t["build"].downstream_task_ids == {"all_steps_ok"}
    assert t["all_steps_ok"].upstream_task_ids == {"collect", "score", "build"}
    assert [x.task_id for x in dag.topological_sort()][-1] == "all_steps_ok"


def test_failure_handling(dag):
    t = dag.task_dict
    # score and build carry on after a failure upstream; the final check fails the run instead
    assert {k: getattr(t[k].trigger_rule, "value", t[k].trigger_rule) for k in t} == {
        "collect": "all_success", "score": "all_done", "build": "all_done", "all_steps_ok": "all_success"}
    assert {k: t[k].retries for k in ("collect", "score", "build")} == {"collect": 1, "score": 1, "build": 2}
    assert {k: t[k].execution_timeout for k in ("collect", "score", "build")} == {
        "collect": timedelta(minutes=15), "score": timedelta(minutes=35), "build": timedelta(minutes=10)}
    assert all(t[k].retry_exponential_backoff for k in ("collect", "score", "build"))
    assert dag.max_active_runs == 1
    assert dag.catchup is False


def test_each_task_runs_the_pipeline_command(dag):
    for name in ("collect", "score", "build"):
        cmd = dag.task_dict[name].bash_command
        assert cmd.endswith(f" -m focusfeed {name}"), cmd


def test_no_schedule_unless_asked():
    assert load_module().SCHEDULE is None  # GitHub Actions stays the scheduler
    module = load_module(FOCUSFEED_SCHEDULE="15 9 * * *", FOCUSFEED_PYTHON="/venv/bin/python")
    assert module.SCHEDULE == "15 9 * * *"
    assert module.PYTHON == "/venv/bin/python"


def test_parsing_is_fast(bag):
    # The scheduler re-parses DAG files every few seconds: no network or heavy imports at the top.
    stats = {Path(s.file).name: s.duration for s in bag.dagbag_stats}
    seconds = stats["focusfeed_daily.py"]
    seconds = seconds.total_seconds() if hasattr(seconds, "total_seconds") else seconds
    assert seconds < 2, f"parsing took {seconds:.2f}s"


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
