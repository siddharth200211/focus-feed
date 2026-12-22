-- Web app events, one row per event_id. A re-run load can land an event twice; the copy loaded
-- last wins. viewer_id: "owner" (or empty, for rows from before Phase 4) for the admin, otherwise a
-- random ID per visitor's browser.
select event_id, event_at, session_id, video_id, event_type, watch_ms, position, topic, loaded_at,
       coalesce(nullif(viewer_id, ''), 'owner') as viewer_id
from (
    select
        *,
        row_number() over (partition by event_id order by loaded_at desc nulls last) as copy_rank
    from {{ source('focusfeed', 'events') }}
) as ranked
where copy_rank = 1
