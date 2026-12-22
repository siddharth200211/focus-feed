/**
 * Requests.gs — visitors ask for a topic; a queue spends the YouTube quota fairly (Phase 4d).
 *
 *  Ask        a visitor describes a topic; Gemini turns it into a topic, search phrases and
 *             scoring rules, and refuses anything that isn't a learning topic or isn't suitable
 *             for a general audience. A public topic with the same name is offered right away.
 *  Email      the first request from a browser needs a 6-digit code sent to the visitor's email;
 *             the same email then gets a note when the feed is ready. Emails stay in this sheet.
 *  Queue      a new topic's first run searches YouTube SETUP_SEARCHES times. The daily quota
 *             (9,700 units, reset at midnight Pacific) keeps room for the daily topic's run until
 *             it has happened; what is left decides how many requests start today. The rest wait
 *             and start by themselves, oldest first, as soon as there is room.
 *  Runs       one at a time, in GitHub Actions: `daily` for that topic (inputs topic and
 *             request_id, run name "Request <id>"). dispatchRequests, every 15 minutes, starts the
 *             next request and finishes the one that ran.
 *  Visible    a visitor's topic is private: it shows up for the visitor who asked (on that
 *             browser) and for the admin, who can make it public.
 *  Limits     one request on the way per email, 3 per email a week, 15 waiting in all, 5 Gemini
 *             suggestions per browser and 100 in all a day, 3 codes per email an hour, about 60
 *             emails to visitors a day. The admin can cancel, retry, move up or block an email.
 *
 * Only with PIPELINE = github, STORAGE = bigquery and GitHub connected.
 */
const REQUESTS_TAB = 'requests';
const REQUESTS_HEADER = ['request_id', 'requested_at', 'email', 'viewer_id', 'topic', 'description', 'status',
  'started_at', 'finished_at', 'run_url', 'videos', 'priority', 'note'];
const VIEWERS_TAB = 'viewers';
const VIEWERS_HEADER = ['viewer_id', 'email', 'verified_at'];
const REQ_WAITING_MAX = 15;
const REQ_PER_EMAIL_WEEK = 3;
const REQ_SUGGEST_PER_VIEWER_DAY = 5;
const REQ_SUGGEST_PER_DAY = 100;
const REQ_CODES_PER_EMAIL_HOUR = 3;
const REQ_MAILS_PER_DAY = 60;          // Gmail through Apps Script: about 100 recipients a day in all
const REQ_RUN_TIMEOUT_MIN = 75;
const REQ_CODE_PREFIX = 'REQ_CODE_';
const REQ_QUOTA_KEY = 'REQ_QUOTA';
const BLOCKED_PROP = 'BLOCKED_EMAILS';
const REQ_OPEN = ['queued', 'running'];

// The admin's suggestion prompt (Topics.gs) plus a check; functions, because Topics.gs loads after this file.
function visitorTopicPrompt_() {
  return TOPIC_SUGGEST_PROMPT + '\n' + [
    '- allowed: true only if the description asks for something a person can learn from short educational videos, and it is suitable for a general audience (nothing sexual, hateful, violent, dangerous or illegal). Otherwise false.',
    '- why: when allowed is false, one short, polite sentence to the person saying why. Otherwise an empty string.',
  ].join('\n');
}

function visitorTopicSchema_() {
  return {
    type: 'OBJECT',
    properties: Object.assign({}, TOPIC_SUGGEST_SCHEMA.properties, { allowed: { type: 'BOOLEAN' }, why: { type: 'STRING' } }),
    required: TOPIC_SUGGEST_SCHEMA.required.concat(['allowed', 'why']),
  };
}

/* ---------- called by the web app (visitors) ---------- */

/**
 * Step 1: a description and an email. Returns { existing } for a public topic with that name, or
 * { challenge, needsCode, sentTo, topic, phrases, rules } to confirm (with the emailed code).
 */
function requestTopic(req) {
  req = req || {};
  const ss = getSpreadsheet_();
  const cfg = readSettings_(ss);
  const viewer = cleanViewer_(req.viewer);
  if (!viewer) throw new Error('Reload the page and try again.');
  requireRequests_(cfg);
  const email = cleanEmail_(req.email);
  if (!email) throw new Error('Enter a valid email address: the code goes there, and a note when your feed is ready.');
  if (isBlocked_(email)) throw new Error('This email can’t ask for topics.');
  const description = String(req.description || '').replace(/\s+/g, ' ').trim();
  if (description.length < 3) throw new Error('Describe what you want to learn in a few words first.');
  if (description.length > 400) throw new Error('Keep the description under 400 characters.');
  checkRequestLimits_(readRequests_(ss), email);
  if (!bump_('REQ_SUGGEST_V_' + viewer, 86400, REQ_SUGGEST_PER_VIEWER_DAY) || !bump_('REQ_SUGGEST_' + dayKey_(), 86400, REQ_SUGGEST_PER_DAY)) {
    throw new Error('That’s a lot of asking for one day. Try again tomorrow.');
  }

  const s = geminiSuggest_(cfg, visitorTopicPrompt_(), visitorTopicSchema_(), description);
  if (s.allowed !== true) {
    logAccess_(maskEmail_(email), `asked for "${description.slice(0, 80)}"`, 'refused by Gemini', req.device);
    throw new Error('FocusFeed can’t make a feed for that. ' + String(s.why || '').slice(0, 200));
  }
  const topic = cleanSuggestion_(s);
  const checked = cleanTopic_(Object.assign({}, topic, { description }));
  if (checked.errors.length || !checked.topic.TOPIC) throw new Error('Gemini’s suggestion didn’t work out. Try describing it another way.');
  const existing = watchableTopics_(ss, cfg, false).find(t => t.TOPIC.toLowerCase() === checked.topic.TOPIC.toLowerCase());
  if (existing) return { existing: existing.TOPIC };

  const verified = viewerEmail_(ss, viewer) === email;
  const challenge = Utilities.getUuid();
  const pending = { viewer, email, topic: checked.topic, verified, tries: 0, exp: Date.now() + ADMIN_CODE_SECONDS * 1000 };
  if (!verified) {
    if (!bump_('REQ_CODES_' + email, 3600, REQ_CODES_PER_EMAIL_HOUR)) throw new Error('Too many codes for this email in the last hour. Try again later.');
    if (!bump_('REQ_MAILS_' + dayKey_(), 86400, REQ_MAILS_PER_DAY)) throw new Error('FocusFeed has sent all its emails for today. Try again tomorrow.');
    const code = newCode_();
    pending.salt = Utilities.getUuid();
    pending.hash = sha256Hex_(pending.salt + ':' + code);
    MailApp.sendEmail(email, `FocusFeed code: ${code}`, [
      `Your FocusFeed code is ${code}. It works for ${ADMIN_CODE_SECONDS / 60} minutes.`,
      '',
      `You asked for a feed on “${checked.topic.TOPIC}”. Enter the code in the app to send the request.`,
      "If you didn't ask for this, ignore this email.",
    ].join('\n'));
  }
  CacheService.getScriptCache().put(REQ_CODE_PREFIX + challenge, JSON.stringify(pending), ADMIN_CODE_SECONDS);
  logAccess_(maskEmail_(email), `asked for "${checked.topic.TOPIC}"`, verified ? 'email known' : 'code sent', req.device);
  return {
    challenge, needsCode: !verified, sentTo: maskEmail_(email), minutes: ADMIN_CODE_SECONDS / 60,
    topic: checked.topic.TOPIC, phrases: checked.topic.SEARCH_TERMS.split(', ').filter(Boolean), rules: checked.topic.SCORING_GUIDANCE,
  };
}

/** Step 2: the code (if one was sent). Adds the topic (private) and the request, and starts it if there's room. */
function confirmRequest(req) {
  req = req || {};
  const ss = getSpreadsheet_();
  const cfg = readSettings_(ss);
  const viewer = cleanViewer_(req.viewer);
  requireRequests_(cfg);
  const cache = CacheService.getScriptCache();
  const key = REQ_CODE_PREFIX + String(req.challenge || '').replace(/[^0-9a-fA-F-]/g, '').slice(0, 40);
  const raw = cache.get(key);
  const p = raw ? JSON.parse(raw) : null;
  if (!p || !viewer || p.viewer !== viewer || p.exp < Date.now()) throw new Error('This request has expired. Start again.');
  if (!p.verified) {
    const code = String(req.code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code) || sha256Hex_(p.salt + ':' + code) !== p.hash) {
      p.tries++;
      if (p.tries >= ADMIN_MAX_TRIES) cache.remove(key);
      else cache.put(key, JSON.stringify(p), Math.max(1, Math.ceil((p.exp - Date.now()) / 1000)));
      logAccess_(maskEmail_(p.email), 'request code', 'wrong', req.device);
      const left = ADMIN_MAX_TRIES - p.tries;
      throw new Error(left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Start again.');
    }
  }
  cache.remove(key);
  const made = withSettingsLock_(() => {
    checkRequestLimits_(readRequests_(ss), p.email);
    setViewerEmail_(ss, viewer, p.email);
    const sh = ensureTopicsTab_(ss, null).sh;
    const have = readTopics_(sh).find(t => String(t.TOPIC).trim().toLowerCase() === p.topic.TOPIC.toLowerCase());
    const topic = have ? String(have.TOPIC).trim() : p.topic.TOPIC;
    if (!have) writeTopicRow_(sh, Object.assign({}, p.topic, { visibility: 'private', featured: '', owner: p.email, last_used_at: '' }));
    let videos = 0;
    try { videos = have ? feedCounts_(cfg, ss)[topic] || 0 : 0; } catch (e) { videos = 0; }
    const now = new Date().toISOString();
    const r = {
      request_id: 'r' + Utilities.getUuid().replace(/-/g, '').slice(0, 10), requested_at: now, email: p.email, viewer_id: viewer,
      topic, description: p.topic.description, status: videos ? 'ready' : 'queued', started_at: '', finished_at: videos ? now : '',
      run_url: '', videos: videos || '', priority: 0, note: videos ? 'already set up' : '',
    };
    appendRequest_(ss, r);
    return r;
  });
  logAccess_(maskEmail_(p.email), `requested "${made.topic}"`, made.status, req.device);
  if (made.status === 'queued') {
    try { dispatch_(); } catch (e) { console.warn('dispatch after a request: ' + e.message); } // the 15-minute trigger tries again
  }
  const mine = myRequests_(ss, cfg, viewer);
  return mine.find(r => r.request_id === made.request_id) || { request_id: made.request_id, topic: made.topic, status: made.status };
}

/* ---------- called by the web app (admin) ---------- */

/** The queue and today's YouTube room, for the admin's settings screen. */
function getQueue(req) {
  req = req || {};
  requireAdmin_(req.token);
  const ss = getSpreadsheet_();
  const cfg = readSettings_(ss);
  const on = requestsOn_(cfg);
  let quota = null;
  if (on) { try { quota = quotaToday_(cfg, false); } catch (e) { quota = { problem: e.message }; } }
  const blocked = blockedEmails_();
  const rows = sortQueue_(readRequests_(ss)).reverse() // newest first, the queue's order among the waiting
    .sort((a, b) => Number(REQ_OPEN.indexOf(b.status) !== -1) - Number(REQ_OPEN.indexOf(a.status) !== -1))
    .slice(0, 40)
    .map(r => ({
      request_id: r.request_id, topic: r.topic, email: r.email, status: r.status, requested_at: r.requested_at,
      finished_at: r.finished_at, videos: Number(r.videos) || 0, run_url: r.run_url, note: r.note, blocked: blocked.indexOf(r.email) !== -1,
    }));
  return { on, quota, requests: rows };
}

/** req = { token, request_id, action: top | cancel | retry | block | unblock }. */
function queueAction(req) {
  req = req || {};
  requireAdmin_(req.token);
  const ss = getSpreadsheet_();
  const action = String(req.action || '');
  const out = withSettingsLock_(() => {
    const rows = readRequests_(ss);
    const r = rows.find(x => x.request_id === String(req.request_id || ''));
    if (!r) throw new Error('There is no such request.');
    if (action === 'top') {
      if (r.status !== 'queued') throw new Error('Only a waiting request can move up.');
      r.priority = Math.min(0, ...rows.map(x => Number(x.priority) || 0)) - 1;
    } else if (action === 'cancel') {
      if (r.status !== 'queued') throw new Error('Only a waiting request can be cancelled.');
      Object.assign(r, { status: 'cancelled', finished_at: new Date().toISOString(), note: 'cancelled by the admin' });
    } else if (action === 'retry') {
      if (['failed', 'empty', 'cancelled'].indexOf(r.status) === -1) throw new Error('Only a request that failed, found nothing or was cancelled can run again.');
      Object.assign(r, { status: 'queued', started_at: '', finished_at: '', run_url: '', note: 'retry' });
    } else if (action === 'block' || action === 'unblock') {
      const list = blockedEmails_().filter(e => e !== r.email);
      if (action === 'block') list.push(r.email);
      PropertiesService.getScriptProperties().setProperty(BLOCKED_PROP, JSON.stringify(list));
      if (action === 'block') {
        rows.filter(x => x.email === r.email && x.status === 'queued')
          .forEach(x => { Object.assign(x, { status: 'cancelled', finished_at: new Date().toISOString(), note: 'email blocked' }); writeRequest_(ss, x); });
      }
    } else {
      throw new Error('Unknown action.');
    }
    if (action !== 'block' && action !== 'unblock') writeRequest_(ss, r);
    return r;
  });
  logAccess_('admin', `${action} request ${out.request_id} ("${out.topic}")`, 'ok', req.device);
  if (action === 'retry' || action === 'top') {
    try { dispatch_(); } catch (e) { console.warn('dispatch after ' + action + ': ' + e.message); }
  }
  return getQueue(req);
}

/* ---------- the dispatcher (every 15 minutes, and right after a request) ---------- */

function dispatchRequests(e) {
  if (!trustedCaller_(e)) return refused_('dispatchRequests');
  return dispatch_();
}

/**
 * Finishes the request that ran, then starts the next one if today's quota has room.
 * Returns { state: off | busy | idle | running | waiting | started | error, request }.
 */
function dispatch_() {
  const ss = getSpreadsheet_();
  const cfg = readSettings_(ss);
  if (!requestsOn_(cfg)) return { state: 'off' };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { state: 'busy' };
  try {
    const rows = readRequests_(ss);
    const running = rows.find(r => r.status === 'running');
    if (running) {
      const st = githubRequestRun_(running.request_id);
      const minutes = (Date.now() - Date.parse(running.started_at)) / 60000;
      if (st.state === 'done' || st.state === 'failed' || minutes > REQ_RUN_TIMEOUT_MIN) {
        finishRequest_(ss, cfg, running, st.state === 'queued' || st.state === 'running' ? Object.assign(st, { state: 'failed', why: 'took too long' }) : st);
      } else {
        if (st.url && st.url !== running.run_url) { running.run_url = st.url; writeRequest_(ss, running); }
        return { state: 'running', request: running.request_id };
      }
    }
    const queued = sortQueue_(rows.filter(r => r.status === 'queued'));
    if (!queued.length) return { state: 'idle' };
    const q = quotaToday_(cfg, true);
    if (q.room < 1) return { state: 'waiting', request: queued[0].request_id };
    const next = queued[0];
    const res = startGithubRun_('daily', { topic: next.topic, request_id: next.request_id });
    if (!res.started) {
      next.note = String(res.message || 'did not start').slice(0, 300);
      writeRequest_(ss, next);
      return { state: 'error', request: next.request_id, message: next.note };
    }
    Object.assign(next, { status: 'running', started_at: new Date().toISOString(), note: '' });
    writeRequest_(ss, next);
    CacheService.getScriptCache().remove(REQ_QUOTA_KEY);
    logAccess_('queue', `started "${next.topic}"`, next.request_id, '');
    return { state: 'started', request: next.request_id };
  } finally {
    lock.releaseLock();
  }
}

function finishRequest_(ss, cfg, r, st) {
  let videos = 0;
  try { videos = feedCounts_(cfg, ss)[r.topic] || 0; } catch (e) { videos = 0; }
  const status = st.state === 'done' ? (videos > 0 ? 'ready' : 'empty') : 'failed';
  Object.assign(r, { status, finished_at: new Date().toISOString(), videos, run_url: st.url || r.run_url, note: st.why || '' });
  writeRequest_(ss, r);
  CacheService.getScriptCache().remove(REQ_QUOTA_KEY);
  logAccess_('queue', `finished "${r.topic}"`, `${status}, ${videos} videos`, '');
  if (!bump_('REQ_MAILS_' + dayKey_(), 86400, REQ_MAILS_PER_DAY)) return; // the app shows the status either way
  let url = '';
  try { url = ScriptApp.getService().getUrl() || ''; } catch (e) { url = ''; }
  const open = url ? `Open FocusFeed: ${url}` : 'Open FocusFeed';
  const where = 'It’s under the settings button (top right), in “My topics”, on the phone or computer you asked from.';
  if (status === 'ready') {
    MailApp.sendEmail(r.email, `Your FocusFeed for “${r.topic}” is ready`, [
      `Your feed on “${r.topic}” is ready: ${videos} short videos, best first.`, '', open, where,
    ].join('\n'));
  } else if (status === 'empty') {
    MailApp.sendEmail(r.email, `FocusFeed: nothing for “${r.topic}” yet`, [
      `We searched YouTube for “${r.topic}”, but no Shorts passed the checks yet.`,
      'The admin can run it again, or you can ask for the topic in other words.', '', open,
    ].join('\n'));
  } else {
    MailApp.sendEmail(r.email, `FocusFeed: “${r.topic}” didn’t work out`, [
      `Setting up your feed on “${r.topic}” didn’t work this time. The admin can see what happened and run it again.`, '', open,
    ].join('\n'));
  }
}

/** The GitHub run named "Request <id>": { state: queued | running | done | failed | unknown, url }. */
function githubRequestRun_(requestId) {
  const props = PropertiesService.getScriptProperties();
  const repo = props.getProperty(GITHUB_REPO_PROP);
  const token = props.getProperty(GITHUB_TOKEN_PROP);
  if (!repo || !token) return { state: 'unknown' };
  const res = githubFetch_('get', `/repos/${repo}/actions/workflows/${GITHUB_WORKFLOW}/runs?event=workflow_dispatch&per_page=30`, null, token);
  if (res.code !== 200) return { state: 'unknown' };
  const run = ((res.data && res.data.workflow_runs) || []).find(x => x.display_title === `Request ${requestId}`);
  if (!run) return { state: 'queued' };
  const state = run.status === 'completed' ? (run.conclusion === 'success' ? 'done' : 'failed') : run.status === 'in_progress' ? 'running' : 'queued';
  return { state, url: run.html_url };
}

/* ---------- YouTube quota for requests ---------- */

/**
 * Today's room (Pacific day, like YouTube counts): units the GitHub runs used, plus what the
 * daily topic's run still needs if it hasn't run yet, against 9,700. Cached for 5 minutes.
 */
function quotaToday_(cfg, fresh) {
  const cache = CacheService.getScriptCache();
  if (!fresh) {
    const hit = cache.get(REQ_QUOTA_KEY);
    if (hit) return JSON.parse(hit);
  }
  const rows = bqQuery_(cfg, `-- focusfeed: youtube units today
SELECT IFNULL(SUM(quota_units), 0) AS units
FROM \`${cfg.BQ_PROJECT_ID}.${cfg.BQ_DATASET}.pipeline_runs\`
WHERE step = 'collect' AND STARTS_WITH(run_id, 'py-')
  AND DATE(started_at, 'America/Los_Angeles') = CURRENT_DATE('America/Los_Angeles')`, {});
  const used = Number(rows[0] && rows[0].units) || 0;
  const dailyDone = dailyRanToday_();
  const daily = cfg.SEARCHES_PER_DAY * 100 + 50;
  const need = cfg.SETUP_SEARCHES * 100 + 50;
  const limit = YT_DAILY_QUOTA - YT_RESERVE;
  const q = {
    used, limit, need, dailyDone,
    reserve: dailyDone ? 0 : daily,
    room: Math.max(0, Math.floor((limit - used - (dailyDone ? 0 : daily)) / need)),
    perDay: Math.max(1, Math.floor((limit - daily) / need)),
    resetAt: new Date(pacificMidnight_(new Date()).getTime() + DAY_MS).toISOString(),
  };
  cache.put(REQ_QUOTA_KEY, JSON.stringify(q), 300);
  return q;
}

/** Did the scheduled daily run start since midnight Pacific? (It may start hours after its cron time.) */
function dailyRanToday_() {
  const props = PropertiesService.getScriptProperties();
  const repo = props.getProperty(GITHUB_REPO_PROP);
  const token = props.getProperty(GITHUB_TOKEN_PROP);
  if (!repo || !token) return false;
  const res = githubFetch_('get', `/repos/${repo}/actions/workflows/${GITHUB_WORKFLOW}/runs?event=schedule&per_page=1`, null, token);
  const run = res.code === 200 && res.data && (res.data.workflow_runs || [])[0];
  return !!run && Date.parse(run.created_at) >= pacificMidnight_(new Date()).getTime();
}

/** Midnight at the start of today in Pacific time (PST UTC−8, PDT UTC−7 from the 2nd Sunday of March to the 1st of November). */
function pacificMidnight_(now) {
  const offset = d => {
    const y = d.getUTCFullYear();
    const sunday = (month, nth) => { const first = new Date(Date.UTC(y, month, 1)); return 1 + ((7 - first.getUTCDay()) % 7) + 7 * (nth - 1); };
    const start = Date.UTC(y, 2, sunday(2, 2), 10);  // 2:00 PST = 10:00 UTC
    const end = Date.UTC(y, 10, sunday(10, 1), 9);   // 2:00 PDT = 9:00 UTC
    return d.getTime() >= start && d.getTime() < end ? -7 : -8;
  };
  const off = offset(now);
  const local = new Date(now.getTime() + off * 3600 * 1000);
  const midnightLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(midnightLocal - off * 3600 * 1000);
}

/* ---------- what a visitor sees of their requests ---------- */

/** The requests from this browser's email, newest first, each with what to say about it. */
function myRequests_(ss, cfg, viewer) {
  const email = viewer ? viewerEmail_(ss, viewer) : '';
  if (!email) return [];
  const rows = readRequests_(ss);
  const mine = rows.filter(r => r.email === email && r.status !== 'cancelled');
  if (!mine.length) return [];
  const queue = sortQueue_(rows.filter(r => r.status === 'queued'));
  let q = null;
  if (mine.some(r => r.status === 'queued')) { try { q = quotaToday_(cfg, false); } catch (e) { q = null; } }
  const running = rows.some(r => r.status === 'running');
  return mine
    .sort((a, b) => String(b.requested_at).localeCompare(String(a.requested_at)))
    .slice(0, 10)
    .map(r => {
      const out = { request_id: r.request_id, topic: r.topic, status: r.status, videos: Number(r.videos) || 0 };
      if (r.status === 'queued') {
        out.position = queue.findIndex(x => x.request_id === r.request_id) + 1;
        out.message = queuedMessage_(out.position, q, running, cfg);
      } else {
        out.message = {
          running: 'Setting up now: searching YouTube and scoring each video takes a few minutes.',
          ready: `Ready: ${out.videos} videos.`,
          empty: 'Nothing found yet. The admin can run it again, or ask for it in other words.',
          failed: 'This didn’t work out. The admin can see what happened and run it again.',
        }[r.status] || '';
      }
      return out;
    });
}

function queuedMessage_(position, q, running, cfg) {
  if (!q) return `#${position} in line. It starts by itself when there’s room in today’s YouTube quota, and you’ll get an email when it’s ready.`;
  const ahead = position - 1 + (running ? 1 : 0);
  if (ahead < q.room) return `#${position} in line: it starts within ${running ? 'about 20' : '15'} minutes.`;
  const days = Math.floor((ahead - q.room) / q.perDay);
  const reset = new Date(Date.parse(q.resetAt) + days * DAY_MS);
  const when = Utilities.formatDate(reset, Session.getScriptTimeZone(), days ? "EEE d MMM, h:mm a" : 'h:mm a');
  return `#${position} in line. YouTube allows FocusFeed about ${q.perDay} new ${q.perDay === 1 ? 'topic' : 'topics'} a day, ` +
    `so yours starts after the daily limit resets${days ? '' : ' today'} at ${when}. You’ll get an email when it’s ready.`;
}

/** Topics a visitor's requests made ready, which they may watch even though they're private. */
function myReadyTopics_(ss, viewer) {
  const email = viewer ? viewerEmail_(ss, viewer) : '';
  if (!email) return [];
  return readRequests_(ss).filter(r => r.email === email && r.status === 'ready').map(r => String(r.topic));
}

/* ---------- checks and limits ---------- */

function requestsOn_(cfg) {
  const props = PropertiesService.getScriptProperties();
  return cfg.PIPELINE === 'github' && cfg.STORAGE === 'bigquery' && !!props.getProperty(GITHUB_REPO_PROP) && !!props.getProperty(GITHUB_TOKEN_PROP);
}

function requireRequests_(cfg) {
  if (!requestsOn_(cfg)) throw new Error('Asking for topics is off in this FocusFeed.');
}

function checkRequestLimits_(rows, email) {
  const mine = rows.filter(r => r.email === email);
  const open = mine.find(r => REQ_OPEN.indexOf(r.status) !== -1);
  if (open) throw new Error(`Your topic “${open.topic}” is still on the way. One at a time.`);
  const week = Date.now() - 7 * DAY_MS;
  if (mine.filter(r => r.status !== 'cancelled' && Date.parse(r.requested_at) > week).length >= REQ_PER_EMAIL_WEEK) {
    throw new Error(`That’s ${REQ_PER_EMAIL_WEEK} topics this week, the most there’s room for. Try again next week.`);
  }
  if (rows.filter(r => r.status === 'queued').length >= REQ_WAITING_MAX) throw new Error('The queue is full right now. Try again tomorrow.');
}

/** Oldest first; the admin's "move up" gives a lower priority number. */
function sortQueue_(rows) {
  return rows.slice().sort((a, b) => ((Number(a.priority) || 0) - (Number(b.priority) || 0)) ||
    String(a.requested_at).localeCompare(String(b.requested_at)));
}

function cleanEmail_(email) {
  const e = String(email || '').trim().toLowerCase();
  return e.length <= 200 && /^[^\s@,;<>"]{1,64}@[^\s@,;<>"]{1,190}\.[a-z]{2,24}$/.test(e) ? e : null;
}

function blockedEmails_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(BLOCKED_PROP) || '[]'); } catch (e) { return []; }
}

function isBlocked_(email) {
  return blockedEmails_().indexOf(email) !== -1;
}

/** Counts up to `limit` per key for `ttl` seconds; false when the limit is reached. */
function bump_(key, ttl, limit) {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key)) || 0;
  if (n >= limit) return false;
  cache.put(key, String(n + 1), ttl);
  return true;
}

function dayKey_() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

/** Gemini's suggestion, trying the fallback models in turn (as suggestTopic does). */
function geminiSuggest_(cfg, system, schema, description) {
  const models = [cfg.GEMINI_MODEL].concat(cfg.GEMINI_FALLBACK_MODELS.filter(m => m.toLowerCase() !== 'none' && m !== cfg.GEMINI_MODEL));
  let last = null;
  for (let i = 0; i < models.length; i++) {
    try {
      return geminiJson_({
        model: models[i], system, user: description, schema,
        maxAttempts: 2, quickSwitch: i < models.length - 1, noThinking: true, deadline: Date.now() + 40 * 1000,
      }).data || {};
    } catch (e) {
      last = e;
      if (['rate_limit', 'server', 'daily_quota', 'not_found', 'output'].indexOf(e.kind) === -1) break;
    }
  }
  throw new Error(`Gemini couldn't help just now (${last ? last.message : 'no model set'}). Try again in a minute.`);
}

/* ---------- the requests and viewers tabs ---------- */

function requestsSheet_(ss) {
  let sh = ss.getSheetByName(REQUESTS_TAB);
  if (!sh) {
    sh = ss.insertSheet(REQUESTS_TAB);
    sh.getRange(1, 1, 1, REQUESTS_HEADER.length).setValues([REQUESTS_HEADER]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange(2, 1, sh.getMaxRows() - 1, REQUESTS_HEADER.length).setNumberFormat('@');
  }
  return sh;
}

function readRequests_(ss) {
  const sh = ss.getSheetByName(REQUESTS_TAB);
  const n = sh ? sh.getLastRow() : 0;
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, REQUESTS_HEADER.length).getValues()
    .map((v, i) => { const r = { row: i + 2 }; REQUESTS_HEADER.forEach((h, j) => { r[h] = v[j] === null ? '' : String(v[j]); }); return r; })
    .filter(r => r.request_id);
}

function appendRequest_(ss, r) {
  const sh = requestsSheet_(ss);
  r.row = Math.max(sh.getLastRow(), 1) + 1;
  writeRequest_(ss, r);
}

function writeRequest_(ss, r) {
  requestsSheet_(ss).getRange(r.row, 1, 1, REQUESTS_HEADER.length)
    .setValues([REQUESTS_HEADER.map(h => (r[h] === undefined || r[h] === null ? '' : String(r[h])))]);
}

function viewerEmail_(ss, viewer) {
  const sh = ss.getSheetByName(VIEWERS_TAB);
  const n = sh ? sh.getLastRow() : 0;
  if (!viewer || n < 2) return '';
  const hit = sh.getRange(2, 1, n - 1, VIEWERS_HEADER.length).getValues().find(r => String(r[0]) === viewer);
  return hit ? String(hit[1]) : '';
}

function setViewerEmail_(ss, viewer, email) {
  let sh = ss.getSheetByName(VIEWERS_TAB);
  if (!sh) {
    sh = ss.insertSheet(VIEWERS_TAB);
    sh.getRange(1, 1, 1, VIEWERS_HEADER.length).setValues([VIEWERS_HEADER]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  const n = sh.getLastRow();
  const values = n > 1 ? sh.getRange(2, 1, n - 1, VIEWERS_HEADER.length).getValues() : [];
  const i = values.findIndex(r => String(r[0]) === viewer);
  const row = i === -1 ? Math.max(n, 1) + 1 : i + 2;
  sh.getRange(row, 1, 1, VIEWERS_HEADER.length).setValues([[viewer, email, new Date().toISOString()]]);
}
