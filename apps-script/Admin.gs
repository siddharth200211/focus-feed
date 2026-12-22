/**
 * Admin.gs — who may change FocusFeed from the web app (Phase 4).
 *
 *  Visitors   anyone with the app's link watches the public topics. They can't change anything.
 *  Admin      the admin password (FocusFeed → Set admin password…), then a 6-digit code emailed
 *             to the account that owns this script. The device then stays signed in for 30 days.
 *             Every settings call checks the session first (requireAdmin_).
 *  Stored     only salted SHA-256 hashes of the password, the codes and the session tokens.
 *  Limits     5 wrong passwords lock sign-in for 15 minutes; 5 wrong tries end a code; a code
 *             lasts 10 minutes; at most 5 codes an hour.
 *  Logged     every sign-in step and every admin change goes to the access_log tab: time, who,
 *             what, result and the browser's description of the device. Apps Script doesn't
 *             give a web app the visitor's IP address, so there is none.
 */
const ADMIN_PW_HASH_PROP = 'ADMIN_PW_HASH';
const ADMIN_PW_SALT_PROP = 'ADMIN_PW_SALT';
const ADMIN_SESSIONS_PROP = 'ADMIN_SESSIONS';
const ADMIN_PW_FAILS_KEY = 'ADMIN_PW_FAILS';
const ADMIN_CODES_SENT_KEY = 'ADMIN_CODES_SENT';
const ADMIN_CODE_PREFIX = 'ADMIN_CODE_';
const ADMIN_MAX_TRIES = 5;
const ADMIN_LOCK_SECONDS = 15 * 60;
const ADMIN_CODE_SECONDS = 10 * 60;
const ADMIN_CODES_PER_HOUR = 5;
const ADMIN_SESSION_DAYS = 30;
const ADMIN_MAX_SESSIONS = 10;
const ADMIN_PASSWORD_MIN = 10;
const ADMIN_OFF = 'Admin sign-in is off. In the FocusFeed sheet, use FocusFeed → Set admin password… first.';
const SIGN_IN_AGAIN = 'Sign in again as admin to do this.';
const ACCESS_LOG_TAB = 'access_log';
const ACCESS_LOG_HEADER = ['at', 'who', 'action', 'result', 'device'];
const ACCESS_LOG_KEEP = 2000;

/* ---------- called by the web app ---------- */

/** Step 1: the password. Right → a code is emailed to the owner; returns { challenge, sentTo }. */
function adminSignIn(req) {
  req = req || {};
  const device = cleanDevice_(req.device);
  const props = PropertiesService.getScriptProperties();
  const hash = props.getProperty(ADMIN_PW_HASH_PROP);
  if (!hash) throw new Error(ADMIN_OFF);
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get(ADMIN_PW_FAILS_KEY)) || 0;
  if (fails >= ADMIN_MAX_TRIES) {
    logAccess_('admin', 'password', 'locked', device);
    throw new Error('Too many wrong passwords. Try again in 15 minutes.');
  }
  const password = typeof req.password === 'string' ? req.password : '';
  if (!password || sha256Hex_(props.getProperty(ADMIN_PW_SALT_PROP) + ':' + password) !== hash) {
    cache.put(ADMIN_PW_FAILS_KEY, String(fails + 1), ADMIN_LOCK_SECONDS);
    logAccess_('admin', 'password', 'wrong', device);
    const left = ADMIN_MAX_TRIES - fails - 1;
    throw new Error(left > 0 ? `Wrong password. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong passwords. Try again in 15 minutes.');
  }
  cache.remove(ADMIN_PW_FAILS_KEY);

  const now = Date.now();
  const sent = JSON.parse(cache.get(ADMIN_CODES_SENT_KEY) || '[]').filter(t => t > now - 3600 * 1000);
  if (sent.length >= ADMIN_CODES_PER_HOUR) {
    logAccess_('admin', 'code', 'too many codes', device);
    throw new Error('Too many codes were sent in the last hour. Try again later.');
  }
  const code = newCode_();
  const challenge = Utilities.getUuid();
  const salt = Utilities.getUuid();
  cache.put(ADMIN_CODE_PREFIX + challenge,
    JSON.stringify({ salt, hash: sha256Hex_(salt + ':' + code), tries: 0, exp: now + ADMIN_CODE_SECONDS * 1000 }), ADMIN_CODE_SECONDS);
  sent.push(now);
  cache.put(ADMIN_CODES_SENT_KEY, JSON.stringify(sent), 3600);
  const to = currentUserEmail_();
  MailApp.sendEmail(to, `FocusFeed sign-in code: ${code}`, [
    `Your FocusFeed admin sign-in code is ${code}.`,
    '',
    `It works for ${ADMIN_CODE_SECONDS / 60} minutes, on the device where the password was entered:`,
    `  ${device || 'unknown device'}`,
    '',
    "If this wasn't you, someone knows the admin password. Set a new one in the FocusFeed sheet " +
    '(FocusFeed → Set admin password…): that also signs out every device.',
  ].join('\n'));
  logAccess_('admin', 'code sent', 'ok', device);
  return { challenge, sentTo: maskEmail_(to), minutes: ADMIN_CODE_SECONDS / 60 };
}

/** Step 2: the emailed code. Right → a session token for this device; returns { token, expires }. */
function adminVerifyCode(req) {
  req = req || {};
  const device = cleanDevice_(req.device);
  const cache = CacheService.getScriptCache();
  const key = ADMIN_CODE_PREFIX + String(req.challenge || '').replace(/[^0-9a-fA-F-]/g, '').slice(0, 40);
  const raw = cache.get(key);
  const c = raw ? JSON.parse(raw) : null;
  if (!c || c.exp < Date.now()) {
    logAccess_('admin', 'code', 'expired', device);
    throw new Error('This code has expired. Enter the password again for a new one.');
  }
  const code = String(req.code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code) || sha256Hex_(c.salt + ':' + code) !== c.hash) {
    c.tries++;
    if (c.tries >= ADMIN_MAX_TRIES) cache.remove(key);
    else cache.put(key, JSON.stringify(c), Math.max(1, Math.ceil((c.exp - Date.now()) / 1000)));
    logAccess_('admin', 'code', 'wrong', device);
    const left = ADMIN_MAX_TRIES - c.tries;
    throw new Error(left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Enter the password again for a new one.');
  }
  cache.remove(key);
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').toLowerCase();
  const now = Date.now();
  const sessions = readSessions_(now);
  sessions[sha256Hex_(token)] = { exp: now + ADMIN_SESSION_DAYS * DAY_MS, at: now, device };
  writeSessions_(sessions);
  logAccess_('admin', 'signed in', 'ok', device);
  return { token, expires: new Date(now + ADMIN_SESSION_DAYS * DAY_MS).toISOString(), days: ADMIN_SESSION_DAYS };
}

/** Ends this device's admin session. */
function adminSignOut(req) {
  req = req || {};
  const sessions = readSessions_(Date.now());
  const h = validToken_(req.token) ? sha256Hex_(req.token) : null;
  if (h && sessions[h]) {
    delete sessions[h];
    writeSessions_(sessions);
    logAccess_('admin', 'signed out', 'ok', cleanDevice_(req.device));
  }
  return { signedOut: true };
}

/* ---------- checks used by the other files ---------- */

/** True when the token belongs to a live admin session. Never throws. */
function isAdmin_(token) {
  if (!validToken_(token)) return false;
  try {
    return !!readSessions_(Date.now())[sha256Hex_(token)];
  } catch (e) {
    return false;
  }
}

/** Throws unless the token belongs to a live admin session. */
function requireAdmin_(token) {
  if (!PropertiesService.getScriptProperties().getProperty(ADMIN_PW_HASH_PROP)) throw new Error(ADMIN_OFF);
  if (!isAdmin_(token)) throw new Error(SIGN_IN_AGAIN);
}

function validToken_(token) {
  return typeof token === 'string' && /^[0-9a-f]{64}$/.test(token);
}

function readSessions_(now) {
  let all = {};
  try { all = JSON.parse(PropertiesService.getScriptProperties().getProperty(ADMIN_SESSIONS_PROP) || '{}') || {}; } catch (e) { all = {}; }
  const live = {};
  Object.keys(all).forEach(h => { if (all[h] && all[h].exp > now) live[h] = all[h]; });
  return live;
}

function writeSessions_(sessions) {
  const keep = Object.keys(sessions)
    .sort((a, b) => sessions[b].at - sessions[a].at)
    .slice(0, ADMIN_MAX_SESSIONS);
  const out = {};
  keep.forEach(h => { out[h] = sessions[h]; });
  PropertiesService.getScriptProperties().setProperty(ADMIN_SESSIONS_PROP, JSON.stringify(out));
}

/** 6 digits from a random UUID (Java's SecureRandom), not Math.random. */
function newCode_() {
  const hex = Utilities.getUuid().replace(/-/g, '');
  return String(parseInt(hex.slice(0, 12), 16) % 1000000).padStart(6, '0');
}

function maskEmail_(email) {
  const m = String(email || '').match(/^(.)[^@]*(@.+)$/);
  return m ? `${m[1]}…${m[2]}` : 'the owner’s email';
}

function cleanDevice_(device) {
  return String(device || '').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/* ---------- access log ---------- */

/** One row in the access_log tab. Never throws: logging must not break sign-in or a change. */
function logAccess_(who, action, result, device) {
  try {
    const ss = getSpreadsheet_();
    let sh = ss.getSheetByName(ACCESS_LOG_TAB);
    if (!sh) {
      sh = ss.insertSheet(ACCESS_LOG_TAB);
      sh.getRange(1, 1, 1, ACCESS_LOG_HEADER.length).setValues([ACCESS_LOG_HEADER]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
    sh.appendRow([new Date().toISOString(), String(who).slice(0, 80), String(action).slice(0, 200), String(result).slice(0, 80), cleanDevice_(device)]);
    const rows = sh.getLastRow() - 1;
    if (rows > ACCESS_LOG_KEEP + 500) sh.deleteRows(2, rows - ACCESS_LOG_KEEP); // oldest first
  } catch (e) {
    console.warn('access log: ' + e.message);
  }
}

/* ---------- menu ---------- */

function setAdminPassword() {
  const ui = ui_();
  if (!ui) throw new Error('Run this from the FocusFeed menu in the spreadsheet.');
  const r = ui.prompt('Admin password',
    `Choose a password of at least ${ADMIN_PASSWORD_MIN} characters. In the app, the settings button asks for it, ` +
    `then emails a 6-digit code to ${currentUserEmail_()}.\n\n` +
    'Only a salted hash is saved, in Script Properties. Saving a new password signs out every device.\n' +
    'Leave the box empty and press OK to turn admin sign-in off.',
    ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const password = r.getResponseText();
  if (!password.trim()) {
    storeAdminPassword_('');
    return tell_('FocusFeed', 'Admin sign-in is off, and every device is signed out. The app still plays its public topics.');
  }
  if (password.length < ADMIN_PASSWORD_MIN) return tell_('Password not saved', `Use at least ${ADMIN_PASSWORD_MIN} characters.`);
  storeAdminPassword_(password);
  tell_('FocusFeed', 'Admin password saved ✓ Every device is signed out.\n\nIn the app, tap the settings button (top right) to sign in.');
}

/** Saves a new password (or turns sign-in off with ''), and signs out every device. */
function storeAdminPassword_(password) {
  const props = PropertiesService.getScriptProperties();
  const cache = CacheService.getScriptCache();
  cache.remove(ADMIN_PW_FAILS_KEY);
  props.deleteProperty(ADMIN_SESSIONS_PROP);
  ['APP_PIN_HASH', 'APP_PIN_SALT'].forEach(k => props.deleteProperty(k)); // the Phase 3 PIN, replaced by this
  if (!password) {
    props.deleteProperty(ADMIN_PW_HASH_PROP);
    props.deleteProperty(ADMIN_PW_SALT_PROP);
    logAccess_('admin', 'password removed', 'ok', 'spreadsheet menu');
    return;
  }
  const salt = Utilities.getUuid();
  props.setProperty(ADMIN_PW_SALT_PROP, salt);
  props.setProperty(ADMIN_PW_HASH_PROP, sha256Hex_(salt + ':' + password));
  logAccess_('admin', 'password changed', 'ok', 'spreadsheet menu');
}
