-- What YouTube last reported for each video collected recently, whatever the topic: the input of
-- the snap_video_stats snapshot. Videos not collected within lookback_days of the newest
-- collection are left out, so the snapshot simply keeps their last known version.
select video_id, title, channel_title, duration_sec, embeddable, view_count, like_count, observed_at
from (
    select
        video_id,
        title,
        channel_title,
        duration_sec,
        embeddable,
        view_count,
        like_count,
        collected_at as observed_at,
        row_number() over (partition by video_id order by collected_at desc, run_id desc) as recency
    from {{ ref('stg_raw_videos') }}
    where collected_at >= (
        select {{ focusfeed.ts_minus_days('max(collected_at)', var('lookback_days') | int) }}
        from {{ ref('stg_raw_videos') }}
    )
) as ranked
where recency = 1
