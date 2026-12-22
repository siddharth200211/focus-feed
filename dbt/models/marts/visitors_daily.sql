{{ config(materialized='table') }}
-- Visitors (anyone with the app's link, not the owner), per day (UTC) and topic: how many came,
-- how much they watched, and what they liked. A visitor is one browser (a random viewer_id).

with daily as (
    select
        cast(event_at as date) as view_date,
        topic,
        count(distinct viewer_id) as visitors,
        count(distinct session_id) as sessions,
        sum(case when event_type in ('watch', 'skip', 'error') then 1 else 0 end) as videos_shown,
        sum(case when event_type = 'watch' then 1 else 0 end) as watched,
        sum(case when event_type = 'like' then 1 when event_type = 'unlike' then -1 else 0 end) as likes,
        sum(case when event_type = 'dislike' then 1 when event_type = 'undislike' then -1 else 0 end) as dislikes,
        sum(case when event_type = 'watch' then coalesce(watch_ms, 0) else 0 end) as watch_ms
    from {{ ref('fct_events') }}
    where not is_owner
    group by cast(event_at as date), topic
)

select
    view_date,
    topic,
    visitors,
    sessions,
    videos_shown,
    watched,
    likes,
    dislikes,
    round(watch_ms / 60000.0, 1) as watch_minutes,
    case when videos_shown > 0 then round(watched * 1.0 / videos_shown, 3) end as watch_rate
from daily
