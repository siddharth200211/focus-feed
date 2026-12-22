/**
 * Topics.gs — saved topics, and the settings screen inside the web app (Phase 3).
 *
 *  Topics tab  one row per topic you have set up: its search phrases, scoring rules and filters.
 *              The row of the topic you're watching always mirrors the Settings tab, which stays
 *              the one place both pipelines read.
 *  Switching   copies a topic's row into Settings, then starts a pipeline run so the feed follows:
 *              in GitHub Actions when PIPELINE = github (FocusFeed → Connect GitHub…), otherwise
 *              as one-off Apps Script jobs. A topic that already has scores under the same rules
 *              only needs its feed rebuilt; a new one is collected and scored first.
 *  Admin       every settings call needs an admin session (Admin.gs): the admin password, then a
 *              code emailed to the owner. Each change is written to the access_log tab.
 *  Visibility  each topic is public (visitors can watch it) or private (only a signed-in admin
 *              sees it). Topics start private. One public topic can be featured: new visitors
 *              start there.
 *  Watching    the feed holds every topic (Phase 4), so each viewer picks what to watch without
 *              a pipeline run. Settings → TOPIC is the topic the daily pipeline collects for.
 *  Suggest     Gemini turns a plain description ("SQL window functions and CTEs for interviews")
 *              into a topic, search phrases and scoring rules, which you edit before saving.
 */
const TOPICS_TAB = 'Topics';
const TOPIC_KEYS = ['TOPIC', 'SEARCH_TERMS', 'SCORING_GUIDANCE', 'MAX_VIDEO_AGE_DAYS', 'LANGUAGE_FILTER', 'MIN_SCORE'];
const TOPICS_HEADER = TOPIC_KEYS.concat(['description', 'last_used_at', 'visibility', 'featured', 'owner']);
const TOPIC_LABELS = {
  TOPIC: 'Topic', SEARCH_TERMS: 'Search phrases', SCORING_GUIDANCE: 'Rules',
  MAX_VIDEO_AGE_DAYS: 'Video age', LANGUAGE_FILTER: 'Language', MIN_SCORE: 'Minimum score',
};
const GITHUB_REPO_PROP = 'GITHUB_REPO';
const GITHUB_TOKEN_PROP = 'GITHUB_TOKEN';
const GITHUB_API = 'https://api.github.com';
const GITHUB_WORKFLOW = 'pipeline.yml';
// Step names in .github/workflows/pipeline.yml → the steps the app shows.
const GITHUB_STEPS = { 'Collect': 'collect', 'Score': 'score', 'Build feed (dbt)': 'build' };

const TOPIC_SUGGEST_PROMPT = [
  'You set up a study feed of YouTube Shorts for one learner. From their description, fill in:',
  '- topic: the subject in 2 to 6 words, the way people search for it on YouTube (e.g. "SQL window functions"). It is also the main search phrase.',
  '- search_terms: 5 to 8 more YouTube search phrases that find short lessons on this subject, 2 to 6 words each, no hashtags or quotes. Cover the sub-topics the learner named.',
  '- guidance: 1 to 3 plain sentences for the person who scores each video: what this learner wants, and what to reject. Under 400 characters.',
  '- max_video_age_days: 0, unless the subject changes quickly or the learner asks for recent videos (then 365 or 730).',
  '- language: a two-letter language code only if the learner names a language, otherwise an empty string.',
].join('\n');
const TOPIC_SUGGEST_SCHEMA = {
  type: 'OBJECT',
  properties: {
    topic: { type: 'STRING' },
    search_terms: { type: 'ARRAY', items: { type: 'STRING' } },
    guidance: { type: 'STRING' },
    max_video_age_days: { type: 'INTEGER' },
    language: { type: 'STRING' },
  },
  required: ['topic', 'search_terms', 'guidance', 'max_video_age_days', 'language'],
};

/* ---------- called by the web app (every call needs an admin session) ---------- */

/** The settings screen: saved topics (the one showing now first), and what the screen can do. */
function getSettingsPage(req) {
  req = req || {};
  requireAdmin_(req.token);
  const ss = getSpreadsheet_();
  const cfg = readSettings_(ss);
  const sh = ensureTopicsTab_(ss, cfg).sh;
  const props = PropertiesService.getScriptProperties();
  let feedCounts = {};
  try { feedCounts = feedCounts_(cfg, ss); } catch (e) { feedCounts = null; } // unknown: the page offers every action
  return {
    active: cfg.TOPIC,
    feedCounts,
    pipeline: cfg.PIPELINE,
    github: !!(props.getProperty(GITHUB_REPO_PROP) && props.getProperty(GITHUB_TOKEN_PROP)),
    aiHelp: !!props.getProperty(GEMINI_KEY_PROP),
    languages: LANGUAGE_NAMES,
    topics: readTopics_(sh).map(t => topicView_(t, cfg.TOPIC))
      .sort((a, b) => (Number(b.active) - Number(a.active)) || String(b.last_used_at).localeCompare(String(a.last_used_at))),
  };
}

/** Gemini's suggestion for a new topic from a plain description; nothing is saved. */
function suggestTopic(req) {
  req = req || {};
  requireAdmin_(req.token);
  const description = String(req.description || '').replace(/\s+/g, ' ').trim();
  if (description.length < 3) throw new Error('Describe what you want to learn in a few words first.');
  if (description.length > 400) throw new Error('Keep the description under 400 characters.');
  const cfg = readSettings_(getSpreadsheet_());
  const models = [cfg.GEMINI_MODEL].concat(cfg.GEMINI_FALLBACK_MODELS.filter(m => m.toLowerCase() !== 'none' && m !== cfg.GEMINI_MODEL));
  let last = null;
  for (let i = 0; i < models.length; i++) {
    try {
      const res = geminiJson_({
        model: models[i], system: TOPIC_SUGGEST_PROMPT, user: description, schema: TOPIC_SUGGEST_SCHEMA,
        maxAttempts: 2, quickSwitch: i < models.length - 1, noThinking: true, deadline: Date.now() + 40 * 1000,
      });
      return cleanSuggestion_(res.data);
    } catch (e) {
      last = e;
      if (['rate_limit', 'server', 'daily_quota', 'not_found', 'output'].indexOf(e.kind) === -1) break;
    }
  }
  throw new Error(`Gemini couldn't suggest anything just now (${last ? last.message : 'no model set'}). Try again in a minute, or fill in the fields yourself.`);
}

/**
 * Saves a new or edited topic. req = { token, topic: {...}, original: name before editing, apply }.
 * With apply (or when editing the topic showing now) it also switches to it.
 */
function saveTopic(req) {
  req = req || {};
  requireAdmin_(req.token);
  return withSettingsLock_(() => {
    const ss = getSpreadsheet_();
    const cfg = readSettings_(ss);
    const sh = ensureTopicsTab_(ss, cfg).sh;
    const clean = cleanTopic_(req.topic);
    if (clean.errors.length) throw new Error(clean.errors.join(' '));
    const t = clean.topic;
    const topics = readTopics_(sh);
    const original = req.original ? topics.find(x => String(x.TOPIC) === String(req.original)) : null;
    if (req.original && !original) throw new Error(`There's no saved topic called "${req.original}".`);
    const clash = topics.find(x => x !== original && String(x.TOPIC).toLowerCase() === t.TOPIC.toLowerCase());
    if (clash) throw new Error(`You already have a topic called "${clash.TOPIC}".`);
    const wasShowing = !!original && String(original.TOPIC) === cfg.TOPIC;
    // Only a change to the topic's rules or phrases needs the feed rebuilt (not visibility or the description).
    const rulesChanged = !original || TOPIC_KEYS.some(k => String(original[k]) !== String(t[k]));
    writeTopicRow_(sh, Object.assign({ last_used_at: '' }, original || {}, t));
    if (t.featured) {
      readTopics_(sh).filter(x => String(x.TOPIC).trim() !== t.TOPIC && x.featured)
        .forEach(x => writeTopicRow_(sh, Object.assign({}, x, { featured: '' }))); // one featured topic at a time
    }
    logAccess_('admin', `${original ? 'edited' : 'added'} topic "${t.TOPIC}" (${t.visibility}${t.featured ? ', featured' : ''})`, 'ok', req.device);
    if (req.apply || (wasShowing && rulesChanged)) return Object.assign({ saved: t.TOPIC }, applyTopicInner_(ss, t.TOPIC, { synced: true }));
    return { saved: t.TOPIC, started: false };
  });
}

/** Switches the feed to a saved topic. req = { token, topic }. */
function applyTopic(req) {
  req = req || {};
  requireAdmin_(req.token);
  return withSettingsLock_(() => {
    const res = applyTopicInner_(getSpreadsheet_(), String(req.topic || ''), {});
    logAccess_('admin', `switched to "${res.topic}"`, res.started ? 'run started' : 'saved', req.device);
    return res;
  });
}

/** Collects, scores and rebuilds the topic showing now (uses about half a day's YouTube quota). */
function collectNow(req) {
  req = req || {};
  requireAdmin_(req.token);
  return withSettingsLock_(() => {
    const ss = getSpreadsheet_();
    const res = applyTopicInner_(ss, readSettings_(ss).TOPIC, { refresh: true });
    logAccess_('admin', `new videos for "${res.topic}"`, res.started ? 'run started' : 'saved', req.device);
    return res;
  });
}

/** Removes a saved topic (not the one showing now). Its videos and scores stay in storage. */
function deleteTopic(req) {
  req = req || {};
  requireAdmin_(req.token);
  return withSettingsLock_(() => {
    const ss = getSpreadsheet_();
    const cfg = readSettings_(ss);
    const sh = ensureTopicsTab_(ss, cfg).sh;
    const t = readTopics_(sh).find(x => String(x.TOPIC) === String(req.topic));
    if (!t) throw new Error(`There's no saved topic called "${req.topic}".`);
    if (String(t.TOPIC) === cfg.TOPIC) throw new Error("You can't delete the topic showing now. Switch to another topic first.");
    sh.deleteRows(t.row, 1);
    logAccess_('admin', `deleted topic "${t.TOPIC}"`, 'ok', req.device);
    return { deleted: String(t.TOPIC) };
  });
}

/**
 * Progress of the run a switch started. req = { token, since, mode, command }.
 * Returns { state: queued | running | done | failed, step: collect | score | build | null, url }.
 */
function getRunStatus(req) {
  req = req || {};
  requireAdmin_(req.token);
  const since = Date.parse(req.since);
  if (!since) throw new Error('There is no run to check.');
  return req.mode === 'apps_script' ? scriptRunStatus_(since, req.command) : githubRunStatus_(since);
}

/* ---------- switching ---------- */

function applyTopicInner_(ss, name, opts) {
  const cfg = readSettings_(ss);
  // Saves edits made in the Settings tab to the topic showing now before switching away,
  // unless the caller has just written that row from the app.
  const sh = ensureTopicsTab_(ss, opts.synced ? null : cfg).sh;
  const t = readTopics_(sh).find(x => String(x.TOPIC).trim() === name);
  if (!t) throw new Error(`There's no saved topic called "${name}".`);
  const next = Object.assign({}, cfg);
  TOPIC_KEYS.forEach(k => {
    const s = settingDef_(k);
    next[k] = coerceSetting_(s, t[k] === '' || t[k] === null || t[k] === undefined ? s.def : t[k]);
  });
  const errors = validateSettings_(next);
  if (errors.length) throw new Error('This topic has a setting that needs fixing: ' + errors.join(' '));
  TOPIC_KEYS.forEach(k => writeSetting_(ss, k, k === 'SEARCH_TERMS' ? next.SEARCH_TERMS.join(', ') : next[k]));
  writeTopicRow_(sh, Object.assign({}, t, { last_used_at: new Date().toISOString() }));

  // A topic with scores under these rules only needs its feed rebuilt: no searches, no Gemini calls.
  let command = 'daily';
  if (!opts.refresh) {
    try { command = topicHasScores_(next) ? 'build' : 'daily'; } catch (e) { command = 'daily'; }
  }
  SpreadsheetApp.flush(); // the pipeline reads the Settings tab as soon as it starts
  const since = new Date().toISOString();
  const run = next.PIPELINE === 'github' ? startGithubRun_(command) : startScriptRun_(command);
  return Object.assign({ topic: next.TOPIC, command, since }, run);
}

function topicHasScores_(cfg) {
  const pv = promptVersion_(cfg);
  if (cfg.STORAGE === 'bigquery') {
    const rows = bqQuery_(cfg, `-- focusfeed: topic has scores
SELECT COUNT(*) AS n
FROM \`${cfg.BQ_PROJECT_ID}.${cfg.BQ_DATASET}.scored_videos\`
WHERE topic = @topic AND prompt_version = @prompt_version AND score IS NOT NULL`, { topic: cfg.TOPIC, prompt_version: pv });
    return Number(rows[0] && rows[0].n) > 0;
  }
  return sheetsReadTable_(getSpreadsheet_(), 'scored_videos')
    .some(r => r.topic === cfg.TOPIC && r.prompt_version === pv && r.score !== null);
}

/** Phase 2: starts the Pipeline workflow in GitHub Actions with workflow_dispatch (extra: more inputs, e.g. a request's topic). */
function startGithubRun_(command, extra) {
  const props = PropertiesService.getScriptProperties();
  const repo = props.getProperty(GITHUB_REPO_PROP);
  const token = props.getProperty(GITHUB_TOKEN_PROP);
  if (!repo || !token) {
    return { mode: 'github', started: false,
      message: 'Saved. The feed switches after the next daily run in GitHub Actions. To switch right away, connect GitHub in the sheet: FocusFeed → Connect GitHub…' };
  }
  const res = githubFetch_('post', `/repos/${repo}/actions/workflows/${GITHUB_WORKFLOW}/dispatches`,
    { ref: props.getProperty('GITHUB_REF') || 'main', inputs: Object.assign({ command }, extra || {}) }, token);
  if (res.code !== 204 && res.code !== 200) {
    return { mode: 'github', started: false, message: 'Saved, but the pipeline run did not start. ' + githubProblem_(res, repo) };
  }
  return { mode: 'github', started: true };
}

/** Phase 1: the same steps as one-off Apps Script jobs: collect, then score (which also rebuilds the feed). */
function startScriptRun_(command) {
  ['topicCollect', 'topicScore', 'topicBuild'].forEach(deleteTriggersFor_);
  ScriptApp.newTrigger(command === 'build' ? 'topicBuild' : 'topicCollect').timeBased().after(30 * 1000).create();
  return { mode: 'apps_script', started: true };
}

function topicCollect(e) {
  if (!trustedCaller_(e)) return refused_('topicCollect');
  deleteTriggersFor_('topicCollect');
  try {
    runCollect_();
  } finally {
    ScriptApp.newTrigger('topicScore').timeBased().after(30 * 1000).create(); // score what was found, even after an error
  }
}
function topicScore(e) {
  if (!trustedCaller_(e)) return refused_('topicScore');
  deleteTriggersFor_('topicScore');
  runScore_();
}
function topicBuild(e) {
  if (!trustedCaller_(e)) return refused_('topicBuild');
  deleteTriggersFor_('topicBuild');
  runBuildFeed_();
}

function githubRunStatus_(since) {
  const props = PropertiesService.getScriptProperties();
  const repo = props.getProperty(GITHUB_REPO_PROP);
  const token = props.getProperty(GITHUB_TOKEN_PROP);
  if (!repo || !token) return { state: 'unknown', step: null };
  const runs = githubFetch_('get', `/repos/${repo}/actions/workflows/${GITHUB_WORKFLOW}/runs?event=workflow_dispatch&per_page=10`, null, token);
  if (runs.code !== 200) throw new Error(githubProblem_(runs, repo));
  // The run this switch started: the first one created after it (a minute's leeway for clocks).
  const run = ((runs.data && runs.data.workflow_runs) || [])
    .filter(r => Date.parse(r.created_at) >= since - 60 * 1000)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
  if (!run) return { state: 'queued', step: null };
  const out = {
    state: run.status === 'completed' ? (run.conclusion === 'success' ? 'done' : 'failed') : run.status === 'in_progress' ? 'running' : 'queued',
    step: null,
    url: run.html_url,
  };
  if (out.state !== 'queued') {
    const jobs = githubFetch_('get', `/repos/${repo}/actions/runs/${run.id}/jobs`, null, token);
    const steps = jobs.code === 200 ? ((jobs.data && jobs.data.jobs) || []).reduce((all, j) => all.concat(j.steps || []), []) : [];
    const ours = steps.filter(s => GITHUB_STEPS[s.name]);
    const failed = ours.find(s => s.conclusion === 'failure');
    const current = ours.find(s => s.status === 'in_progress') || ours.filter(s => s.status === 'completed' && s.conclusion !== 'skipped').pop();
    const pick = out.state === 'failed' && failed ? failed : current;
    if (pick) out.step = GITHUB_STEPS[pick.name];
  }
  return out;
}

function scriptRunStatus_(since, command) {
  const after = step => { const r = lastRun_(step); return r && Date.parse(r.at) >= since ? r : null; };
  const build = after('build_feed');
  if (build) return { state: build.status === 'ok' ? 'done' : 'failed', step: 'build' };
  if (command === 'build') return { state: 'running', step: 'build' };
  if (after('score')) return { state: 'running', step: 'build' };
  if (after('collect')) return { state: 'running', step: 'score' };
  return { state: 'running', step: 'collect' };
}

/* ---------- the Topics tab ---------- */

/** Creates the tab if needed and keeps the row of the topic showing now in step with Settings. */
function ensureTopicsTab_(ss, cfg) {
  let sh = ss.getSheetByName(TOPICS_TAB);
  const created = !sh;
  if (created) {
    const settings = ss.getSheets().findIndex(x => x.getName() === SETTINGS_TAB);
    sh = ss.insertSheet(TOPICS_TAB, settings + 1); // right after Settings
    sh.getRange(1, 1, 1, TOPICS_HEADER.length).setValues([TOPICS_HEADER]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange(2, 1, sh.getMaxRows() - 1, TOPICS_HEADER.length).setNumberFormat('@'); // plain text, no date guessing
  } else {
    // Older tabs lack the newer columns (visibility): they are added on the right, so rows stay put.
    const head = sh.getRange(1, 1, 1, TOPICS_HEADER.length).getValues()[0].map(String);
    if (head.join('\u0001') !== TOPICS_HEADER.join('\u0001')) {
      sh.getRange(1, 1, 1, TOPICS_HEADER.length).setValues([TOPICS_HEADER]).setFontWeight('bold');
    }
  }
  if (cfg && cfg.TOPIC) {
    const current = topicFromSettings_(cfg);
    const row = readTopics_(sh).find(t => String(t.TOPIC).trim() === cfg.TOPIC);
    if (!row || TOPIC_KEYS.some(k => String(row[k]) !== String(current[k]))) {
      writeTopicRow_(sh, Object.assign({ last_used_at: new Date().toISOString() }, row || {}, current));
    }
  }
  return { sh, created };
}

function readTopics_(sh) {
  const n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, TOPICS_HEADER.length).getValues()
    .map((r, i) => {
      const t = { row: i + 2 };
      TOPICS_HEADER.forEach((h, j) => { t[h] = r[j]; });
      return t;
    })
    .filter(t => String(t.TOPIC).trim() !== '');
}

function writeTopicRow_(sh, t) {
  const row = t.row || Math.max(sh.getLastRow(), 1) + 1;
  sh.getRange(row, 1, 1, TOPICS_HEADER.length)
    .setValues([TOPICS_HEADER.map(h => (t[h] === undefined || t[h] === null ? '' : String(t[h])))]);
  return row;
}

function topicFromSettings_(cfg) {
  return {
    TOPIC: cfg.TOPIC, SEARCH_TERMS: cfg.SEARCH_TERMS.join(', '), SCORING_GUIDANCE: cfg.SCORING_GUIDANCE,
    MAX_VIDEO_AGE_DAYS: cfg.MAX_VIDEO_AGE_DAYS, LANGUAGE_FILTER: cfg.LANGUAGE_FILTER, MIN_SCORE: cfg.MIN_SCORE,
  };
}

/** What the page gets for one topic (typed, search phrases as a list). */
function topicView_(t, showing) {
  return {
    TOPIC: String(t.TOPIC),
    SEARCH_TERMS: String(t.SEARCH_TERMS || '').split(/[,\n]/).map(s => s.trim()).filter(Boolean),
    SCORING_GUIDANCE: String(t.SCORING_GUIDANCE || ''),
    MAX_VIDEO_AGE_DAYS: Number(t.MAX_VIDEO_AGE_DAYS) || 0,
    LANGUAGE_FILTER: String(t.LANGUAGE_FILTER || ''),
    MIN_SCORE: t.MIN_SCORE === '' || t.MIN_SCORE === null || t.MIN_SCORE === undefined ? 7 : Number(t.MIN_SCORE),
    description: String(t.description || ''),
    last_used_at: String(t.last_used_at || ''),
    visibility: visibilityOf_(t),
    featured: isFeatured_(t),
    owner: String(t.owner || ''),
    active: String(t.TOPIC) === showing,
  };
}

function settingDef_(key) {
  return SETTINGS.find(s => s.key === key);
}

/** public or private. A blank cell (rows from before Phase 4) counts as private. */
function visibilityOf_(t) {
  return String((t && t.visibility) || '').trim().toLowerCase() === 'public' ? 'public' : 'private';
}

/** Can visitors (no admin session) watch this topic? Only when its Topics row says public. */
function topicIsPublic_(ss, name) {
  const sh = ss.getSheetByName(TOPICS_TAB);
  if (!sh || !name) return false;
  const t = readTopics_(sh).find(x => String(x.TOPIC).trim() === String(name).trim());
  return !!t && visibilityOf_(t) === 'public';
}

function isFeatured_(t) {
  return visibilityOf_(t) === 'public' && String((t && t.featured) || '').trim().toLowerCase() === 'yes';
}

/**
 * The topics this caller may watch: every topic for the admin; for visitors the public ones, plus
 * the private topics their own requests made ready (viewer: their browser ID). The featured topic
 * comes first, then the order of the Topics tab.
 */
function watchableTopics_(ss, cfg, admin, viewer) {
  const sh = ss.getSheetByName(TOPICS_TAB);
  const rows = sh ? readTopics_(sh) : [];
  const mine = admin || !viewer ? [] : myReadyTopics_(ss, viewer);
  return rows
    .filter(t => admin || visibilityOf_(t) === 'public' || mine.indexOf(String(t.TOPIC).trim()) !== -1)
    .map((t, i) => {
      const name = String(t.TOPIC).trim();
      const out = { TOPIC: name, featured: isFeatured_(t), i };
      if (!admin && visibilityOf_(t) !== 'public') out.mine = true;
      if (admin) Object.assign(out, { visibility: visibilityOf_(t), daily: name === cfg.TOPIC });
      return out;
    })
    .sort((a, b) => (Number(b.featured) - Number(a.featured)) || (a.i - b.i))
    .map(t => { delete t.i; return t; });
}

/**
 * Which topic to show: the one asked for, if this caller may watch it; otherwise the admin gets
 * the daily topic and a visitor the featured topic (or the first public one). Null: nothing to show.
 */
function watchTopic_(list, cfg, asked, admin) {
  const want = String(asked || '').trim();
  if (want && list.some(t => t.TOPIC === want)) return want;
  if (admin) return cfg.TOPIC || null;
  const first = list.find(t => t.featured) || list[0];
  return first ? first.TOPIC : null;
}

/**
 * Topics a viewer can pick in the app, and (for visitors) their own requests. req = { token, viewer, topic }.
 * Open to anyone; visitors see public topics and their own.
 */
function getWatchList(req) {
  req = req || {};
  const ss = getSpreadsheet_();
  const cfg = readSettings_(ss);
  const admin = isAdmin_(req.token);
  const viewer = admin ? null : cleanViewer_(req.viewer);
  const topics = watchableTopics_(ss, cfg, admin, viewer);
  const out = { admin, topics, current: watchTopic_(topics, cfg, req.topic, admin), requests: requestsOn_(cfg) };
  if (!admin) out.mine = myRequests_(ss, cfg, viewer);
  return out;
}

/** Videos in the feed per topic, so the settings screen knows which topics are ready to watch. */
function feedCounts_(cfg, ss) {
  const out = {};
  if (cfg.STORAGE === 'bigquery') {
    bqQuery_(cfg, `-- focusfeed: feed counts
SELECT topic, COUNT(*) AS n FROM \`${cfg.BQ_PROJECT_ID}.${cfg.BQ_DATASET}.feed\` GROUP BY topic`, {})
      .forEach(r => { out[r.topic] = Number(r.n); });
  } else {
    sheetsReadTable_(ss, 'feed').forEach(v => { out[v.topic] = (out[v.topic] || 0) + 1; });
  }
  return out;
}

/** Tidies a topic from the form and checks it with the same rules as the Settings tab. */
function cleanTopic_(input) {
  input = input || {};
  const terms = (Array.isArray(input.SEARCH_TERMS) ? input.SEARCH_TERMS : String(input.SEARCH_TERMS || '').split(/[,\n]/))
    .map(s => String(s).replace(/\s+/g, ' ').trim()).filter(Boolean);
  const num = (v, def) => (v === '' || v === null || v === undefined ? def : Number(v));
  const t = {
    TOPIC: String(input.TOPIC || '').replace(/\s+/g, ' ').trim(),
    SEARCH_TERMS: terms.slice(0, 20).join(', '),
    SCORING_GUIDANCE: String(input.SCORING_GUIDANCE || '').trim(),
    MAX_VIDEO_AGE_DAYS: num(input.MAX_VIDEO_AGE_DAYS, 0),
    LANGUAGE_FILTER: String(input.LANGUAGE_FILTER || '').trim().toLowerCase(),
    MIN_SCORE: num(input.MIN_SCORE, 7),
    description: String(input.description || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    visibility: input.visibility === 'public' ? 'public' : 'private',
    featured: '',
  };
  if (input.featured === true || input.featured === 'yes') t.featured = t.visibility === 'public' ? 'yes' : '';
  const cfg = {};
  SETTINGS.forEach(s => { cfg[s.key] = coerceSetting_(s, s.def); });
  TOPIC_KEYS.forEach(k => { cfg[k] = coerceSetting_(settingDef_(k), t[k]); });
  const errors = validateSettings_(cfg)
    .filter(e => TOPIC_KEYS.some(k => e.indexOf(k + ' ') === 0))
    .map(e => { const k = TOPIC_KEYS.find(x => e.indexOf(x + ' ') === 0); return TOPIC_LABELS[k] + e.slice(k.length); });
  if (t.TOPIC.length > 80) errors.push('Keep the topic under 80 characters: it is also the main YouTube search.');
  if (terms.some(s => s.length > 80)) errors.push('Keep each search phrase under 80 characters.');
  return { topic: t, errors };
}

/** Gemini's answer, made safe for the form: no commas or hashtags in phrases, sane numbers. */
function cleanSuggestion_(d) {
  d = d || {};
  const line = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const terms = (Array.isArray(d.search_terms) ? d.search_terms : [])
    .map(s => line(s, 60).replace(/[,#"]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const unique = terms.filter((s, i) => terms.findIndex(x => x.toLowerCase() === s.toLowerCase()) === i).slice(0, 8);
  const age = Math.round(Number(d.max_video_age_days));
  const lang = String(d.language || '').trim().toLowerCase();
  return {
    TOPIC: line(d.topic, 60).replace(/[#"]/g, '').replace(/\s+/g, ' ').trim(),
    SEARCH_TERMS: unique,
    SCORING_GUIDANCE: line(d.guidance, 600),
    MAX_VIDEO_AGE_DAYS: Number.isFinite(age) ? Math.max(0, Math.min(3650, age)) : 0,
    LANGUAGE_FILTER: /^[a-z]{2}$/.test(lang) ? lang : '',
  };
}

function withSettingsLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('FocusFeed is busy with another job. Try again in a minute.');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/* ---------- hashing ---------- */

function sha256Hex_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
}

/* ---------- menu: GitHub ---------- */

function connectGithub() {
  const ui = ui_();
  if (!ui) throw new Error('Run this from the FocusFeed menu in the spreadsheet.');
  const props = PropertiesService.getScriptProperties();
  const now = props.getProperty(GITHUB_REPO_PROP);
  const r1 = ui.prompt('Connect GitHub (1 of 2)',
    'Your FocusFeed repository, as owner/name (e.g. siddharth200211/focus-feed).' + (now ? `\nNow connected: ${now}` : '') +
    '\n\nLeave it empty and press OK to disconnect GitHub.', ui.ButtonSet.OK_CANCEL);
  if (r1.getSelectedButton() !== ui.Button.OK) return;
  const repo = r1.getResponseText().trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!repo) {
    props.deleteProperty(GITHUB_REPO_PROP);
    props.deleteProperty(GITHUB_TOKEN_PROP);
    return tell_('FocusFeed', 'GitHub disconnected: switching topics in the app now waits for the next daily run.');
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return tell_('Not saved', 'Use the form owner/name, e.g. siddharth200211/focus-feed.');
  const r2 = ui.prompt('Connect GitHub (2 of 2)',
    'Paste a fine-grained personal access token:\n' +
    '• GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token\n' +
    `• Repository access: Only select repositories → ${repo}\n` +
    '• Repository permissions → Actions: Read and write (nothing else)\n\n' +
    'It is saved in Script Properties, never in the sheet or the code, and the app never sees it.', ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK) return;
  const token = r2.getResponseText().trim();
  if (!token) return tell_('Not saved', 'No token was pasted.');
  const check = githubFetch_('get', `/repos/${repo}/actions/workflows/${GITHUB_WORKFLOW}`, null, token);
  if (check.code !== 200) return tell_('Token not saved', githubProblem_(check, repo));
  props.setProperty(GITHUB_REPO_PROP, repo);
  props.setProperty(GITHUB_TOKEN_PROP, token);
  tell_('FocusFeed', `GitHub connected ✓ (${repo})\n\nSwitching topics in the app now starts a pipeline run right away.`);
}

function githubFetch_(method, path, body, token) {
  const opts = {
    method,
    muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  };
  if (body) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(body);
  }
  const res = UrlFetchApp.fetch(GITHUB_API + path, opts);
  let data = null;
  try { data = JSON.parse(res.getContentText() || 'null'); } catch (e) { /* not JSON */ }
  return { code: res.getResponseCode(), data };
}

function githubProblem_(res, repo) {
  const said = res.data && res.data.message ? res.data.message : `HTTP ${res.code}`;
  if (res.code === 401) return 'GitHub rejected the token: it may have expired or been revoked. Make a new one, then use FocusFeed → Connect GitHub… again.';
  if (res.code === 403) return `The token isn't allowed to do this. Give it the permission Actions: Read and write on ${repo}. (GitHub said: ${said})`;
  if (res.code === 404) return `GitHub can't find ${repo}'s pipeline workflow with this token. Check the repository name, and that the token has access to that repository.`;
  if (res.code === 422 && /Unexpected inputs/i.test(said)) return 'The pipeline workflow in GitHub is older than the app: copy in the new .github/workflows/pipeline.yml (it has the topic and request_id inputs).';
  return `GitHub said: ${said}`;
}
