# FocusFeed on Airflow: the official Airflow image plus the FocusFeed pipeline (Python + dbt)
# in its own virtualenv, so Airflow's dependencies and dbt's never have to agree.
# Built by docker-compose.yml in this folder, with the repository root as the build context.
FROM apache/airflow:3.3.2-python3.12

USER root
RUN mkdir -p /opt/focusfeed && chown airflow:0 /opt/focusfeed
USER airflow

COPY --chown=airflow:0 pipeline /opt/focusfeed/pipeline
COPY --chown=airflow:0 dbt /opt/focusfeed/dbt

# The image sets PIP_USER=true for its own installs; a virtualenv needs it off.
RUN python -m venv /opt/focusfeed/venv \
 && PIP_USER=false /opt/focusfeed/venv/bin/pip install --no-cache-dir "/opt/focusfeed/pipeline[dbt]"

# dbt reads its project and profiles from here, and writes target/ and logs/ next to them.
ENV FOCUSFEED_DBT_DIR=/opt/focusfeed/dbt
