/**
 * Alerts.gs — a daily email when the pipeline didn't run cleanly.
 *
 * Reads pipeline_runs, the log both phases write, for the last 26 hours. Every step should have
 * run at least once and its newest run should be ok. That catches failed runs, and also runs that
 * never happened, which no failure email can: a turned-off trigger, or GitHub switching off a
 * repository's schedules after 60 days without activity.
 *
 * Runs daily, a few hours after the pipeline (Setup schedules it, in both phases). The same
 * problems are emailed at most once a day, however often the check is called.
 */
const ALERT_WINDOW_HOURS = 26;
const ALERT_DELAY_HOURS = 4; // after COLLECT_HOUR: room for the run itself and GitHub's queue
const ALERT_SENT_PROP = 'ALERT_LAST_SENT';
const STEP_LABELS = { collect: 'Collect', score: 'Score', build_feed: 'Build feed', load_events: 'Events load' };

function checkPipelineHealth(e) {
  if (!trustedCaller_(e)) return refused_('checkPipelineHealth');
  const cfg = readSettings_(getSpreadsheet_());
  const report = pipelineHealth_(cfg, new Date());
  const props = PropertiesService.getScriptProperties();
  if (!report.problems.length) {
    props.deleteProperty(ALERT_SENT_PROP);
    return report;
  }
  const key = fmtDate_(new Date()) + ' ' + report.problems.join(' | ');
  if (props.getProperty(ALERT_SENT_PROP) === key) return report; // already told you today
  const repo = props.getProperty(GITHUB_REPO_PROP);
  const where = cfg.PIPELINE === 'github'
    ? `GitHub → Actions → Pipeline${repo ? `: https://github.com/${repo}/actions/workflows/${GITHUB_WORKFLOW}` : ''}`
    : 'the Apps Script editor → Executions';
  MailApp.sendEmail(currentUserEmail_(),
    `FocusFeed: the pipeline needs a look (${report.problems.length} ${report.problems.length === 1 ? 'problem' : 'problems'})`,
    [
      `FocusFeed's daily check found:`,
      '',
      ...report.problems.map(p => '✗ ' + p),
      '',
      `Runs in the last ${ALERT_WINDOW_HOURS} hours:`,
      ...(report.runs.length ? report.runs.map(r => `  ${String(r.started_at).slice(0, 16).replace('T', ' ')} UTC  ${r.step}  ${r.status}${r.message ? ' — ' + String(r.message).slice(0, 160) : ''}`) : ['  none']),
      '',
      `Where to look: ${where}.`,
      `The app keeps showing the last feed that was built, so nothing is lost while you fix it.`,
      `A one-off failure, like a busy or timed-out API, usually clears on the next run, which picks up whatever was left. If the same problem comes back tomorrow, it needs a fix.`,
      `Topic: ${cfg.TOPIC} · Pipeline: ${cfg.PIPELINE} · Storage: ${cfg.STORAGE}`,
    ].join('\n'));
  props.setProperty(ALERT_SENT_PROP, key);
  return report;
}

/** { problems: [...], runs: [...] } for the steps this setup runs, over the last 26 hours. */
function pipelineHealth_(cfg, now) {
  const since = new Date(now.getTime() - ALERT_WINDOW_HOURS * 3600 * 1000);
  const steps = ['collect', 'score', 'build_feed'].concat(cfg.STORAGE === 'bigquery' ? ['load_events'] : []);
  const runs = recentRuns_(cfg, since)
    .filter(r => steps.indexOf(r.step) !== -1)
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  const problems = [];
  steps.forEach(step => {
    const latest = runs.find(r => r.step === step);
    if (!latest) problems.push(`${STEP_LABELS[step]}: no run in the last ${ALERT_WINDOW_HOURS} hours`);
    else if (latest.status !== 'ok') {
      problems.push(`${STEP_LABELS[step]} ${latest.status || 'failed'} at ${String(latest.started_at).slice(0, 16).replace('T', ' ')} UTC` +
        (latest.message ? `: ${String(latest.message).slice(0, 300)}` : ''));
    }
  });
  return { problems, runs };
}

function recentRuns_(cfg, since) {
  if (cfg.STORAGE === 'bigquery') {
    return bqQuery_(cfg, `-- focusfeed: recent runs
SELECT run_id, step, status, started_at, message
FROM \`${cfg.BQ_PROJECT_ID}.${cfg.BQ_DATASET}.pipeline_runs\`
WHERE started_at >= TIMESTAMP(@since)`, { since: since.toISOString() });
  }
  return sheetsReadTable_(getSpreadsheet_(), 'pipeline_runs')
    .filter(r => r.started_at)
    .map(r => Object.assign({}, r, { started_at: new Date(r.started_at).toISOString() }))
    .filter(r => Date.parse(r.started_at) >= since.getTime());
}
