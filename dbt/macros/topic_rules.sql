{#
  One row per topic the feed is built for, with that topic's own rules: prompt_version,
  min_score, min_published (oldest allowed publish time) and language. `python -m focusfeed build`
  passes them as var('topics'), one entry per row of the Topics tab. Without it (dbt run on its
  own, older callers), the single topic in the older vars is used.
#}
{% macro topic_rules() -%}
  {%- set topics = var('topics', none) -%}
  {%- if not topics -%}
    {%- set topics = [{'topic': var('topic'), 'prompt_version': var('prompt_version'), 'min_score': var('min_score'),
                       'min_published': var('min_published'), 'language': var('language')}] -%}
  {%- endif -%}
  {%- for t in topics %}
    select
        {{ focusfeed.lit(t['topic']) }} as topic,
        {{ focusfeed.lit(t['prompt_version']) }} as prompt_version,
        {{ t['min_score'] | int }} as min_score,
        {{ focusfeed.ts_lit(t['min_published']) }} as min_published,
        {{ focusfeed.lit(t['language'] or '') }} as language
    {%- if not loop.last %}
    union all{% endif %}
  {%- endfor %}
{%- endmacro %}
