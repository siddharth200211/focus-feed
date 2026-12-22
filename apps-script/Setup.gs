/**
 * Setup.gs — the FocusFeed menu.
 *
 *   FocusFeed → Setup                  Settings tab + data tabs, and BigQuery dataset/tables
 *                                      when STORAGE = bigquery. Safe to run again any time.
 *   FocusFeed → Set Gemini API key…    stores the key in Script Properties (never in the sheet)
 *   FocusFeed → Set admin password…    turns on admin sign-in in the web app (Admin.gs)
 *   FocusFeed → Connect GitHub…        lets the app start a pipeline run when you switch topics
 *   FocusFeed → Run collect now        pipeline step 1 on demand (it also runs daily)
 *   FocusFeed → Run score now          pipeline step 2 on demand (daily, an hour after collect)
 *   FocusFeed → Build feed now         pipeline step 3 on demand (also runs after every score run)
 *   FocusFeed → Load events now        step 5: events tab → BigQuery (also runs every hour)
 *   FocusFeed → Open feed              link to the web app (step 4)
 *   FocusFeed → Check setup            read-only health check: account, settings, APIs, tables
 *
 * Setup also schedules a daily pipeline check (Alerts.gs) that emails you when a step failed or
 * didn't run, in both phases.
 *
 * With PIPELINE = github in Settings, collect, score and the feed build run in GitHub Actions
 * (Phase 2) instead: Setup removes their triggers and the three "Run … now" items only explain that.
 *
 * The web app can call any public function in this project, so Setup and Check setup refuse to run
 * without the spreadsheet's menu, the pipeline jobs and emails run only for the menu, the editor or
 * one of this project's own triggers (trustedCaller_), and the settings screen needs an admin
 * session (Admin.gs).
 */
const REMIND_DAYS_BEFORE_EXPIRY = 15; // sandbox tables live 60 days → reminder on day 45
const DAY_MS = 24 * 60 * 60 * 1000;
const GEMINI_KEY_PROP = 'GEMINI_API_KEY';

function onOpen() {
  SpreadsheetApp.getUi().createMenu('FocusFeed')
    .addItem('Setup', 'setup')
    .addItem('Set Gemini API key…', 'setGeminiApiKey')
    .addItem('Set admin password…', 'setAdminPassword')
    .addItem('Connect GitHub…', 'connectGithub')
    .addSeparator()
    .addItem('Run collect now', 'runCollect')
    .addItem('Run score now', 'runScore')
    .addItem('Build feed now', 'runBuildFeed')
    .addItem('Load events now', 'runLoadEvents')
    .addSeparator()
    .addItem('Open feed', 'openFeed')
    .addItem('Check setup', 'checkSetup')
    .addToUi();
  try { warnIfSandboxExpiring_(); } catch (e) { /* never block the menu */ }
}

function setup() {
  if (!ui_()) throw new Error('Run this from the FocusFeed menu in the spreadsheet.');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return tell_('FocusFeed', 'Setup is already running.');
  try {
    setupInner_();
  } finally {
    lock.releaseLock();
  }
}

function setupInner_() {
  const ss = getSpreadsheet_();
  const props = PropertiesService.getScriptProperties();
  props.setProperty('SPREADSHEET_ID', ss.getId());
  const out = [];

  const settings = ensureSettingsTab_(ss);
  if (settings.created) out.push('✓ Settings tab created');
  if (settings.added.length) out.push('✓ New settings added: ' + settings.added.join(', '));

  let cfg = readSettings_(ss);
  if (!cfg.TOPIC) {
    const topic = askTopic_();
    if (!topic) {
      return tell_('Setup paused', 'FocusFeed needs a topic. Type one into TOPIC in the Settings tab (or run Setup again), then run Setup.');
    }
    writeSetting_(ss, 'TOPIC', topic);
    cfg = readSettings_(ss);
  }
  const errors = validateSettings_(cfg);
  if (errors.length) {
    ss.getSheetByName(SETTINGS_TAB).activate();
    return tell_('Fix the Settings tab, then run Setup again', errors.map(e => '• ' + e));
  }
  out.unshift(`Topic: ${cfg.TOPIC} · Storage: ${cfg.STORAGE} · Running as: ${currentUserEmail_()}`, '');

  const createdTabs = [], migratedTabs = [];
  dataTabsFor_(cfg.STORAGE).forEach(name => {
    const r = sheetsEnsureTab_(ss, name);
    if (r.created) createdTabs.push(name);
    if (r.added.length) migratedTabs.push(`${name} (+${r.added.join(', ')})`);
  });
  if (createdTabs.length) out.push('✓ Tabs created: ' + createdTabs.join(', '));
  if (migratedTabs.length) out.push('✓ Columns added: ' + migratedTabs.join('; '));
  sheetsRemoveEmptyDefaultTab_(ss);
  if (ensureTopicsTab_(ss, cfg).created) out.push('✓ Topics tab created (switch topics in the app: FocusFeed → Set admin password…)');

  if (cfg.STORAGE === 'bigquery') {
    let bq;
    try {
      bq = bqSetup_(cfg);
    } catch (e) {
      return tell_('BigQuery setup failed', out.concat(['', '✗ ' + e.message, '',
        'Settings and tabs are fine; fix the BigQuery problem and run Setup again.']));
    }
    const where = `${cfg.BQ_PROJECT_ID}.${cfg.BQ_DATASET}`;
    out.push(bq.datasetCreated
      ? `✓ BigQuery dataset ${where} created (${bq.datasetLocation})`
      : `✓ BigQuery dataset ${where} found (${bq.datasetLocation})`);
    if (bq.datasetLocation && bq.datasetLocation.toLowerCase() !== cfg.BQ_LOCATION.toLowerCase()) {
      out.push(`⚠ The dataset is in ${bq.datasetLocation}, not ${cfg.BQ_LOCATION}. A dataset can't move; set BQ_LOCATION to ${bq.datasetLocation} or use a new BQ_DATASET.`);
    }
    const created = bq.tables.filter(t => t.created).map(t => t.name);
    const migrated = bq.tables.filter(t => t.added.length).map(t => `${t.name} (+${t.added.join(', ')})`);
    out.push(created.length ? '✓ Tables created: ' + created.join(', ') : '✓ All tables already exist');
    if (migrated.length) out.push('✓ Columns added: ' + migrated.join('; '));
    out.push(applyExpiryStatus_(ss, bq.expiry));
  }

  if (cfg.PIPELINE === 'github') {
    ['runCollect', 'runScore', 'continueScore', 'continueBuildFeed'].forEach(deleteTriggersFor_);
    out.push('✓ Collect, score and the feed build run in GitHub Actions (PIPELINE = github): this script\'s daily collect and score are off');
  } else {
    out.push(ensureDailyTrigger_('runCollect', cfg.COLLECT_HOUR, 'Daily collect'));
    out.push(ensureDailyTrigger_('runScore', (cfg.COLLECT_HOUR + 1) % 24, 'Daily score'));
  }
  if (cfg.STORAGE === 'bigquery') out.push(ensureHourlyTrigger_('runLoadEvents', 'Events load into BigQuery'));
  else deleteTriggersFor_('runLoadEvents');
  if (cfg.PIPELINE === 'github' && cfg.STORAGE === 'bigquery') {
    deleteTriggersFor_('dispatchRequests');
    ScriptApp.newTrigger('dispatchRequests').timeBased().everyMinutes(15).create();
    out.push('✓ Topic requests: the queue is checked every 15 minutes');
  } else {
    deleteTriggersFor_('dispatchRequests');
  }
  out.push(ensureDailyTrigger_('checkPipelineHealth', (cfg.COLLECT_HOUR + ALERT_DELAY_HOURS) % 24,
    'Pipeline check (emails you if a step failed or didn\'t run)'));

  if (!props.getProperty(GEMINI_KEY_PROP)) out.push('', 'Next: FocusFeed → Set Gemini API key…');
  tell_('FocusFeed setup done', out);
}

function askTopic_() {
  const ui = ui_();
  if (!ui) return '';
  const r = ui.prompt('FocusFeed setup', 'What topic should your feed be about? (e.g. TOEFL)', ui.ButtonSet.OK_CANCEL);
  return r.getSelectedButton() === ui.Button.OK ? r.getResponseText().trim() : '';
}

/* ---------- Gemini key ---------- */

function setGeminiApiKey() {
  const ui = ui_();
  if (!ui) throw new Error('Run this from the FocusFeed menu in the spreadsheet.');
  const r = ui.prompt('Gemini API key',
    'Paste a key from aistudio.google.com/apikey (use a Cloud project with no billing, so it can never cost money).\n\n' +
    'It is saved in Script Properties — not in the sheet and not in the code. Leave the box empty and press OK to delete the saved key.',
    ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const key = r.getResponseText().trim();
  const props = PropertiesService.getScriptProperties();
  if (!key) {
    props.deleteProperty(GEMINI_KEY_PROP);
    return tell_('FocusFeed', 'Saved Gemini key deleted.');
  }
  const model = safeSettings_().GEMINI_MODEL || 'gemini-flash-latest';
  const check = checkGeminiKey_(key, model);
  if (!check.ok) return tell_('Key not saved', `Gemini rejected that key: ${check.message}`);
  props.setProperty(GEMINI_KEY_PROP, key);
  tell_('FocusFeed', check.modelOk ? `Key saved ✓ (model ${model} is available)` : `Key saved ✓\n\n⚠ ${check.message}`);
}

/** Cheap validity check: fetches the model's metadata. Uses a header so the key never sits in a URL. */
function checkGeminiKey_(key, model) {
  const res = UrlFetchApp.fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model),
    { headers: { 'x-goog-api-key': key }, muteHttpExceptions: true });
  const code = res.getResponseCode();
  if (code === 200) return { ok: true, modelOk: true };
  let message = 'HTTP ' + code;
  try { message = JSON.parse(res.getContentText()).error.message || message; } catch (e) { /* keep HTTP code */ }
  if (code === 404) {
    return { ok: true, modelOk: false, message: `The key works, but model "${model}" was not found. Change GEMINI_MODEL in Settings.` };
  }
  return { ok: false, modelOk: false, message };
}

/* ---------- Check setup (read-only) ---------- */

function checkSetup() {
  if (!ui_()) throw new Error('Run this from the FocusFeed menu in the spreadsheet.');
  const ss = getSpreadsheet_();
  const out = [`Running as: ${currentUserEmail_()}`,
    '(The sheet, the BigQuery project and the Gemini key should all belong to this account.)', ''];

  let cfg = null;
  if (!ss.getSheetByName(SETTINGS_TAB)) {
    out.push('✗ No Settings tab — run FocusFeed → Setup');
  } else {
    cfg = readSettings_(ss);
    const errors = validateSettings_(cfg);
    out.push(errors.length ? '✗ Settings: ' + errors.join(' ') : `✓ Settings OK (topic: ${cfg.TOPIC}, storage: ${cfg.STORAGE})`);
    if (!errors.length) out.push('Content rules: ' + rulesSummary_(cfg));
    const missingTabs = dataTabsFor_(cfg.STORAGE).filter(n => !ss.getSheetByName(n));
    out.push(missingTabs.length ? '✗ Missing tabs: ' + missingTabs.join(', ') + ' — run Setup' : '✓ Data tabs present');
  }

  if (cfg && cfg.STORAGE === 'bigquery' && cfg.BQ_PROJECT_ID) {
    try {
      const bq = bqInspect_(cfg);
      if (!bq.dataset) {
        out.push(`✗ BigQuery dataset ${cfg.BQ_PROJECT_ID}.${cfg.BQ_DATASET} not found — run Setup`);
      } else {
        out.push(bq.missing.length
          ? '✗ BigQuery tables missing: ' + bq.missing.join(', ') + ' — run Setup'
          : `✓ BigQuery: ${bq.tables.length} tables in ${cfg.BQ_PROJECT_ID}.${cfg.BQ_DATASET} (${bq.dataset.location})`);
        out.push(expiryLine_(bq.expiry));
      }
    } catch (e) {
      out.push('✗ BigQuery: ' + e.message);
    }
  }

  const hour = cfg ? cfg.COLLECT_HOUR : null;
  const github = cfg && cfg.PIPELINE === 'github';
  if (github) {
    const leftover = ScriptApp.getProjectTriggers().some(t => ['runCollect', 'runScore'].indexOf(t.getHandlerFunction()) !== -1);
    out.push(leftover
      ? '✗ PIPELINE = github but this script still collects and scores daily — run Setup'
      : '✓ Collect, score and the feed build run in GitHub Actions (PIPELINE = github); see Actions → Pipeline for their runs');
  }
  if (!github) [['collect', 'runCollect', hour], ['score', 'runScore', hour === null ? null : (hour + 1) % 24]].forEach(([step, handler, h]) => {
    const scheduled = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === handler);
    out.push(scheduled ? `✓ Daily ${step} scheduled (around ${h}:00)` : `✗ Daily ${step} not scheduled — run Setup`);
    const last = lastRun_(step);
    if (last) {
      out.push(`${last.status === 'ok' ? '✓' : '✗'} Last ${step}: ${String(last.at).slice(0, 16).replace('T', ' ')} UTC, ` +
        `${last.status}, ${last.rows} rows${last.message ? ' — ' + last.message : ''}`);
    }
  });
  if (cfg && cfg.STORAGE === 'bigquery') {
    const hourly = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'runLoadEvents');
    out.push(hourly ? '✓ Events load into BigQuery scheduled every hour' : '✗ Events load not scheduled — run Setup');
    const lastLoad = lastRun_('load_events');
    if (lastLoad) out.push(`${lastLoad.status === 'ok' ? '✓' : '✗'} Last events load: ${String(lastLoad.at).slice(0, 16).replace('T', ' ')} UTC, ${lastLoad.status}, ${lastLoad.rows} events`);
  }
  if (cfg) {
    const alerting = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'checkPipelineHealth');
    out.push(alerting
      ? `✓ Daily pipeline check scheduled (around ${(cfg.COLLECT_HOUR + ALERT_DELAY_HOURS) % 24}:00): emails you if a step failed or didn't run`
      : '✗ Daily pipeline check not scheduled — run Setup');
  }
  const lastFeed = lastRun_('build_feed');
  if (lastFeed) {
    out.push(`${lastFeed.status === 'ok' ? '✓' : '✗'} Last feed build: ${String(lastFeed.at).slice(0, 16).replace('T', ' ')} UTC, ` +
      `${lastFeed.status}, ${lastFeed.rows} videos${lastFeed.message ? ' — ' + lastFeed.message : ''}`);
  }
  let appUrl = null;
  try { appUrl = ScriptApp.getService().getUrl(); } catch (e) { /* not deployed */ }
  out.push(appUrl ? '✓ Web app deployed (FocusFeed → Open feed)' : '✗ Web app not deployed yet (Deploy → New deployment → Web app)');
  const props = PropertiesService.getScriptProperties();
  out.push(props.getProperty(ADMIN_PW_HASH_PROP)
    ? `✓ Admin password set: sign in from the settings button in the app (codes go to ${currentUserEmail_()})`
    : '· No admin password: nobody can change topics from the app (FocusFeed → Set admin password…)');
  if (github) {
    const repo = props.getProperty(GITHUB_REPO_PROP);
    out.push(repo && props.getProperty(GITHUB_TOKEN_PROP)
      ? `✓ GitHub connected (${repo}): switching topics starts a run right away`
      : '· GitHub not connected: a topic switch waits for the next daily run (FocusFeed → Connect GitHub…)');
  }
  out.push(`YouTube units used today: ${ytUnitsUsedToday_()} of ${YT_DAILY_QUOTA}`);

  try {
    YouTube.I18nLanguages.list('snippet', { hl: 'en' }); // 1 quota unit
    out.push('✓ YouTube Data API reachable');
  } catch (e) {
    out.push('✗ YouTube Data API: ' + e.message);
  }

  const key = PropertiesService.getScriptProperties().getProperty(GEMINI_KEY_PROP);
  if (!key) {
    out.push('✗ Gemini key not set — FocusFeed → Set Gemini API key…');
  } else {
    const primary = (cfg && cfg.GEMINI_MODEL) || 'gemini-flash-latest';
    const check = checkGeminiKey_(key, primary);
    if (!check.ok) {
      out.push('✗ Gemini key rejected: ' + check.message);
    } else {
      out.push(check.modelOk ? `✓ Gemini key works (model ${primary})` : '⚠ ' + check.message);
      const fallbacks = ((cfg && cfg.GEMINI_FALLBACK_MODELS) || []).filter(m => m.toLowerCase() !== 'none' && m !== primary);
      if (fallbacks.length) {
        out.push('Fallback models: ' + fallbacks.map(m => `${m} ${checkGeminiKey_(key, m).modelOk ? '✓' : '✗ not found'}`).join(' · '));
      }
    }
  }
  tell_('FocusFeed check', out);
}

/* ---------- triggers ---------- */

/** One daily trigger per handler: replaces any existing one so Setup can be re-run safely. */
function ensureHourlyTrigger_(handler, label) {
  deleteTriggersFor_(handler);
  ScriptApp.newTrigger(handler).timeBased().everyHours(1).create();
  return `✓ ${label} scheduled every hour`;
}

function ensureDailyTrigger_(handler, hour, label) {
  deleteTriggersFor_(handler);
  ScriptApp.newTrigger(handler).timeBased().everyDays(1).atHour(hour).create();
  return `✓ ${label} scheduled daily around ${hour}:00 (${Session.getScriptTimeZone()})`;
}

/* ---------- BigQuery sandbox expiry reminder ---------- */

/** Schedules (or clears) the day-45 reminder from the tables' real expiration times. */
function applyExpiryStatus_(ss, expiry) {
  const props = PropertiesService.getScriptProperties();
  deleteTriggersFor_('sendExpiryReminder');
  if (!expiry.earliest) {
    props.deleteProperty('BQ_EARLIEST_EXPIRY');
    writeSetting_(ss, 'BQ_SANDBOX_EXPIRY', expiry.clear ? 'none' : 'tables kept, but old partitions still expire');
    return expiryLine_(expiry);
  }
  const remindAt = new Date(expiry.earliest.getTime() - REMIND_DAYS_BEFORE_EXPIRY * DAY_MS);
  props.setProperty('BQ_EARLIEST_EXPIRY', String(expiry.earliest.getTime()));
  const due = remindAt <= new Date();
  if (!due) ScriptApp.newTrigger('sendExpiryReminder').timeBased().at(remindAt).create();
  writeSetting_(ss, 'BQ_SANDBOX_EXPIRY',
    `${fmtDate_(expiry.earliest)} (reminder email ${due ? 'overdue' : fmtDate_(remindAt)})`);
  return expiryLine_(expiry) + (due ? '' : ` — reminder email on ${fmtDate_(remindAt)}`);
}

function expiryLine_(expiry) {
  if (expiry.clear) return '✓ No sandbox expirations: data is kept';
  if (expiry.earliest) {
    const days = Math.ceil((expiry.earliest.getTime() - Date.now()) / DAY_MS);
    return `⚠ Sandbox: tables are deleted on ${fmtDate_(expiry.earliest)} (${days} days). Enable billing and remove expirations before then.`;
  }
  const parts = [];
  if (expiry.partitionLimited.length) parts.push('partition expiration on ' + expiry.partitionLimited.join(', '));
  if (expiry.datasetDefault) parts.push('the dataset default expiration');
  return '⚠ Tables no longer expire, but still remove ' + parts.join(' and ') + '.';
}

/** Time-driven, fires once ~15 days before the earliest table expiry. */
function sendExpiryReminder(e) {
  if (!trustedCaller_(e)) return refused_('sendExpiryReminder');
  deleteTriggersFor_('sendExpiryReminder');
  const expiryMs = Number(PropertiesService.getScriptProperties().getProperty('BQ_EARLIEST_EXPIRY'));
  if (!expiryMs) return;
  const cfg = safeSettings_();
  const where = `${cfg.BQ_PROJECT_ID || 'your project'}.${cfg.BQ_DATASET || 'focus_feed'}`;
  const when = fmtDate_(new Date(expiryMs));
  MailApp.sendEmail(currentUserEmail_(), `FocusFeed: BigQuery sandbox tables are deleted on ${when}`, [
    `Your FocusFeed tables in ${where} are in the BigQuery sandbox and will be deleted on ${when}.`,
    '',
    'To keep them:',
    `1. Enable billing on project ${cfg.BQ_PROJECT_ID || ''} (console.cloud.google.com/billing). Staying inside the BigQuery free tier still costs nothing.`,
    '2. Remove the sandbox expirations: the dataset default table expiration, and each table\'s expiration and partition expiration.',
    '   Guide: https://cloud.google.com/bigquery/docs/sandbox',
    '3. Open the FocusFeed sheet and run FocusFeed → Setup. It re-reads the tables and stops reminding you once nothing expires.',
  ].join('\n'));
}

function warnIfSandboxExpiring_() {
  const expiryMs = Number(PropertiesService.getScriptProperties().getProperty('BQ_EARLIEST_EXPIRY'));
  if (!expiryMs || Date.now() < expiryMs - REMIND_DAYS_BEFORE_EXPIRY * DAY_MS) return;
  SpreadsheetApp.getActiveSpreadsheet().toast(
    `BigQuery sandbox tables are deleted on ${fmtDate_(new Date(expiryMs))}. Enable billing, remove the expirations, then run Setup.`,
    'FocusFeed', 20);
}

/* ---------- small helpers ---------- */

function ui_() {
  try { return SpreadsheetApp.getUi(); } catch (e) { return null; } // null when run from the editor or a trigger
}

/**
 * Pipeline jobs and emails run from the menu, the script editor, or one of this project's own
 * triggers, never from the web app: any public function can be called there with google.script.run.
 * A trigger passes an event with its triggerUid, which has to match one of this project's
 * triggers (a web caller can't know one). The editor runs as the owner.
 */
function trustedCaller_(e) {
  if (e && e.triggerUid) {
    try {
      if (ScriptApp.getProjectTriggers().some(t => String(t.getUniqueId()) === String(e.triggerUid))) return true;
    } catch (err) { /* fall through */ }
  }
  if (ui_()) return true;
  try {
    const owner = Session.getEffectiveUser().getEmail();
    return !!owner && Session.getActiveUser().getEmail() === owner;
  } catch (err) {
    return false;
  }
}

function refused_(fn) {
  console.warn(`${fn}: refused, not called from the menu, the editor or a trigger`);
  return { refused: true };
}

function tell_(title, lines) {
  const msg = [].concat(lines).join('\n');
  const ui = ui_();
  if (ui) ui.alert(title, msg, ui.ButtonSet.OK);
  else Logger.log(`${title}\n${msg}`);
}

function safeSettings_() {
  try { return readSettings_(getSpreadsheet_()); } catch (e) { return {}; }
}

function currentUserEmail_() {
  try { return Session.getEffectiveUser().getEmail() || 'unknown account'; } catch (e) { return 'unknown account'; }
}

function deleteTriggersFor_(handler) {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === handler)
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function fmtDate_(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}
