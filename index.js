import express from 'express';
import { timingSafeEqual, createHash } from 'node:crypto';
import cron    from 'node-cron';
import { sendMessage, sendChatAction, setWebhook, parseUpdate, src } from './telegram.js';
import { sendPush, ensureVapid } from './push.js';
import { runPushReminders } from './pushReminders.js';
import { runPopupPush } from './popupPush.js';
import { runLabourWatch, runClockInLabourPush } from './labourWatch.js';
import { runHotHoldLive } from './hotHoldLive.js';
import { runExpiryWatch, markExpiryAlerted, formatExpiryWatch } from './expiryWatch.js';
import { generateMorningDebrief, handleMessage, handleCommand } from './agent.js';
import { runNightlyBackup, formatBackupResult } from './backup.js';
import { runInAppSnapshot, formatSnapshotResult } from './snapshot.js';
import { runStorageBackup, formatStorageBackup } from './storageBackup.js';
import { runHeartbeat, formatHeartbeat, heartbeatAlreadySentThisWeek } from './heartbeat.js';
import { runClockoutNudge, formatClockoutNudge, autoCloseRate } from './clockoutNudge.js';
import { runComplianceWatch, formatComplianceWatch, markComplianceAlerted, complianceScorecard } from './complianceWatch.js';
import { runClosedDayWatch, formatClosedDayWatch, markClosedDayAlerted, kitchenPush, inHeadChefWindow, tabletFailNote, preorderDebriefLine, markPreordersReported } from './closedDayWatch.js';
import { runAutoClockOut, formatAutoClockOut } from './autoClockout.js';
import { supabase, getSetting, upsertSetting, getComplianceSnapshot, markRun, getWatchState, setWatchState, getTradingSites, HOME_SITE } from './supabase.js';
import { authorisedIntel, buildComplianceSnapshot } from './intel.js';
import { siteGate } from './siteGate.js';

const app  = express();
const PORT = process.env.PORT || 3000;

const OWNER_CHAT_ID   = process.env.TELEGRAM_CHAT_ID;   // 2046354154

// Alert copies (Mark, 17 Oct 2026). Extra Telegram chats that receive the same
// agent ALERTS as the owner, each until an end date — first use: Noman while
// Mark is away 18–25 Oct. app_settings.telegram_alert_cc =
//   [{ chatId, name, until: 'YYYY-MM-DD' }]   (inclusive, London date)
// They get alerts only. The bot still only TALKS to the owner (see webhook).
async function alertCcIds() {
  try {
    const list = await getSetting('telegram_alert_cc');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    return (Array.isArray(list) ? list : [])
      .filter((c) => c && c.chatId && String(c.chatId) !== String(OWNER_CHAT_ID) && (!c.until || today <= c.until))
      .map((c) => String(c.chatId));
  } catch { return []; }
}
async function sendAlert(text) {
  const r = await sendMessage(OWNER_CHAT_ID, text);
  for (const id of await alertCcIds()) {
    try { await sendMessage(id, text); } catch (e) { console.warn('[Alert cc]', id, e.message); }
  }
  return r;
}
const WEBHOOK_SECRET  = process.env.WEBHOOK_SECRET || 'sarnie-agent-secret';
const MORNING_HOUR    = process.env.MORNING_HOUR   || '10';  // 10am — kitchen opening, when there's something to say
const MORNING_MINUTE  = process.env.MORNING_MINUTE || '0';
const BACKUP_HOUR     = process.env.BACKUP_HOUR    || '22';  // nightly Dropbox backup (after kitchen closes)
const BACKUP_MINUTE   = process.env.BACKUP_MINUTE  || '0';

app.use(express.json());

// ── Task authorisation ───────────────────────────────────────────────────────
// Scheduled endpoints used to carry the secret in the PATH:
//   /tasks/day-watch/<WEBHOOK_SECRET>
// A URL is the single most-copied string in a system. That one appears in
// Render's access logs, in GitHub Actions run logs, in any proxy or CDN in
// front, in error traces, and in the browser history of anyone who ever pasted
// it to test. Nine endpoints now carry it, and it is the same secret on all of
// them — one log export and every scheduled job in the system is triggerable by
// a stranger.
//
// It moves to an Authorization header, which is not logged by any of the above.
//
// The legacy path form KEEPS WORKING for now, deliberately. The GitHub
// workflows were switched in the same commit but GitHub queues scheduled runs
// for hours, so a run queued on the old definition could still arrive late; breaking the nightly backup to fix
// a logging problem would be the wrong trade. Legacy use is logged so the
// switch-off can be made on evidence rather than hope.
function secretMatches(given) {
  if (typeof given !== 'string' || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(WEBHOOK_SECRET);
  // Length differs → not equal, and timingSafeEqual would throw on it anyway.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
const bearerOf = (req) => {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
};

// ── Second credential: the database's own scheduler ─────────────────────────
// GitHub Actions stopped delivering scheduled runs on 24 Sep 2026 (4 of ~32 the
// day before, none at all that day), so pg_cron now calls these endpoints as
// the backstop — it has run 756 of 756 wake-ups.
//
// Its token was generated INSIDE Postgres and lives only in Vault; nobody has
// ever seen or typed it. This process never receives the plaintext either: it
// holds the SHA-256 (app_settings.task_backstop_token_sha256, admin-only) and
// checks callers against that. A leaked hash is useless — the token is 256
// random bits.
//
// Cached for 5 minutes so a burst of calls is not a burst of reads. A failed
// read keeps the previous value rather than locking pg_cron out.
let backstopHash = null;
let backstopHashAt = 0;
async function backstopHashValue() {
  if (Date.now() - backstopHashAt < 5 * 60 * 1000) return backstopHash;
  try {
    const v = await getSetting('task_backstop_token_sha256');
    backstopHash = (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)) ? v : null;
  } catch { /* keep the previous value */ }
  backstopHashAt = Date.now();
  return backstopHash;
}
async function authorised(req) {
  const given = bearerOf(req);
  if (!given) return false;
  if (secretMatches(given)) return true;
  const want = await backstopHashValue();
  if (!want) return false;
  const got = createHash('sha256').update(given).digest('hex');
  return timingSafeEqual(Buffer.from(got), Buffer.from(want));   // both 64 hex chars
}

// Registers BOTH forms for one task. Handlers are unchanged.
function task(name, handler) {
  app.all(`/tasks/${name}`, async (req, res) => {
    if (!(await authorised(req))) return res.status(401).json({ error: 'Unauthorized' });
    return handler(req, res);
  });
  app.all(`/tasks/${name}/${WEBHOOK_SECRET}`, (req, res) => {
    console.warn(`[Auth] DEPRECATED path secret used for /tasks/${name} — move the caller to an Authorization header`);
    // Also recorded where it can be READ. Render's logs are not queryable from
    // outside, so "is anything still using the old form?" had no answer short of
    // logging into Render. This row answers it: when it stops updating, the
    // legacy form can be removed. Best-effort — never blocks the task itself.
    upsertSetting('last_legacy_task_auth', {
      task: name, at: new Date().toISOString(),
      ua: String(req.headers['user-agent'] || '').slice(0, 120),
    }).catch(() => {});
    return handler(req, res);
  });
}

// When this process started. Render replaces the process on every deploy, so a
// bootedAt in the future of your last deploy proves the new code is running.
const BOOTED_AT = new Date().toISOString();

// ── Health check ──────────────────────────────────────────────────────────
// `build` used to be the hardcoded string 'live', which meant this endpoint
// could not tell fresh code from stale — the exact question we needed answered
// during the 14 Aug cutover and could not. Worse, Render's auto-deploy is off
// (the service is linked by public Git URL, so push webhooks never arrive), so
// "did my change actually ship?" is a question that comes up every single time.
// On 6 Aug the deploy hook was fired before the push and Render ran week-old
// code unnoticed.
//
// RENDER_GIT_COMMIT is set by Render on every build. Comparing it to
// `git rev-parse --short HEAD` locally answers the question in one look.
app.get('/', (req, res) => res.json({
  status: 'ok',
  agent: 'Sarnie Kitchen Agent',
  build: 'live',
  commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'local',
  branch: process.env.RENDER_GIT_BRANCH || 'local',
  bootedAt: BOOTED_AT,
  features: ['employee-management', 'clocked-in-today', 'weekly-targets', 'kpi-reports', 'compliance-trends', 'probe-calibration', 'document-library', 'auto-clockout'],
  time: new Date().toISOString(),
}));

// ── External backup trigger ─────────────────────────────────────────────────
// Lets a free scheduler (e.g. cron-job.org) run the backup at 23:00 even when
// the free Render instance has gone to sleep — the request itself wakes it.
// Auto clock-out anyone who forgot, then notify the manager. Safe to call
// repeatedly (idempotent). Never throws — a clock-out hiccup must not block backup.
async function runAutoClockOutAndNotify() {
  try {
    const result = await runAutoClockOut();
    const msg = formatAutoClockOut(result);
    if (msg) await sendAlert(msg + src('clock-in records'));
    if (result.closed.length) console.log(`[AutoClockOut] closed ${result.closed.length} shift(s)`);
    return result;
  } catch (err) {
    console.error('[AutoClockOut] failed:', err.message);
    return { ok: false, error: err.message, closed: [] };
  }
}

// The app's own restore-point history (`public.backups`). Runs here rather than
// in the browser — see snapshot.js. Never allowed to break the Dropbox backup:
// that one is the disaster-recovery copy and takes priority.
async function runSnapshotAndNotify() {
  try {
    const result = await runInAppSnapshot();
    const msg = formatSnapshotResult(result);
    if (msg) console.log('[Snapshot]', result.counts);
    if (result.ok) await markRun('snapshot');
    return result;
  } catch (err) {
    console.error('[Snapshot] failed:', err.message);
    await sendAlert(
      `⚠️ <b>In-app restore point failed</b>\n\n${err.message}\n\n`
      + `<b>The off-site Dropbox backup is separate and unaffected.</b>` + src('in-app snapshot job'));
    return { ok: false, error: err.message };
  }
}

// Certificates and right-to-work documents are FILES in Supabase Storage, not
// rows — the table backup has never included them. Runs before the table backup
// so a slow mirror can never delay the disaster-recovery copy past midnight.
// Never throws: a document mirror failing must not stop the tables being saved.
async function runStorageBackupAndNotify() {
  try {
    const result = await runStorageBackup();
    const msg = formatStorageBackup(result);
    if (msg) await sendAlert(msg + src('document backup job (Storage → Dropbox)'));
    if (!result.skipped) console.log('[StorageBackup]', { uploaded: result.uploaded, skipped: result.skipped, failed: result.failed?.length });
    return result;
  } catch (err) {
    console.error('[StorageBackup] failed:', err.message);
    await sendAlert(
      `⚠️ <b>Document backup failed</b>\n\n${err.message}\n\n`
      + `<b>The table backup is separate and unaffected.</b>` + src('document backup job (Storage → Dropbox)'));
    return { ok: false, error: err.message };
  }
}

async function triggerBackup(res) {
  try {
    await runAutoClockOutAndNotify(); // forgot-to-clock-out check rides the nightly trigger
    await runSnapshotAndNotify();     // in-app restore point, before the off-site copy
    await runStorageBackupAndNotify();// certificate + RTW files, which tables don't carry
    const result = await runNightlyBackup();
    // Stay silent when another scheduler already backed up today (de-dup), and
    // when Dropbox simply isn't configured yet. Only notify on a real backup/error.
    if (!result.skipped && (result.ok || !/not configured/.test(result.reason || ''))) {
      await sendAlert(formatBackupResult(result) + src('nightly backup job (database → Dropbox)'));
    }
    res.json(result);
  } catch (err) {
    const detail = err.cause ? ` (${err.cause.code || err.cause})` : '';
    console.error('[Backup endpoint] failed:', err.message, detail);
    await sendAlert(`⚠️ Nightly Dropbox backup failed: ${err.message}${detail}` + src('nightly backup job (database → Dropbox)'));
    res.status(500).json({ ok: false, error: err.message + detail });
  }
}
task('backup', (req, res) => triggerBackup(res));

// Standalone auto clock-out trigger (also runs as part of the nightly backup).
task('clockout', async (req, res) => {
  const result = await runAutoClockOutAndNotify();
  res.json(result);
});

// ── Proactive risk watch ─────────────────────────────────────────────────────
// Polls the live compliance feed and pings the owner the MOMENT a new flag
// appears (fridge excursion, missing/overdue log, probe gap, allergen review
// due, expiring cert) — instead of waiting for the 9am debrief or a question.
// Only NEW flags alert (de-duped against the last set); an all-clear is sent
// when the last flag resolves. Seeds silently on first run. Open hours only.
async function runRiskCheck() {
  const hourLdn = Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false }));
  if (hourLdn < 7 || hourLdn >= 22) return { skipped: 'outside 07:00–22:00 London' };

  const snap = await getComplianceSnapshot();
  if (!snap) return { skipped: 'compliance feed unavailable' };
  const flags = Array.isArray(snap.flags) ? snap.flags : [];

  const prevRaw = await getSetting('last_risk_flags');
  if (prevRaw === undefined || prevRaw === null) { // first run — seed, don't alert
    await upsertSetting('last_risk_flags', flags);
    return { seeded: true, flags: flags.length };
  }
  const prev = Array.isArray(prevRaw) ? prevRaw : [];
  const newFlags = flags.filter(f => !prev.includes(f));
  const cleared = prev.length > 0 && flags.length === 0;

  if (newFlags.length) {
    const msg = `⚠️ <b>Heads up Mark</b> — new compliance flag${newFlags.length > 1 ? 's' : ''} just now:\n`
      + newFlags.map(f => `• ${f}`).join('\n')
      + `\n\n<b>Overall:</b> ${snap.summary}`;
    await sendAlert(msg + src('live compliance feed (kitchen app)'));
  } else if (cleared) {
    await sendAlert('✅ All compliance flags cleared — you\'re green again.' + src('live compliance feed (kitchen app)'));
  }
  await upsertSetting('last_risk_flags', flags);
  await markRun('riskcheck');
  return { ok: true, newFlags, total: flags.length };
}

// One-off check that alert copies reach their recipients (17 Oct 2026). Sends
// ONLY to the telegram_alert_cc chats — never the owner — and reports who got it.
task('test-alert-cc', async (req, res) => {
  try {
    const ids = await alertCcIds();
    const sent = [];
    for (const id of ids) {
      await sendMessage(id, '✅ <b>Test from the Sarnie Social kitchen bot</b>\n\nYou are set up to receive the same kitchen messages Mark gets — the morning brief, compliance flags, hot-holding "discard now", labour alerts, staff still clocked in, and system problems. No need to reply; this chat only sends alerts.');
      sent.push(id);
    }
    res.json({ ok: true, sent: sent.length });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Manual: one test push to every Islington device with notifications on — the
// same route the festive kitchen alerts use (23 Dec–4 Jan; Mark 10 Dec).
// GitHub "Test kitchen phones" (task name kept for the existing workflow).
task('test-tablet-push', async (req, res) => {
  try {
    const at = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
    const r = await sendPush({ title: '🔔 Kitchen alerts test', body: `The kitchen bot can reach this phone (sent ${at}). Christmas closure alerts for the kitchen will arrive here 23 Dec – 4 Jan. Nothing to do.`, url: '/', tag: 'kitchen-test' }, { site: HOME_SITE });
    res.json({ ok: r.sent > 0, sent: r.sent, devices: r.devices, failed: r.failed, errors: r.errors });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

task('push-reminders', async (req, res) => {
  try {
    const reminders = await runPushReminders();
    const hotHold = await runHotHoldLive({ notifyOwner: (text) => sendAlert(text + src('hot-holding board')) });
    res.json({ ...reminders, hotHold });
  }
  catch (e) { console.error('[PushReminders] failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

task('risk-check', async (req, res) => {
  try { res.json(await runRiskCheck()); }
  catch (e) { console.error('[RiskCheck] failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// ── In-app backup watch ──────────────────────────────────────────────────────
// The kitchen app takes its own snapshot into the `backups` table, separately
// from the nightly Dropbox job. It runs IN THE BROWSER, so it only happens when
// someone has the app open AND signed in — and on 21 Sep 2026 the 23:00
// end-of-day snapshot fired with no session, was refused, and told nobody. The
// app now shows that failure on the device it happened on, which does not help
// if the device is a tablet in a kitchen nobody is looking at.
//
// It cannot report to us itself, either: the failure mode IS "not signed in",
// and an unauthenticated client cannot write to the database to raise a flag.
// Anything the app could tell us, it can only tell us when it is working.
//
// So this watches from the outside, with the service key, and needs nothing
// from the app at all. It notices both "no snapshot happened" and "a snapshot
// happened but is partial".
const BACKUP_STALE_HOURS = 26; // a daily job, plus room for a late night

async function runBackupWatch() {
  const { data, error } = await supabase
    .from('backups')
    .select('created_at, backup_type, record_count')
    .eq('backup_type', 'daily')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(`backups read failed: ${error.message}`);

  const latest = data?.[0] || null;
  const ageH = latest ? (Date.now() - new Date(latest.created_at).getTime()) / 3600000 : Infinity;
  const partial = latest?.record_count?.auditComplete === false;
  const stale = ageH > BACKUP_STALE_HOURS;

  // One alert per condition per day — a nag every 30 minutes is a flag people
  // learn to ignore, which is how the original failure stayed invisible.
  const todayLdn = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const state = stale ? `stale:${todayLdn}` : partial ? `partial:${todayLdn}` : 'ok';
  const prev = await getSetting('last_backup_watch');

  await markRun('backup_watch');
  if (state === 'ok') {
    if (prev && prev !== 'ok') {
      await sendAlert('✅ In-app backup is running again — a fresh snapshot landed.' + src('restore-point history'));
    }
    await upsertSetting('last_backup_watch', 'ok');
    return { ok: true, ageH: Number(ageH.toFixed(1)) };
  }
  if (prev === state) return { ok: true, alreadyAlerted: state }; // said it today

  const when = latest
    ? new Date(latest.created_at).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' })
    : 'never';
  // Since 22 Sep 2026 this snapshot is written HERE, by the nightly job — not by
  // a browser. So "stale" no longer means "nobody signed in"; it means my own
  // job did not run or could not write, which is a fault on this side.
  const msg = stale
    ? `⚠️ <b>Restore point has not been saved</b>\n\nLast one: <b>${when}</b> (${Math.floor(ageH)}h ago).\n\n`
      + `This is written by me on the nightly run, so this means that job did not run or could not write — worth a look at the agent.\n\n`
      + `<b>Your off-site Dropbox backup is separate and unaffected.</b> Nothing is lost; this copy is the in-app one.`
    : `⚠️ <b>Restore point is incomplete</b>\n\nThe snapshot from ${when} saved only part of the audit log — `
      + `that means it came from a browser rather than the nightly job.\n\n<b>The off-site Dropbox backup is unaffected.</b>`;

  await sendAlert(msg + src('restore-point history'));
  await upsertSetting('last_backup_watch', state);
  return { ok: true, alerted: state, ageH: Number(ageH.toFixed(1)) };
}

task('backup-watch', async (req, res) => {
  try { res.json(await runBackupWatch()); }
  catch (e) { console.error('[BackupWatch] failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// ── Day watch: one dispatcher for every time-of-day check ───────────────────
// Watchers 1 and 2 could each have had their own cron, endpoint and workflow —
// the pattern the repo already uses. Three jobs would have meant nine moving
// parts, three GitHub schedules and three things for the heartbeat to track,
// for two checks that both run during the same trading day.
//
// So they share one hourly pull instead. Each check decides for itself whether
// it is in its window, so adding another is a function call rather than another
// workflow. One schedule, one heartbeat entry per check, far less to go wrong.
//
// Alerts are delivered ONE message per pull, and each check is marked as fired
// only after the send succeeds — a Telegram outage must not silently consume
// the day's only warning.
// The kitchen's copy, 23 Dec–4 Jan. Mark, 10 Dec 2026: the old Deliveroo
// tablet does not show notifications reliably ("it's the tablet that is shit,
// not our system"), so these go to EVERY Islington device with the app's
// notifications on — staff phones and the tablet — not the tablet only.
// The texts name nobody. Never throws.
const sendPushResult = (payload) => sendPush(payload, { site: HOME_SITE })
  .then(r => ({ sent: r.sent, devices: r.devices, failed: r.failed, errors: r.errors }))
  .catch(e => ({ error: e.message }));

async function runDayWatch() {
  const out = { at: new Date().toISOString() };

  // Compliance — hourly 11:00–22:30
  try {
    // One pass per trading kitchen (K3). Islington only until Whitechapel trades.
    for (const site of await getTradingSites()) {
    const c = await runComplianceWatch({ site });
    if (site === HOME_SITE) out.compliance = c.skipped ? { skipped: c.skipped } : { alerts: c.alerts.length, bridge: c.bridgeReachable };
    else (out.complianceSites ||= {})[site] = c.skipped ? { skipped: c.skipped } : { alerts: c.alerts.length };
    const msg = formatComplianceWatch(c);
    if (msg) {
      await sendAlert(msg);
      await markComplianceAlerted(c.state, c.today, c.alerts.map(a => a.check), site);
      // Hot-holding warnings also go to the kitchen's own devices — the people
      // who can probe or discard, at the moment it matters, not just Mark.
      // Missing opening / closing check: the head chef's tablet too while Mark
      // is away, 23 Dec–4 Jan (Decision Log 9 Dec; Mark 10 Dec: every Islington device with notifications on).
      // After the Telegram + mark above, so it goes once; a miss is reported.
      if (site === HOME_SITE && inHeadChefWindow()) {
        for (const a of c.alerts.filter(x => x.check === 'opening' || x.check === 'closing_missing')) {
          const title = a.check === 'opening' ? '📋 Opening checklist not signed' : '📋 Closing checklist not signed';
          const tablet = await sendPushResult({ title, body: a.text.replace(/<[^>]+>/g, '') + ' Mark and Seif have been told.', url: '/daily', tag: a.check, requireInteraction: true });
          const note = tabletFailNote(tablet, title);
          if (note) await sendAlert(note).catch(e => console.error('[ComplianceWatch] tablet note failed:', e.message));
        }
      }
      const hh = c.alerts.filter(a => /^hh/.test(a.check));
      for (const a of hh) {
        await sendPush({ title: '🌡️ Hot holding', body: a.text.replace(/<[^>]+>/g, ''), url: '/hotholding', tag: a.check, requireInteraction: true }, { site })
          .catch(e => console.error('[Push] hot-hold alert failed:', e.message));
      }
    }
    }
  } catch (e) {
    console.error('[ComplianceWatch] failed:', e.message);
    out.compliance = { error: e.message };
  }

  // Closed-day watch (Mark, 9 Dec 2026) — Islington only. On a day the kitchen
  // calendar says is shut, ANY clock-in, checklist, temperature, delivery,
  // probe or order is flagged once. Runs every pull (no window): today and
  // yesterday, so the evening after the last run is caught next morning.
  try {
    const cd = await runClosedDayWatch();
    out.closedDay = { closedDays: cd.closedDays, shortDays: Object.keys(cd.shortDays || {}), alerts: cd.alerts.length };
    if (cd.alerts.length) {
      await sendAlert(formatClosedDayWatch(cd));
      await markClosedDayAlerted(cd.state, cd.alerts.map(a => a.key));
      // Kitchen copy on every Islington device with notifications on, 23 Dec–4 Jan (Mark, 10 Dec).
      // Only AFTER Telegram went and the items are marked: a Telegram failure
      // must not re-push the tablet every hour, and "Mark and Seif have been
      // told" must be true. Best effort, once; if it doesn't arrive, Mark and
      // Seif are told so.
      const p = inHeadChefWindow() ? kitchenPush(cd) : null;
      if (p) {
        const tablet = await sendPushResult({ ...p, requireInteraction: true });
        out.closedDay.tablet = tablet;
        const note = tabletFailNote(tablet, p.title);
        if (note) await sendAlert(note).catch(e => console.error('[ClosedDayWatch] tablet note failed:', e.message));
      }
    }
  } catch (e) {
    console.error('[ClosedDayWatch] failed:', e.message);
    out.closedDay = { error: e.message };
  }

  // Expiry nudges — visas and certificates, 30 days / 7 days / expired, once each.
  try {
    const x = await runExpiryWatch();
    out.expiry = { checked: x.checked, alerts: x.alerts.length };
    const msg = formatExpiryWatch(x);
    if (msg) {
      await sendAlert(msg + src('staff documents & right-to-work records'));
      await markExpiryAlerted(x.state, x.alerts.map(a => a.key));
    }
  } catch (e) {
    console.error('[ExpiryWatch] failed:', e.message);
    out.expiry = { error: e.message };
  }

  // Scheduler failures — daily, not just Monday. On 1 Oct 2026 the
  // push-reminders backstop had failed 241 times since the day before, and only
  // the weekly heartbeat would have said so. One message per failing job per day.
  try {
    // Alert on the LATEST run only: a job that failed and has since recovered
    // is not failing (cron_job_health counts failures over 48h, so it would
    // keep reporting a fixed problem for two days).
    const { data: jobs, error } = await supabase.rpc('cron_job_latest');
    if (error) throw new Error(error.message);
    const failing = (jobs || []).filter(j => j.last_status === 'failed');
    out.cronFailing = failing.length;
    if (failing.length) {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
      const st = await getWatchState('cron_fail');
      const fresh = failing.filter(j => !st[`${j.jobname}:${today}`]);
      if (fresh.length) {
        await sendAlert(`⚠️ <b>Scheduled job failing</b>\n\n${fresh.map(j => `• <b>${j.jobname}</b> — last run failed: ${String(j.last_message || '').replace(/[<>&]/g, '').slice(0, 120)}. Last success ${j.last_success ? new Date(j.last_success).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit' }) : 'never'}`).join('\n')}` + src('database scheduler run records'));
        for (const j of fresh) st[`${j.jobname}:${today}`] = new Date().toISOString();
        await setWatchState('cron_fail', st);
      }
    }
  } catch (e) {
    console.error('[CronFailWatch] failed:', e.message);
    out.cronFailing = { error: e.message };
  }

  // Labour band — hourly; Telegram only when the projection leaves or
  // re-enters 18–25% (Mark, 2 Nov 2026).
  // Quiet hours (Mark, 19 Nov 2026): labour messages only 10:00–22:30 London.
  // Outside that the check doesn't run at all, so its state isn't advanced and
  // a change overnight is reported at the first run after 10:00.
  const ldnMin = (() => { const [h, m] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }).split(':').map(Number); return h * 60 + m; })();
  if (ldnMin < 10 * 60 || ldnMin > 22 * 60 + 30) {
    out.labour = { skipped: 'quiet hours (10:00–22:30 only)' };
  } else try {
    const l = await runLabourWatch();
    out.labour = { alerted: !!l.msg };
    if (l.msg) await sendAlert(l.msg + src('SARNIE OS labour plan'));
  } catch (e) {
    console.error('[LabourWatch] failed:', e.message);
    out.labour = { error: e.message };
  }

  // Clock-out nudge — 22:10–22:30 only, gated inside
  try {
    const n = await runClockoutNudge();
    out.clockoutNudge = n.skipped ? { skipped: n.skipped } : { open: n.open ?? 0 };
    const msg = formatClockoutNudge(n);
    if (msg) await sendAlert(msg + src('clock-in records'));
  } catch (e) {
    console.error('[ClockoutNudge] failed:', e.message);
    out.clockoutNudge = { error: e.message };
  }

  return { ok: true, ...out };
}

task('day-watch', async (req, res) => {
  try { res.json(await runDayWatch()); }
  catch (e) { console.error('[DayWatch] failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// ── Heartbeat: proof every other job is alive ───────────────────────────────
async function runHeartbeatAndSend({ force = false } = {}) {
  if (!force && await heartbeatAlreadySentThisWeek()) {
    return { ok: true, alreadySentThisWeek: true };
  }
  const r = await runHeartbeat();
  const rate = await autoCloseRate(7).catch(() => null);
  const score = await complianceScorecard(7).catch(() => null);

  let msg = `📋 <b>Monday check — everything that should have run</b>\n\n` + formatHeartbeat(r);
  if (rate) {
    msg += `\n\n<b>Shifts closed automatically</b> — ${rate.auto} of ${rate.total} (${rate.pct}%) over ${rate.days} days`
         + `\n<i>Target is under 3%. Every one of these is a placeholder finish time.</i>`;
  }
  if (score) {
    msg += `\n\n<b>Last 7 days</b> — ${score.tradingDays} trading days`
         + `\n• Opening ${score.opening} · Closing ${score.closing}`
         + `\n• Hot-holding ${score.hotholdingPerDay}/day <i>(at least 1 a day required)</i>`
         + (score.ruledDays ? `\n• Since 26 Sep: hot-holding met on ${score.hotholdingDaysMet} of ${score.ruledDays} days · 3 temperature rounds met on ${score.roundsDaysMet} of ${score.ruledDays}` : '')
         + `\n• Deep clean ${score.deepClean}`;
  }
  await sendAlert(msg + src('job run records (agent + database scheduler) · clock-in records · kitchen checklists · hot-holding board'));
  return { ok: true, stale: r.stale.length, healthy: r.healthy.length };
}

task('heartbeat', async (req, res) => {
  try {
    // Monday only, from 09:00 London — unless forced by hand.
    const force = 'force' in (req.query || {});
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date()).reduce((a, x) => (a[x.type] = x.value, a), {});
    if (!force && (p.weekday !== 'Mon' || Number(p.hour) < 9)) {
      return res.json({ skipped: `not Monday 09:00+ London (${p.weekday} ${p.hour}:00)` });
    }
    res.json(await runHeartbeatAndSend({ force }));
  } catch (e) { console.error('[Heartbeat] failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

// Backup in-process poll every 30 min (fires when awake; the GitHub Actions ping
// guarantees it runs even when the free Render instance is asleep).
cron.schedule('*/30 * * * *', () => { runRiskCheck().catch(e => console.error('[RiskCheck cron]', e.message)); }, { timezone: 'Europe/London' });
// Push reminders — every minute 06:00–22:59 London. Kept awake 05:00–22:50 by
// the wake-kitchen-agent pg_cron; a backstop pg_cron call covers any gap, and
// the 15-minute catch-up window in pushReminders.js absorbs a missed minute.
cron.schedule('* 6-22 * * *', () => { runPushReminders().catch(e => console.error('[PushReminders cron]', e.message)); }, { timezone: 'Europe/London' });
// Labour band push to managers when someone clocks in over the band.
cron.schedule('* 6-22 * * *', () => { runClockInLabourPush().catch(e => console.error('[LabourClockIn cron]', e.message)); }, { timezone: 'Europe/London' });
// Pop-up temperature checks — every 2 hours through each event's trading hours (SARNIE OS).
cron.schedule('* 6-22 * * *', () => { runPopupPush().catch(e => console.error('[PopupPush cron]', e.message)); }, { timezone: 'Europe/London' });
// Live hot-holding policy (probe due / 15 min left / discard now) — every minute.
const notifyOwner = (text) => sendAlert(text + src('hot-holding board'));
cron.schedule('* 6-22 * * *', () => { runHotHoldLive({ notifyOwner }).catch(e => console.error('[HotHoldLive cron]', e.message)); }, { timezone: 'Europe/London' });

// Backup watch once a morning, not every 30 minutes: "no snapshot yesterday" is
// a daily fact, and by 09:15 the night is settled and the instance is awake
// (wake-kitchen-agent runs 05:00–22:00). The /tasks endpoint above covers the
// case where Render slept through it.
cron.schedule('15 9 * * *', () => { runBackupWatch().catch(e => console.error('[BackupWatch cron]', e.message)); }, { timezone: 'Europe/London' });

// Day watch: hourly through trading hours. Each check gates its own window.
cron.schedule('5 11-22 * * *', () => { runDayWatch().catch(e => console.error('[DayWatch cron]', e.message)); }, { timezone: 'Europe/London' });
// The clock-out nudge needs 21:45 exactly, which the hourly :05 pull misses.
cron.schedule('45 21 * * *', () => { runDayWatch().catch(e => console.error('[DayWatch 21:45]', e.message)); }, { timezone: 'Europe/London' });
// 22:20: Fri/Sat close 21:30 since 1 Dec, so "closing not signed" is due 22:15,
// after the 22:05 and 22:13 pulls; without this it never fired on Fri/Sat.
// Every other day-watch check is once-a-day, so the extra pull is harmless.
cron.schedule('20 22 * * *', () => { runDayWatch().catch(e => console.error('[DayWatch 22:20]', e.message)); }, { timezone: 'Europe/London' });
// Heartbeat: Monday 09:00 London.
cron.schedule('0 9 * * 1', () => { runHeartbeatAndSend().catch(e => console.error('[Heartbeat cron]', e.message)); }, { timezone: 'Europe/London' });

// ── Compliance intelligence snapshot (read-only, for the CoWork-Seshat weekly report) ───
// Token-secured (INTEL_API_TOKEN) via Bearer header or ?token=. Optional
// &from=YYYY-MM-DD&to=YYYY-MM-DD (London); defaults to the last 7 days.
const intelCors = (res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', '*');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
};
app.options('/api/intel/snapshot', (req, res) => { intelCors(res); res.sendStatus(204); });
app.get('/api/intel/snapshot', async (req, res) => {
  intelCors(res);
  if (!(await authorisedIntel(req))) return res.status(401).json({ error: 'Unauthorized — pass a valid token (Bearer header)' });
  // Same per-kitchen contract as the kitchen app's snapshot (feed 'intel').
  const gate = await siteGate(req, res, { feed: 'intel', empty: { cleaningByDay: [], fridges: [], flags: [] } });
  if (!gate) return;
  try {
    const snapshot = await buildComplianceSnapshot({ from: req.query.from, to: req.query.to });
    res.json({ ...gate.echo, ...snapshot });
  } catch (err) {
    console.error('[Intel] snapshot error:', err.message);
    res.status(500).json({ error: 'Failed to build snapshot' });
  }
});

// ── In-app assistant (chat from the website) ────────────────────────────────
// Reuses the same Claude + live kitchen context as Telegram. Gated by the
// caller's Supabase session token (only logged-in users); the app further
// limits the UI to chef level and above.
const chatCors = (res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
};
app.options('/chat', (req, res) => { chatCors(res); res.sendStatus(204); });
app.post('/chat', async (req, res) => {
  chatCors(res);
  try {
    const { message, token, history } = req.body || {};
    if (!message || !String(message).trim()) return res.status(400).json({ error: 'Empty message' });

    // Verify the caller has a valid Supabase session AND is an admin.
    const { data, error } = await supabase.auth.getUser(token || '');
    if (error || !data?.user) return res.status(401).json({ error: 'Please sign in again.' });
    if (data.user.user_metadata?.role !== 'admin') return res.status(403).json({ error: 'The assistant is available to admins only.' });

    const name = data.user.user_metadata?.name || 'there';
    const hist = Array.isArray(history) ? history.slice(-12) : [];
    const reply = await handleMessage(String(message).slice(0, 2000), name, hist);
    res.json({ reply });
  } catch (err) {
    console.error('[Chat] error:', err.message);
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
});

// "Send a test to my devices" from the app. Any signed-in user; it only ever
// reaches THEIR OWN registered devices, so it can't be used to spam the kitchen.
app.options('/push/test', (req, res) => { chatCors(res); res.sendStatus(204); });
app.post('/push/test', async (req, res) => {
  chatCors(res);
  try {
    const { token } = req.body || {};
    const { data, error } = await supabase.auth.getUser(token || '');
    if (error || !data?.user) return res.status(401).json({ error: 'Please sign in again.' });
    const at = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
    const r = await sendPush({ title: '🔔 Sarnie Social test', body: `Notifications are working on this device (sent ${at}).`, url: '/', tag: 'test' }, { userId: data.user.id });
    res.json(r);
  } catch (err) {
    console.error('[Push test] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Short in-memory conversation memory per Telegram chat, so multi-turn flows
// (like onboarding a team member) work. Resets on restart — that's fine.
// Threads go stale after 2h idle: a half-finished conversation from days ago
// must not bleed into a fresh one.
const HISTORY_TTL_MS = 2 * 60 * 60 * 1000;
const chatHistory = new Map(); // chatId → { at: ms, turns: [{ role, text }] }
const getHistory = (chatId) => {
  const h = chatHistory.get(chatId);
  if (!h || Date.now() - h.at > HISTORY_TTL_MS) { chatHistory.delete(chatId); return []; }
  return h.turns;
};

// ── Telegram webhook ──────────────────────────────────────────────────────
app.post(`/webhook/${WEBHOOK_SECRET}`, async (req, res) => {
  res.sendStatus(200); // Always ack fast

  const update = parseUpdate(req.body);
  if (!update) return;

  const { chatId, text, name, isCommand, command } = update;

  // Security — only respond to the owner
  if (String(chatId) !== String(OWNER_CHAT_ID)) {
    // Remember who tried (last 20), so Mark can add someone to alert copies
    // without anyone having to find their numeric chat id (17 Oct 2026).
    try {
      const seen = (await getSetting('telegram_seen_chats')) || [];
      const rest = (Array.isArray(seen) ? seen : []).filter((c) => String(c.chatId) !== String(chatId));
      await upsertSetting('telegram_seen_chats', [{ chatId: String(chatId), name: name || null, at: new Date().toISOString() }, ...rest].slice(0, 20));
    } catch (e) { console.warn('[Webhook] could not record chat', e.message); }
    await sendMessage(chatId, '⛔ Sorry, I only chat with the kitchen manager. Your chat has been noted — Mark can add you to receive kitchen alerts.');
    return;
  }

  // Keep the "typing…" indicator alive — replies can take 15–30s when the brain
  // consults the SARNIE OS costing system. Telegram's typing status lasts ~5s,
  // so refresh it every 4s until we've sent the reply.
  await sendChatAction(chatId, 'typing');
  const typing = setInterval(() => sendChatAction(chatId, 'typing'), 4000);

  try {
    let reply;
    if (isCommand) {
      // Run an off-site Dropbox backup on demand
      if (command === '/backup') {
        await sendMessage(chatId, '💾 Running backup to Dropbox…');
        try {
          reply = formatBackupResult(await runNightlyBackup({ force: true }));
        } catch (e) {
          reply = `⚠️ Backup failed: ${e.message}`;
        }
      } else {
        reply = await handleCommand(command, name);
      }
      chatHistory.delete(chatId); // a slash command starts a fresh thread
    } else {
      const hist = getHistory(chatId);
      reply = await handleMessage(text, name, hist);
      const turns = [...hist, { role: 'user', text }, { role: 'assistant', text: reply }].slice(-12);
      chatHistory.set(chatId, { at: Date.now(), turns });
    }
    clearInterval(typing);
    await sendMessage(chatId, reply);
  } catch (err) {
    clearInterval(typing);
    console.error('[Agent] Error handling message:', err.message);
    await sendMessage(chatId, '⚠️ Something went wrong. Try again in a moment.');
  }
});

// ── Morning debrief ─────────────────────────────────────────────────────────
// Sent once per London day, at/after 9am. The in-process cron only fires when
// the free Render instance happens to be awake, so a GitHub Actions ping also
// hits /tasks/debrief every morning (the request itself wakes the service) —
// the once-a-day guard makes the two triggers safe together.
async function runMorningDebrief() {
  const todayLdn = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const hourLdn = Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false }));
  if (hourLdn < Number(MORNING_HOUR)) return { skipped: true, reason: `before ${MORNING_HOUR}:00 London` };
  if ((await getSetting('last_debrief_date')) === todayLdn) return { skipped: true, reason: 'already sent today' };
  let report = await generateMorningDebrief();
  // Closed-day pre-orders (1–3 a day), noted by the closed-day watch (Mark, 9 Dec).
  const pre = await preorderDebriefLine();
  if (pre) report += `\n\n${pre.text}`;
  await markRun('debrief');
  await sendAlert(report);
  await upsertSetting('last_debrief_date', todayLdn);
  if (pre) await markPreordersReported(pre.keys).catch(e => console.error('[Debrief] preorder mark failed:', e.message));
  console.log('[Debrief] sent ✅');
  return { ok: true };
}

task('debrief', async (req, res) => {
  try { res.json(await runMorningDebrief()); }
  catch (e) { console.error('[Debrief] failed:', e.message); res.status(500).json({ ok: false, error: e.message }); }
});

cron.schedule(`${MORNING_MINUTE} ${MORNING_HOUR} * * *`, async () => {
  try { await runMorningDebrief(); }
  catch (err) { console.error('[Cron] Morning debrief failed:', err.message); }
}, { timezone: 'Europe/London' });

// ── Auto clock-out, 22:40 London (cut-off 22:30 since 9 Nov 2026) ───────────
// Runs before pg_cron's 22:45 repeat, so this path closes the shifts and sends
// the Telegram naming who forgot.
cron.schedule('40 22 * * *', async () => {
  try { await runAutoClockOutAndNotify(); }
  catch (err) { console.error('[Cron] Auto clock-out failed:', err.message); }
}, { timezone: 'Europe/London' });

// ── Nightly off-site backup cron (Europe/London) ────────────────────────────
cron.schedule(`${BACKUP_MINUTE} ${BACKUP_HOUR} * * *`, async () => {
  console.log('[Cron] Running nightly auto clock-out + Dropbox backup...');
  try {
    await runAutoClockOutAndNotify(); // no-op before the 22:30 cut-off; the 22:40 run below does it
    await runSnapshotAndNotify();     // in-app restore point, before the off-site copy
    await runStorageBackupAndNotify();// certificate + RTW files, which tables don't carry
    const result = await runNightlyBackup();
    console.log('[Cron] Backup:', result.skipped ? '↩︎ already done today' : result.ok ? `✅ ${result.path}` : `⚠️ ${result.reason}`);
    // Stay silent if already done today (another scheduler) or not configured.
    if (!result.skipped && (result.ok || !/not configured/.test(result.reason || ''))) {
      await sendAlert(formatBackupResult(result) + src('nightly backup job (database → Dropbox)'));
    }
  } catch (err) {
    console.error('[Cron] Nightly backup failed:', err.message);
    await sendAlert(`⚠️ Nightly Dropbox backup failed: ${err.message}` + src('nightly backup job (database → Dropbox)'));
  }
}, { timezone: 'Europe/London' });

// ── Start server ──────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  ensureVapid().catch(e => console.error('[push] VAPID setup failed:', e.message));
  console.log(`🤖 Sarnie Kitchen Agent running on port ${PORT}`);

  // Register webhook with Telegram
  const appUrl = process.env.APP_URL;
  if (appUrl) {
    const result = await setWebhook(`${appUrl}/webhook/${WEBHOOK_SECRET}`);
    console.log('[Webhook]', result.ok ? '✅ Registered' : '❌ Failed:', result.description || '');
  } else {
    console.log('[Webhook] APP_URL not set — webhook not registered');
  }
});
