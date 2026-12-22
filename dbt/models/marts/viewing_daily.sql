{{ config(materialized='table') }}
-- How you use the feed, per day (UTC) and topic: the "Viewing" page of the dashboard. Only the
-- owner's events; visitors are counted in visitors_daily.
-- Every video you scroll past is logged once, as watch (on screen 3 s or more), skip or error.
-- Likes and dislikes are net of their undo events.

with daily as (
    select
        cast(event_at as date) as view_date,
        topic,
        count(distinct session_id) as sessions,
        sum(case when event_type in ('watch', 'skip', 'error') then 1 else 0 end) as videos_shown,
        sum(case when event_type = 'watch' then 1 else 0 end) as watched,
        sum(case when event_type = 'skip' then 1 else 0 end) as skipped,
        sum(case when event_type = 'like' then 1 when event_type = 'unlike' then -1 else 0 end) as likes,
        sum(case when event_type = 'dislike' then 1 when event_type = 'undislike' then -1 else 0 end) as dislikes,
        sum(case when event_type = 'watch' then coalesce(watch_ms, 0) else 0 end) as watch_ms
    from {{ ref('fct_events') }}
    where is_owner
    group by cast(event_at as date), topic
)

select
    view_date,
    topic,
    sessions,
    videos_shown,
    watched,
    skipped,
    likes,
    dislikes,
    round(watch_ms / 60000.0, 1) as watch_minutes,
    case when videos_shown > 0 then round(watched * 1.0 / videos_shown, 3) end as watch_rate,
    case when watched > 0 then round(watch_ms / 1000.0 / watched, 1) end as avg_watch_sec
from daily
