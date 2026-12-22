{{ config(materialized='table', cluster_by=['topic']) }}
-- Videos ready to show in the web app, for every topic in the Topics tab, each under its own rules.
-- For one topic these are the same rows, columns and rules as buildFeedRows_ in apps-script/Feed.gs
-- (tests/test_dbt.py checks this). The web app reads this table by name, one topic at a time.

with rules as (
    {{ topic_rules() }}
)

select
    v.video_id,
    v.topic,
    v.title,
    v.channel_title,
    v.duration_sec,
    v.published_at,
    s.score,
    s.reason,
    v.first_seen_at,
    {{ dbt.current_timestamp() }} as built_at
from {{ ref('dim_videos') }} as v
join rules as r
    on r.topic = v.topic
join {{ ref('int_latest_scores') }} as s
    on s.topic = v.topic and s.video_id = v.video_id
where s.score >= r.min_score
  and v.embeddable
  and v.duration_sec between 1 and {{ var('max_duration_sec') | int }}
  and (v.published_at is null or v.published_at >= r.min_published)
  and (r.language = '' or v.language is null or starts_with(lower(v.language), r.language))
