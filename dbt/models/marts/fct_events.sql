{{
  config(
    materialized='incremental',
    unique_key='event_id',
    incremental_strategy=('merge' if target.type == 'bigquery' else 'delete+insert'),
    partition_by=({'field': 'event_at', 'data_type': 'timestamp', 'granularity': 'day'} if target.type == 'bigquery' else none),
    cluster_by=['video_id'],
    on_schema_change='append_new_columns'
  )
}}
-- Every web app event once, with the video's channel for analysis by channel, and who it came
-- from: the owner, or a visitor (viewer_id is a random ID per browser, nothing personal).

select
    e.event_id,
    e.event_at,
    e.session_id,
    e.video_id,
    e.event_type,
    e.watch_ms,
    e.position,
    e.topic,
    v.channel_title,
    e.viewer_id,
    e.viewer_id = 'owner' as is_owner
from {{ ref('stg_events') }} as e
left join {{ ref('dim_videos') }} as v
    on v.video_id = e.video_id and v.topic = e.topic
{% if is_incremental() %}
{#- Rows built before a column existed get it as NULL (append_new_columns adds it to the table,
    not to old rows), so they are read again until filled in. A table that lacks the column
    altogether is rebuilt from every event. -#}
{%- set have = adapter.get_columns_in_relation(this) | map(attribute='name') | map('lower') | list %}
where e.event_at > {{ incremental_cutoff('event_at') }}
  {%- if 'viewer_id' in have and 'is_owner' in have %}
   or e.event_id in (select event_id from {{ this }} where viewer_id is null or is_owner is null)
  {%- else %}
   or true
  {%- endif %}
{% endif %}
