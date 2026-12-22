{{ config(materialized='table') }}
-- Does Gemini's score predict what you actually watch? Watch rate and likes per score and topic,
-- from the owner's events only.
-- Each video counts with its newest score for that topic (any prompt version).

with latest_scores as (
    select topic, video_id, score
    from (
        select
            topic,
            video_id,
            score,
            row_number() over (partition by topic, video_id order by scored_at desc, run_id desc) as recency
        from {{ ref('stg_scored_videos') }}
        where score is not null
    ) as ranked
    where recency = 1
),

by_score as (
    select
        e.topic,
        s.score,
        count(distinct e.video_id) as videos,
        sum(case when e.event_type in ('watch', 'skip', 'error') then 1 else 0 end) as videos_shown,
        sum(case when e.event_type = 'watch' then 1 else 0 end) as watched,
        sum(case when e.event_type = 'like' then 1 when e.event_type = 'unlike' then -1 else 0 end) as likes,
        sum(case when e.event_type = 'dislike' then 1 when e.event_type = 'undislike' then -1 else 0 end) as dislikes,
        sum(case when e.event_type = 'watch' then coalesce(e.watch_ms, 0) else 0 end) as watch_ms
    from {{ ref('fct_events') }} as e
    join latest_scores as s
        on s.topic = e.topic and s.video_id = e.video_id
    where e.is_owner
    group by e.topic, s.score
)

select
    topic,
    score,
    videos,
    videos_shown,
    watched,
    likes,
    dislikes,
    case when videos_shown > 0 then round(watched * 1.0 / videos_shown, 3) end as watch_rate,
    case when watched > 0 then round(watch_ms / 1000.0 / watched, 1) end as avg_watch_sec
from by_score
