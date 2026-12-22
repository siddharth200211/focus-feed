/**
 * Runs the real Apps Script files against in-memory fakes of SpreadsheetApp, BigQuery and
 * friends, so Setup can be tested without a Google account.
 *   npm test        (or: node --test tests/)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = path.join(__dirname, '..', 'apps-script');
const FILES = fs.readdirSync(DIR).filter(f => f.endsWith('.gs')).sort();
const DAY = 24 * 60 * 60 * 1000;
// Apps Script's HtmlOutput.addMetaTag only accepts these names.
const ALLOWED_META = ['apple-mobile-web-app-capable', 'google-site-verification', 'mobile-web-app-capable', 'viewport'];

const ADMIN_PASSWORD = 'correct horse battery';

/* ---------- fakes ---------- */

class Range {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  setValues(v) {
    assert.equal(v.length, this.nr, 'setValues row count');
    v.forEach((row, i) => { assert.equal(row.length, this.nc, 'setValues col count'); row.forEach((x, j) => this.sh.set(this.r + i, this.c + j, x)); });
    return this;
  }
  setValue(x) { this.sh.set(this.r, this.c, x); return this; }
  getValues() { return Array.from({ length: this.nr }, (_, i) => Array.from({ length: this.nc }, (_, j) => this.sh.get(this.r + i, this.c + j))); }
  clearContent() { for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sh.set(this.r + i, this.c + j, ''); return this; }
  setDataValidation(v) { this.sh.validation[`${this.r},${this.c}`] = v; return this; }
  setFontWeight() { return this; } setNumberFormat() { return this; } setBackground() { return this; }
  setWrap() { return this; } setFontColor() { return this; }
}

class Sheet {
  constructor(book, name) { this.book = book; this.name = name; this.cells = {}; this.maxCols = 26; this.maxRows = 1000; this.validation = {}; }
  set(r, c, v) { if (c > this.maxCols) throw new Error(`column ${c} beyond ${this.maxCols}`); if (r > this.maxRows) throw new Error(`row ${r} beyond ${this.maxRows}`); this.cells[`${r},${c}`] = v; }
  get(r, c) { const v = this.cells[`${r},${c}`]; return v === undefined ? '' : v; }
  filled() { return Object.keys(this.cells).filter(k => this.cells[k] !== '').map(k => k.split(',').map(Number)); }
  getLastRow() { return Math.max(0, ...this.filled().map(([r]) => r)); }
  getLastColumn() { return Math.max(0, ...this.filled().map(([, c]) => c)); }
  getRange(r, c, nr = 1, nc = 1) { if (c + nc - 1 > this.maxCols) throw new Error('range beyond max columns'); return new Range(this, r, c, nr, nc); }
  getMaxColumns() { return this.maxCols; }
  getMaxRows() { return this.maxRows; }
  appendRow(values) { const r = this.getLastRow() + 1; if (r > this.maxRows) this.maxRows = r; values.forEach((v, j) => this.set(r, j + 1, v)); return this; }
  insertRowsAfter(after, n) { this.maxRows += n; }
  deleteRows(start, n) {
    const moved = {};
    for (const [k, v] of Object.entries(this.cells)) {
      const [r, c] = k.split(',').map(Number);
      if (r < start) moved[k] = v; else if (r >= start + n) moved[`${r - n},${c}`] = v;
    }
    this.cells = moved;
  }
  deleteColumns(start, n) { assert.ok(start > this.getLastColumn(), 'only empty columns are deleted'); this.maxCols -= n; }
  insertColumnsAfter(after, n) { this.maxCols += n; }
  setFrozenRows() { } setColumnWidth() { } activate() { }
  getName() { return this.name; }
  header() { return this.getRange(1, 1, 1, this.getLastColumn()).getValues()[0]; }
  rows() { const n = this.getLastRow(); return n < 2 ? [] : this.getRange(2, 1, n - 1, this.getLastColumn()).getValues(); }
}

function fakeBook() {
  const book = {
    order: [],
    getId: () => 'book1',
    getSheets() { return this.order.slice(); },
    getSheetByName(n) { return this.order.find(s => s.name === n) || null; },
    insertSheet(n, idx) { const s = new Sheet(this, n); if (idx === undefined) this.order.push(s); else this.order.splice(idx, 0, s); return s; },
    deleteSheet(s) { this.order.splice(this.order.indexOf(s), 1); },
    toast(msg) { this.toasts.push(msg); },
    toasts: [],
  };
  book.insertSheet('Sheet1');
  return book;
}

/** BigQuery with sandbox behaviour: dataset default expiration 60 days, copied onto new tables. */
function fakeBigQuery({ sandbox = true, projects = ['my-project'] } = {}) {
  const store = { datasets: {}, tables: {}, calls: [] };
  const notFound = what => { const e = new Error(`Not found: ${what}`); e.details = { code: 404 }; return e; };
  const checkProject = p => { if (!projects.includes(p)) throw notFound(`Project ${p}`); };
  store.api = {
    Datasets: {
      get(p, d) { store.calls.push('Datasets.get'); checkProject(p); const ds = store.datasets[`${p}.${d}`]; if (!ds) throw notFound(`Dataset ${p}:${d}`); return JSON.parse(JSON.stringify(ds)); },
      insert(res, p) {
        store.calls.push('Datasets.insert'); checkProject(p);
        const ds = Object.assign({}, res, sandbox ? { defaultTableExpirationMs: String(60 * DAY), defaultPartitionExpirationMs: String(60 * DAY) } : {});
        store.datasets[`${p}.${res.datasetReference.datasetId}`] = ds; return ds;
      },
    },
    Tables: {
      get(p, d, t) { store.calls.push('Tables.get'); checkProject(p); const tb = store.tables[`${p}.${d}.${t}`]; if (!tb) throw notFound(`Table ${p}:${d}.${t}`); return Object.assign(JSON.parse(JSON.stringify(tb)), { numRows: String((store.rows[t] || []).length) }); },
      insert(res, p, d) {
        store.calls.push('Tables.insert');
        const ds = store.datasets[`${p}.${d}`]; assert.ok(ds, 'dataset must exist before tables');
        const tb = JSON.parse(JSON.stringify(res));
        if (ds.defaultTableExpirationMs) tb.expirationTime = String(Date.now() + Number(ds.defaultTableExpirationMs));
        if (tb.timePartitioning && ds.defaultPartitionExpirationMs) tb.timePartitioning.expirationMs = ds.defaultPartitionExpirationMs;
        store.tables[`${p}.${d}.${res.tableReference.tableId}`] = tb; return JSON.parse(JSON.stringify(tb));
      },
      patch(res, p, d, t) {
        store.calls.push('Tables.patch');
        const tb = store.tables[`${p}.${d}.${t}`];
        const before = tb.schema.fields.map(f => f.name);
        assert.deepEqual(res.schema.fields.slice(0, before.length).map(f => f.name), before, 'patch keeps existing columns in order');
        res.schema.fields.slice(before.length).forEach(f => assert.equal(f.mode, 'NULLABLE', 'added columns are NULLABLE'));
        Object.assign(tb, res); return JSON.parse(JSON.stringify(tb));
      },
    },
    Jobs: {
      insert(job, p, blob) {
        store.calls.push('Jobs.insert');
        if (job.configuration.query) return fakeQueryJob(store, job, p);
        const id = job.jobReference.jobId;
        assert.match(id, /^[A-Za-z0-9_-]{1,1024}$/, 'valid job ID');
        if (store.jobs[id]) throw new Error(`Already Exists: Job ${p}:US.${id}`);
        const load = job.configuration.load;
        assert.equal(load.sourceFormat, 'NEWLINE_DELIMITED_JSON');
        assert.equal(load.writeDisposition, 'WRITE_APPEND');
        assert.ok(!job.configuration.query, 'no query/DML jobs (sandbox-safe)');
        const key = `${p}.${load.destinationTable.datasetId}.${load.destinationTable.tableId}`;
        const table = store.tables[key];
        assert.ok(table, `load target ${key} exists`);
        const rows = blob.getDataAsString().split('\n').map(l => JSON.parse(l));
        rows.forEach(r => validateRow(table, r));
        const failing = store.loadError && (!store.loadErrorFor || store.loadErrorFor === load.destinationTable.tableId);
        const result = failing
          ? { state: 'DONE', errorResult: { message: store.loadError }, errors: [{ message: 'row 1: bad value' }] }
          : { state: 'DONE' };
        if (!failing) (store.rows[load.destinationTable.tableId] = store.rows[load.destinationTable.tableId] || []).push(...rows);
        store.jobs[id] = { jobReference: { projectId: p, jobId: id, location: 'US' }, status: result, statistics: { load: { outputRows: String(rows.length) } } };
        return { jobReference: { projectId: p, jobId: id, location: 'US' }, status: { state: 'RUNNING' } };
      },
      get(p, id, opts) {
        store.calls.push('Jobs.get');
        assert.equal(opts.location, 'US', 'job looked up in its location');
        return JSON.parse(JSON.stringify(store.jobs[id]));
      },
      // Only the score-candidates query is understood (its SQL is checked separately).
      // Answers "not complete" first and pages results 400 at a time, like the real API can.
      query(req, p) {
        store.calls.push('Jobs.query');
        assert.equal(req.useLegacySql, false);
        assert.doesNotMatch(req.query, /\b(INSERT|UPDATE|DELETE|MERGE)\b/i, 'no DML in the sandbox');
        const prm = readParams(req.queryParameters);
        if (/^-- focusfeed: feed rows\n/.test(req.query)) return fakeFeedRows(store, p, prm);
        if (/^-- focusfeed: recent runs\n/.test(req.query)) {
          assert.deepEqual(Object.keys(prm), ['since']);
          const f = [['run_id', 'STRING'], ['step', 'STRING'], ['status', 'STRING'], ['started_at', 'TIMESTAMP'], ['message', 'STRING']];
          const rows = (store.rows.pipeline_runs || []).filter(r => Date.parse(r.started_at) >= Date.parse(prm.since));
          return { jobComplete: true, jobReference: { projectId: p, jobId: 'runs', location: 'US' }, schema: { fields: f.map(([name, type]) => ({ name, type })) },
            rows: rows.length ? rows.map(r => ({ f: f.map(([n, ty]) => ({ v: r[n] === null || r[n] === undefined ? null : ty === 'TIMESTAMP' ? String(Date.parse(r[n]) / 1000) : String(r[n]) })) })) : undefined };
        }
        if (/^-- focusfeed: youtube units today\n/.test(req.query)) {
          assert.match(req.query, /DATE\(started_at, 'America\/Los_Angeles'\) = CURRENT_DATE\('America\/Los_Angeles'\)/);
          return { jobComplete: true, jobReference: { projectId: p, jobId: 'units', location: 'US' }, schema: { fields: [{ name: 'units', type: 'INTEGER' }] }, rows: [{ f: [{ v: String(store.unitsToday || 0) }] }] };
        }
        if (/^-- focusfeed: feed counts\n/.test(req.query)) {
          assert.deepEqual(Object.keys(prm), []);
          const n = {};
          (store.rows.feed || []).forEach(v => { n[v.topic] = (n[v.topic] || 0) + 1; });
          return { jobComplete: true, jobReference: { projectId: p, jobId: 'counts', location: 'US' }, schema: { fields: [{ name: 'topic', type: 'STRING' }, { name: 'n', type: 'INTEGER' }] },
            rows: Object.keys(n).length ? Object.keys(n).map(t => ({ f: [{ v: t }, { v: String(n[t]) }] })) : undefined };
        }
        if (/^-- focusfeed: topic has scores\n/.test(req.query)) {
          assert.deepEqual(Object.keys(prm).sort(), ['prompt_version', 'topic']);
          const n = (store.rows.scored_videos || []).filter(s => s.topic === prm.topic && s.prompt_version === prm.prompt_version && s.score !== null).length;
          return { jobComplete: true, jobReference: { projectId: p, jobId: 'count', location: 'US' }, schema: { fields: [{ name: 'n', type: 'INTEGER' }] }, rows: [{ f: [{ v: String(n) }] }] };
        }
        assert.match(req.query, /^-- focusfeed: score candidates\nSELECT /, 'read-only SELECT');
        assert.deepEqual(Object.keys(prm).sort(), ['language', 'max_duration', 'max_rows', 'min_published', 'prompt_version', 'topic']);
        const done = new Set((store.rows.scored_videos || []).filter(s => s.topic === prm.topic && s.prompt_version === prm.prompt_version).map(s => s.video_id));
        const latest = {};
        (store.rows.raw_videos || []).filter(r => r.topic === prm.topic).forEach(r => { if (!latest[r.video_id] || r.collected_at > latest[r.video_id].collected_at) latest[r.video_id] = r; });
        const all = Object.values(latest).filter(r => r.embeddable && r.duration_sec >= 1 && r.duration_sec <= prm.max_duration && !done.has(r.video_id) && dataRulesOk(r, prm))
          .sort((a, b) => (a.collected_at < b.collected_at ? 1 : a.collected_at > b.collected_at ? -1 : a.video_id < b.video_id ? -1 : 1));
        const fields = [['video_id', 'STRING'], ['title', 'STRING'], ['description', 'STRING'], ['channel_title', 'STRING'], ['duration_sec', 'INTEGER'], ['collected_at', 'TIMESTAMP'], ['total_candidates', 'INTEGER']];
        const rows = all.slice(0, prm.max_rows).map(r => ({ f: fields.map(([n]) => ({ v: n === 'total_candidates' ? String(all.length) : n === 'collected_at' ? String(Date.parse(r.collected_at) / 1000) : r[n] === null ? null : String(r[n]) })) }));
        const id = 'q' + store.calls.length;
        const pages = [];
        for (let i = 0; i < rows.length || i === 0; i += 400) pages.push(rows.slice(i, i + 400));
        store.queries[id] = { pages, schema: { fields: fields.map(([name, type]) => ({ name, type })) } };
        return { jobComplete: false, jobReference: { projectId: p, jobId: id, location: 'US' } };
      },
      getQueryResults(p, id, opts) {
        store.calls.push('Jobs.getQueryResults');
        const q = store.queries[id];
        const page = opts.pageToken ? Number(opts.pageToken) : 0;
        const out = { jobComplete: true, schema: q.schema, rows: q.pages[page].length ? q.pages[page] : undefined, jobReference: { jobId: id, location: 'US' } };
        if (page + 1 < q.pages.length) out.pageToken = String(page + 1);
        return JSON.parse(JSON.stringify(out));
      },
    },
  };
  store.jobs = {};
  store.rows = {};
  store.queries = {};
  return store;
}

/** The SQL age and language filters, in JS (their SQL is checked in DuckDB separately). */
function dataRulesOk(r, prm) {
  const ageOk = !r.published_at || Date.parse(r.published_at) >= Date.parse(prm.min_published);
  const langOk = prm.language === '' || !r.language || r.language.toLowerCase().startsWith(prm.language);
  return ageOk && langOk;
}

function readParams(list) {
  const prm = {};
  list.forEach(q => {
    prm[q.name] = q.parameterType.type === 'ARRAY' ? q.parameterValue.arrayValues.map(x => x.value)
      : q.parameterType.type === 'INT64' ? Number(q.parameterValue.value) : q.parameterValue.value;
  });
  return prm;
}

/** The feed rebuild (query job → WRITE_TRUNCATE into feed), computed in JS. Its SQL is checked separately. */
function fakeQueryJob(store, job, p) {
  const q = job.configuration.query;
  assert.match(q.query, /^-- focusfeed: build feed\n/);
  assert.doesNotMatch(q.query, /\b(INSERT|UPDATE|DELETE|MERGE)\b/i, 'no DML in the sandbox');
  assert.equal(q.writeDisposition, 'WRITE_TRUNCATE');
  assert.equal(q.destinationTable.tableId, 'feed');
  assert.deepEqual(JSON.parse(JSON.stringify(q.clustering)), { fields: ['topic'] }, 'keeps the table clustering');
  const prm = readParams(q.queryParameters);
  const scores = {}, raws = {}, first = {};
  (store.rows.scored_videos || []).filter(s => s.topic === prm.topic && s.prompt_version === prm.prompt_version && s.score !== null)
    .forEach(s => { if (!scores[s.video_id] || s.scored_at > scores[s.video_id].scored_at) scores[s.video_id] = s; });
  (store.rows.raw_videos || []).filter(r => r.topic === prm.topic).forEach(r => {
    if (!raws[r.video_id] || r.collected_at > raws[r.video_id].collected_at) raws[r.video_id] = r;
    if (!first[r.video_id] || r.collected_at < first[r.video_id]) first[r.video_id] = r.collected_at;
  });
  store.rows.feed = Object.keys(scores).filter(id => raws[id] && scores[id].score >= prm.min_score && raws[id].embeddable && dataRulesOk(raws[id], prm) &&
    raws[id].duration_sec >= 1 && raws[id].duration_sec <= prm.max_duration).map(id => ({
    video_id: id, topic: prm.topic, title: raws[id].title, channel_title: raws[id].channel_title, duration_sec: raws[id].duration_sec,
    published_at: raws[id].published_at, score: scores[id].score, reason: scores[id].reason, first_seen_at: first[id], built_at: new Date().toISOString(),
  }));
  const id = 'feedjob' + store.calls.length;
  store.jobs[id] = { jobReference: { projectId: p, jobId: id, location: 'US' }, status: { state: 'DONE' } };
  return { jobReference: { projectId: p, jobId: id, location: 'US' }, status: { state: 'RUNNING' } };
}

function fakeFeedRows(store, p, prm) {
  assert.deepEqual(Object.keys(prm), ['topic']);
  const rows = (store.rows.feed || []).filter(v => v.topic === prm.topic);
  const fields = [['video_id', 'STRING'], ['title', 'STRING'], ['channel_title', 'STRING'], ['duration_sec', 'INTEGER'], ['score', 'INTEGER'], ['reason', 'STRING']];
  return { jobComplete: true, jobReference: { projectId: p, jobId: 'rows', location: 'US' }, schema: { fields: fields.map(([name, type]) => ({ name, type })) },
    rows: rows.length ? rows.map(r => ({ f: fields.map(([n]) => ({ v: r[n] === null ? null : String(r[n]) })) })) : undefined };
}

/** What a BigQuery JSON load would reject. */
function validateRow(table, row) {
  const fields = {};
  table.schema.fields.forEach(f => { fields[f.name] = f; });
  Object.keys(row).forEach(k => assert.ok(fields[k], `unknown column ${k}`));
  Object.values(fields).forEach(f => {
    const v = row[f.name];
    if (v === null || v === undefined) { assert.notEqual(f.mode, 'REQUIRED', `${f.name} is REQUIRED`); return; }
    if (f.type === 'TIMESTAMP') assert.ok(typeof v === 'string' && !isNaN(Date.parse(v)), `${f.name} timestamp: ${v}`);
    if (f.type === 'INT64') assert.ok(Number.isInteger(v), `${f.name} integer: ${v}`);
    if (f.type === 'BOOL') assert.equal(typeof v, 'boolean', `${f.name} bool`);
    if (f.type === 'STRING') assert.equal(typeof v, 'string', `${f.name} string`);
  });
}

/**
 * YouTube with overlapping results: each search returns 50 IDs from a pool of 1,200, so
 * some videos come back from several searches. Every 13th video has vanished by the
 * details lookup; every 5th is longer than 3 minutes; every 11th isn't embeddable.
 */
/** Real YouTube IDs are 11 characters: v + 10 digits. */
const vid = k => 'v' + String(k).padStart(10, '0');

function fakeYouTube({ quotaOn = 0, failOn = [] } = {}) {
  const yt = { searches: [], detailCalls: [], offset: 0 }; // raise offset to get brand-new videos
  yt.api = {
    Search: {
      list(part, args) {
        yt.searches.push(args);
        const n = yt.searches.length;
        if (n === quotaOn) throw new Error('The request cannot be completed because you have exceeded your quota.');
        if (failOn.includes(n)) throw new Error('Backend Error');
        return { items: Array.from({ length: 50 }, (_, i) => {
          const id = vid((n * 37 + i) % 1200 + yt.offset);
          return { id: { kind: 'youtube#video', videoId: id }, snippet: {
            publishedAt: (n * 37 + i) % 1200 % 9 === 0 ? '2019-05-01T10:00:00Z' : '2026-10-01T10:00:00Z', channelId: `UC${(n * 37 + i) % 1200 % 7}`, channelTitle: `Prep &amp; Co ${(n * 37 + i) % 1200 % 7}`,
            title: `Don&#39;t miss this ${id}`, description: 'desc', thumbnails: { high: { url: `https://i.ytimg.com/${id}.jpg` } } } };
        }) };
      },
    },
    Videos: {
      list(part, args) {
        const ids = args.id.split(',');
        assert.ok(ids.length <= 50, 'videos.list takes at most 50 IDs');
        yt.detailCalls.push(ids);
        return { items: ids.filter(id => Number(id.slice(1)) % 13 !== 0).map(id => {
          const k = Number(id.slice(1));
          return { id, snippet: k % 10 === 3 ? { defaultAudioLanguage: 'hi' } : k % 10 === 4 ? {} : { defaultAudioLanguage: 'en-US' },
            contentDetails: { duration: k % 5 === 0 ? 'PT3M30S' : 'PT45S' },
            status: { embeddable: k % 11 !== 0 }, statistics: { viewCount: String(k * 10), likeCount: String(k) } };
        }) };
      },
    },
  };
  return yt;
}

/** Utilities.formatDate stand-in (UTC; the tests don't depend on the time zone). */
function formatUtc(d, f) {
  const x = new Date(d), p = n => String(n).padStart(2, '0');
  const parts = { yyyy: x.getUTCFullYear(), MM: p(x.getUTCMonth() + 1), dd: p(x.getUTCDate()), HH: p(x.getUTCHours()), mm: p(x.getUTCMinutes()), ss: p(x.getUTCSeconds()) };
  return f.split(/('[^']*')/).map(seg => seg.startsWith("'") ? seg.slice(1, -1) : seg.replace(/yyyy|MM|dd|HH|mm|ss/g, t => parts[t])).join('');
}

function load({ bq = fakeBigQuery(), yt = fakeYouTube(), prompts = [], fetch } = {}) {
  const book = fakeBook();
  const props = {}, triggers = [], mails = [], alerts = [], fetches = [], logs = [], sleeps = [], dialogs = [], cache = {}, cacheTtl = {};
  const webAppUrl = { value: null };
  const ui = {
    Button: { OK: 'OK', CANCEL: 'CANCEL' }, ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL' },
    createMenu() { const m = { items: [], addItem: (l, f) => (m.items.push(f), m), addSeparator: () => m, addToUi: () => { ui.menu = m.items; } }; return m; },
    alert: (title, msg) => { alerts.push({ title, msg: msg || '' }); },
    showModalDialog: (out, title) => { dialogs.push({ out, title }); },
    prompt: () => { const next = prompts.shift(); return { getSelectedButton: () => (next === null ? 'CANCEL' : 'OK'), getResponseText: () => next || '' }; },
  };
  const validation = () => { const b = { requireValueInList: () => b, requireNumberBetween: () => b, setAllowInvalid: () => b, setHelpText: () => b, build: () => ({}) }; return b; };
  const g = {
    console,
    SpreadsheetApp: { getActiveSpreadsheet: () => book, openById: () => book, getUi: () => ui, newDataValidation: validation, flush() { } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), getProperties: () => Object.assign({}, props), setProperty: (k, v) => { props[k] = String(v); }, deleteProperty: k => { delete props[k]; } }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() { } }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'me@example.com' }), getActiveUser: () => ({ getEmail: () => 'me@example.com' }), getScriptTimeZone: () => 'Asia/Kolkata' },
    Utilities: {
      formatDate: (d, tz, f) => formatUtc(d, f), newBlob: (text) => ({ text, getDataAsString: () => text }), sleep: ms => sleeps.push(ms), getUuid: () => require('crypto').randomUUID(),
      DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
      computeDigest: (alg, text, charset) => {
        assert.equal(alg, 'SHA_256'); assert.equal(charset, 'UTF_8');
        return Array.from(require('crypto').createHash('sha256').update(String(text), 'utf8').digest()).map(b => (b > 127 ? b - 256 : b)); // Java bytes are signed
      },
    },
    CacheService: { getScriptCache: () => ({ get: k => (k in cache ? cache[k] : null), put: (k, v, ttl) => { cache[k] = String(v); cacheTtl[k] = ttl; }, remove: k => { delete cache[k]; } }) },
    Logger: { log: m => logs.push(m) },
    MailApp: { sendEmail: (to, subject, body) => mails.push({ to, subject, body }) },
    ScriptApp: {
      getService: () => ({ getUrl: () => webAppUrl.value }),
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: fn => { const uid = String(1e9 + triggers.length + Math.floor(Math.random() * 1e6)); const t = { fn, uid, getHandlerFunction: () => fn, getUniqueId: () => uid }; const b = { timeBased: () => b, at: d => (t.at = d, b), everyDays: n => (t.everyDays = n, b), everyHours: n => (t.everyHours = n, b), everyMinutes: n => (t.everyMinutes = n, b), atHour: h => (t.atHour = h, b), after: ms => (t.after = ms, b), create: () => (triggers.push(t), t) }; return b; },
    },
    HtmlService: {
      createHtmlOutputFromFile: name => { const o = { name, meta: {}, setTitle: t => (o.title = t, o), setFaviconUrl: u => (o.favicon = u, o), addMetaTag: (k, v) => { assert.ok(ALLOWED_META.includes(k), `Apps Script rejects meta tag ${k}`); o.meta[k] = v; return o; }, getContent: () => fs.readFileSync(path.join(DIR, name + '.html'), 'utf8') }; return o; },
      createHtmlOutput: html => { const o = { html, setWidth: () => o, setHeight: () => o }; return o; },
    },
    UrlFetchApp: { fetch: (url, opts) => { fetches.push({ url, opts }); return (fetch || (() => ({ code: 200, body: '{}' })))(url, opts); } },
    YouTube: Object.assign({ I18nLanguages: { list: () => ({ items: [] }) } }, yt.api),
    BigQuery: bq.api,
  };
  g.UrlFetchApp.fetch = ((inner) => (url, opts) => { const r = inner(url, opts); return { getResponseCode: () => r.code, getContentText: () => r.body }; })(g.UrlFetchApp.fetch);
  vm.createContext(g);
  FILES.forEach(f => vm.runInContext(fs.readFileSync(path.join(DIR, f), 'utf8'), g, { filename: f }));
  // An admin session for tests that act as the owner: password, then the code from the email.
  // The sign-in email is taken back out of `mails` so mail assertions only see the pipeline's own.
  g.__admin = () => {
    if (!g.__adminToken || !vm.runInContext(`isAdmin_(${JSON.stringify(g.__adminToken)})`, g)) {
      if (!props.ADMIN_PW_HASH) vm.runInContext(`storeAdminPassword_(${JSON.stringify(ADMIN_PASSWORD)})`, g);
      const c = vm.runInContext(`adminSignIn({ password: ${JSON.stringify(ADMIN_PASSWORD)}, device: 'test runner' })`, g);
      const code = mails.pop().subject.match(/(\d{6})$/)[1];
      delete cache.ADMIN_CODES_SENT; // tests sign in far more often than 5 times an hour
      g.__adminToken = vm.runInContext(`adminVerifyCode({ challenge: ${JSON.stringify(c.challenge)}, code: '${code}', device: 'test runner' })`, g).token;
    }
    return g.__adminToken;
  };
  g.__log = events => vm.runInContext('logEvents', g)({ token: g.__admin(), events });
  // Values from the sandbox have the sandbox's Array/Object prototypes; clone them so
  // deepStrictEqual compares structure only.
  const run = expr => { const v = vm.runInContext(expr, g); return v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v; };
  const setting = key => { const sh = book.getSheetByName('Settings'); const row = sh.rows().find(r => r[0] === key); return row ? row[1] : undefined; };
  const setSetting = (key, v) => run(`writeSetting_(getSpreadsheet_(), ${JSON.stringify(key)}, ${JSON.stringify(v)})`);
  const reminders = () => triggers.filter(t => t.fn === 'sendExpiryReminder');
  return { g, run, book, bq, yt, props, triggers, sleeps, dialogs, webAppUrl, reminders, mails, alerts, fetches, logs, ui, cache, cacheTtl, prompts, setting, setSetting, lastAlert: () => alerts[alerts.length - 1] };
}

/* ---------- tests ---------- */

test('schema and settings are internally consistent', () => {
  const { run } = load();
  const tables = run('TABLES');
  const types = new Set(['STRING', 'INT64', 'BOOL', 'TIMESTAMP', 'FLOAT64', 'DATE', 'JSON']);
  for (const [name, t] of Object.entries(tables)) {
    const names = t.fields.map(f => f[0]);
    assert.equal(new Set(names).size, names.length, `${name}: duplicate columns`);
    t.fields.forEach(f => { assert.ok(types.has(f[1]), `${name}.${f[0]} type ${f[1]}`); assert.ok(['REQUIRED', 'NULLABLE'].includes(f[2])); });
    if (t.partitionField) {
      const pf = t.fields.find(f => f[0] === t.partitionField);
      assert.ok(pf && pf[1] === 'TIMESTAMP', `${name}: partition field must be a TIMESTAMP column`);
    }
    (t.clusterFields || []).forEach(c => assert.ok(names.includes(c), `${name}: cluster field ${c} missing`));
    assert.ok(t.fields.length <= 26, `${name}: fits a default sheet`);
  }
  const keys = run('SETTINGS').map(s => s.key);
  assert.equal(new Set(keys).size, keys.length, 'duplicate setting keys');
  const defaults = run('(() => { const c = {}; SETTINGS.forEach(s => c[s.key] = coerceSetting_(s, s.def)); c.TOPIC = "TOEFL"; return validateSettings_(c); })()');
  assert.deepEqual(defaults, [], 'defaults (plus a topic) are valid');
});

test('manifest: advanced services, scopes and an anonymous web app', () => {
  const m = JSON.parse(fs.readFileSync(path.join(DIR, 'appsscript.json'), 'utf8'));
  assert.equal(m.runtimeVersion, 'V8');
  const ids = m.dependencies.enabledAdvancedServices.map(s => s.serviceId).sort();
  assert.deepEqual(ids, ['bigquery', 'youtube']);
  assert.deepEqual(m.webapp, { executeAs: 'USER_DEPLOYING', access: 'ANYONE_ANONYMOUS' });
  ['bigquery', 'youtube.readonly', 'script.container.ui', 'script.external_request', 'script.scriptapp', 'script.send_mail', 'spreadsheets']
    .forEach(s => assert.ok(m.oauthScopes.includes('https://www.googleapis.com/auth/' + s), 'scope ' + s));
});

test('onOpen adds the FocusFeed menu', () => {
  const env = load();
  env.run('onOpen()');
  assert.deepEqual(env.ui.menu, ['setup', 'setGeminiApiKey', 'setAdminPassword', 'connectGithub', 'runCollect', 'runScore', 'runBuildFeed', 'runLoadEvents', 'openFeed', 'checkSetup']);
});

test('first Setup (sheets): asks for the topic, builds Settings + data tabs, removes empty Sheet1', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  assert.equal(env.setting('TOPIC'), 'TOEFL');
  assert.equal(env.setting('STORAGE'), 'sheets');
  assert.equal(env.book.getSheets()[0].name, 'Settings', 'Settings is the first tab');
  assert.deepEqual(env.book.getSheets().map(s => s.name).sort(), ['Settings', 'Topics', 'events', 'feed', 'pipeline_runs', 'raw_videos', 'scored_videos']);
  assert.equal(env.book.getSheets()[1].name, 'Topics', 'Topics comes right after Settings');
  const tables = env.run('TABLES');
  for (const name of Object.keys(tables)) {
    assert.deepEqual(env.book.getSheetByName(name).header(), tables[name].fields.map(f => f[0]));
    assert.equal(env.book.getSheetByName(name).getMaxColumns(), tables[name].fields.length, 'unused columns trimmed');
  }
  assert.equal(env.bq.calls.length, 0, 'no BigQuery calls in sheets mode');
  assert.equal(env.props.SPREADSHEET_ID, 'book1');
  assert.match(env.lastAlert().msg, /Topic: TOEFL · Storage: sheets/);
  assert.match(env.lastAlert().msg, /Set Gemini API key/);
});

test('Setup is idempotent and never overwrites values', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  env.setSetting('MIN_SCORE', 8);
  env.book.getSheetByName('raw_videos').getRange(2, 1, 1, 2).setValues([['run1', '2026-11-06']]);
  const before = env.book.getSheets().map(s => s.name);
  env.run('setup()');
  assert.deepEqual(env.book.getSheets().map(s => s.name), before);
  assert.equal(env.setting('MIN_SCORE'), 8);
  assert.equal(env.setting('TOPIC'), 'TOEFL');
  assert.equal(env.book.getSheetByName('raw_videos').get(2, 1), 'run1', 'data untouched');
  assert.equal(env.book.getSheetByName('Settings').rows().length, env.run('SETTINGS.length'), 'no duplicate setting rows');
  assert.doesNotMatch(env.lastAlert().msg, /created/);
});

test('Setup adds settings and columns missing from older versions', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  const raw = env.book.getSheetByName('raw_videos');
  const lastCol = raw.getLastColumn();
  raw.set(1, lastCol, ''); // pretend language didn't exist yet
  const settings = env.book.getSheetByName('Settings');
  const row = settings.rows().findIndex(r => r[0] === 'FEED_PAGE_SIZE') + 2;
  [1, 2, 3].forEach(c => settings.set(row, c, 'zz_old')); // a stale row stands in for the missing key
  env.run('setup()');
  assert.equal(raw.header().at(-1), 'language');
  assert.equal(env.setting('FEED_PAGE_SIZE'), 50);
  assert.match(env.lastAlert().msg, /New settings added: FEED_PAGE_SIZE/);
  assert.match(env.lastAlert().msg, /Columns added: raw_videos \(\+language\)/);
});

test('cancelling the topic prompt stops Setup without creating data tabs', () => {
  const env = load({ prompts: [null] });
  env.run('setup()');
  assert.ok(env.book.getSheetByName('Settings'));
  assert.equal(env.book.getSheetByName('raw_videos'), null);
  assert.match(env.lastAlert().title, /paused/);
});

test('invalid settings are reported and nothing else is built', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('ensureSettingsTab_(getSpreadsheet_())');
  env.setSetting('TOPIC', 'TOEFL');
  env.setSetting('STORAGE', 'bigquery');
  env.setSetting('SEARCHES_PER_DAY', 500);
  env.run('setup()');
  const msg = env.lastAlert().msg;
  assert.match(msg, /BQ_PROJECT_ID is empty/);
  assert.match(msg, /SEARCHES_PER_DAY must be a whole number from 1 to 90/);
  assert.equal(env.bq.calls.length, 0);
  assert.equal(env.book.getSheetByName('events'), null);
});

function bigQueryEnv(opts) {
  const env = load(Object.assign({ prompts: [] }, opts));
  env.run('ensureSettingsTab_(getSpreadsheet_())');
  env.setSetting('TOPIC', 'TOEFL');
  env.setSetting('STORAGE', 'bigquery');
  env.setSetting('BQ_PROJECT_ID', 'my-project');
  return env;
}

test('Setup (bigquery): dataset + partitioned tables, events landing tab, day-45 reminder', () => {
  const env = bigQueryEnv();
  env.run('setup()');
  const tables = env.run('TABLES');
  assert.ok(env.bq.datasets['my-project.focus_feed']);
  assert.equal(env.bq.datasets['my-project.focus_feed'].location, 'US');
  for (const [name, def] of Object.entries(tables)) {
    const t = env.bq.tables[`my-project.focus_feed.${name}`];
    assert.ok(t, `table ${name}`);
    assert.deepEqual(t.schema.fields.map(f => f.name), def.fields.map(f => f[0]));
    if (def.partitionField) assert.equal(t.timePartitioning.field, def.partitionField);
    else assert.equal(t.timePartitioning, undefined);
  }
  assert.deepEqual(env.book.getSheets().map(s => s.name).sort(), ['Settings', 'Topics', 'events'], 'only Topics and the events landing tab in the sheet');
  assert.equal(env.reminders().length, 1);
  const daysAhead = (env.reminders()[0].at - Date.now()) / DAY;
  assert.ok(daysAhead > 44.9 && daysAhead < 45.1, `reminder ~45 days out, got ${daysAhead}`);
  assert.match(String(env.setting('BQ_SANDBOX_EXPIRY')), /^\d{4}-\d{2}-\d{2} \(reminder email \d{4}-\d{2}-\d{2}\)$/);
  assert.match(env.lastAlert().msg, /dataset my-project\.focus_feed created/);
  assert.match(env.lastAlert().msg, /reminder email on/);
});

test('Setup (bigquery) re-run: no duplicates, one reminder, additive column migration', () => {
  const env = bigQueryEnv();
  env.run('setup()');
  const feed = env.bq.tables['my-project.focus_feed.feed'];
  // Pretend an older version had no "topic" column (REQUIRED in the schema): it can only
  // be added to an existing table as NULLABLE, at the end.
  feed.schema.fields = feed.schema.fields.filter(f => f.name !== 'topic');
  const inserts = env.bq.calls.filter(c => c.endsWith('.insert')).length;
  env.run('setup()');
  assert.equal(env.bq.calls.filter(c => c.endsWith('.insert')).length, inserts, 'nothing inserted twice');
  assert.equal(env.reminders().length, 1, 'reminder replaced, not duplicated');
  assert.deepEqual(JSON.parse(JSON.stringify(feed.schema.fields.at(-1))), { name: 'topic', type: 'STRING', mode: 'NULLABLE' });
  assert.match(env.lastAlert().msg, /All tables already exist/);
  assert.match(env.lastAlert().msg, /Columns added: feed \(\+topic\)/);
});

test('after billing + removed expirations, Setup clears the reminder', () => {
  const env = bigQueryEnv();
  env.run('setup()');
  const ds = env.bq.datasets['my-project.focus_feed'];
  delete ds.defaultTableExpirationMs; delete ds.defaultPartitionExpirationMs;
  Object.values(env.bq.tables).forEach(t => { delete t.expirationTime; if (t.timePartitioning) delete t.timePartitioning.expirationMs; });
  env.run('setup()');
  assert.equal(env.reminders().length, 0);
  assert.equal(env.props.BQ_EARLIEST_EXPIRY, undefined);
  assert.equal(env.setting('BQ_SANDBOX_EXPIRY'), 'none');
  assert.match(env.lastAlert().msg, /No sandbox expirations/);
});

test('table expiry removed but partition expiry left: warns instead of going quiet', () => {
  const env = bigQueryEnv();
  env.run('setup()');
  Object.values(env.bq.tables).forEach(t => { delete t.expirationTime; });
  env.run('setup()');
  assert.equal(env.reminders().length, 0);
  assert.match(env.lastAlert().msg, /still remove partition expiration on raw_videos/);
});

test('billing-enabled project (no sandbox): no reminder at all', () => {
  const env = bigQueryEnv({ bq: fakeBigQuery({ sandbox: false }) });
  env.run('setup()');
  assert.equal(env.reminders().length, 0);
  assert.equal(env.setting('BQ_SANDBOX_EXPIRY'), 'none');
});

test('wrong project or account: a readable error, Settings/tabs kept', () => {
  const env = bigQueryEnv({ bq: fakeBigQuery({ projects: ['someone-else'] }) });
  env.run('setup()');
  assert.equal(env.lastAlert().title, 'BigQuery setup failed');
  assert.match(env.lastAlert().msg, /"my-project" was not found, or me@example\.com has no access/);
  assert.ok(env.book.getSheetByName('events'));
});

test('existing dataset in another location is flagged', () => {
  const env = bigQueryEnv();
  env.bq.api.Datasets.insert({ datasetReference: { projectId: 'my-project', datasetId: 'focus_feed' }, location: 'asia-south1' }, 'my-project');
  env.run('setup()');
  assert.match(env.lastAlert().msg, /dataset is in asia-south1, not US/);
});

test('sendExpiryReminder emails once and removes its trigger', () => {
  const env = bigQueryEnv();
  env.run('setup()');
  env.run('sendExpiryReminder()');
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, 'me@example.com');
  assert.match(env.mails[0].subject, /BigQuery sandbox tables are deleted on \d{4}-\d{2}-\d{2}/);
  assert.match(env.mails[0].body, /my-project\.focus_feed/);
  assert.equal(env.reminders().length, 0);
});

test('onOpen toast appears only inside the last 15 days', () => {
  const env = bigQueryEnv();
  env.run('setup()');
  env.run('onOpen()');
  assert.equal(env.book.toasts.length, 0);
  env.props.BQ_EARLIEST_EXPIRY = String(Date.now() + 10 * DAY);
  env.run('onOpen()');
  assert.equal(env.book.toasts.length, 1);
});

test('Gemini key: validated with a header (never in the URL), stored only in Script Properties', () => {
  const env = load({ prompts: ['TOEFL', 'AIza-good-key'] });
  env.run('setup()');
  env.run('setGeminiApiKey()');
  assert.equal(env.props.GEMINI_API_KEY, 'AIza-good-key');
  const call = env.fetches.at(-1);
  assert.match(call.url, /\/v1beta\/models\/gemini-flash-latest$/);
  assert.doesNotMatch(call.url, /AIza/);
  assert.equal(call.opts.headers['x-goog-api-key'], 'AIza-good-key');
  const everyCell = env.book.getSheets().flatMap(s => Object.values(s.cells)).join('|');
  assert.doesNotMatch(everyCell, /AIza/);
});

test('Gemini key: a rejected key is not saved; an empty answer deletes the saved key', () => {
  const env = load({
    prompts: ['TOEFL', 'bad-key', ''],
    fetch: (url, opts) => opts.headers['x-goog-api-key'] === 'bad-key'
      ? { code: 400, body: JSON.stringify({ error: { message: 'API key not valid.' } }) }
      : { code: 200, body: '{}' },
  });
  env.run('setup()');
  env.props.GEMINI_API_KEY = 'old';
  env.run('setGeminiApiKey()');
  assert.equal(env.props.GEMINI_API_KEY, 'old');
  assert.match(env.lastAlert().msg, /API key not valid/);
  env.run('setGeminiApiKey()');
  assert.equal(env.props.GEMINI_API_KEY, undefined);
});

test('checkSetup reports account, settings, BigQuery, YouTube and Gemini', () => {
  const env = bigQueryEnv();
  env.run('setup()');
  env.props.GEMINI_API_KEY = 'k';
  env.run('checkSetup()');
  const msg = env.lastAlert().msg;
  assert.match(msg, /Running as: me@example\.com/);
  assert.match(msg, /✓ Settings OK \(topic: TOEFL, storage: bigquery\)/);
  assert.match(msg, /✓ BigQuery: 5 tables in my-project\.focus_feed/);
  assert.match(msg, /⚠ Sandbox: tables are deleted on/);
  assert.match(msg, /✓ YouTube Data API reachable/);
  assert.match(msg, /✓ Gemini key works/);
});

test('an empty, hand-made Settings tab still gets its header and rows', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.book.insertSheet('Settings');
  env.run('setup()');
  const sh = env.book.getSheetByName('Settings');
  assert.deepEqual(sh.header(), ['Key', 'Value', 'Notes']);
  assert.equal(env.setting('TOPIC'), 'TOEFL');
});

/* ---------- Collect (pipeline step 1) ---------- */

test('Setup schedules one daily collect at COLLECT_HOUR, and re-running keeps it at one', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  env.setSetting('COLLECT_HOUR', 6);
  env.run('setup()');
  const daily = env.triggers.filter(t => t.fn === 'runCollect');
  assert.equal(daily.length, 1);
  assert.equal(daily[0].everyDays, 1);
  assert.equal(daily[0].atHour, 6);
  assert.match(env.lastAlert().msg, /Daily collect scheduled daily around 6:00/);
});

test('search plan: SEARCHES_PER_DAY distinct searches that rotate day to day', () => {
  const env = load();
  const cfg = '({ TOPIC: "TOEFL", SEARCH_TERMS: ["TOEFL speaking template"], SEARCHES_PER_DAY: 50 })';
  const day1 = env.run(`searchPlan_(${cfg}, new Date('2026-11-07T08:00:00Z'))`);
  const day2 = env.run(`searchPlan_(${cfg}, new Date('2026-11-08T08:00:00Z'))`);
  const key = s => `${s.term}|${s.order}`;
  assert.equal(day1.length, 50);
  assert.equal(new Set(day1.map(key)).size, 50, 'no repeated search in a day');
  assert.notDeepEqual(day1.map(key), day2.map(key), 'next day searches differ');
  const all = env.run(`searchPlan_(${cfg.replace('50', '90')}, new Date('2026-11-07T08:00:00Z'))`).concat(day1);
  assert.ok(all.some(s => s.term === 'TOEFL speaking template'), 'own SEARCH_TERMS are used');
  assert.ok(day1.every(s => /^TOEFL/.test(s.term)));
});

test('ISO durations and HTML entities', () => {
  const env = load();
  assert.equal(env.run('parseIsoDuration_("PT45S")'), 45);
  assert.equal(env.run('parseIsoDuration_("PT1M5S")'), 65);
  assert.equal(env.run('parseIsoDuration_("PT1H2M3S")'), 3723);
  assert.equal(env.run('parseIsoDuration_("P0D")'), 0);
  assert.equal(env.run('parseIsoDuration_("junk")'), null);
  assert.equal(env.run('decodeEntities_("Don&#39;t &amp; &quot;win&quot;")'), 'Don\'t & "win"');
});

function collectEnv(opts = {}) {
  const env = bigQueryEnv(opts);
  env.run('setup()');
  return env;
}

test('collect (bigquery): 50 searches, unique rows batch-loaded into raw_videos, run logged', () => {
  const env = collectEnv();
  env.run('runCollect()');
  const rows = env.bq.rows.raw_videos;
  assert.equal(env.yt.searches.length, 50);
  assert.ok(rows.length > 500, `got ${rows.length} rows`);
  assert.equal(new Set(rows.map(r => r.video_id)).size, rows.length, 'one row per video per run');
  const r = rows.find(x => x.video_id === vid(38));
  assert.equal(r.title, `Don't miss this ${vid(38)}`);
  assert.equal(r.channel_title, `Prep & Co ${38 % 7}`);
  assert.equal(r.duration_sec, 45);
  assert.equal(r.view_count, 380);
  assert.equal(r.topic, 'TOEFL');
  const gone = rows.find(x => Number(x.video_id.slice(1)) % 13 === 0);
  assert.equal(gone.duration_sec, null, 'vanished video kept with null details');
  // every search asked for short, embeddable videos and was tagged for Shorts
  env.yt.searches.forEach(a => { assert.equal(a.videoDuration, 'short'); assert.equal(a.videoEmbeddable, 'true'); assert.match(a.q, /#shorts$/); assert.equal(a.maxResults, 50); });
  // details looked up 50 at a time
  assert.equal(env.yt.detailCalls.length, Math.ceil(rows.length / 50));
  // run log
  const log = env.bq.rows.pipeline_runs;
  assert.equal(log.length, 1);
  assert.equal(log[0].step, 'collect');
  assert.equal(log[0].status, 'ok');
  assert.equal(log[0].rows_in, 50);
  assert.equal(log[0].rows_out, rows.length);
  assert.equal(log[0].quota_units, 50 * 100 + env.yt.detailCalls.length);
  assert.equal(log[0].run_id, rows[0].run_id);
  // quota bookkeeping and summary
  const units = Object.entries(env.props).find(([k]) => k.startsWith('YT_UNITS_'));
  assert.equal(Number(units[1]), log[0].quota_units);
  assert.match(env.lastAlert().title, /Collect finished/);
  assert.match(env.lastAlert().msg, /50 searches → [\d,]+ unique videos/);
  assert.match(env.lastAlert().msg, /rows written to BigQuery raw_videos/);
  assert.ok(env.bq.calls.every(c => !/query/i.test(c)), 'no query jobs');
});

test('collect: the daily budget stops a second run early instead of exceeding the quota', () => {
  const env = collectEnv();
  env.run('runCollect()');
  const first = env.yt.searches.length;
  env.run('runCollect()');
  const second = env.yt.searches.length - first;
  assert.equal(first, 50);
  assert.ok(second > 0 && second < 50, `second run made ${second} searches`);
  const used = Number(Object.entries(env.props).find(([k]) => k.startsWith('YT_UNITS_'))[1]);
  assert.ok(used <= 10000 - 300, `stayed within budget: ${used}`);
  assert.match(env.lastAlert().msg, /stopped early: daily YouTube quota budget reached/);
  assert.equal(env.bq.rows.pipeline_runs.length, 2);
});

test('collect: YouTube quota error stops searching but keeps what was found', () => {
  const env = collectEnv({ yt: fakeYouTube({ quotaOn: 6 }) });
  env.run('runCollect()');
  assert.equal(env.yt.searches.length, 6);
  assert.ok(env.bq.rows.raw_videos.length > 0);
  assert.equal(env.bq.rows.pipeline_runs[0].status, 'ok');
  assert.equal(env.bq.rows.pipeline_runs[0].rows_in, 5);
  assert.match(env.lastAlert().msg, /quota is used up/);
});

test('collect: a few failed searches are skipped; three failures abort and are logged', () => {
  const ok = collectEnv({ yt: fakeYouTube({ failOn: [3] }) });
  ok.run('runCollect()');
  assert.equal(ok.bq.rows.pipeline_runs[0].rows_in, 49);
  assert.match(ok.lastAlert().msg, /failed: Backend Error/);

  const bad = collectEnv({ yt: fakeYouTube({ failOn: [2, 4, 6] }) });
  bad.run('runCollect()');
  assert.equal(bad.lastAlert().title, 'Collect failed');
  assert.equal(bad.bq.rows.raw_videos, undefined, 'nothing half-loaded');
  assert.equal(bad.bq.rows.pipeline_runs[0].status, 'error');
});

test('collect: a failed load job is reported with BigQuery\'s message and logged as an error', () => {
  const env = collectEnv();
  env.bq.loadError = 'Invalid timestamp';
  env.run('runCollect()');
  assert.equal(env.lastAlert().title, 'Collect failed');
  assert.match(env.lastAlert().msg, /Loading raw_videos failed: Invalid timestamp — row 1: bad value/);
  assert.equal(env.run('lastRun_("collect").status'), 'error');
});

test('collect from a trigger rethrows errors so Apps Script emails them', () => {
  const env = collectEnv();
  env.bq.loadError = 'boom';
  env.g.SpreadsheetApp.getUi = () => { throw new Error('Cannot call SpreadsheetApp.getUi() from this context.'); };
  assert.throws(() => env.run('runCollect()'), /Loading raw_videos failed: boom/);
});

test('collect (sheets): rows appended under the header with real dates, oldest pruned past LITE_MAX_ROWS', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  env.setSetting('LITE_MAX_ROWS', 1500);
  env.run('runCollect()');
  const raw = env.book.getSheetByName('raw_videos');
  const header = raw.header();
  const firstRun = raw.rows();
  assert.ok(firstRun.length > 1000 && firstRun.length < 1500, `first run: ${firstRun.length} rows`);
  assert.ok(firstRun[0][header.indexOf('collected_at')] instanceof Date || Object.prototype.toString.call(firstRun[0][header.indexOf('collected_at')]) === '[object Date]');
  assert.equal(env.book.getSheetByName('pipeline_runs').rows().length, 1);
  env.props[Object.keys(env.props).find(k => k.startsWith('YT_UNITS_'))] = '0'; // pretend it's a new quota day
  env.run('runCollect()');
  const after = raw.rows();
  assert.equal(after.length, 1500, 'capped at LITE_MAX_ROWS');
  const runIds = new Set(after.map(r => r[header.indexOf('run_id')]));
  assert.equal(runIds.size, 2);
  const runs = env.book.getSheetByName('pipeline_runs').rows();
  assert.equal(after.at(-1)[header.indexOf('run_id')], runs.at(-1)[0], 'newest rows are at the bottom');
  const kept = after.filter(r => r[header.indexOf('run_id')] === firstRun[0][header.indexOf('run_id')]).length;
  const vid = header.indexOf('video_id');
  assert.deepEqual(after.slice(0, kept).map(r => r[vid]), firstRun.slice(-kept).map(r => r[vid]), 'the oldest rows were the ones deleted');
  const runsHeader = env.book.getSheetByName('pipeline_runs').header();
  assert.equal(after.length - kept, runs.at(-1)[runsHeader.indexOf('rows_out')], 'every row of the newest run is kept');
  assert.ok(kept < firstRun.length, 'some first-run rows were pruned');
});

test('checkSetup shows the schedule, last collect and units used today', () => {
  const env = collectEnv();
  env.run('runCollect()');
  env.run('checkSetup()');
  const msg = env.lastAlert().msg;
  assert.match(msg, /✓ Daily collect scheduled \(around 14:00\)/);
  assert.match(msg, /✓ Last collect: .* UTC, ok, \d+ rows/);
  assert.match(msg, /YouTube units used today: \d+ of 10000/);
});

/* ---------- Score (pipeline step 2) ---------- */

/**
 * Gemini stand-in. Scores each item from the number in its title (v38 → 38 % 11 = 5), and
 * can misbehave on chosen calls: { 3: '429', 4: 'daily', 5: '500', 6: 'garbage', 7: 'skip' }.
 * `clock` advances a fake Date.now by the given ms per call (for time-limit tests).
 */
function fakeGemini({ on = {}, models = {}, clock = 0, env } = {}) {
  const gem = { calls: [] };
  gem.fetch = (url, opts) => {
    const model = decodeURIComponent(url.match(/models\/([^:?]+)/)[1]);
    if (!/:generateContent$/.test(url)) return models[model] === 'missing' ? { code: 404, body: '{"error":{"message":"not found"}}' } : { code: 200, body: '{}' }; // key/model check
    const body = JSON.parse(opts.payload);
    const items = JSON.parse(body.contents[0].parts[0].text);
    gem.calls.push({ url, opts, body, items, model });
    if (clock && env) env.run(`__now += ${clock}`);
    const mode = on[gem.calls.length] || { busy: '500', daily: 'daily', missing: 'missing' }[models[model]];
    if (mode === 'missing') return { code: 404, body: JSON.stringify({ error: { code: 404, message: `models/${model} is not found` } }) };
    const err = (code, message, details) => ({ code, body: JSON.stringify({ error: { code, message, details } }) });
    if (mode === '429') { delete on[gem.calls.length]; return err(429, 'Resource exhausted', [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7s' }]); }
    if (mode === 'daily') return err(429, 'Quota exceeded: requests per day', [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }]);
    if (mode === '500') return err(503, 'The model is overloaded');
    if (mode === 'badkey') return err(400, 'API key not valid. Please pass a valid API key.');
    let answer = items.map(it => ({ id: it.id, score: Number(it.title.match(/v(\d+)/)[1]) % 11, reason: `about ${it.title.slice(-4)}` }));
    if (mode === 'skip') { answer = answer.slice(1); answer[0].score = 99; answer.push({ id: '3', score: 0, reason: 'dup' }); } // drop id 1, id 2 out of range, duplicate id 3
    const text = mode === 'garbage' ? 'Sure! Here are the scores:' : JSON.stringify(answer);
    const modelVersion = model === 'gemini-flash-latest' ? 'gemini-test-flash-001' : `${model}-001`;
    return { code: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], modelVersion }) };
  };
  return gem;
}

function scoreEnv({ storage = 'bigquery', gemini = {}, fallback } = {}) {
  let gem;
  const opts = { fetch: (u, o) => gem.fetch(u, o) };
  const env = storage === 'bigquery' ? bigQueryEnv(opts) : load(Object.assign({ prompts: ['TOEFL'] }, opts));
  gem = fakeGemini(Object.assign({ env }, gemini));
  env.gem = gem;
  env.run('setup()');
  if (fallback !== undefined) env.setSetting('GEMINI_FALLBACK_MODELS', fallback);
  env.props.GEMINI_API_KEY = 'AIza-test';
  env.run('runCollect()');
  return env;
}

const feedEligible = rows => rows.filter(r => r.embeddable && r.duration_sec >= 1 && r.duration_sec <= 180);
const pv = env => env.run('promptVersion_(readSettings_(getSpreadsheet_()))');

test('Setup schedules the daily score an hour after collect', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  env.setSetting('COLLECT_HOUR', 23);
  env.run('setup()');
  const daily = env.triggers.filter(t => t.fn === 'runScore');
  assert.equal(daily.length, 1);
  assert.equal(daily[0].atHour, 0, 'wraps past midnight');
});

test('score (bigquery): every feed-eligible video scored once, in batches of 25, saved and logged', () => {
  const env = scoreEnv();
  env.run('runScore()');
  const eligible = feedEligible(env.bq.rows.raw_videos);
  const scored = env.bq.rows.scored_videos;
  assert.equal(scored.length, eligible.length);
  assert.deepEqual(new Set(scored.map(s => s.video_id)), new Set(eligible.map(r => r.video_id)));
  assert.equal(env.gem.calls.length, Math.ceil(eligible.length / 25));
  env.gem.calls.forEach(c => {
    assert.ok(c.items.length <= 25);
    assert.deepEqual(c.items.map(i => i.id), c.items.map((_, i) => String(i + 1)), 'short numeric ids');
    assert.equal(c.opts.headers['x-goog-api-key'], 'AIza-test');
    assert.doesNotMatch(c.url, /AIza/);
    assert.match(c.url, /models\/gemini-flash-latest:generateContent$/);
    assert.equal(c.body.generationConfig.temperature, 0);
    assert.equal(c.body.generationConfig.responseMimeType, 'application/json');
    assert.equal(c.body.generationConfig.responseSchema.type, 'ARRAY');
    assert.match(c.body.systemInstruction.parts[0].text, /learning "TOEFL"/);
    c.items.forEach(i => assert.ok(i.description.length <= 300 && i.title.length <= 200));
  });
  const v38 = scored.find(s => s.video_id === vid(38));
  assert.deepEqual([v38.score, v38.model, v38.prompt_version, v38.topic], [38 % 11, 'gemini-test-flash-001', pv(env), 'TOEFL']);
  const log = env.bq.rows.pipeline_runs.filter(r => r.step === 'score');
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].status, log[0].rows_in, log[0].rows_out, log[0].quota_units], ['ok', eligible.length, eligible.length, env.gem.calls.length]);
  const msg = env.lastAlert().msg;
  assert.match(env.lastAlert().title, /Score finished/);
  assert.match(msg, new RegExp(`Scored ${eligible.length.toLocaleString('en-US')} videos in ${env.gem.calls.length} Gemini calls \\(gemini-test-flash-001\\)`));
  assert.match(msg, /scored 7 or more \(MIN_SCORE\)/);
  assert.match(msg, /Spread: 0–3: \d+ · 4–6: \d+ · 7–8: \d+ · 9–10: \d+/);
  assert.match(msg, /Top: "Don't miss this v\d+" — 10: about/);
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 0, 'nothing left, no continuation');
  assert.ok(env.bq.calls.includes('Jobs.getQueryResults'), 'polled until the query finished');

  env.run('runScore()');
  assert.match(env.lastAlert().msg, /Nothing new to score/);
  assert.equal(env.bq.rows.scored_videos.length, eligible.length, 'second run scores nothing twice');
});

test('score: skipped or invalid answers are stored as unscored and not retried', () => {
  const env = scoreEnv({ gemini: { on: { 2: 'skip', 4: 'garbage' } } });
  env.run('runScore()');
  const scored = env.bq.rows.scored_videos;
  const nulls = scored.filter(s => s.score === null);
  assert.equal(nulls.length, 2 + 25, 'a skipped id, an out-of-range score, and a whole unusable batch');
  assert.ok(scored.every(s => s.score === null || (s.score >= 0 && s.score <= 10)), 'out-of-range 99 ignored');
  const third = env.gem.calls[1].items[2];
  const v3 = scored.find(s => s.video_id === vid(Number(third.title.match(/v(\d+)/)[1])));
  assert.equal(v3.reason, `about ${third.title.slice(-4)}`, 'first answer for a duplicated id wins');
  assert.ok(nulls.some(s => /model skipped/.test(s.reason)));
  assert.ok(nulls.some(s => /no usable score: Gemini returned malformed JSON/.test(s.reason)));
  assert.match(env.lastAlert().msg, /27 videos got no usable score/);
  const calls = env.gem.calls.length;
  env.run('runScore()');
  assert.equal(env.gem.calls.length, calls, 'unscorable videos are not sent again');
});

test('score: a 429 is retried after Gemini\'s retryDelay', () => {
  const env = scoreEnv({ gemini: { on: { 3: '429' } }, fallback: 'none' }); // no fallback: wait it out
  env.run('runScore()');
  assert.ok(env.sleeps.includes(7500), `slept ${env.sleeps}`);
  assert.equal(env.bq.rows.scored_videos.filter(s => s.score === null).length, 0);
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
});

test('score: daily Gemini quota stops cleanly, keeps earlier batches, no continuation', () => {
  const env = scoreEnv({ gemini: { on: { 3: 'daily' } }, fallback: 'none' });
  env.run('runScore()');
  assert.equal(env.gem.calls.length, 3);
  assert.equal(env.bq.rows.scored_videos.length, 50, 'first two batches saved');
  assert.match(env.lastAlert().msg, /every Gemini model is out of daily quota/);
  assert.match(env.lastAlert().msg, /left for the next run/);
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 0);
  assert.equal(env.bq.rows.pipeline_runs.find(r => r.step === 'score').rows_in, 50);
});

test('score: an overloaded model stops for now and continues a minute later', () => {
  const env = scoreEnv({ gemini: { on: { 2: '500', 3: '500', 4: '500', 5: '500' } }, fallback: 'none' });
  env.run('runScore()');
  assert.equal(env.bq.rows.scored_videos.length, 25);
  assert.match(env.lastAlert().msg, /gemini-flash-latest overloaded \(The model is overloaded\)/);
  assert.match(env.lastAlert().msg, /no Gemini model is available right now/);
  const cont = env.triggers.filter(t => t.fn === 'continueScore');
  assert.equal(cont.length, 1);
  assert.equal(cont[0].after, 60000);
  env.run('continueScore()');
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 0, 'continuation removes itself when done');
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
});

test('score: running out of time saves progress and schedules one continuation', () => {
  const env = scoreEnv({ gemini: { clock: 70 * 1000 } });
  env.run('globalThis.__now = Date.now(); Date.now = () => globalThis.__now;');
  env.run('runScore()');
  const calls = env.gem.calls.length;
  assert.ok(calls >= 3 && calls <= 5, `${calls} calls before the 4.5 min budget`);
  assert.equal(env.bq.rows.scored_videos.length, calls * 25);
  assert.match(env.lastAlert().msg, /left: continuing automatically in about a minute/);
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 1);
});

test('score: a rejected key fails the run, saves nothing, and is logged', () => {
  const env = scoreEnv({ gemini: { on: { 1: 'badkey' } } });
  env.run('runScore()');
  assert.equal(env.lastAlert().title, 'Score failed');
  assert.match(env.lastAlert().msg, /API key not valid/);
  assert.equal(env.bq.rows.scored_videos, undefined);
  const log = env.bq.rows.pipeline_runs.find(r => r.step === 'score');
  assert.equal(log.status, 'error');
  assert.equal(env.gem.calls.length, 1, 'no retries for a bad request');
});

test('score: no key saved gives a clear message', () => {
  const env = scoreEnv();
  delete env.props.GEMINI_API_KEY;
  env.run('runScore()');
  assert.match(env.lastAlert().msg, /No Gemini key saved yet/);
  assert.equal(env.gem.calls.length, 0);
});

test('score (sheets): reads the raw_videos tab, appends to scored_videos, skips what is done', () => {
  const env = scoreEnv({ storage: 'sheets' });
  env.run('runScore()');
  const raw = env.run('sheetsReadTable_(getSpreadsheet_(), "raw_videos")');
  const scored = env.run('sheetsReadTable_(getSpreadsheet_(), "scored_videos")');
  assert.equal(scored.length, feedEligible(raw).length);
  assert.ok(scored.every(s => s.prompt_version === pv(env) && s.topic === 'TOEFL'));
  const calls = env.gem.calls.length;
  env.run('runScore()');
  assert.equal(env.gem.calls.length, calls);
  assert.match(env.lastAlert().msg, /Nothing new to score/);
});

test('score from a trigger rethrows so Apps Script emails the failure', () => {
  const env = scoreEnv({ gemini: { on: { 1: 'badkey' } } });
  env.g.SpreadsheetApp.getUi = () => { throw new Error('no ui'); };
  assert.throws(() => env.run('runScore()'), /API key not valid/);
});

test('checkSetup shows both daily jobs and their last runs', () => {
  const env = scoreEnv();
  env.run('runScore()');
  env.run('checkSetup()');
  const msg = env.lastAlert().msg;
  assert.match(msg, /✓ Daily collect scheduled \(around 14:00\)/);
  assert.match(msg, /✓ Daily score scheduled \(around 15:00\)/);
  assert.match(msg, /✓ Last score: .* UTC, ok, \d+ rows/);
});

test('score: a hard failure mid-run still saves the batches scored before it', () => {
  const env = scoreEnv({ gemini: { on: { 3: 'badkey' } } });
  env.run('runScore()');
  assert.equal(env.lastAlert().title, 'Score failed');
  assert.equal(env.bq.rows.scored_videos.length, 50);
  const log = env.bq.rows.pipeline_runs.find(r => r.step === 'score');
  assert.deepEqual([log.status, log.rows_out], ['error', 50]);
});

test('score: Gemini overloaded from the start retries by itself every 10 minutes, 3 times at most', () => {
  const env = scoreEnv({ fallback: 'none' });
  const realFetch = env.gem.fetch;
  let busy = true;
  env.gem.fetch = (url, opts) => (busy && /:generateContent$/.test(url)
    ? (env.gem.calls.push({}), { code: 503, body: JSON.stringify({ error: { code: 503, message: 'This model is currently experiencing high demand.' } }) })
    : realFetch(url, opts));
  env.run('runScore()');
  assert.deepEqual(env.sleeps.filter(ms => ms >= 5000), [5000, 10000, 20000], 'backs off 5 s, 10 s, 20 s');
  assert.equal(env.bq.rows.scored_videos, undefined);
  let cont = env.triggers.filter(t => t.fn === 'continueScore');
  assert.equal(cont.length, 1);
  assert.equal(cont[0].after, 10 * 60 * 1000);
  assert.match(env.lastAlert().msg, /Nothing scored yet: [\d,]+ videos are waiting/);
  assert.match(env.lastAlert().msg, /try again by itself in 10 minutes \(attempt 1 of 3\)/);
  env.run('continueScore()');
  env.run('continueScore()');
  assert.match(env.lastAlert().msg, /attempt 3 of 3/);
  env.run('continueScore()');
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 0, 'gives up after 3 idle retries');
  assert.match(env.lastAlert().msg, /Try FocusFeed → Run score now later/);

  busy = false; // Gemini recovers: a run makes progress and the retry counter resets
  env.run('runScore()');
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
  assert.equal(env.props.SCORE_IDLE_RETRIES, undefined);
});

test('score: saves every 2 batches, so a run cut off by Apps Script loses at most one chunk', () => {
  const env = scoreEnv();
  const savedAtCall = [];
  const inner = env.gem.fetch;
  env.gem.fetch = (url, opts) => {
    if (/:generateContent$/.test(url)) savedAtCall.push((env.bq.rows.scored_videos || []).length);
    return inner(url, opts);
  };
  env.run('runScore()');
  assert.deepEqual(savedAtCall.slice(0, 6), [0, 0, 50, 50, 100, 100], 'already in BigQuery before each call');
  const loads = Object.keys(env.bq.jobs).filter(id => id.startsWith('focusfeed_scored_videos_'));
  assert.equal(loads.length, Math.ceil(env.gem.calls.length / 2));
  assert.equal(new Set(loads).size, loads.length, 'unique job IDs per chunk');
  const log = env.bq.rows.pipeline_runs.find(r => r.step === 'score');
  assert.equal(log.rows_out, env.bq.rows.scored_videos.length);
});

test('score: least thinking first; a model that rejects a setting steps down once and is remembered', () => {
  const env = scoreEnv();
  const inner = env.gem.fetch;
  const sent = [];
  env.gem.fetch = (url, opts) => {
    if (/:generateContent$/.test(url)) {
      const t = JSON.parse(opts.payload).generationConfig.thinkingConfig;
      sent.push(t ? JSON.stringify(t) : 'none');
      if (t && t.thinkingLevel) { // a 2.x-style model: knows thinkingBudget only
        return { code: 400, body: JSON.stringify({ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "thinkingLevel" at generation_config.thinking_config' } }) };
      }
    }
    return inner(url, opts);
  };
  env.run('runScore()');
  assert.deepEqual(sent.slice(0, 4), ['{"thinkingLevel":"minimal"}', '{"thinkingLevel":"low"}', '{"thinkingBudget":0}', '{"thinkingBudget":0}']);
  assert.ok(sent.slice(2).every(t => t === '{"thinkingBudget":0}'), 'remembered for the rest of the run');
  assert.equal(env.props['GEMINI_THINKING_STEP_gemini-flash-latest'], '2');
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
});

test('score: a model that rejects every thinking setting gets none', () => {
  const env = scoreEnv();
  const inner = env.gem.fetch;
  let rejected = 0;
  env.gem.fetch = (url, opts) => {
    if (/:generateContent$/.test(url) && JSON.parse(opts.payload).generationConfig.thinkingConfig) {
      rejected++;
      return { code: 400, body: JSON.stringify({ error: { code: 400, message: 'Thinking is not supported for this model.' } }) };
    }
    return inner(url, opts);
  };
  env.run('runScore()');
  assert.equal(rejected, 3);
  assert.equal(env.props['GEMINI_THINKING_STEP_gemini-flash-latest'], '3');
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
});

test('score: requests start with minimal thinking, and the popup shows the speed', () => {
  const env = scoreEnv();
  env.run('runScore()');
  assert.deepEqual(env.gem.calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
  assert.match(env.lastAlert().msg, /Speed: \d+s per Gemini call/);
  assert.match(env.bq.rows.pipeline_runs.find(r => r.step === 'score').message, /avg \d+s per Gemini call/);
});

/* ---------- model fallback ---------- */

test('fallback: an overloaded main model hands over to the next one for the rest of the run', () => {
  const env = scoreEnv({ gemini: { models: { 'gemini-flash-latest': 'busy' } } });
  env.run('runScore()');
  const primary = env.gem.calls.filter(c => c.model === 'gemini-flash-latest');
  assert.equal(primary.length, 2, 'two quick tries on the main model, not four');
  assert.ok(env.gem.calls.slice(2).every(c => c.model === 'gemini-flash-lite-latest'), 'never goes back to the busy model');
  const scored = env.bq.rows.scored_videos;
  assert.equal(scored.length, feedEligible(env.bq.rows.raw_videos).length, 'nothing lost: the failed batch was redone');
  assert.ok(scored.every(s => s.model === 'gemini-flash-lite-latest-001'));
  const msg = env.lastAlert().msg;
  assert.match(msg, /gemini-flash-latest overloaded \(The model is overloaded\); switched to gemini-flash-lite-latest/);
  assert.match(msg, /Gemini calls \(gemini-flash-lite-latest-001\)/);
  assert.equal(env.bq.rows.pipeline_runs.find(r => r.step === 'score').rows_in, scored.length);
});

test('fallback: daily quota on one model and a missing model are both skipped', () => {
  const env = scoreEnv({ gemini: { on: { 4: 'daily' }, models: { 'gemini-flash-lite-latest': 'missing' } }, fallback: 'gemini-flash-lite-latest, gemini-2.5-flash' });
  env.run('runScore()');
  const msg = env.lastAlert().msg;
  assert.match(msg, /gemini-flash-latest out of daily quota \(Quota exceeded: requests per day\); switched to gemini-flash-lite-latest/);
  assert.match(msg, /gemini-flash-lite-latest not found \(.*\); switched to gemini-2\.5-flash/);
  assert.match(msg, /\(gemini-test-flash-001, gemini-2\.5-flash-001\)/);
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
});

test('fallback: when every model is busy it stops and retries later', () => {
  const busy = { 'gemini-flash-latest': 'busy', 'gemini-flash-lite-latest': 'busy', 'gemini-2.5-flash': 'busy' };
  const env = scoreEnv({ gemini: { models: busy }, fallback: 'gemini-flash-lite-latest, gemini-2.5-flash' });
  env.run('runScore()');
  assert.deepEqual(env.gem.calls.map(c => c.model), ['gemini-flash-latest', 'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-flash-lite-latest',
    'gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-2.5-flash'], 'last model gets the full 4 tries');
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 1);
  assert.match(env.lastAlert().msg, /Nothing scored yet/);
});

test('fallback: every model out of daily quota stops without a continuation', () => {
  const daily = { 'gemini-flash-latest': 'daily', 'gemini-flash-lite-latest': 'daily', 'gemini-2.5-flash': 'daily' };
  const env = scoreEnv({ gemini: { models: daily }, fallback: 'gemini-flash-lite-latest, gemini-2.5-flash' });
  env.run('runScore()');
  assert.equal(env.gem.calls.length, 3);
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 0);
});

test('fallback: a main model that does not exist, with fallback off, explains what to fix', () => {
  const env = scoreEnv({ gemini: { models: { 'gemini-flash-latest': 'missing' } }, fallback: 'none' });
  env.run('runScore()');
  assert.equal(env.lastAlert().title, 'Score failed');
  assert.match(env.lastAlert().msg, /None of the Gemini models exist \(gemini-flash-latest\)\. Fix GEMINI_MODEL/);
});

test('checkSetup lists which fallback models work', () => {
  const env = scoreEnv({ gemini: { models: { 'gemini-2.5-flash': 'missing' } }, fallback: 'gemini-flash-lite-latest, gemini-2.5-flash' });
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /Fallback models: gemini-flash-lite-latest ✓ · gemini-2\.5-flash ✗ not found/);
});

test('fallback: busy models followed by a missing last model stop gently and retry, not fail', () => {
  const env = scoreEnv({
    gemini: { models: { 'gemini-flash-latest': 'busy', 'gemini-flash-lite-latest': 'busy', 'gemini-2.5-flash': 'missing' } },
    fallback: 'gemini-flash-lite-latest, gemini-2.5-flash',
  });
  env.run('runScore()');
  assert.equal(env.lastAlert().title, 'Score finished');
  const msg = env.lastAlert().msg;
  assert.match(msg, /gemini-flash-latest overloaded \(The model is overloaded\); switched to gemini-flash-lite-latest/);
  assert.match(msg, /gemini-2\.5-flash not found/);
  assert.match(msg, /no Gemini model is available right now/);
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 1, 'tries again in 10 minutes');
});

test('fallback: a rate limit hands over at once when another model is left', () => {
  const env = scoreEnv({ gemini: { on: { 1: '429' } } });
  env.run('runScore()');
  assert.equal(env.sleeps.filter(ms => ms === 7500).length, 0, 'did not wait out the rate limit');
  assert.equal(env.gem.calls[1].model, 'gemini-flash-lite-latest');
  assert.match(env.lastAlert().msg, /gemini-flash-latest rate-limited \(Resource exhausted\); switched to gemini-flash-lite-latest/);
});

test('a failed run still shows what happened with each model', () => {
  const env = scoreEnv({ gemini: { on: { 1: '500', 2: '500', 3: 'badkey' } } });
  env.run('runScore()');
  assert.equal(env.lastAlert().title, 'Score failed');
  assert.match(env.lastAlert().msg, /API key not valid/);
  assert.match(env.lastAlert().msg, /⚠ gemini-flash-latest overloaded .*; switched to gemini-flash-lite-latest/);
});

/* ---------- Feed (step 3) and web app (step 4) ---------- */

function expectedFeed(env) {
  const eligible = new Map(feedEligible(env.bq.rows.raw_videos).map(r => [r.video_id, r]));
  return env.bq.rows.scored_videos.filter(s => s.score !== null && s.score >= 7 && eligible.has(s.video_id));
}

test('feed (bigquery): every score run rebuilds the feed with videos scoring 7 or more', () => {
  const env = scoreEnv();
  env.run('runScore()');
  const feed = env.bq.rows.feed;
  const want = expectedFeed(env);
  assert.equal(feed.length, want.length);
  assert.ok(feed.length > 0 && feed.every(v => v.score >= 7));
  assert.match(env.lastAlert().msg, new RegExp(`Feed rebuilt: ${feed.length.toLocaleString('en-US')} videos ready to watch`));
  const log = env.bq.rows.pipeline_runs.find(r => r.step === 'build_feed');
  assert.deepEqual([log.status, log.rows_out], ['ok', feed.length]);
});

test('feed: Build feed now works on its own, and uses the newest score per video', () => {
  const env = scoreEnv();
  env.run('runScore()');
  const v = env.bq.rows.feed[0].video_id;
  env.bq.rows.scored_videos.push({ run_id: 'later', scored_at: '2099-01-01T00:00:00.000Z', topic: 'TOEFL', video_id: v, score: 2, reason: 'rescored low', model: 'm', prompt_version: pv(env) });
  env.run('runBuildFeed()');
  assert.ok(!env.bq.rows.feed.some(x => x.video_id === v), 'a newer low score drops it');
  assert.match(env.lastAlert().msg, /✓ \d+ videos in the feed/);
});

test('feed (sheets): the feed tab is rewritten, not appended to', () => {
  const env = scoreEnv({ storage: 'sheets' });
  env.run('runScore()');
  const first = env.run('sheetsReadTable_(getSpreadsheet_(), "feed")');
  assert.ok(first.length > 0 && first.every(v => v.score >= 7 && v.topic === 'TOEFL'));
  env.run('runBuildFeed()');
  const again = env.run('sheetsReadTable_(getSpreadsheet_(), "feed")');
  assert.equal(again.length, first.length, 'rebuilt in place');
});

test('web app: doGet serves Index.html with a title and phone viewport', () => {
  const env = load();
  const out = env.g.doGet({ parameter: {} });
  assert.equal(out.name, 'Index');
  assert.equal(out.title, 'FocusFeed');
  assert.match(out.meta.viewport, /width=device-width/);
  const html = out.getContent();
  assert.match(html, /google\.script\.run/);
  assert.match(html, /getFeedPage/);
  assert.match(html, /logEvents/);
  assert.match(html, /youtube\.com\/iframe_api/);
});

function feedEnv(storage = 'bigquery') {
  const env = scoreEnv({ storage });
  env.run('runScore()');
  env.alerts.length = 0;
  return env;
}

test('getFeedPage (bigquery): 50 at a time, best first, skipping what this session loaded', () => {
  const env = feedEnv();
  const p1 = env.run('getFeedPage({ token: __admin(), seed: "abc" })');
  assert.equal(p1.topic, 'TOEFL');
  assert.equal(p1.videos.length, Math.min(50, env.bq.rows.feed.length));
  assert.equal(p1.more, env.bq.rows.feed.length > 50);
  const scores = p1.videos.map(v => v.score);
  assert.deepEqual(scores, scores.slice().sort((a, b) => b - a), 'best first');
  assert.deepEqual(Object.keys(p1.videos[0]).sort(), ['boosted', 'channel', 'id', 'liked', 'popular', 'reason', 'score', 'seconds', 'title']);
  const p2 = env.run(`getFeedPage({ token: __admin(), seed: "abc", exclude: ${JSON.stringify(p1.videos.map(v => v.id))} })`);
  assert.ok(p2.videos.every(v => !p1.videos.some(x => x.id === v.id)), 'no repeats in a session');
});

test('logEvents: valid events land in the events tab; junk is dropped', () => {
  const env = feedEnv();
  const now = new Date().toISOString();
  const n = env.run(`__log([
    { video_id: 'abcdefghijk', event_type: 'watch', watch_ms: 12345.6, position: 0, session_id: 'sess123456', at: '${now}' },
    { video_id: 'abcdefghijl', event_type: 'skip', watch_ms: -5, position: 1, session_id: 'sess123456', at: '1999-01-01T00:00:00Z' },
    { video_id: 'bad id', event_type: 'watch' },
    { video_id: 'abcdefghijm', event_type: 'delete_everything' },
    null,
  ])`);
  assert.equal(n, 2);
  const rows = env.run('sheetsReadTable_(getSpreadsheet_(), "events")');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => [r.video_id, r.event_type, r.watch_ms, r.topic]), [['abcdefghijk', 'watch', 12346, 'TOEFL'], ['abcdefghijl', 'skip', 0, 'TOEFL']]);
  assert.ok(Date.now() - Date.parse(rows[1].event_at) < 60000, 'implausible client time replaced by server time');
  assert.ok(rows.every(r => /^[0-9a-f-]{36}$/.test(r.event_id)));
  assert.equal(env.run('logEvents("nope")'), 0);
});

test('getFeedPage hides videos watched or skipped recently, unless includeSeen', () => {
  const env = feedEnv();
  const all = env.run('getFeedPage({ token: __admin(), seed: "s" })').videos;
  const seen = all.slice(0, 3).map((v, i) => ({ video_id: v.id, event_type: i ? 'skip' : 'watch', watch_ms: 5000, position: i, session_id: 'sess123456', at: new Date().toISOString() }));
  env.run(`__log(${JSON.stringify(seen)})`);
  const after = env.run('getFeedPage({ token: __admin(), seed: "s" })').videos.map(v => v.id);
  assert.ok(seen.every(e => !after.includes(e.video_id)));
  env.setSetting('FEED_PAGE_SIZE', 200); // skips also lower their channel a little, so look past the top 50
  const again = env.run('getFeedPage({ token: __admin(), seed: "s", includeSeen: true })').videos.map(v => v.id);
  assert.ok(seen.every(e => again.includes(e.video_id)));
});

test('getFeedPage (sheets) reads the feed tab', () => {
  const env = feedEnv('sheets');
  const page = env.run('getFeedPage({ token: __admin(), seed: "z" })');
  assert.ok(page.videos.length > 0 && page.videos.every(v => v.score >= 7));
  const scores = page.videos.map(v => v.score);
  assert.deepEqual(scores, scores.slice().sort((a, b) => b - a));
});

test('Open feed: deploy instructions before the first deployment, a link after', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  env.run('openFeed()');
  assert.match(env.lastAlert().title, /Deploy the web app first/);
  env.webAppUrl.value = 'https://script.google.com/macros/s/ABC/exec';
  env.run('openFeed()');
  assert.equal(env.dialogs.length, 1);
  assert.match(env.dialogs[0].out.html, /href="https:\/\/script\.google\.com\/macros\/s\/ABC\/exec"/);
});

test('checkSetup reports the last feed build and whether the web app is deployed', () => {
  const env = feedEnv();
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /✓ Last feed build: .* UTC, ok, \d+ videos/);
  assert.match(env.lastAlert().msg, /✗ Web app not deployed yet/);
  env.webAppUrl.value = 'https://script.google.com/macros/s/ABC/exec';
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /✓ Web app deployed/);
});

/* ---------- like / dislike ---------- */

function signal(env, id, type) {
  return env.run(`__log([{ video_id: '${id}', event_type: '${type}', watch_ms: 2000, position: 0, session_id: 'sess123456', at: new Date().toISOString() }])`);
}

for (const storage of ['bigquery', 'sheets']) {
  test(`like/dislike (${storage}): a disliked video never comes back; undo restores it`, () => {
    const env = feedEnv(storage);
    const first = env.run('getFeedPage({ token: __admin(), seed: "s" })').videos;
    const gone = first[0].id;
    assert.equal(signal(env, gone, 'dislike'), 1);
    assert.ok(!env.run('getFeedPage({ token: __admin(), seed: "s" })').videos.some(v => v.id === gone));
    assert.ok(!env.run('getFeedPage({ token: __admin(), seed: "s", includeSeen: true })').videos.some(v => v.id === gone), 'not even on replay');
    signal(env, gone, 'undislike');
    assert.ok(env.run('getFeedPage({ token: __admin(), seed: "s" })').videos.some(v => v.id === gone), 'undo brings it back');
  });

  test(`like/dislike (${storage}): liked videos come first on replay and say so; unlike reverts`, () => {
    const env = feedEnv(storage);
    const all = env.run('getFeedPage({ token: __admin(), seed: "s" })').videos;
    const fav = all[all.length - 1].id; // the lowest-ranked one on the page
    signal(env, fav, 'like');
    signal(env, fav, 'watch');
    assert.ok(!env.run('getFeedPage({ token: __admin(), seed: "s" })').videos.some(v => v.id === fav), 'watched: hidden for now');
    const replay = env.run('getFeedPage({ token: __admin(), seed: "s", includeSeen: true })').videos;
    assert.equal(replay[0].id, fav, 'liked first on replay');
    assert.equal(replay[0].liked, true);
    signal(env, fav, 'unlike');
    const again = env.run('getFeedPage({ token: __admin(), seed: "s", includeSeen: true })').videos;
    assert.notEqual(again[0].id, fav);
    assert.equal(again.find(v => v.id === fav).liked, false);
  });
}

test('like/dislike: the latest signal wins regardless of the order rows were written', () => {
  const env = feedEnv();
  const id = env.run('getFeedPage({ token: __admin(), seed: "s" })').videos[0].id;
  const t = ms => new Date(Date.now() - ms).toISOString();
  env.run(`__log([
    { video_id: '${id}', event_type: 'undislike', session_id: 'sess123456', at: '${t(1000)}' },
    { video_id: '${id}', event_type: 'dislike', session_id: 'sess123456', at: '${t(5000)}' },
  ])`);
  assert.ok(env.run('getFeedPage({ token: __admin(), seed: "s" })').videos.some(v => v.id === id), 'undislike was later');
});

/* ---------- Learn (step 5) ---------- */

function signalsFor(env, events) {
  const now = Date.now();
  env.run(`__log(${JSON.stringify(events.map(([id, type], i) => ({ video_id: id, event_type: type, watch_ms: 9000, position: i, session_id: 'sess123456', at: new Date(now - (events.length - i) * 1000).toISOString() })))})`);
}

test('learn: liking a channel lifts its other videos; disliking one lowers them', () => {
  const env = feedEnv();
  env.setSetting('FEED_PAGE_SIZE', 200);
  const feed = env.bq.rows.feed;
  const chan = c => feed.filter(v => v.channel_title === c);
  const channels = [...new Set(feed.map(v => v.channel_title))];
  const [fav, meh] = channels;
  const avgRank = (page, c) => { const idx = page.map((v, i) => (v.channel === c ? i : -1)).filter(i => i >= 0); return idx.reduce((a, b) => a + b, 0) / idx.length; };
  const before = env.run('getFeedPage({ token: __admin(), seed: "s" })').videos;
  signalsFor(env, [[chan(fav)[0].video_id, 'like'], [chan(fav)[1].video_id, 'like'], [chan(meh)[0].video_id, 'dislike']]);
  const after = env.run('getFeedPage({ token: __admin(), seed: "s" })').videos;
  assert.ok(avgRank(after, fav) < avgRank(before, fav), 'liked channel moves up');
  assert.ok(avgRank(after, meh) > avgRank(before, meh), 'disliked channel moves down');
  assert.ok(after.filter(v => v.channel === fav).every(v => v.boosted), 'marked as boosted');
  assert.ok(after.filter(v => v.channel === meh).every(v => !v.boosted));
  // relevance still leads: the boost is capped at ±2, so a 7 never beats a 10
  const top = after[0];
  assert.ok(top.score >= 9, 'the very best videos stay on top');
});

test('learn: channel affinity is capped at ±2 points', () => {
  const env = load();
  const rows = [1, 2, 3, 4, 5, 6].map(i => ({ video_id: vid(i), channel_title: 'A' })).concat([{ video_id: vid(9), channel_title: 'B' }]);
  const sig = { liked: rows.slice(0, 6).map(r => r.video_id), disliked: [vid(9)], watches: {}, skips: {} };
  sig.watches[vid(9)] = 10;
  const aff = env.run(`channelAffinity_(${JSON.stringify(rows)}, ${JSON.stringify(sig)})`);
  assert.deepEqual(aff, { A: 2, B: -0.6 });
});

test('learn: the scoring prompt carries the viewer’s likes and dislikes once there are any', () => {
  const env = scoreEnv();
  env.run('runScore()');
  assert.doesNotMatch(env.gem.calls[0].body.systemInstruction.parts[0].text, /This learner also marked/);
  const feed = env.bq.rows.feed;
  signalsFor(env, [[feed[0].video_id, 'like'], [feed[1].video_id, 'dislike'], [feed[2].video_id, 'like'], [feed[2].video_id, 'unlike']]);
  // new videos arrive and get scored
  env.props[Object.keys(env.props).find(k => k.startsWith('YT_UNITS_'))] = '0';
  env.yt.offset = 5000;
  env.run('runCollect()');
  const callsBefore = env.gem.calls.length;
  env.run('runScore()');
  assert.ok(env.gem.calls.length > callsBefore, 'new videos were scored');
  const prompt = env.gem.calls[callsBefore].body.systemInstruction.parts[0].text;
  assert.match(prompt, /This learner also marked videos in the app/);
  assert.match(prompt, /never rate an off-topic video highly/);
  const liked = JSON.parse(prompt.match(/Liked \(JSON\): (.*)/)[1]);
  const disliked = JSON.parse(prompt.match(/Marked "not for me" \(JSON\): (.*)/)[1]);
  assert.deepEqual(liked.map(x => x.title), [feed[0].title], 'unliked videos are not used');
  assert.deepEqual(disliked.map(x => x.title), [feed[1].title]);
  assert.match(env.lastAlert().msg, /Your likes shaped these scores \(1 liked, 1 disliked/);
});

test('learn: nightly load copies new events to BigQuery once and stamps them', () => {
  const env = feedEnv();
  const ids = env.bq.rows.feed.slice(0, 3).map(v => v.video_id);
  signalsFor(env, [[ids[0], 'watch'], [ids[1], 'skip'], [ids[2], 'like']]);
  env.run('runLoadEvents()');
  const loaded = env.bq.rows.events;
  assert.equal(loaded.length, 3);
  assert.deepEqual(loaded.map(e => e.event_type), ['watch', 'skip', 'like']);
  assert.ok(loaded.every(e => e.topic === 'TOEFL' && /^[0-9a-f-]{36}$/.test(e.event_id) && !isNaN(Date.parse(e.loaded_at))));
  const tab = env.run('sheetsReadTable_(getSpreadsheet_(), "events")');
  assert.ok(tab.every(r => r.loaded_at), 'stamped in the tab');
  assert.match(env.lastAlert().msg, /✓ 3 new events loaded/);
  env.run('runLoadEvents()');
  assert.equal(env.bq.rows.events.length, 3, 'nothing loaded twice');
  assert.match(env.lastAlert().msg, /No new events since the last load/);
  signalsFor(env, [[ids[0], 'dislike']]);
  env.run('runLoadEvents()');
  assert.equal(env.bq.rows.events.length, 4, 'only the new one');
  const log = env.bq.rows.pipeline_runs.filter(r => r.step === 'load_events');
  assert.deepEqual(log.map(r => r.rows_out), [3, 0, 1]);
  // the live feed still reads the tab, so the dislike still works after loading
  assert.ok(!env.run('getFeedPage({ token: __admin(), seed: "s" })').videos.some(v => v.id === ids[0]));
});

test('learn: Setup schedules the hourly load only with BigQuery storage', () => {
  const bq = bigQueryEnv();
  bq.run('setup()');
  assert.equal(bq.triggers.filter(t => t.fn === 'runLoadEvents').length, 1);
  assert.equal(bq.triggers.find(t => t.fn === 'runLoadEvents').everyHours, 1);
  assert.match(bq.lastAlert().msg, /Events load into BigQuery scheduled every hour/);
  const sheets = load({ prompts: ['TOEFL'] });
  sheets.run('setup()');
  assert.equal(sheets.triggers.filter(t => t.fn === 'runLoadEvents').length, 0);
  sheets.run('runLoadEvents()');
  assert.match(sheets.lastAlert().msg, /events tab is the events table/);
});

test('learn: checkSetup shows the hourly load', () => {
  const env = feedEnv();
  env.run('runLoadEvents()');
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /✓ Events load into BigQuery scheduled every hour/);
  assert.match(env.lastAlert().msg, /✓ Last events load: .* UTC, ok, 0 events/);
});

/* ---------- content rules (age, language, ads, own guidance) ---------- */

function rulesEnv({ storage = 'bigquery', settings = {} } = {}) {
  let gem;
  const opts = { fetch: (u, o) => gem.fetch(u, o) };
  const env = storage === 'bigquery' ? bigQueryEnv(opts) : load(Object.assign({ prompts: ['TOEFL'] }, opts));
  gem = fakeGemini({ env });
  env.gem = gem;
  env.run('setup()');
  Object.entries(settings).forEach(([k, v]) => env.setSetting(k, v));
  env.props.GEMINI_API_KEY = 'AIza-test';
  env.run('runCollect()');
  return env;
}
const year = id => Number(id.slice(1)) % 9 === 0 ? 2019 : 2026;
const audio = id => (Number(id.slice(1)) % 10 === 3 ? 'hi' : Number(id.slice(1)) % 10 === 4 ? null : 'en-US');

test('rules: the new settings appear with safe defaults and are validated', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  assert.deepEqual(['MAX_VIDEO_AGE_DAYS', 'LANGUAGE_FILTER', 'EXCLUDE_ADS', 'SCORING_GUIDANCE'].map(env.setting), [0, '', 'yes', '']);
  env.setSetting('LANGUAGE_FILTER', 'english');
  env.setSetting('SCORING_GUIDANCE', 'x'.repeat(2001));
  env.run('setup()');
  assert.match(env.lastAlert().msg, /LANGUAGE_FILTER "english" doesn't look right/);
  assert.match(env.lastAlert().msg, /SCORING_GUIDANCE is longer than 2000 characters/);
});

test('rules: collect records the audio language and searches only recent videos', () => {
  const env = rulesEnv({ settings: { MAX_VIDEO_AGE_DAYS: 730 } });
  const after = Date.parse(env.yt.searches[0].publishedAfter);
  assert.ok(Math.abs(after - (Date.now() - 730 * DAY)) < 60000, 'publishedAfter = now - 730 days');
  const raw = env.bq.rows.raw_videos;
  assert.equal(raw.find(r => audio(r.video_id) === 'hi').language, 'hi');
  assert.equal(raw.find(r => audio(r.video_id) === null).language, null);
});

for (const storage of ['bigquery', 'sheets']) {
  test(`rules (${storage}): old videos and other languages never get scored or shown`, () => {
    const env = rulesEnv({ storage, settings: { MAX_VIDEO_AGE_DAYS: 730, LANGUAGE_FILTER: 'en' } });
    env.run('runScore()');
    const scoredIds = env.gem.calls.flatMap(c => c.items.map(i => vid(Number(i.title.match(/v(\d+)/)[1]))));
    assert.ok(scoredIds.length > 0);
    assert.ok(scoredIds.every(id => year(id) === 2026), 'no 2019 videos sent to Gemini');
    assert.ok(scoredIds.every(id => audio(id) !== 'hi'), 'no Hindi-audio videos sent to Gemini');
    assert.ok(scoredIds.some(id => audio(id) === null), 'unknown language is left to Gemini');
    const feed = storage === 'bigquery' ? env.bq.rows.feed : env.run('sheetsReadTable_(getSpreadsheet_(), "feed")');
    assert.ok(feed.length > 0 && feed.every(v => year(v.video_id) === 2026 && audio(v.video_id) !== 'hi'));
  });
}

test('rules: language, no-ads and your guidance go into the scoring prompt', () => {
  const guidance = 'Only the new TOEFL iBT format (from January 2026): Build a Sentence, Write an Email, Take an Interview.';
  const env = rulesEnv({ settings: { LANGUAGE_FILTER: 'en', SCORING_GUIDANCE: guidance } });
  env.run('runScore()');
  const prompt = env.gem.calls[0].body.systemInstruction.parts[0].text;
  assert.match(prompt, /The learner's rules\. Apply them strictly: a video that breaks any of them scores 2 or less\./);
  assert.match(prompt, /- Only videos in English\./);
  assert.match(prompt, /- No advertisements: a video that mainly promotes a paid course/);
  assert.ok(prompt.includes(`- In the learner's own words: ${JSON.stringify(guidance)}`));
  assert.match(pv(env), /^v1-[0-9a-z]{1,6}$/);
});

test('rules: with every rule off the prompt has no rules section and the version stays v1', () => {
  const env = rulesEnv({ settings: { EXCLUDE_ADS: 'no' } });
  env.run('runScore()');
  assert.doesNotMatch(env.gem.calls[0].body.systemInstruction.parts[0].text, /learner's rules/);
  assert.equal(pv(env), 'v1');
});

test('rules: changing the guidance re-scores every video once under the new version', () => {
  const env = rulesEnv();
  env.run('runScore()');
  const first = env.bq.rows.scored_videos.length;
  const v1 = pv(env);
  env.setSetting('SCORING_GUIDANCE', 'Only the new TOEFL format.');
  env.run('runScore()');
  const v2 = pv(env);
  assert.notEqual(v1, v2);
  const rescored = env.bq.rows.scored_videos.filter(s => s.prompt_version === v2);
  assert.equal(rescored.length, first, 'every video scored again');
  assert.match(env.lastAlert().msg, new RegExp(`new scoring rules \\(version ${v2}\\): every video is re-scored once`));
  assert.ok(env.bq.rows.feed.length > 0);
  env.run('runScore()');
  assert.match(env.lastAlert().msg, /Nothing new to score/);
});

test('rules: checkSetup lists the content rules', () => {
  const env = rulesEnv({ settings: { LANGUAGE_FILTER: 'en', MAX_VIDEO_AGE_DAYS: 730, SCORING_GUIDANCE: 'New format only.' } });
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /Content rules: English only · no ads · published in the last 730 days · your own guidance \(scoring version v1-[0-9a-z]+\)/);
});

/* ---------- staying inside Apps Script's 6-minute limit ---------- */

test('limit: a safety-net continuation exists while scoring and is removed when the run ends normally', () => {
  const env = scoreEnv();
  const seen = [];
  const inner = env.gem.fetch;
  env.gem.fetch = (url, opts) => {
    if (/:generateContent$/.test(url)) seen.push(env.triggers.filter(t => t.fn === 'continueScore').map(t => t.after));
    return inner(url, opts);
  };
  env.run('runScore()');
  assert.deepEqual(seen[0], [8 * 60 * 1000], 'safety net armed before the first Gemini call');
  assert.equal(env.triggers.filter(t => t.fn === 'continueScore').length, 0, 'removed: nothing left to score');

  const bad = scoreEnv({ gemini: { on: { 1: 'badkey' } } });
  bad.run('runScore()');
  assert.equal(bad.triggers.filter(t => t.fn === 'continueScore').length, 0, 'a real failure does not loop every 8 minutes');
});

test('limit: saves do not wait for BigQuery between batches; they are checked once at the end', () => {
  const env = scoreEnv();
  const getsAtCall = [];
  const inner = env.gem.fetch;
  env.gem.fetch = (url, opts) => {
    if (/:generateContent$/.test(url)) getsAtCall.push(env.bq.calls.filter(c => c === 'Jobs.get').length);
    return inner(url, opts);
  };
  env.run('runScore()');
  assert.ok(getsAtCall.length > 10);
  assert.equal(getsAtCall[getsAtCall.length - 1], getsAtCall[0], 'no polling while scoring');
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
});

test('limit: a save that fails in the background is reported, and those videos are scored again next run', () => {
  const env = scoreEnv();
  env.bq.loadError = 'Quota exceeded';
  env.bq.loadErrorFor = 'scored_videos';
  env.run('runScore()');
  assert.equal(env.lastAlert().title, 'Score finished');
  assert.match(env.lastAlert().msg, /a save failed \(Quota exceeded/);
  assert.match(env.lastAlert().msg, /✓ 0 rows written to BigQuery scored_videos/);
  env.bq.loadError = null;
  const calls = env.gem.calls.length;
  env.run('runScore()');
  assert.ok(env.gem.calls.length > calls, 'scored again');
  assert.equal(env.bq.rows.scored_videos.length, feedEligible(env.bq.rows.raw_videos).length);
});

test('limit: a run that is late hands the feed rebuild to its own job a minute later', () => {
  const env = scoreEnv({ gemini: { clock: 75 * 1000 } });
  env.run('globalThis.__now = Date.now(); Date.now = () => globalThis.__now;');
  env.run('runScore()');
  assert.match(env.lastAlert().msg, /Feed rebuild starts in about a minute/);
  const t = env.triggers.filter(x => x.fn === 'continueBuildFeed');
  assert.equal(t.length, 1);
  assert.equal(t[0].after, 60000);
  assert.equal(env.bq.rows.feed, undefined, 'not rebuilt inside the late run');
  env.run('continueBuildFeed()');
  assert.ok(env.bq.rows.feed.length > 0);
  assert.equal(env.triggers.filter(x => x.fn === 'continueBuildFeed').length, 0, 'the one-off trigger removes itself');
});

/* ---------- app icon ---------- */

test('web app: the FocusFeed logo is the page icon, and only allowed meta tags are used', () => {
  const env = load({ prompts: ['TOEFL'] });
  env.run('setup()');
  const out = env.g.doGet({ parameter: {} });
  assert.equal(out.favicon, 'https://raw.githubusercontent.com/siddharth200211/focus-feed/main/assets/icon-512.png');
  assert.equal(out.meta['mobile-web-app-capable'], 'yes');
  assert.equal(out.meta['apple-mobile-web-app-capable'], 'yes');
  env.setSetting('APP_ICON_URL', 'https://example.com/my-icon.png');
  assert.equal(env.g.doGet({ parameter: {} }).favicon, 'https://example.com/my-icon.png');
  env.setSetting('APP_ICON_URL', 'ftp://nope');
  env.run('setup()');
  assert.match(env.lastAlert().msg, /APP_ICON_URL "ftp:\/\/nope" doesn't look right/);
});

test('web app: the page still opens with the default logo if Settings cannot be read', () => {
  const env = load();
  const out = env.g.doGet({ parameter: {} });
  assert.match(out.favicon, /assets\/icon-512\.png$/);
});

test('app icon files exist and the PNG is a real 512×512 image', () => {
  const png = fs.readFileSync(path.join(__dirname, '..', 'assets', 'icon-512.png'));
  assert.equal(png.toString('ascii', 1, 4), 'PNG');
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  assert.ok(png.length < 100 * 1024, 'small enough to load fast');
});

/* ---------- handover to Phase 2 (PIPELINE = github) ---------- */

test('handover: PIPELINE = github turns off collect and score here, keeps the web app and the nightly events load', () => {
  const env = scoreEnv();
  env.run('runScore()');
  assert.equal(env.setting('PIPELINE'), 'apps_script', 'Setup adds the new setting with the safe default');
  env.setSetting('PIPELINE', 'github');
  env.run('setup()');
  const fns = env.triggers.map(t => t.fn);
  ['runCollect', 'runScore', 'continueScore', 'continueBuildFeed'].forEach(f => assert.ok(!fns.includes(f), `${f} removed`));
  assert.ok(fns.includes('runLoadEvents'), 'the nightly events load stays');
  assert.match(env.lastAlert().msg, /run in GitHub Actions \(PIPELINE = github\): this script's daily collect and score are off/);

  const jobs = env.bq.calls.length;
  ['runCollect()', 'runScore()', 'runBuildFeed()', 'continueScore()', 'continueBuildFeed()'].forEach(call => {
    env.run(call);
    assert.match(env.lastAlert().msg, /runs in GitHub Actions now \(PIPELINE = github in Settings\), so nothing ran here/, call);
  });
  assert.equal(env.bq.calls.length, jobs, 'no BigQuery calls from the turned-off steps');
  const page = env.run('getFeedPage({ token: __admin(), seed: "abc" })');
  assert.ok(page.videos.length > 0, 'the web app still serves the feed');
});

test('handover: checkSetup says who runs the pipeline, and flags triggers left behind', () => {
  const env = scoreEnv();
  env.setSetting('PIPELINE', 'github');
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /✗ PIPELINE = github but this script still collects and scores daily — run Setup/);
  env.run('setup()');
  env.run('checkSetup()');
  const msg = env.lastAlert().msg;
  assert.match(msg, /✓ Collect, score and the feed build run in GitHub Actions \(PIPELINE = github\)/);
  assert.doesNotMatch(msg, /Daily collect not scheduled|Daily score not scheduled/);
});

test('handover: switching back to apps_script and running Setup brings the daily jobs back', () => {
  const env = scoreEnv();
  env.setSetting('PIPELINE', 'github');
  env.run('setup()');
  env.setSetting('PIPELINE', 'apps_script');
  env.run('setup()');
  assert.equal(env.triggers.filter(t => t.fn === 'runCollect').length, 1);
  assert.equal(env.triggers.filter(t => t.fn === 'runScore').length, 1);
  env.run('runCollect()');
  assert.match(env.lastAlert().title, /Collect finished/);
});

/* ---------- Phase 3: saved topics and the settings screen ---------- */

const TOKEN = 'github_pat_test';
const SQL_TOPIC = {
  TOPIC: 'SQL window functions',
  SEARCH_TERMS: ['ROW_NUMBER explained', 'SQL CTE tutorial', 'LAG and LEAD SQL'],
  SCORING_GUIDANCE: 'Short SQL lessons with real queries on screen. Reject course ads.',
  MAX_VIDEO_AGE_DAYS: 0, LANGUAGE_FILTER: 'en', MIN_SCORE: 7,
  description: 'SQL window functions and CTEs for data engineering interviews',
};

/** GitHub's REST API for the Pipeline workflow: dispatches, runs and their jobs. */
function fakeGitHub(gh, url, opts) {
  gh.calls.push({ url, method: opts.method });
  assert.equal(opts.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(opts.headers.Accept, 'application/vnd.github+json');
  if (gh.reject) return { code: gh.reject, body: JSON.stringify({ message: 'Bad credentials' }) };
  assert.equal(opts.headers.Authorization, 'Bearer ' + TOKEN);
  const p = url.replace('https://api.github.com', '');
  let m;
  if ((m = p.match(/^\/repos\/([\w.-]+\/[\w.-]+)\/actions\/workflows\/pipeline\.yml\/dispatches$/))) {
    assert.equal(opts.method, 'post');
    const body = JSON.parse(opts.payload);
    gh.dispatches.push(body);
    const id = 5000 + gh.runs.length;
    gh.runs.push({ id, created_at: new Date().toISOString(), status: 'queued', conclusion: null, html_url: `https://github.com/${m[1]}/actions/runs/${id}`,
      display_title: body.inputs.request_id ? `Request ${body.inputs.request_id}` : 'Pipeline' });
    return { code: 204, body: '' };
  }
  if (/^\/repos\/[\w.-]+\/[\w.-]+\/actions\/workflows\/pipeline\.yml$/.test(p)) return { code: 200, body: '{"id":1,"name":"Pipeline"}' };
  if (/^\/repos\/[\w.-]+\/[\w.-]+\/actions\/workflows\/pipeline\.yml\/runs\?event=schedule/.test(p)) {
    return { code: 200, body: JSON.stringify({ total_count: (gh.scheduleRuns || []).length, workflow_runs: (gh.scheduleRuns || []).slice().reverse() }) };
  }
  if (/^\/repos\/[\w.-]+\/[\w.-]+\/actions\/workflows\/pipeline\.yml\/runs\?event=workflow_dispatch/.test(p)) {
    return { code: 200, body: JSON.stringify({ total_count: gh.runs.length, workflow_runs: gh.runs.slice().reverse() }) };
  }
  if ((m = p.match(/\/actions\/runs\/(\d+)\/jobs$/))) return { code: 200, body: JSON.stringify({ jobs: [{ name: 'pipeline', steps: gh.steps[m[1]] || [] }] }) };
  return { code: 404, body: '{"message":"Not Found"}' };
}

/** TOEFL collected and scored, then (by default) handed to GitHub Actions with GitHub connected and an admin signed in. */
function topicsEnv({ pipeline = 'github', github = true, storage = 'bigquery', suggestion } = {}) {
  const gh = { calls: [], dispatches: [], runs: [], steps: {} };
  const suggest = { calls: [], answer: suggestion };
  let gem;
  const fetch = (url, opts) => {
    if (url.startsWith('https://api.github.com/')) return fakeGitHub(gh, url, opts);
    const body = opts && opts.payload ? JSON.parse(opts.payload) : null;
    if (body && /^You set up a study feed/.test(body.systemInstruction.parts[0].text)) {
      suggest.calls.push({ url, body });
      return { code: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(suggest.answer) }] }, finishReason: 'STOP' }], modelVersion: 'gemini-test-001' }) };
    }
    return gem.fetch(url, opts);
  };
  const prompts = storage === 'bigquery' ? [] : ['TOEFL']; // kept by reference: tests push passwords and tokens later
  const env = storage === 'bigquery' ? bigQueryEnv({ fetch, prompts }) : load({ prompts, fetch });
  gem = fakeGemini({ env });
  Object.assign(env, { gem, gh, suggest });
  env.run('setup()');
  env.props.GEMINI_API_KEY = 'AIza-test';
  env.run('runCollect()');
  env.run('runScore()');
  if (pipeline === 'github') {
    env.setSetting('PIPELINE', 'github');
    env.run('setup()');
  }
  if (github) Object.assign(env.props, { GITHUB_REPO: 'me/focus-feed', GITHUB_TOKEN: TOKEN });
  env.admin = () => env.run('__admin()');
  env.admin();
  env.alerts.length = 0;
  env.call = (fn, req) => env.run(`${fn}(${JSON.stringify(Object.assign({ token: env.admin(), device: 'Pixel test' }, req || {}))})`);
  env.topicsTab = () => env.book.getSheetByName('Topics');
  return env;
}

test('topics: Setup adds a Topics tab that mirrors the topic showing now', () => {
  const env = topicsEnv();
  const tab = env.topicsTab();
  assert.deepEqual(tab.header(), env.run('TOPICS_HEADER'));
  assert.equal(tab.rows().length, 1);
  assert.equal(tab.rows()[0][0], 'TOEFL');
  env.setSetting('MIN_SCORE', 8); // edited straight in the Settings tab
  const page = env.call('getSettingsPage');
  assert.equal(page.active, 'TOEFL');
  assert.equal(page.pipeline, 'github');
  assert.equal(page.github, true);
  assert.equal(page.aiHelp, true);
  assert.equal(page.languages.en, 'English');
  assert.equal(page.topics.length, 1, 'still one row: it was updated, not added');
  assert.equal(page.topics[0].MIN_SCORE, 8);
  assert.equal(page.topics[0].active, true);
});

/** Signs in as a test would from the page: password, then the code from the newest email. */
function signIn(env, password = ADMIN_PASSWORD) {
  const c = env.run(`adminSignIn(${JSON.stringify({ password, device: 'Pixel test' })})`);
  const mail = env.mails.at(-1);
  const code = mail.subject.match(/(\d{6})$/)[1];
  return { c, mail, code, verify: (x = code) => env.run(`adminVerifyCode(${JSON.stringify({ challenge: c.challenge, code: x, device: 'Pixel test' })})`) };
}

test('admin: password, then a 6-digit code emailed to the owner, then a 30-day session; only hashes are stored', () => {
  const env = topicsEnv();
  env.mails.length = 0;
  const s = signIn(env);
  assert.equal(s.mail.to, 'me@example.com');
  assert.match(s.mail.body, new RegExp(`Your FocusFeed admin sign-in code is ${s.code}\\.`));
  assert.match(s.mail.body, /Pixel test/);
  assert.deepEqual([s.c.sentTo, s.c.minutes], ['m…@example.com', 10]);
  const session = s.verify();
  assert.match(session.token, /^[0-9a-f]{64}$/);
  assert.equal(session.days, 30);
  assert.ok(Math.abs(Date.parse(session.expires) - Date.now() - 30 * 86400e3) < 60e3);
  assert.equal(env.run(`getSettingsPage({ token: '${session.token}' })`).active, 'TOEFL');
  const stored = JSON.stringify(env.props) + JSON.stringify(env.cache);
  [ADMIN_PASSWORD, session.token, s.code].forEach(secret => assert.ok(!stored.includes(secret), 'never stored in plain text'));
  assert.match(env.props.ADMIN_PW_HASH, /^[0-9a-f]{64}$/);
  assert.throws(() => s.verify(), /This code has expired/, 'a code works once');
  // the session ends after 30 days
  const all = JSON.parse(env.props.ADMIN_SESSIONS);
  Object.values(all).forEach(x => { x.exp = Date.now() - 1; });
  env.props.ADMIN_SESSIONS = JSON.stringify(all);
  assert.throws(() => env.run(`getSettingsPage({ token: '${session.token}' })`), /Sign in again as admin/);
});

test('admin: 5 wrong passwords lock sign-in for 15 minutes; 5 wrong codes end the code; at most 5 codes an hour', () => {
  const env = topicsEnv();
  env.mails.length = 0;
  const wrong = () => env.run(`adminSignIn({ password: 'nope', device: 'x' })`);
  assert.throws(wrong, /Wrong password\. 4 tries left/);
  [3, 2, 1].forEach(() => assert.throws(wrong, /Wrong password/));
  assert.throws(wrong, /Too many wrong passwords/);
  assert.throws(() => signIn(env), /Too many wrong passwords/, 'even the right password waits out the lock');
  assert.equal(env.cacheTtl.ADMIN_PW_FAILS, 900);
  assert.equal(env.mails.length, 0, 'no code without the password');
  delete env.cache.ADMIN_PW_FAILS; // 15 minutes later

  const s = signIn(env);
  const other = s.code === '000000' ? '111111' : '000000';
  assert.throws(() => s.verify(other), /Wrong code\. 4 tries left/);
  [3, 2, 1].forEach(() => assert.throws(() => s.verify(other), /Wrong code/));
  assert.throws(() => s.verify(other), /Too many wrong codes/);
  assert.throws(() => s.verify(), /This code has expired/, 'the right code no longer works either');
  assert.throws(() => s.verify('12345'), /This code has expired/);

  delete env.cache.ADMIN_CODES_SENT;
  for (let i = 0; i < 5; i++) signIn(env);
  assert.throws(() => signIn(env), /Too many codes were sent in the last hour/);
});

test('admin: a new password (or none) signs out every device; Set admin password checks the length', () => {
  const env = topicsEnv();
  const token = env.admin();
  env.prompts.push('short');
  env.run('setAdminPassword()');
  assert.match(env.lastAlert().msg, /at least 10 characters/);
  assert.equal(env.run(`getSettingsPage({ token: '${token}' })`).active, 'TOEFL', 'nothing changed');
  env.prompts.push('a brand new password');
  env.run('setAdminPassword()');
  assert.match(env.lastAlert().msg, /Admin password saved ✓ Every device is signed out/);
  assert.throws(() => env.run(`getSettingsPage({ token: '${token}' })`), /Sign in again as admin/);
  assert.throws(() => signIn(env), /Wrong password/, 'the old password is gone');
  assert.match(signIn(env, 'a brand new password').verify().token, /^[0-9a-f]{64}$/);
  env.prompts.push('');
  env.run('setAdminPassword()');
  assert.throws(() => signIn(env, 'a brand new password'), /Admin sign-in is off/);
  assert.throws(() => env.run('getSettingsPage({})'), /Admin sign-in is off/);
  assert.equal(env.props.APP_PIN_HASH, undefined, 'the old PIN is cleared too');
});

test('admin: sign-out ends that session only; every step and change lands in the access log', () => {
  const env = topicsEnv();
  const a = signIn(env).verify().token;
  const b = env.admin();
  env.run(`adminSignOut({ token: '${a}', device: 'Pixel test' })`);
  assert.throws(() => env.run(`getSettingsPage({ token: '${a}' })`), /Sign in again as admin/);
  assert.equal(env.run(`getSettingsPage({ token: '${b}' })`).active, 'TOEFL');
  assert.throws(() => env.run(`adminSignIn({ password: 'nope', device: 'Evil browser' })`), /Wrong password/);
  env.call('saveTopic', { topic: Object.assign({}, SQL_TOPIC, { visibility: 'public' }) });
  env.call('deleteTopic', { topic: 'SQL window functions' });
  const log = env.book.getSheetByName('access_log');
  assert.deepEqual(log.header(), ['at', 'who', 'action', 'result', 'device']);
  const rows = log.rows().map(r => [r[2], r[3], r[4]]);
  ['code sent', 'signed in', 'signed out'].forEach(a2 => assert.ok(rows.some(r => r[0] === a2 && r[1] === 'ok'), a2));
  assert.ok(rows.some(r => r[0] === 'password' && r[1] === 'wrong' && r[2] === 'Evil browser'));
  assert.ok(rows.some(r => r[0] === 'added topic "SQL window functions" (public)' && r[2] === 'Pixel test'));
  assert.ok(rows.some(r => r[0] === 'deleted topic "SQL window functions"'));
  assert.ok(log.rows().every(r => Date.parse(r[0])));
  assert.ok(!JSON.stringify(log.rows()).includes(ADMIN_PASSWORD), 'no secrets in the log');
});

test('topics: a topic is checked like the Settings tab, and nothing is written when it fails', () => {
  const env = topicsEnv();
  const before = JSON.stringify(env.book.getSheetByName('Settings').rows());
  assert.throws(() => env.call('saveTopic', { topic: Object.assign({}, SQL_TOPIC, { TOPIC: ' ', MIN_SCORE: 11, LANGUAGE_FILTER: 'english' }), apply: true }),
    e => /Topic is empty\./.test(e.message) && /Minimum score must be a whole number from 0 to 10\./.test(e.message) && /Language "english" doesn't look right\./.test(e.message));
  assert.throws(() => env.call('saveTopic', { topic: Object.assign({}, SQL_TOPIC, { TOPIC: 'toefl' }) }), /You already have a topic called "TOEFL"/);
  assert.throws(() => env.call('saveTopic', { topic: SQL_TOPIC, original: 'Nope' }), /There's no saved topic called "Nope"/);
  assert.equal(env.topicsTab().rows().length, 1);
  assert.equal(JSON.stringify(env.book.getSheetByName('Settings').rows()), before);
  assert.equal(env.gh.dispatches.length, 0);
});

test('topics: switching to a new topic writes Settings and starts a full GitHub run; switching back only rebuilds', () => {
  const env = topicsEnv();
  const res = env.call('saveTopic', { topic: SQL_TOPIC, apply: true });
  assert.deepEqual([res.saved, res.topic, res.mode, res.started, res.command], ['SQL window functions', 'SQL window functions', 'github', true, 'daily']);
  assert.ok(Date.parse(res.since));
  assert.equal(env.setting('TOPIC'), 'SQL window functions');
  assert.equal(env.setting('SEARCH_TERMS'), 'ROW_NUMBER explained, SQL CTE tutorial, LAG and LEAD SQL');
  assert.equal(env.setting('SCORING_GUIDANCE'), SQL_TOPIC.SCORING_GUIDANCE);
  assert.equal(env.setting('LANGUAGE_FILTER'), 'en');
  assert.deepEqual(env.gh.dispatches, [{ ref: 'main', inputs: { command: 'daily' } }], 'a new topic is collected and scored first');
  const page = env.call('getSettingsPage');
  assert.deepEqual(page.topics.map(t => [t.TOPIC, t.active]), [['SQL window functions', true], ['TOEFL', false]]);
  assert.deepEqual(page.topics[0].SEARCH_TERMS, SQL_TOPIC.SEARCH_TERMS);
  assert.equal(page.topics[0].description, SQL_TOPIC.description);
  assert.ok(!JSON.stringify([res, page]).includes(TOKEN), 'the GitHub token never reaches the page');

  const back = env.call('applyTopic', { topic: 'TOEFL' });
  assert.equal(back.command, 'build', 'TOEFL already has scores under its rules: only the feed is rebuilt');
  assert.equal(env.setting('TOPIC'), 'TOEFL');
  assert.equal(env.setting('LANGUAGE_FILTER'), '');
  assert.deepEqual(env.gh.dispatches.at(-1), { ref: 'main', inputs: { command: 'build' } });
  assert.throws(() => env.call('applyTopic', { topic: 'Cooking' }), /There's no saved topic called "Cooking"/);

  assert.throws(() => env.call('deleteTopic', { topic: 'TOEFL' }), /can't delete the topic showing now/);
  assert.deepEqual(env.call('deleteTopic', { topic: 'SQL window functions' }), { deleted: 'SQL window functions' });
  assert.deepEqual(env.topicsTab().rows().map(r => r[0]), ['TOEFL']);
});

test('topics: editing the topic showing now rebuilds it; new rules or "get new videos" run the whole pipeline', () => {
  const env = topicsEnv();
  const toefl = env.call('getSettingsPage').topics[0];
  const edited = env.call('saveTopic', { topic: Object.assign({}, toefl, { MIN_SCORE: 9 }), original: 'TOEFL' });
  assert.equal(edited.command, 'build', 'the minimum score only filters the feed');
  assert.equal(env.setting('MIN_SCORE'), 9);
  const rules = env.call('saveTopic', { topic: Object.assign({}, toefl, { SCORING_GUIDANCE: 'Only the new 2026 format.' }), original: 'TOEFL' });
  assert.equal(rules.command, 'daily', 'new rules mean a new prompt version, so Gemini scores again');
  assert.equal(env.call('collectNow').command, 'daily');
  const later = env.call('saveTopic', { topic: SQL_TOPIC });
  assert.deepEqual(later, { saved: 'SQL window functions', started: false }, 'save for later starts nothing');
  assert.equal(env.setting('TOPIC'), 'TOEFL');
  assert.equal(env.gh.dispatches.length, 3);
});

test('topics: without GitHub connected (or with a bad token) the switch is saved and waits for the daily run', () => {
  const env = topicsEnv({ github: false });
  const res = env.call('saveTopic', { topic: SQL_TOPIC, apply: true });
  assert.equal(res.started, false);
  assert.match(res.message, /switches after the next daily run.*FocusFeed → Connect GitHub/);
  assert.equal(env.setting('TOPIC'), 'SQL window functions');
  assert.equal(env.gh.calls.length, 0);
  Object.assign(env.props, { GITHUB_REPO: 'me/focus-feed', GITHUB_TOKEN: TOKEN });
  env.gh.reject = 401;
  const bad = env.call('applyTopic', { topic: 'TOEFL' });
  assert.equal(bad.started, false);
  assert.match(bad.message, /did not start\. GitHub rejected the token/);
  assert.equal(env.setting('TOPIC'), 'TOEFL', 'the switch itself is kept');
});

test('topics (apps_script pipeline): a switch runs collect, then score, as one-off jobs', () => {
  const env = topicsEnv({ pipeline: 'apps_script' });
  const res = env.call('saveTopic', { topic: SQL_TOPIC, apply: true });
  assert.deepEqual([res.mode, res.started, res.command], ['apps_script', true, 'daily']);
  assert.deepEqual(env.triggers.filter(t => /^topic/.test(t.fn)).map(t => [t.fn, t.after]), [['topicCollect', 30000]]);
  assert.equal(env.gh.calls.length, 0);
  const status = () => env.call('getRunStatus', { since: res.since, mode: 'apps_script', command: res.command });
  assert.deepEqual(status(), { state: 'running', step: 'collect' }, 'the earlier collect does not count');
  env.run('topicCollect()');
  assert.deepEqual(env.triggers.filter(t => /^topic/.test(t.fn)).map(t => t.fn), ['topicScore']);
  assert.deepEqual(status(), { state: 'running', step: 'score' });
  env.run('topicScore()');
  assert.deepEqual(status(), { state: 'done', step: 'build' });
  assert.ok(env.bq.rows.feed.length > 0 && env.bq.rows.feed.every(v => v.topic === 'SQL window functions'));
  assert.ok(env.run('getFeedPage({ token: __admin(), seed: "x" })').videos.length > 0, 'the app shows the new feed');

  const back = env.call('applyTopic', { topic: 'TOEFL' });
  assert.equal(back.command, 'build');
  assert.deepEqual(env.triggers.filter(t => /^topic/.test(t.fn)).map(t => t.fn), ['topicBuild']);
  env.run('topicBuild()');
  assert.deepEqual(env.call('getRunStatus', { since: back.since, mode: 'apps_script', command: 'build' }), { state: 'done', step: 'build' });
  assert.equal(env.triggers.filter(t => /^topic/.test(t.fn)).length, 0, 'one-off jobs remove themselves');
});

test('topics: run status follows the GitHub run this switch started, step by step', () => {
  const env = topicsEnv();
  env.gh.runs.push({ id: 4000, created_at: new Date(Date.now() - 3600e3).toISOString(), status: 'completed', conclusion: 'success', html_url: 'old' });
  const res = env.call('applyTopic', { topic: 'TOEFL' });
  const status = () => env.call('getRunStatus', { since: res.since, mode: 'github' });
  assert.equal(status().state, 'queued', 'an older run is not this one');
  const run = env.gh.runs.at(-1);
  const step = (name, s, c) => ({ name, status: s, conclusion: c || null });
  run.status = 'in_progress';
  env.gh.steps[run.id] = [step('Set up job', 'completed', 'success'), step('Collect', 'completed', 'success'), step('Score', 'in_progress'), step('Build feed (dbt)', 'queued')];
  assert.deepEqual(status(), { state: 'running', step: 'score', url: run.html_url });
  run.status = 'completed'; run.conclusion = 'failure';
  env.gh.steps[run.id] = [step('Collect', 'completed', 'success'), step('Score', 'completed', 'failure'), step('Build feed (dbt)', 'completed', 'skipped')];
  assert.deepEqual(status(), { state: 'failed', step: 'score', url: run.html_url });
  run.conclusion = 'success';
  env.gh.steps[run.id] = [step('Collect', 'completed', 'skipped'), step('Score', 'completed', 'skipped'), step('Build feed (dbt)', 'completed', 'success'), step('Post Run', 'completed', 'success')];
  assert.deepEqual(status(), { state: 'done', step: 'build', url: run.html_url });
  assert.throws(() => env.call('getRunStatus', {}), /no run to check/);
});

test('topics: Gemini suggests a topic, phrases and rules; the answer is tidied before it reaches the form', () => {
  const env = topicsEnv({ suggestion: {
    topic: ' "SQL window functions" #sql ', guidance: 'x'.repeat(700), max_video_age_days: 99999, language: 'English',
    search_terms: ['ROW_NUMBER explained', 'row_number explained', 'CTE, recursive', '#LAG LEAD', 'a', 'b', 'c', 'd', 'e', 'f'],
  } });
  const s = env.call('suggestTopic', { description: '  SQL window functions and CTEs\nfor interviews ' });
  assert.equal(s.TOPIC, 'SQL window functions sql');
  assert.deepEqual(s.SEARCH_TERMS, ['ROW_NUMBER explained', 'CTE recursive', 'LAG LEAD', 'a', 'b', 'c', 'd', 'e']);
  assert.equal(s.SCORING_GUIDANCE.length, 600);
  assert.equal(s.MAX_VIDEO_AGE_DAYS, 3650);
  assert.equal(s.LANGUAGE_FILTER, '');
  const sent = env.suggest.calls[0].body;
  assert.equal(sent.contents[0].parts[0].text, 'SQL window functions and CTEs for interviews');
  assert.deepEqual(sent.generationConfig.responseSchema, env.run('TOPIC_SUGGEST_SCHEMA'));
  assert.equal(env.topicsTab().rows().length, 1, 'a suggestion saves nothing');
  assert.throws(() => env.call('suggestTopic', { description: 'ab' }), /Describe what you want to learn/);
  assert.throws(() => env.run('suggestTopic({ description: "SQL" })'), /Sign in again as admin/);
});

test('topics: Connect GitHub checks the token before saving it; Check setup reports admin sign-in and GitHub', () => {
  const env = topicsEnv({ github: false });
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /✓ Admin password set: sign in from the settings button in the app \(codes go to me@example\.com\)/);
  assert.match(env.lastAlert().msg, /· GitHub not connected: a topic switch waits for the next daily run/);
  env.gh.reject = 401;
  env.prompts.push('me/focus-feed', 'github_pat_wrong');
  env.run('connectGithub()');
  assert.match(env.lastAlert().msg, /rejected the token/);
  assert.equal(env.props.GITHUB_TOKEN, undefined);
  delete env.gh.reject;
  env.prompts.push('https://github.com/me/focus-feed.git', TOKEN);
  env.run('connectGithub()');
  assert.match(env.lastAlert().msg, /GitHub connected ✓ \(me\/focus-feed\)/);
  assert.deepEqual([env.props.GITHUB_REPO, env.props.GITHUB_TOKEN], ['me/focus-feed', TOKEN]);
  assert.equal(env.gh.calls.at(-1).url, 'https://api.github.com/repos/me/focus-feed/actions/workflows/pipeline.yml');
  assert.ok(!env.fetches.some(f => f.url.includes(TOKEN)), 'the token travels in a header, never in a URL');
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /✓ GitHub connected \(me\/focus-feed\)/);
  env.prompts.push('');
  env.run('connectGithub()');
  assert.equal(env.props.GITHUB_TOKEN, undefined, 'an empty repository disconnects');
});

test('menu-only functions refuse to run without the spreadsheet (e.g. called from the web app)', () => {
  const env = topicsEnv();
  env.g.SpreadsheetApp.getUi = () => { throw new Error('Cannot call SpreadsheetApp.getUi() from this context.'); };
  ['setup', 'checkSetup', 'setAdminPassword', 'connectGithub', 'setGeminiApiKey']
    .forEach(fn => assert.throws(() => env.run(`${fn}()`), /Run this from the FocusFeed menu/, fn));
});

test('web app: the settings panel only calls functions that need an admin session', () => {
  const env = topicsEnv();
  const html = fs.readFileSync(path.join(DIR, 'Index.html'), 'utf8');
  assert.match(html, /id="gear"/);
  assert.match(html, /id="panel" role="dialog" aria-modal="true"/);
  const calls = [...html.matchAll(/(?:guarded|startRun)\('(\w+)'/g)].map(m => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['applyTopic', 'collectNow', 'deleteTopic', 'getQueue', 'getRunStatus', 'getSettingsPage', 'queueAction', 'saveTopic', 'suggestTopic']);
  const fake = 'f'.repeat(64);
  calls.forEach(fn => {
    [undefined, fake, 'not a token'].forEach(token => {
      assert.throws(() => env.run(`${fn}(${JSON.stringify({ token, topic: 'TOEFL', since: new Date().toISOString(), description: 'SQL joins' })})`), /Sign in again as admin/, fn);
    });
  });
  // everything else the page calls is open by design, and changes nothing
  const plain = [...html.matchAll(/\bcall\('(\w+)'/g)].map(m => m[1]);
  assert.deepEqual([...new Set(plain)].sort(), ['adminSignIn', 'adminSignOut', 'adminVerifyCode', 'confirmRequest', 'getFeedPage', 'getWatchList', 'logEvents', 'requestTopic']);
  assert.equal(env.gh.dispatches.length, 0);
  assert.equal(env.topicsTab().rows().length, 1);
});

test('visitors: a private topic shows them nothing; a public one plays without the owner\'s seen list, and their swipes are not kept', () => {
  const env = topicsEnv();
  const visitor = () => env.run('getFeedPage({ seed: "v" })');
  assert.deepEqual(visitor(), { topic: null, private: true, admin: false, more: false, videos: [] }, 'topics start private');
  assert.equal(env.run('getFeedPage({ token: "' + 'f'.repeat(64) + '", seed: "v" })').private, true, 'a made-up token is a visitor');
  const toefl = env.call('getSettingsPage').topics[0];
  assert.equal(toefl.visibility, 'private');
  const saved = env.call('saveTopic', { topic: Object.assign({}, toefl, { visibility: 'public' }), original: 'TOEFL' });
  assert.deepEqual(saved, { saved: 'TOEFL', started: false }, 'visibility alone needs no pipeline run');
  assert.equal(env.gh.dispatches.length, 0);
  assert.equal(env.call('getSettingsPage').topics[0].visibility, 'public');

  const owner = env.run('getFeedPage({ token: __admin(), seed: "v" })');
  assert.equal(owner.admin, true);
  const [watched, disliked] = owner.videos.map(v => v.id);
  env.run(`__log(${JSON.stringify([[watched, 'watch'], [disliked, 'dislike']].map(([id, type]) => ({ video_id: id, event_type: type, watch_ms: 9000, position: 0, session_id: 'sess123456', at: new Date().toISOString() })))})`);
  const page = visitor();
  assert.deepEqual([page.topic, page.admin, page.private], ['TOEFL', false, undefined]);
  assert.ok(page.videos.some(v => v.id === watched), 'what the owner watched still shows for a visitor');
  assert.ok(!page.videos.some(v => v.id === disliked), 'what the owner marked "not for me" stays out');
  assert.ok(page.videos.every(v => v.liked === false));
  assert.ok(!env.run('getFeedPage({ token: __admin(), seed: "v" })').videos.some(v => v.id === watched), 'hidden for the owner');

  const before = env.run('sheetsReadTable_(getSpreadsheet_(), "events")').length;
  const ev = [{ video_id: watched, event_type: 'like', watch_ms: 1, position: 0, session_id: 'visitor1234', at: new Date().toISOString() }];
  assert.equal(env.run(`logEvents(${JSON.stringify({ events: ev })})`), 0, 'a visitor\'s swipes are not kept yet');
  assert.equal(env.run(`logEvents(${JSON.stringify(ev)})`), 0, 'the old call shape neither');
  assert.equal(env.run('sheetsReadTable_(getSpreadsheet_(), "events")').length, before);
});

test('topics: an older Topics tab gets the visibility column on the right; its rows stay put and count as private', () => {
  const env = topicsEnv();
  env.call('saveTopic', { topic: SQL_TOPIC });
  const tab = env.topicsTab();
  const width = env.run('TOPICS_HEADER').length;
  tab.getRange(1, width, 3, 1).clearContent(); // what a Phase 3 tab looks like
  assert.equal(tab.header().length, width - 1);
  const page = env.call('getSettingsPage');
  assert.deepEqual(tab.header(), env.run('TOPICS_HEADER'));
  assert.deepEqual(page.topics.map(t => [t.TOPIC, t.visibility]), [['TOEFL', 'private'], ['SQL window functions', 'private']]);
  assert.deepEqual(page.topics[1].SEARCH_TERMS, SQL_TOPIC.SEARCH_TERMS);
});

test('web app: pipeline jobs and emails refuse a web call, but run for the menu, the editor and their own triggers', () => {
  const env = topicsEnv({ pipeline: 'apps_script' });
  env.g.SpreadsheetApp.getUi = () => { throw new Error('Cannot call SpreadsheetApp.getUi() from this context.'); };
  env.g.Session.getActiveUser = () => ({ getEmail: () => '' }); // an anonymous visitor of the web app
  const snapshot = () => JSON.stringify([env.bq.calls.length, env.triggers.map(t => t.fn), env.mails.length, env.yt.searches.length]);
  const before = snapshot();
  ['runCollect', 'runScore', 'runBuildFeed', 'runLoadEvents', 'continueScore', 'continueBuildFeed',
    'topicCollect', 'topicScore', 'topicBuild', 'checkPipelineHealth', 'sendExpiryReminder', 'dispatchRequests'].forEach(fn => {
    assert.deepEqual(env.run(`${fn}()`), { refused: true }, fn);
    assert.deepEqual(env.run(`${fn}({ triggerUid: '1000000123' })`), { refused: true }, fn + ' with a made-up trigger ID');
  });
  assert.equal(snapshot(), before, 'nothing ran: no queries, searches, triggers or emails');

  const daily = env.triggers.find(t => t.fn === 'checkPipelineHealth');
  assert.notDeepEqual(env.run(`checkPipelineHealth({ triggerUid: '${daily.uid}' })`), { refused: true }, 'its own trigger');
  env.g.Session.getActiveUser = () => ({ getEmail: () => 'me@example.com' }); // the owner, in the script editor
  assert.notDeepEqual(env.run('runLoadEvents()'), { refused: true });
});

test('Gemini (Apps Script): a request that times out is retried like an overload', () => {
  const env = topicsEnv({ suggestion: { topic: 'SQL joins', search_terms: ['SQL joins explained'], guidance: 'Short lessons.', max_video_age_days: 0, language: '' } });
  const real = env.g.UrlFetchApp.fetch;
  let hang = 1;
  env.g.UrlFetchApp.fetch = (url, opts) => {
    if (url.includes('generativelanguage.googleapis.com') && hang-- > 0) throw new Error('Timeout: ' + url);
    return real(url, opts);
  };
  env.sleeps.length = 0;
  assert.equal(env.call('suggestTopic', { description: 'SQL joins for interviews' }).TOPIC, 'SQL joins');
  assert.deepEqual(env.sleeps, [5000]);
  hang = 99;
  assert.throws(() => env.call('suggestTopic', { description: 'SQL joins for interviews' }), /Gemini couldn't suggest anything just now \(no answer from Gemini \(Timeout/);
});

/* ---------- Phase 4c: every topic in the feed, a topic and a history per viewer ---------- */

const VISITOR_A = 'v-' + 'a'.repeat(24);
const VISITOR_B = 'v-' + 'b'.repeat(24);
const VISITOR_C = 'v-' + 'c'.repeat(24);

/** topicsEnv plus a second topic, SQL, already in the feed (as the dbt build makes it for every topic), both public, SQL featured. */
function viewersEnv() {
  const env = topicsEnv();
  env.call('saveTopic', { topic: Object.assign({}, SQL_TOPIC, { visibility: 'public', featured: true }) });
  const toefl = env.call('getSettingsPage').topics.find(t => t.TOPIC === 'TOEFL');
  env.call('saveTopic', { topic: Object.assign({}, toefl, { visibility: 'public' }), original: 'TOEFL' });
  env.bq.rows.feed.push(...Array.from({ length: 30 }, (_, i) => ({
    video_id: `sql${String(i).padStart(8, '0')}`, topic: 'SQL window functions', title: `SQL lesson ${i}`, channel_title: `SQL channel ${i % 5}`,
    duration_sec: 50, published_at: null, score: 10 - (i % 4), reason: 'Real queries.', first_seen_at: new Date().toISOString(), built_at: new Date().toISOString(),
  })));
  env.page = req => env.run(`getFeedPage(${JSON.stringify(Object.assign({ seed: 's' }, req))})`);
  env.log = (req, events) => env.run(`logEvents(${JSON.stringify(Object.assign({}, req, { events: events.map((e, i) => Object.assign({ watch_ms: 4000, position: i, session_id: 'sess123456', at: new Date(Date.now() + i).toISOString() }, e)) }))})`);
  env.events = () => env.run('sheetsReadTable_(getSpreadsheet_(), "events")');
  return env;
}

test('viewers: visitors pick any public topic; the featured one comes first; private topics never show', () => {
  const env = viewersEnv();
  const list = env.run('getWatchList({})');
  assert.deepEqual(list, { admin: false, current: 'SQL window functions', requests: true, mine: [], topics: [{ TOPIC: 'SQL window functions', featured: true }, { TOPIC: 'TOEFL', featured: false }] });
  assert.equal(env.page({ viewer: VISITOR_A }).topic, 'SQL window functions', 'new visitors start on the featured topic');
  const toefl = env.page({ viewer: VISITOR_A, topic: 'TOEFL' });
  assert.equal(toefl.topic, 'TOEFL');
  assert.ok(toefl.videos.length > 0 && toefl.videos.every(v => !v.id.startsWith('sql')));
  assert.ok(env.page({ viewer: VISITOR_A }).videos.every(v => v.id.startsWith('sql')));

  const toeflRow = env.call('getSettingsPage').topics.find(t => t.TOPIC === 'TOEFL');
  env.call('saveTopic', { topic: Object.assign({}, toeflRow, { visibility: 'private' }), original: 'TOEFL' });
  assert.equal(env.page({ viewer: VISITOR_A, topic: 'TOEFL' }).topic, 'SQL window functions', 'a private topic falls back to the featured one');
  assert.deepEqual(env.run('getWatchList({ topic: "TOEFL" })').topics.map(t => t.TOPIC), ['SQL window functions']);
  assert.equal(env.page({ token: env.admin(), topic: 'TOEFL' }).topic, 'TOEFL', 'the admin watches private topics too');
  const admin = env.run(`getWatchList({ token: '${env.admin()}' })`);
  assert.deepEqual(admin.topics.map(t => [t.TOPIC, t.visibility, t.featured, t.daily]), [['SQL window functions', 'public', true, false], ['TOEFL', 'private', false, true]]);
  assert.equal(admin.current, 'TOEFL', 'the admin starts on the daily topic');
});

test('viewers: one featured topic at a time, and only a public one', () => {
  const env = viewersEnv();
  const toefl = env.call('getSettingsPage').topics.find(t => t.TOPIC === 'TOEFL');
  env.call('saveTopic', { topic: Object.assign({}, toefl, { featured: true }), original: 'TOEFL' });
  assert.deepEqual(env.call('getSettingsPage').topics.map(t => [t.TOPIC, t.featured]).sort(), [['SQL window functions', false], ['TOEFL', true]]);
  env.call('saveTopic', { topic: Object.assign({}, toefl, { featured: true, visibility: 'private' }), original: 'TOEFL' });
  assert.deepEqual(env.call('getSettingsPage').topics.map(t => [t.TOPIC, t.featured]).sort(), [['SQL window functions', false], ['TOEFL', false]], 'a private topic is never featured');
  assert.equal(env.page({ viewer: VISITOR_A }).topic, 'SQL window functions', 'no featured topic: the first public one');
});

test('viewers: each one has their own seen and liked lists; the owner\'s "not for me" stays out for everyone', () => {
  const env = viewersEnv();
  const sql = { topic: 'SQL window functions' };
  const first = env.page(Object.assign({ viewer: VISITOR_A }, sql)).videos.map(v => v.id);
  assert.equal(env.log(Object.assign({ viewer: VISITOR_A }, sql), [{ video_id: first[0], event_type: 'watch' }, { video_id: first[1], event_type: 'like' }]), 2);
  assert.ok(!env.page(Object.assign({ viewer: VISITOR_A }, sql)).videos.some(v => v.id === first[0]), 'hidden for A, who watched it');
  assert.ok(env.page(Object.assign({ viewer: VISITOR_B }, sql)).videos.some(v => v.id === first[0]), 'still there for B');
  assert.ok(env.page(Object.assign({ token: env.admin() }, sql)).videos.some(v => v.id === first[0]), 'and for the owner');
  assert.equal(env.page(Object.assign({ viewer: VISITOR_A, includeSeen: true }, sql)).videos.find(v => v.id === first[1]).liked, true);
  assert.equal(env.page(Object.assign({ viewer: VISITOR_B, includeSeen: true }, sql)).videos.find(v => v.id === first[1]).liked, false);

  env.log(Object.assign({ token: env.admin() }, sql), [{ video_id: first[2], event_type: 'dislike' }]);
  assert.ok(!env.page(Object.assign({ viewer: VISITOR_B }, sql)).videos.some(v => v.id === first[2]), 'the owner curates: "not for me" hides it for visitors too');

  const rows = env.events();
  assert.deepEqual(rows.map(r => [r.viewer_id, r.topic, r.event_type]), [
    [VISITOR_A, 'SQL window functions', 'watch'], [VISITOR_A, 'SQL window functions', 'like'], ['owner', 'SQL window functions', 'dislike']]);
  assert.equal(env.run('tasteProfile_(readSettings_(getSpreadsheet_()), getSpreadsheet_())'), null, "visitors' likes never reach Gemini's taste examples");
});

test('viewers: events need a valid browser ID and a topic that caller may watch', () => {
  const env = viewersEnv();
  const e = [{ video_id: 'sql00000001', event_type: 'like' }];
  assert.equal(env.log({ topic: 'SQL window functions' }, e), 0, 'no viewer ID');
  ['owner', 'v-short', 'V-' + 'A'.repeat(24), 'x'.repeat(30)].forEach(viewer => assert.equal(env.log({ viewer, topic: 'SQL window functions' }, e), 0, viewer));
  const toefl = env.call('getSettingsPage').topics.find(t => t.TOPIC === 'TOEFL');
  env.call('saveTopic', { topic: Object.assign({}, toefl, { visibility: 'private' }), original: 'TOEFL' });
  assert.equal(env.log({ viewer: VISITOR_A, topic: 'TOEFL' }, e), 0, 'a visitor can\'t log against a private topic');
  assert.equal(env.log({ viewer: VISITOR_A, topic: 'Made up' }, e), 0);
  assert.equal(env.log({ token: env.admin(), topic: 'Made up' }, e), 1, 'the admin falls back to the daily topic');
  assert.deepEqual(env.events().map(r => [r.viewer_id, r.topic]), [['owner', 'TOEFL']]);
});

test('viewers: a video several viewers liked moves up for everyone (ranking only); two viewers are not a crowd', () => {
  const env = viewersEnv();
  env.setSetting('FEED_PAGE_SIZE', 200);
  const sql = { topic: 'SQL window functions' };
  const order = () => env.page(Object.assign({ viewer: VISITOR_C }, sql)).videos;
  const before = order();
  const low = before[before.length - 1]; // the lowest-ranked video
  [VISITOR_A, VISITOR_B].forEach(viewer => env.log(Object.assign({ viewer }, sql), [{ video_id: low.id, event_type: 'like' }]));
  assert.equal(order().findIndex(v => v.id === low.id), before.length - 1, 'two likes: no change');
  env.log(Object.assign({ token: env.admin() }, sql), [{ video_id: low.id, event_type: 'like' }]);
  const after = order();
  const moved = after.find(v => v.id === low.id);
  assert.ok(after.indexOf(moved) < before.length - 1, 'three viewers liked it: it moves up');
  assert.equal(moved.popular, true);
  assert.equal(moved.score, low.score, 'the score itself never changes');
  assert.deepEqual(env.run('crowdBoost_(sheetsReadTable_(getSpreadsheet_(), "events"), "SQL window functions")'), { [low.id]: 0.75 });
  env.log(Object.assign({ viewer: VISITOR_A }, sql), [{ video_id: low.id, event_type: 'unlike' }, { video_id: low.id, event_type: 'dislike' }]);
  assert.deepEqual(env.run('crowdBoost_(sheetsReadTable_(getSpreadsheet_(), "events"), "SQL window functions")'), { [low.id]: 0.25 }, 'latest mark per viewer: 2 likes, 1 dislike');
});

test('viewers: an older events tab gets the viewer_id column before the first visitor row; the hourly load carries it to BigQuery', () => {
  const env = viewersEnv();
  const tab = env.book.getSheetByName('events');
  const col = tab.header().indexOf('viewer_id') + 1;
  tab.getRange(1, col).setValue(''); // a tab from before Phase 4
  delete env.cache.EVENTS_TAB_OK;
  const table = env.bq.tables['my-project.focus_feed.events'];
  table.schema.fields = table.schema.fields.filter(f => f.name !== 'viewer_id'); // and a table from before Phase 4
  assert.equal(env.log({ viewer: VISITOR_A, topic: 'SQL window functions' }, [{ video_id: 'sql00000001', event_type: 'watch' }]), 1);
  assert.equal(tab.header().at(-1), 'viewer_id');
  assert.equal(env.events()[0].viewer_id, VISITOR_A);
  env.run('runLoadEvents()');
  assert.ok(table.schema.fields.some(f => f.name === 'viewer_id' && f.mode === 'NULLABLE'), 'column added before the load');
  assert.deepEqual(env.bq.rows.events.map(r => [r.viewer_id, r.topic]), [[VISITOR_A, 'SQL window functions']]);
});

test('viewers: the settings screen knows how many videos each topic has in the feed', () => {
  const env = viewersEnv();
  const page = env.call('getSettingsPage');
  assert.equal(page.feedCounts['SQL window functions'], 30);
  assert.ok(page.feedCounts.TOEFL > 0);
  env.call('saveTopic', { topic: Object.assign({}, SQL_TOPIC, { TOPIC: 'Brand new' }) });
  assert.equal(env.call('getSettingsPage').feedCounts['Brand new'], undefined, 'not set up yet');
});

/* ---------- Phase 4d: visitors ask for topics; a queue spends the YouTube quota ---------- */

const PQ = { topic: 'Power Query in Excel', search_terms: ['Power Query tutorial', 'Power Query merge tables'], guidance: 'Excel Power Query only.',
  max_video_age_days: 365, language: 'en', allowed: true, why: '' };

function requestsEnv(answer = PQ) {
  const env = topicsEnv({ suggestion: answer });
  env.webAppUrl.value = 'https://script.google.com/macros/s/APP/exec';
  env.mails.length = 0;
  env.ask = req => env.run(`requestTopic(${JSON.stringify(Object.assign({ viewer: VISITOR_A, email: 'Ann@Example.com', description: 'power query in excel for messy data', device: 'Ann phone' }, req))})`);
  env.code = () => env.mails.at(-1).subject.match(/(\d{6})$/)[1];
  env.confirm = (res, req) => env.run(`confirmRequest(${JSON.stringify(Object.assign({ viewer: VISITOR_A, challenge: res.challenge, code: res.needsCode ? env.code() : '' }, req))})`);
  env.requests = () => env.run('readRequests_(getSpreadsheet_())');
  env.lastRun = () => env.gh.runs.at(-1);
  env.finish = (conclusion = 'success') => Object.assign(env.lastRun(), { status: 'completed', conclusion });
  env.feedFor = (topic, n) => env.bq.rows.feed.push(...Array.from({ length: n }, (_, i) => ({
    video_id: `pq${String(i).padStart(9, '0')}`, topic, title: `${topic} ${i}`, channel_title: 'Excel channel', duration_sec: 45,
    published_at: null, score: 8, reason: 'Clear.', first_seen_at: new Date().toISOString(), built_at: new Date().toISOString() })));
  return env;
}

test('requests: a visitor asks, confirms with the emailed code, the queue runs it in GitHub, and an email says when it is ready', () => {
  const env = requestsEnv();
  const res = env.ask();
  assert.deepEqual([res.needsCode, res.sentTo, res.topic, res.minutes], [true, 'a…@example.com', 'Power Query in Excel', 10]);
  assert.deepEqual(res.phrases, PQ.search_terms);
  assert.equal(res.rules, PQ.guidance);
  assert.equal(env.mails.at(-1).to, 'ann@example.com');
  assert.match(env.mails.at(-1).subject, /^FocusFeed code: \d{6}$/);
  assert.match(env.suggest.calls.at(-1).body.systemInstruction.parts[0].text, /- allowed: true only if/);
  assert.deepEqual(env.requests(), [], 'nothing is saved before the code');
  const wrong = env.code() === '000000' ? '111111' : '000000';
  assert.throws(() => env.confirm(res, { code: wrong }), /Wrong code\. 4 tries left/);
  assert.throws(() => env.confirm(res, { viewer: VISITOR_B }), /expired/, 'another browser can\'t use it');

  const done = env.confirm(res);
  assert.equal(done.status, 'running');
  assert.match(done.message, /Setting up now/);
  assert.deepEqual(env.gh.dispatches.at(-1), { ref: 'main', inputs: { command: 'daily', topic: 'Power Query in Excel', request_id: done.request_id } });
  assert.equal(env.lastRun().display_title, `Request ${done.request_id}`);
  const row = env.call('getSettingsPage').topics.find(t => t.TOPIC === 'Power Query in Excel');
  assert.deepEqual([row.visibility, row.owner, row.SCORING_GUIDANCE, row.LANGUAGE_FILTER], ['private', 'ann@example.com', PQ.guidance, 'en']);
  assert.equal(env.run(`viewerEmail_(getSpreadsheet_(), '${VISITOR_A}')`), 'ann@example.com');
  let list = env.run(`getWatchList({ viewer: '${VISITOR_A}' })`);
  assert.deepEqual(list.mine.map(r => [r.topic, r.status]), [['Power Query in Excel', 'running']]);
  assert.ok(!list.topics.some(t => t.TOPIC === 'Power Query in Excel'), 'not watchable until it is ready');
  assert.deepEqual(env.run('dispatchRequests()'), { state: 'running', request: done.request_id });

  env.finish();
  env.feedFor('Power Query in Excel', 12); // what the run's dbt build makes
  env.mails.length = 0;
  assert.deepEqual(env.run('dispatchRequests()'), { state: 'idle' });
  const r = env.requests()[0];
  assert.deepEqual([r.status, r.videos, r.run_url], ['ready', '12', env.lastRun().html_url]);
  assert.equal(env.mails.length, 1);
  assert.equal(env.mails[0].to, 'ann@example.com');
  assert.equal(env.mails[0].subject, 'Your FocusFeed for “Power Query in Excel” is ready');
  assert.match(env.mails[0].body, /Open FocusFeed: https:\/\/script\.google\.com\/macros\/s\/APP\/exec/);
  list = env.run(`getWatchList({ viewer: '${VISITOR_A}' })`);
  assert.deepEqual(list.mine.map(r2 => [r2.status, r2.message]), [['ready', 'Ready: 12 videos.']]);
  assert.deepEqual(list.topics.find(t => t.TOPIC === 'Power Query in Excel'), { TOPIC: 'Power Query in Excel', featured: false, mine: true });
  const page = env.run(`getFeedPage({ viewer: '${VISITOR_A}', topic: 'Power Query in Excel', seed: 's' })`);
  assert.deepEqual([page.topic, page.videos.length], ['Power Query in Excel', 12]);
  assert.notEqual(env.run(`getFeedPage({ viewer: '${VISITOR_B}', topic: 'Power Query in Excel', seed: 's' })`).topic, 'Power Query in Excel', 'private to the visitor who asked');
  const log = env.book.getSheetByName('access_log').rows().map(x => [x[1], x[2], x[3]]);
  assert.ok(log.some(x => x[0] === 'a…@example.com' && x[1] === 'requested "Power Query in Excel"'));

  env.suggest.answer = Object.assign({}, PQ, { topic: 'Excel pivot tables' });
  const again = env.ask({ description: 'excel pivot tables' });
  assert.equal(again.needsCode, false, 'the email is known on this browser');
  assert.equal(env.confirm(again).status, 'running');
});

test('requests: limits stop early: bad email, refused topic, one on the way, three a week, a full queue, too much asking, a blocked email', () => {
  const env = requestsEnv();
  assert.throws(() => env.ask({ viewer: 'nope' }), /Reload the page/);
  assert.throws(() => env.ask({ email: 'not an email' }), /valid email/);
  assert.throws(() => env.ask({ description: 'ab' }), /few words/);
  env.suggest.answer = Object.assign({}, PQ, { allowed: false, why: 'That isn’t something to learn from videos.' });
  assert.throws(() => env.ask(), /FocusFeed can’t make a feed for that\. That isn’t something to learn from videos\./);
  assert.equal(env.mails.length, 0, 'no code for a refused topic');
  env.suggest.answer = PQ;
  const first = env.confirm(env.ask());
  assert.throws(() => env.ask({ viewer: VISITOR_B }), /“Power Query in Excel” is still on the way\. One at a time\./);

  const add = (email, status, daysAgo = 0) => env.run(`appendRequest_(getSpreadsheet_(), ${JSON.stringify({
    request_id: 'r' + Math.random().toString(16).slice(2, 12), requested_at: new Date(Date.now() - daysAgo * 86400e3).toISOString(), email, viewer_id: VISITOR_C,
    topic: 'Old topic', description: '', status, priority: 0 })})`);
  ['ready', 'empty', 'failed'].forEach(st => add('bob@example.com', st, 2));
  add('bob@example.com', 'ready', 9); // older than a week: doesn't count
  assert.throws(() => env.ask({ viewer: VISITOR_C, email: 'bob@example.com' }), /3 topics this week/);
  for (let i = 0; i < 15; i++) add(`q${i}@example.com`, 'queued');
  assert.throws(() => env.ask({ viewer: VISITOR_C, email: 'carol@example.com' }), /queue is full/);

  const fresh = requestsEnv();
  fresh.cache['REQ_SUGGEST_V_' + VISITOR_C] = '5';
  assert.throws(() => fresh.ask({ viewer: VISITOR_C, email: 'dan@example.com' }), /a lot of asking/);
  const r = fresh.confirm(fresh.ask());
  fresh.call('queueAction', { request_id: r.request_id, action: 'block' });
  assert.throws(() => fresh.ask({ viewer: VISITOR_B, email: 'ANN@example.com' }), /This email can’t ask for topics/);
  assert.ok(first.request_id);
});

test('requests: with no room left today a request waits its turn, keeping room for the daily topic, and starts by itself', () => {
  const env = requestsEnv();
  env.bq.unitsToday = 5000; // the daily topic hasn't run yet: 5,050 units stay for it
  const res = env.confirm(env.ask());
  assert.deepEqual([res.status, res.position], ['queued', 1]);
  assert.match(res.message, /^#1 in line\. YouTube allows FocusFeed about 1 new topic a day, so yours starts after the daily limit resets today at .+\. You’ll get an email when it’s ready\.$/);
  assert.equal(env.gh.dispatches.length, 0);
  assert.deepEqual(env.run('dispatchRequests()'), { state: 'waiting', request: res.request_id });
  env.gh.scheduleRuns = [{ id: 1, created_at: new Date().toISOString(), status: 'completed', conclusion: 'success' }]; // the daily run happened
  assert.deepEqual(env.run('dispatchRequests()'), { state: 'started', request: res.request_id }, '9,700 − 5,000 leaves room for one');
  assert.equal(env.gh.dispatches.at(-1).inputs.request_id, res.request_id);
  const q = env.call('getQueue');
  assert.deepEqual([q.quota.used, q.quota.dailyDone, q.quota.room, q.quota.perDay], [5000, true, 1, 1]);
});

test('requests: a public topic with the same name is offered at once, with no code and no queue', () => {
  const env = requestsEnv(Object.assign({}, PQ, { topic: 'sql window functions' }));
  env.call('saveTopic', { topic: Object.assign({}, SQL_TOPIC, { visibility: 'public' }) });
  assert.deepEqual(env.ask(), { existing: 'SQL window functions' });
  assert.equal(env.mails.length, 0);
  assert.deepEqual(env.requests(), []);
});

test('requests: a run that fails or finds nothing tells the visitor; the admin can run it again, move one up, or cancel', () => {
  const env = requestsEnv();
  const a = env.confirm(env.ask());
  env.finish('failure');
  env.mails.length = 0;
  env.run('dispatchRequests()');
  assert.equal(env.requests()[0].status, 'failed');
  assert.equal(env.mails[0].subject, 'FocusFeed: “Power Query in Excel” didn’t work out');

  env.bq.unitsToday = 9000; // no room: the next ones wait
  env.suggest.answer = Object.assign({}, PQ, { topic: 'Excel charts' });
  const b = env.confirm(env.ask({ viewer: VISITOR_B, email: 'bea@example.com' }), { viewer: VISITOR_B });
  env.suggest.answer = Object.assign({}, PQ, { topic: 'Excel macros' });
  const c = env.confirm(env.ask({ viewer: VISITOR_C, email: 'cy@example.com' }), { viewer: VISITOR_C });
  assert.deepEqual([b.status, c.status, c.position], ['queued', 'queued', 2]);
  assert.throws(() => env.run(`getQueue({ token: '${'f'.repeat(64)}' })`), /Sign in again as admin/);
  let q = env.call('queueAction', { request_id: c.request_id, action: 'top' });
  assert.deepEqual(q.requests.filter(r => r.status === 'queued').map(r => r.topic).sort(), ['Excel charts', 'Excel macros']);
  assert.equal(env.run(`myRequests_(getSpreadsheet_(), readSettings_(getSpreadsheet_()), '${VISITOR_C}')`)[0].position, 1, 'moved up');
  q = env.call('queueAction', { request_id: b.request_id, action: 'cancel' });
  assert.equal(q.requests.find(r => r.request_id === b.request_id).status, 'cancelled');
  assert.throws(() => env.call('queueAction', { request_id: b.request_id, action: 'cancel' }), /Only a waiting request/);

  env.bq.unitsToday = 0;
  env.call('queueAction', { request_id: a.request_id, action: 'retry' }); // also tries to start the next one
  assert.equal(env.requests().find(r => r.request_id === c.request_id).status, 'running', 'the one moved up starts first');
  env.finish();
  env.mails.length = 0;
  env.run('dispatchRequests()'); // Excel macros: done but nothing reached the feed; then the retried one starts
  assert.equal(env.requests().find(r => r.request_id === c.request_id).status, 'empty');
  assert.equal(env.mails[0].subject, 'FocusFeed: nothing for “Excel macros” yet');
  assert.equal(env.requests().find(r => r.request_id === a.request_id).status, 'running');
});

test('requests: off unless PIPELINE = github, BigQuery and GitHub connected; Setup schedules the queue check', () => {
  const env = requestsEnv();
  assert.equal(env.triggers.filter(t => t.fn === 'dispatchRequests' && t.everyMinutes === 15).length, 1);
  delete env.props.GITHUB_TOKEN;
  assert.throws(() => env.ask(), /Asking for topics is off/);
  assert.equal(env.run(`getWatchList({ viewer: '${VISITOR_A}' })`).requests, false);
  assert.deepEqual(env.run('dispatchRequests()'), { state: 'off' });
  env.g.SpreadsheetApp.getUi = () => { throw new Error('no ui'); };
  env.g.Session.getActiveUser = () => ({ getEmail: () => '' });
  assert.deepEqual(env.run('dispatchRequests()'), { refused: true }, 'not from the web app');
});

test('requests: Pacific midnight, the start of YouTube\'s quota day', () => {
  const env = load();
  const at = iso => env.run(`pacificMidnight_(new Date('${iso}')).toISOString()`);
  assert.equal(at('2026-12-23T05:00:00Z'), '2026-12-22T08:00:00.000Z', 'winter: 21:00 PST on the 22nd');
  assert.equal(at('2026-12-23T09:00:00Z'), '2026-12-23T08:00:00.000Z');
  assert.equal(at('2026-07-01T12:00:00Z'), '2026-07-01T07:00:00.000Z', 'summer: PDT');
  assert.equal(at('2026-07-01T06:59:00Z'), '2026-06-30T07:00:00.000Z');
});

test('topics (sheets storage): Settings-tab edits are kept when you switch away; renaming the showing topic renames it', () => {
  const env = topicsEnv({ storage: 'sheets', pipeline: 'apps_script' });
  assert.equal(env.call('saveTopic', { topic: SQL_TOPIC, apply: true }).command, 'daily');
  env.setSetting('MIN_SCORE', 5); // edited in the sheet while SQL is showing
  assert.equal(env.call('applyTopic', { topic: 'TOEFL' }).command, 'build', 'scores found in the scored_videos tab');
  assert.equal(env.setting('MIN_SCORE'), 7, 'TOEFL keeps its own minimum score');
  env.call('applyTopic', { topic: 'SQL window functions' });
  assert.equal(env.setting('MIN_SCORE'), 5, 'the edit made in the Settings tab was saved with SQL');
  const sql = env.call('getSettingsPage').topics.find(t => t.active);
  const renamed = env.call('saveTopic', { topic: Object.assign({}, sql, { TOPIC: 'SQL window functions and CTEs' }), original: sql.TOPIC });
  assert.equal(renamed.topic, 'SQL window functions and CTEs');
  assert.equal(env.setting('TOPIC'), 'SQL window functions and CTEs');
  assert.deepEqual(env.topicsTab().rows().map(r => r[0]).sort(), ['SQL window functions and CTEs', 'TOEFL']);
});


/* ---------- Alerts: a daily email when the pipeline didn't run cleanly ---------- */

test('alerts: a clean day sends nothing; a failed step sends one email a day, with where to look', () => {
  const env = scoreEnv();
  env.run('runScore()');      // also builds the feed
  env.run('runLoadEvents()');
  assert.deepEqual(env.run('checkPipelineHealth()').problems, []);
  assert.equal(env.mails.length, 0);
  assert.deepEqual(env.triggers.filter(t => t.fn === 'checkPipelineHealth').map(t => t.atHour), [18], 'four hours after COLLECT_HOUR');

  env.bq.rows.pipeline_runs.push({ run_id: 'py-20261205-x', step: 'score', started_at: new Date(Date.now() + 1000).toISOString(),
    status: 'error', message: 'Gemini: out of daily quota on every model' });
  env.run('checkPipelineHealth()');
  assert.equal(env.mails.length, 1);
  const mail = env.mails[0];
  assert.equal(mail.to, 'me@example.com');
  assert.equal(mail.subject, 'FocusFeed: the pipeline needs a look (1 problem)');
  assert.match(mail.body, /✗ Score error at .* UTC: Gemini: out of daily quota on every model/);
  assert.match(mail.body, /Where to look: the Apps Script editor → Executions/);
  env.run('checkPipelineHealth()');
  assert.equal(env.mails.length, 1, 'the same problems are emailed once a day');

  env.setSetting('PIPELINE', 'github');
  env.props.GITHUB_REPO = 'me/focus-feed';
  delete env.props.ALERT_LAST_SENT;
  env.run('checkPipelineHealth()');
  assert.match(env.mails[1].body, /GitHub → Actions → Pipeline: https:\/\/github\.com\/me\/focus-feed\/actions\/workflows\/pipeline\.yml/);
});

test('alerts: a step that never ran is a problem too (e.g. GitHub turned the schedule off)', () => {
  const env = scoreEnv();
  env.run('runScore()');
  env.run('runLoadEvents()');
  const later = env.run('pipelineHealth_(readSettings_(getSpreadsheet_()), new Date(Date.now() + 30 * 3600e3))');
  assert.deepEqual(later.problems, ['Collect', 'Score', 'Build feed', 'Events load'].map(s => `${s}: no run in the last 26 hours`));
  env.run('checkSetup()');
  assert.match(env.lastAlert().msg, /✓ Daily pipeline check scheduled \(around 18:00\)/);
});

test('alerts (sheets storage): reads the pipeline_runs tab, and expects no events load', () => {
  const env = scoreEnv({ storage: 'sheets' });
  env.run('runScore()');
  assert.deepEqual(env.run('checkPipelineHealth()').problems, []);
  const later = env.run('pipelineHealth_(readSettings_(getSpreadsheet_()), new Date(Date.now() + 30 * 3600e3))');
  assert.equal(later.problems.length, 3);
});
