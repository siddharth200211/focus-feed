-- The newest usable score for each video and topic, under that topic's current scoring rules
-- (prompt_version). Same logic as latest_score in apps-script/Feed.gs, for every topic at once.
with rules as (
    {{ topic_rules() }}
)

select topic, video_id, score, reason, model, scored_at, scored_by_python
from (
    select
        s.*,
        row_number() over (partition by s.topic, s.video_id order by s.scored_at desc, s.run_id desc) as score_rank
    from {{ ref('stg_scored_videos') }} as s
    join rules as r
        on r.topic = s.topic and r.prompt_version = s.prompt_version
    where s.score is not null
) as ranked
where score_rank = 1
