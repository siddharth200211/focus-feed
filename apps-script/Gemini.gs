/**
 * Gemini.gs — a small Gemini API client that returns parsed JSON.
 *
 * The key comes from Script Properties and travels in a header, never in a URL. Rate limits
 * (HTTP 429) are retried after the delay Gemini asks for, overloads (5xx) and requests that
 * time out with backoff; a used-up daily quota stops the caller cleanly instead of failing the
 * whole run.
 */
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';
// Least thinking first. Gemini 3+ models take thinkingLevel ("minimal" on Flash); 2.x models
// take thinkingBudget 0. A model that rejects a step moves to the next one, remembered per model.
const THINKING_LADDER = [{ thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }, { thinkingBudget: 0 }, null];

/**
 * Calls generateContent with a JSON response schema. Returns { data, modelVersion }.
 * Throws an Error with .kind = 'daily_quota' | 'rate_limit' | 'server' | 'not_found' | 'request' | 'output'.
 * opts.maxAttempts (default 4) — use fewer when another model can take over.
 * opts.quickSwitch — on a rate limit, give up at once instead of waiting (a fallback exists).
 */
function geminiJson_(opts) {
  const key = PropertiesService.getScriptProperties().getProperty(GEMINI_KEY_PROP);
  if (!key) throw geminiError_('request', 'No Gemini key saved. Use FocusFeed → Set Gemini API key…');
  const body = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: [{ role: 'user', parts: [{ text: opts.user }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: opts.schema },
  };
  // Scoring is a quick classification: as little "thinking" as the model allows, so each call
  // returns in seconds instead of minutes.
  const props = PropertiesService.getScriptProperties();
  const stepKey = 'GEMINI_THINKING_STEP_' + opts.model;
  let step = opts.noThinking ? Math.min(Number(props.getProperty(stepKey)) || 0, THINKING_LADDER.length - 1) : THINKING_LADDER.length - 1;
  const applyThinking = () => {
    if (THINKING_LADDER[step]) body.generationConfig.thinkingConfig = THINKING_LADDER[step];
    else delete body.generationConfig.thinkingConfig;
  };
  applyThinking();
  const t0 = Date.now();
  const deadline = opts.deadline || Date.now() + 60 * 1000;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = UrlFetchApp.fetch(GEMINI_URL + encodeURIComponent(opts.model) + ':generateContent', {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-goog-api-key': key },
        payload: JSON.stringify(body),
        muteHttpExceptions: true,
      });
    } catch (e) {
      // Timed out or dropped: no HTTP answer at all. Retried like an overload (HTTP 503).
      const waitMs = 5000 * Math.pow(2, attempt - 1);
      if (attempt >= (opts.maxAttempts || 4) || Date.now() + waitMs > deadline) {
        throw geminiError_('server', 'no answer from Gemini (' + String(e && e.message || e).slice(0, 80) + ')');
      }
      Utilities.sleep(waitMs);
      continue;
    }
    const code = res.getResponseCode();
    const text = res.getContentText();
    if (code === 200) return Object.assign(parseGeminiJson_(text), { ms: Date.now() - t0 });

    let err = {};
    try { err = JSON.parse(text).error || {}; } catch (e) { /* not JSON */ }
    const message = err.message || `HTTP ${code}`;
    if (code === 400 && body.generationConfig.thinkingConfig && /thinking/i.test(message)) {
      step++;
      props.setProperty(stepKey, String(step));
      applyThinking();
      attempt--; // not a real failure: send again with the next setting
      continue;
    }
    if (code === 429 && isDailyQuota_(err)) throw geminiError_('daily_quota', message);
    if (code === 404) throw geminiError_('not_found', message);
    if (code === 429 && opts.quickSwitch) throw geminiError_('rate_limit', message);
    const retryable = code === 429 || code >= 500;
    if (!retryable) throw geminiError_('request', message);
    const waitMs = code === 429 ? retryDelayMs_(err, 20000) : 5000 * Math.pow(2, attempt - 1); // 5, 10, 20 s
    if (attempt >= (opts.maxAttempts || 4) || Date.now() + waitMs > deadline) {
      throw geminiError_(code === 429 ? 'rate_limit' : 'server', message);
    }
    Utilities.sleep(waitMs);
  }
}

function parseGeminiJson_(text) {
  const res = JSON.parse(text);
  const cand = (res.candidates || [])[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const out = parts.map(p => p.text || '').join('');
  if (!out) {
    const why = (cand && cand.finishReason) || (res.promptFeedback && res.promptFeedback.blockReason) || 'empty response';
    throw geminiError_('output', `Gemini returned no text (${why})`);
  }
  try {
    return { data: JSON.parse(out), modelVersion: res.modelVersion || null };
  } catch (e) {
    throw geminiError_('output', 'Gemini returned malformed JSON');
  }
}

/** A 429 caused by a per-day limit won't clear by waiting a few seconds. */
function isDailyQuota_(err) {
  return (err.details || []).some(d => (d.violations || []).some(v => /PerDay/i.test(String(v.quotaId || ''))));
}

/** Gemini's RetryInfo, e.g. "retryDelay": "17s" → 17000 (capped at 60 s). */
function retryDelayMs_(err, fallbackMs) {
  const info = (err.details || []).find(d => d.retryDelay);
  const secs = info ? parseFloat(String(info.retryDelay)) : NaN;
  return Math.min(isNaN(secs) ? fallbackMs : Math.ceil(secs * 1000) + 500, 60000);
}

function geminiError_(kind, message) {
  const e = new Error(message);
  e.kind = kind;
  return e;
}
