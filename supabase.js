import { createClient } from '@supabase/supabase-js';
import { fetchSales, sumFrom, labourPct, netOf, isTraded, isMissing, isScheduledClosed, countsForAverage, getBaseline, getFeedIssue, getVatRate, exVat, fmtGBP } from './sales.js';
import { fetchTrading, tradingQualityBlock } from './osIntel.js';
import { buildOrderingBlock } from './brief.js';

// The agent is a trusted server-side backend, so it reads with the service_role
// key (bypasses RLS). The DB is now locked down — the public anon key returns
// nothing — so anon would make every report and backup come back empty.
// Falls back to the anon key only if the service key isn't set.
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  process.env.SUPABASE_ANON_KEY;

if (!process.env.SUPABASE_SERVICE_ROLE_KEY && !process.env.SUPABASE_SERVICE_KEY) {
  console.warn('[Supabase] SERVICE_ROLE key not set — reads will be empty under RLS. Set SUPABASE_SERVICE_ROLE_KEY in Render.');
}

export const supabase = createClient(
  process.env.SUPABASE_URL,
  SUPABASE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

// ── Europe/London pinning ───────────────────────────────────────────────────
// The server runs UTC; every boundary and formatted time the agent sees must be
// LONDON, or clock-ins read an hour early during BST and "today" flips at 1am.
const LDN = 'Europe/London';
// London midnight `daysAgo` days back, as a real UTC instant.
export function ldnMidnight(daysAgo = 0) {
  const now = new Date();
  const wallNow = new Date(now.toLocaleString('en-US', { timeZone: LDN }));
  // Wall-clock parse drops sub-minute precision; real TZ offsets are multiples
  // of 15 min — round so midnight comes out exact.
  const off = Math.round((now.getTime() - wallNow.getTime()) / 900000) * 900000;
  const w = new Date(wallNow);
  w.setDate(w.getDate() - daysAgo);
  w.setHours(0, 0, 0, 0);
  return new Date(w.getTime() + off);
}

// How far ahead of UTC a timezone is at a given instant, in ms. Derived from
// Intl rather than the host clock, so it is correct whether this runs on a UTC
// server (Render) or a London laptop.
function tzOffsetMs(instant, tz) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant).reduce((a, x) => (a[x.type] = x.value, a), {});
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUTC - instant.getTime();
}

// London midnight (as a real UTC instant) for a YYYY-MM-DD date key.
// In BST that is 23:00 UTC the previous day — getting this wrong shifts every
// labour/sales alignment by an hour.
export function ldnMidnightOf(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  if (!y || !m || !d) return 0;
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  // Resolve against the offset in force on that date (handles DST boundaries).
  const off = tzOffsetMs(new Date(guess), LDN);
  return guess - off;
}

// ── Fetch today's completions ──────────────────────────────────────────────
// Multi-site (K3): every per-kitchen read names its kitchen; SS-ISL by default,
// which is every row that exists before Whitechapel opens.
export const HOME_SITE = 'SS-ISL';

export async function getTodayCompletions(site = HOME_SITE) {
  const { data } = await supabase
    .from('completions')
    .select('*')
    .eq('site', site)
    .gte('date', ldnMidnight(0).toISOString())
    .order('date', { ascending: false });
  return data || [];
}

// ── Fetch yesterday's completions ──────────────────────────────────────────
export async function getYesterdayCompletions(site = HOME_SITE) {
  const { data } = await supabase
    .from('completions')
    .select('*')
    .eq('site', site)
    .gte('date', ldnMidnight(1).toISOString())
    .lt('date', ldnMidnight(0).toISOString())
    .order('date', { ascending: false });
  return data || [];
}

// ── Fetch completions for a date range ────────────────────────────────────
export async function getCompletionsRange(daysBack = 7, site = HOME_SITE) {
  const { data } = await supabase
    .from('completions')
    .select('*')
    .eq('site', site)
    .gte('date', ldnMidnight(daysBack).toISOString())
    .order('date', { ascending: false });
  return data || [];
}

// ── Single app_settings value get/set (used for backup de-duplication) ─────
export async function getSetting(key) {
  const { data } = await supabase.from('app_settings').select('value').eq('key', key).maybeSingle();
  return data?.value;
}
// A kitchen's own copy of a per-kitchen setting (K3). Islington's lives in
// app_settings (unchanged); any other kitchen's in site_settings.
export async function getSiteSetting(site, key) {
  if (!site || site === HOME_SITE) return getSetting(key);
  const { data } = await supabase.from('site_settings').select('value').eq('site', site).eq('key', key).maybeSingle();
  return data?.value;
}
// Kitchens the scheduled jobs run for: trading ones only. Islington always,
// so a failed read can never switch its reminders or alerts off.
export async function getTradingSites() {
  const { data, error } = await supabase.from('sites').select('code,trading').order('code');
  const codes = (error ? [] : (data || [])).filter((r) => r.trading).map((r) => r.code);
  return [HOME_SITE, ...codes.filter((c) => c !== HOME_SITE)];
}

export async function upsertSetting(key, value) {
  // This used to discard the result entirely. On 10-11 Aug the auto clock-out
  // did not close four open shifts and NOTHING said so: the nightly job still
  // reported success, and four staff accumulated 53-59 hour shifts that fed
  // straight into hours, pay and the student-hours alert. A write this
  // important must never fail quietly.
  const { error } = await supabase
    .from('app_settings')
    .upsert([{ key, value, updated_at: new Date().toISOString() }]);
  if (error) {
    console.error(`[Supabase] upsertSetting(${key}) FAILED:`, error.message);
    throw new Error(`upsertSetting(${key}) failed: ${error.message}`);
  }
}

// ── Full database snapshot (for off-site backups) ──────────────────────────
// Time entries live in their own table since 14 Aug 2026 (Phase 3 of the
// migration). Returned in the camelCase shape the callers already speak, so the
// hour arithmetic around them is untouched. `sinceMs` bounds the read — nothing
// here ever needs the full history.
// site = null reads every kitchen (the auto clock-out must close every open
// shift, wherever it was clocked); pass a code for one kitchen's hours.
export async function getTimeEntries(sinceMs = null, site = null) {
  let q = supabase
    .from('time_entries')
    .select('id,employee_id,employee_name,clock_in,clock_out,auto_clock_out,auto_note')
    .order('clock_in', { ascending: false });
  if (site) q = q.eq('site', site);
  if (sinceMs) q = q.gte('clock_in', new Date(sinceMs).toISOString());
  const { data, error } = await q;
  if (error) {
    console.error('[Supabase] getTimeEntries FAILED:', error.message);
    throw new Error(`getTimeEntries failed: ${error.message}`);
  }
  return (data || []).map((r) => ({
    id: r.id,
    employeeId: r.employee_id,
    employeeName: r.employee_name,
    clockIn: r.clock_in,
    clockOut: r.clock_out,
    autoClockOut: r.auto_clock_out,
    autoNote: r.auto_note,
  }));
}

export async function getAllData() {
  // `time_entries` was missing from this list until 14 Aug 2026. It was covered
  // only by accident: the hours lived inside app_settings as a JSON blob, so
  // backing up app_settings backed up payroll too. Moving them to a real table
  // would have ended payroll backups silently — the nightly job would have kept
  // reporting success while the one dataset nobody can reconstruct went
  // unsaved. Anything added to public schema from here needs a decision on this
  // line, not an assumption.
  //
  // Deliberately excluded:
  //   employee_pins    — credentials. A PIN in a Dropbox file is a leak vector,
  //                      and an admin can reset one in seconds; there is nothing
  //                      to reconstruct.
  //   auth_throttle    — transient rate-limit state, worthless an hour later.
  //   backups          — the backup log itself; backing it up is circular.
  // PostgREST caps an unbounded select at 1000 rows and says nothing about it.
  // Discovered 9 Sep 2026: every nightly backup held exactly 1000 audit_log rows
  // while the table had 1747 — 747 compliance events silently absent from the
  // off-site copy, and completions (757 and climbing ~15/day) was weeks away
  // from doing the same to food-safety records. The empty-read guard below
  // catches a table that reads as ZERO; it cannot see a table that reads as
  // TRUNCATED, which looks like a perfectly healthy backup.
  //
  // Page through with an explicit ORDER BY (unordered pagination can repeat or
  // skip rows across pages) and then verify each table against a server-side
  // COUNT. A short read now ABORTS the backup rather than writing a file that
  // looks complete and is not.
  const PK = {
    app_settings: 'key',
    open_shift_alarm: 'detected_at',
    employee_hr: 'employee_id',
    employee_hr_private: 'employee_id',
    employee_pay: 'employee_id',
    popup_compliance: 'event_id',
    sites: 'code',
    // Composite keys are ordered on EVERY key column (18 Nov 2026): ordering on
    // the first column only can repeat/skip rows across 1000-row pages.
    site_settings: ['site', 'key'],
    user_sites: ['user_id', 'site'],
    employee_sites: ['employee_id', 'site'],
  };
  const PAGE = 1000;
  const tables = [
    'app_users', 'app_settings', 'checklists', 'completions', 'audit_log',
    'time_entries', 'open_shift_alarm',
    // HR record (25 Sep 2026). The Dropbox file is the disaster-recovery copy
    // and belongs to Mark alone, so it keeps everything, including the
    // admin-only private table: a restore must not lose anyone's record. They
    // are NOT in the core empty-read guard, because they legitimately start
    // empty. The in-app snapshot, which managers can open, takes employee_hr
    // only — see snapshot.js.
    'employee_hr', 'employee_hr_private', 'employee_hr_audit',
    // Pay rates (25 Sep 2026) — moved out of the staff list; see employee_pay.
    'employee_pay',
    // Added 7 Oct 2026 — tables created since the list was last touched.
    // Fitness-to-work returns (HR v3) and pop-up event compliance + temperature
    // logs are compliance records an EHO can ask for. Like the HR tables they
    // start empty, so they stay out of the core empty-read guard.
    'fitness_returns', 'popup_compliance', 'popup_temp_logs',
    // Multi-site K1 (28 Oct 2026, Whitechapel): the kitchen list and the
    // per-kitchen settings. Every row above now also carries its `site`.
    'sites', 'site_settings',
    // K2 (2 Nov 2026): which kitchens each login may use.
    'user_sites',
    // K3 (9 Nov 2026), added to the backup 18 Nov (Mark): staff per person,
    // which kitchen(s) each person works at, and login profiles per login.
    // employee_rows / team_rows are mirrored into app_settings, but
    // employee_sites is not, so it was the one K3 table a restore would lose.
    'employee_rows', 'employee_sites', 'team_rows',
  ];
  const out = {};
  const short = [];
  for (const t of tables) {
    const orderCols = [].concat(PK[t] || 'id');
    const rows = [];
    let failed = false;
    for (let from = 0; ; from += PAGE) {
      let q = supabase.from(t).select('*');
      for (const c of orderCols) q = q.order(c, { ascending: true });
      const { data, error } = await q.range(from, from + PAGE - 1);
      if (error) { console.warn(`[Backup] could not read ${t}:`, error.message); failed = true; break; }
      rows.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
    out[t] = failed ? [] : rows;
    if (!failed) {
      const { count, error: cErr } = await supabase.from(t).select('*', { count: 'exact', head: true });
      if (!cErr && typeof count === 'number' && rows.length < count) {
        short.push(`${t} (${rows.length}/${count})`);
      }
    }
  }
  if (short.length) {
    const e = new Error(`backup ABORTED — short read on ${short.join(', ')}. Refusing to write a truncated backup.`);
    e.shortRead = short;
    throw e;
  }
  return redactSecrets(out);
}

// Tables the nightly backup deliberately leaves out (each a decision, not an
// accident). Anything else in public that isn't backed up is a GAP.
export const BACKUP_EXCLUDED = {
  employee_pins: 'credentials; an admin resets a PIN in seconds',
  auth_throttle: 'transient rate-limit state',
  backups: 'the backup log itself',
  push_subscriptions: 'phone notification registrations; each device re-registers',
  agent_task_calls: 'scheduler call log (transient diagnostics)',
};

// Coverage guard (Mark, 18 Nov 2026): compares the live public schema with
// what getAllData() read. Returns { missing: [...] } or { error } — never
// throws, so a failed check can't stop the backup itself.
export async function checkBackupCoverage(backedUp) {
  const { data, error } = await supabase.rpc('backup_list_public_tables');
  if (error) return { error: error.message };
  const have = new Set(Object.keys(backedUp || {}));
  const missing = (data || []).map((r) => (typeof r === 'string' ? r : Object.values(r)[0]))
    .filter((t) => !have.has(t) && !(t in BACKUP_EXCLUDED));
  return { missing };
}

// The backup is a 1.8 MB JSON file sitting in Dropbox. Until 17 Aug 2026 it
// carried every staff login PIN in `app_users.pin` and all six bridge tokens in
// `app_settings`, in clear. Excluding the `employee_pins` table — which we did
// deliberately, for exactly this reason — achieved nothing while these two went
// in through the front door.
//
// Anyone with the Dropbox account, a leaked share link, or a stale device could
// read them out of the file. Nothing in a backup should be usable as a
// credential.
//
// Redacting costs nothing on restore: PINs are reset by an admin in seconds,
// and the tokens live in Vercel/Render env vars — the app_settings rows are
// only a fallback. Both are replaced, not lost. The KEYS stay so a restore
// still shows what existed and needs re-issuing.
function redactSecrets(out) {
  const REDACTED = '[REDACTED IN BACKUP]';
  const isSecretKey = (k) => /token|secret|api[_-]?key|password/i.test(String(k || ''));

  if (Array.isArray(out.app_users)) {
    out.app_users = out.app_users.map(({ pin, ...rest }) => (
      pin ? { ...rest, pin: REDACTED } : { ...rest, ...(pin === undefined ? {} : { pin }) }
    ));
  }
  if (Array.isArray(out.app_settings)) {
    out.app_settings = out.app_settings.map((r) => (
      isSecretKey(r?.key) ? { ...r, value: REDACTED } : r
    ));
  }
  return out;
}

// ── Fetch all users ────────────────────────────────────────────────────────
export async function getUsers() {
  const { data } = await supabase
    .from('app_users')
    .select('*')
    .eq('active', true)
    .order('name');
  return data || [];
}

// ── Fetch recent audit log ─────────────────────────────────────────────────
export async function getRecentAudit(limit = 50, site = HOME_SITE) {
  const { data } = await supabase
    .from('audit_log')
    .select('*')
    .eq('site', site)
    .order('timestamp', { ascending: false })
    .limit(limit);
  return data || [];
}

// ── Fetch settings ─────────────────────────────────────────────────────────
// PostgREST caps an unbounded select at 1000 rows and says NOTHING — the same
// silence that truncated every nightly backup for months. app_settings holds 28
// rows today, so this is headroom rather than a fix; the danger is the pattern
// of one row per alert per day, which reaches 1000 in under a year and then
// starts dropping settings at random with no error anywhere. Watchers keep their
// state in ONE row each (see watchState below) precisely so that never happens.
//
// The explicit limit turns a silent truncation into a visible one: if this ever
// trips, the warning fires instead of settings quietly going missing.
const SETTINGS_CAP = 5000;

export async function getSettings() {
  const { data, error } = await supabase.from('app_settings').select('*').limit(SETTINGS_CAP);
  if (error) { console.error('[Supabase] getSettings failed:', error.message); return {}; }
  if (!data) return {};
  if (data.length >= SETTINGS_CAP) {
    console.error(`[Supabase] app_settings hit the ${SETTINGS_CAP}-row cap — settings are being silently dropped.`);
  }
  return Object.fromEntries(data.map(s => [s.key, s.value]));
}

// ── Watcher state ────────────────────────────────────────────────────────────
// One row per watcher, holding every de-duplication marker that watcher needs,
// instead of a row per alert per day. Two reasons, both learned the hard way:
// app_settings is read WHOLE by both the app and this agent on every load, so
// each extra row is paid for everywhere; and the row count is what walks into
// the PostgREST cap above.
//
// Callers get a plain object and hand back a plain object. Keys inside it are
// the caller's business — typically `${check}:${londonDate}`.
// Strict variants: THROW on a failed read instead of returning nothing. For
// watchers where "nothing" would mean "re-send everything" or "all clear".
export async function getSettingStrict(key) {
  const { data, error } = await supabase.from('app_settings').select('value').eq('key', key).maybeSingle();
  if (error) throw new Error(`app_settings ${key} read failed: ${error.message}`);
  return data?.value;
}
export async function getSiteSettingStrict(site, key) {
  if (!site || site === HOME_SITE) return getSettingStrict(key);
  const { data, error } = await supabase.from('site_settings').select('value').eq('site', site).eq('key', key).maybeSingle();
  if (error) throw new Error(`site_settings ${site}/${key} read failed: ${error.message}`);
  return data?.value;
}
export async function getWatchStateStrict(watcher) {
  const v = await getSettingStrict(`watch_state_${watcher}`);
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}
export async function getCompletionsRangeStrict(daysBack = 7, site = HOME_SITE) {
  const { data, error } = await supabase.from('completions').select('*').eq('site', site)
    .gte('date', ldnMidnight(daysBack).toISOString()).order('date', { ascending: false });
  if (error) throw new Error(`completions read failed: ${error.message}`);
  return data || [];
}

export async function getWatchState(watcher) {
  const v = await getSetting(`watch_state_${watcher}`);
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}

// Drops markers older than `keepDays` so the blob cannot grow without limit
// either — the per-row problem in miniature.
export async function setWatchState(watcher, state, keepDays = 14) {
  const cutoff = new Date(Date.now() - keepDays * 86400000)
    .toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const pruned = {};
  for (const [k, v] of Object.entries(state || {})) {
    const date = String(k).slice(-10);                 // trailing YYYY-MM-DD, if any
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date < cutoff) continue;
    pruned[k] = v;
  }
  await upsertSetting(`watch_state_${watcher}`, pruned);
  return pruned;
}

// Heartbeat marker. Every watcher calls this on a successful run so the Monday
// heartbeat can prove it is alive — silence in the chat, proof of life in the
// digest.
export async function markRun(job) {
  await upsertSetting(`last_run_${job}`, new Date().toISOString());
}

// ── Write helpers: onboard team members (owner/admin-gated at the caller) ────
// Allocate a 4-digit PIN not already in use in the given table.
async function allocatePin(table) {
  for (let i = 0; i < 60; i++) {
    const pin = String(Math.floor(1000 + Math.random() * 9000));
    const { data } = await supabase.from(table).select('id').eq('pin', pin).limit(1);
    if (!data || data.length === 0) return pin;
  }
  throw new Error('Could not allocate a free PIN — set one manually in the app.');
}

// Kitchens (K3, Mark 9 Nov 2026): every new person is placed in Islington,
// Whitechapel or both — never silently in Islington only.
const KITCHEN_CODES = { islington: 'SS-ISL', whitechapel: 'SS-WCL' };
function kitchensFrom(kitchen) {
  const k = String(kitchen || '').trim().toLowerCase();
  if (k === 'both') return ['SS-ISL', 'SS-WCL'];
  if (KITCHEN_CODES[k]) return [KITCHEN_CODES[k]];
  throw new Error('KITCHEN_REQUIRED');
}

const VALID_ROLES = ['admin', 'manager', 'head_chef', 'kitchen_lead', 'supervisor', 'chef', 'kitchen_porter', 'staff'];

// Add a CLOCK IN/OUT employee: profile in app_settings.employees + clock PIN in
// employee_pins. Returns { id, name, pin }.
export async function addClockInEmployee({ name, role, empType, weeklyHours, weeklyMin, weeklyMax, startDate, kitchen }) {
  if (!name || !String(name).trim()) throw new Error('A name is required.');
  const sites = kitchensFrom(kitchen);
  const { data: cur } = await supabase.from('app_settings').select('value').eq('key', 'employees').maybeSingle();
  const employees = Array.isArray(cur?.value) ? cur.value : [];
  if (employees.some(e => (e.name || '').trim().toLowerCase() === String(name).trim().toLowerCase()))
    throw new Error(`An employee named "${name}" already exists.`);
  const id = (globalThis.crypto?.randomUUID?.() || `emp-${Date.now()}`);
  const emp = {
    id, name: String(name).trim(), role: role || 'Staff', active: true,
    empType: empType || undefined,
    weeklyHours: weeklyHours != null ? Number(weeklyHours) : undefined,
    weeklyMin: weeklyMin != null ? Number(weeklyMin) : undefined,
    weeklyMax: weeklyMax != null ? Number(weeklyMax) : undefined,
    startDate: startDate || undefined,
    certs: [],
  };
  // Kitchens first, then the person as their own row at the end of the list
  // (the database keeps app_settings.employees in step). No whole-list rewrite,
  // so an edit made in the app at the same moment can't be lost.
  const es = await supabase.from('employee_sites').upsert(sites.map((site) => ({ employee_id: id, site, granted_by: 'Telegram' })), { onConflict: 'employee_id,site', ignoreDuplicates: true });
  if (es.error) throw new Error(es.error.message);
  const { data: last } = await supabase.from('employee_rows').select('ord').order('ord', { ascending: false }).limit(1);
  const ord = ((last && last[0]?.ord) ?? (employees.length - 1)) + 1;
  const up1 = await supabase.from('employee_rows').insert([{ id, ord, data: JSON.parse(JSON.stringify(emp)) }]);
  if (up1.error) throw new Error(up1.error.message);
  const pin = await allocatePin('employee_pins');
  const up2 = await supabase.from('employee_pins').upsert([{ id, pin }]);
  if (up2.error) throw new Error(up2.error.message);
  return { id, name: emp.name, role: emp.role, pin, kitchens: sites };
}

// Add an APPLICATION login: row in app_users (login system auto-provisions auth
// on first sign-in). Admin role is NOT allowed via the agent. Returns { id, name, role, pin }.
export async function addAppUser({ name, role, kitchen }) {
  if (!name || !String(name).trim()) throw new Error('A name is required.');
  const sites = kitchensFrom(kitchen);
  const r = String(role || 'staff').toLowerCase().replace(/[\s-]+/g, '_');
  if (r === 'admin') throw new Error('ADMIN_BLOCKED');
  if (!VALID_ROLES.includes(r)) throw new Error(`Unknown permission level "${role}". Valid: manager, head_chef, kitchen_lead, supervisor, chef, kitchen_porter, staff.`);
  const { data: existing } = await supabase.from('app_users').select('id').ilike('name', String(name).trim());
  if (existing && existing.length) throw new Error(`A login for "${name}" already exists.`);
  const id = (globalThis.crypto?.randomUUID?.() || `u-${Date.now()}`);
  const pin = await allocatePin('app_users');
  const up = await supabase.from('app_users').upsert([{ id, name: String(name).trim(), role: r, active: true, pin }]);
  if (up.error) throw new Error(up.error.message);
  // The database defaults a server-created login to Islington; set exactly
  // the kitchens chosen.
  const del = await supabase.from('user_sites').delete().eq('user_id', id).not('site', 'in', `(${sites.join(',')})`);
  if (del.error) throw new Error(del.error.message);
  const us = await supabase.from('user_sites').upsert(sites.map((site) => ({ user_id: id, site, granted_by: 'Telegram' })), { onConflict: 'user_id,site', ignoreDuplicates: true });
  if (us.error) throw new Error(us.error.message);
  return { id, name: String(name).trim(), role: r, pin, kitchens: sites };
}

// ── Live supplier/item catalogue from SARNIE OS (source of truth) ──────────
// The delivery screens read this feed live; the agent must see the same thing,
// not the stale local seed. Fail-soft: returns null if unreachable.
async function getLiveCatalog() {
  try {
    const url = process.env.SUPPLIER_FEED_URL || (await getSetting('sarnie_suppliers_url')) || 'https://sarnie-inventory-app.vercel.app/api/suppliers';
    const token = process.env.SUPPLIER_FEED_TOKEN || (await getSetting('sarnie_supplier_feed_token'));
    if (!token) return null;
    // Feed contract (2 Nov 2026): every feed call names the kitchen.
    const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}site=SS-ISL`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.suppliers) ? data.suppliers : null;
  } catch { return null; }
}

// ── Live EHO / compliance snapshot — the SAME /api/compliance feed the app
// exposes, so the agent's "EHO ready" rundown is identical to it (one source of
// truth). Fail-soft: returns null if unreachable. ──
export async function getComplianceSnapshot() {
  try {
    const url = process.env.KITCHEN_COMPLIANCE_URL || (await getSetting('kitchen_compliance_url')) || 'https://sarnie-kitchen-app.vercel.app/api/compliance';
    const token = process.env.KITCHEN_COMPLIANCE_TOKEN || (await getSetting('kitchen_compliance_token'));
    if (!token) return null;
    // Feed contract (2 Nov 2026): every feed call names the kitchen.
    const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}site=SS-ISL`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data && Array.isArray(data.areas)) ? data : null;
  } catch { return null; }
}

// ── Build a rich context summary for Claude ───────────────────────────────
export async function buildKitchenContext() {
  const [todayC, yesterdayC, recentC, users, audit, settings, liveCatalog, compliance] = await Promise.all([
    getTodayCompletions(),
    getYesterdayCompletions(),
    getCompletionsRange(35),
    getUsers(),
    getRecentAudit(30),
    getSettings(),
    getLiveCatalog(),
    getComplianceSnapshot(),
  ]);

  const CHECKLIST_NAMES = {
    daily: 'Daily checks',
    weekly: 'Weekly deep clean',
    monthly: 'Monthly compliance',
    cookchill: 'Cook-chill log',
    hotholding: 'Hot holding log',
    allergen_monthly: 'Allergen monthly review',
    allergen_change: 'Allergen change record',
  };

  const fmt = (c) => {
    const id = c.checklist_id || c.checklistId;
    const sec = c.section_id || c.sectionId;
    const by = c.completed_by_name || c.completedByName || 'Unknown';
    const tasks = c.tasks || {};
    const done = Object.values(tasks).filter(Boolean).length;
    const total = Object.keys(tasks).length;
    const time = new Date(c.date).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
    return `  • ${CHECKLIST_NAMES[id] || id} (${sec}) — ${done}/${total} tasks by ${by} at ${time}`;
  };

  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' });

  // ── Employee Management (clock in/out + hours) ──
  // Pay rates live in employee_pay since 25 Sep 2026 (the staff list is
  // readable by every signed-in account). The service key reads them; a failed
  // read leaves rates blank — the cost lines then say "no rates set" rather
  // than inventing a number.
  const { data: payRows, error: payErr } = await supabase.from('employee_pay').select('employee_id,hourly_rate');
  if (payErr) console.warn('[context] employee_pay read failed:', payErr.message);
  const payMap = new Map((payRows || []).map(r => [String(r.employee_id), r.hourly_rate]));
  const employees = (settings.employees || []).map(e => (e && payMap.has(String(e.id)) ? { ...e, hourlyRate: payMap.get(String(e.id)) } : e));
  const nowMs = Date.now();
  const startOfToday = ldnMidnight(0);
  const wd = (new Date(new Date().toLocaleString('en-US', { timeZone: LDN })).getDay() + 6) % 7;
  const weekStart = ldnMidnight(wd); // Monday 00:00 London
  // The window has to cover every period this file then reports on, not just
  // "this week". It used to start a day before the week start, which meant that
  // on a MONDAY MORNING the agent held almost nothing — Sunday is closed and
  // nobody had clocked in yet — so it told Mark "no shifts recorded at all" and
  // reported £0 for this week, month-to-date AND projected, on a month with 168
  // hours already in it. Month-to-date was being summed over data that had never
  // been fetched. Cover the calendar month, the previous two weeks (so "last
  // week" is answerable), and the usual day of slack for an overnight shift.
  const monthStartMs = ldnMidnight(
    Number(new Date().toLocaleDateString('en-CA', { timeZone: LDN }).slice(8, 10)) - 1,
  ).getTime();
  const historyFromMs = Math.min(monthStartMs, weekStart.getTime() - 14 * 86400000) - 86400000;
  const timeEntries = await getTimeEntries(historyFromMs, HOME_SITE);
  const entryMins = (e, fromMs) => {
    const s = Math.max(new Date(e.clockIn).getTime(), fromMs);
    const en = e.clockOut ? new Date(e.clockOut).getTime() : nowMs;
    return Math.max(0, (en - s) / 60000);
  };
  const fmtH = (m) => { const h = Math.floor(m / 60), mm = Math.round(m % 60); return h ? `${h}h ${mm}m` : `${mm}m`; };
  const nameFor = (id, fallback) => employees.find(e => e.id === id)?.name || fallback || 'Employee';
  const onShift = timeEntries.filter(e => !e.clockOut).map(e => {
    const t = new Date(e.clockIn).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
    return `${nameFor(e.employeeId, e.employeeName)} (since ${t}, ${fmtH(entryMins(e, 0))})`;
  });
  // A shift auto-closed at the 22:30 cut-off has a PLACEHOLDER finish, not a
  // real one — the person forgot to clock out. Totals that include one are
  // upper bounds, and the model must say so rather than report them as fact.
  const placeholderNote = (list) => {
    const n = list.filter(e => e.autoClockOut).length;
    return n ? ` (includes ${n} auto-closed shift${n > 1 ? 's' : ''} with a placeholder finish — real total likely lower)` : '';
  };
  const hoursLine = (fromMs) => employees
    .filter(emp => emp.active !== false)
    .map(emp => {
      const list = timeEntries
        .filter(e => e.employeeId === emp.id && (e.clockOut ? new Date(e.clockOut).getTime() : nowMs) >= fromMs);
      const mins = list.reduce((s, e) => s + entryMins(e, fromMs), 0);
      return mins > 0 ? `  • ${emp.name}: ${fmtH(mins)}${placeholderNote(list)}` : null;
    })
    .filter(Boolean);
  const monthStart = new Date(monthStartMs); // 1st 00:00 London (computed above, with the fetch window)
  const todayHours = hoursLine(startOfToday.getTime());
  const weekHours = hoursLine(weekStart.getTime());

  // ── Labour cost (pay rate × clocked hours) — the agent is admin-gated, so it
  // may surface pay/cost to Mark. Empty if no rates are set yet. ──
  const empRate = (emp) => Number(emp?.hourlyRate) || 0;
  const minsSince = (emp, fromMs) => timeEntries
    .filter(e => e.employeeId === emp.id && (e.clockOut ? new Date(e.clockOut).getTime() : nowMs) >= fromMs)
    .reduce((s, e) => s + entryMins(e, fromMs), 0);
  // Clocked minutes inside a bounded window — needed to line labour up with the
  // period the sales feed actually covers.
  const minsBetween = (emp, fromMs, toMs) => timeEntries
    .filter(e => e.employeeId === emp.id)
    .reduce((s, e) => {
      const st = Math.max(new Date(e.clockIn).getTime(), fromMs);
      const en = Math.min(e.clockOut ? new Date(e.clockOut).getTime() : nowMs, toMs);
      return s + Math.max(0, (en - st) / 60000);
    }, 0);
  const payEmps = employees.filter(e => e.active !== false);
  const anyRates = payEmps.some(e => empRate(e) > 0);
  let weekCost = 0, monthCost = 0;
  const labourLines = payEmps.map(emp => {
    const wm = minsSince(emp, weekStart.getTime());
    const c = (wm / 60) * empRate(emp);
    weekCost += c;
    monthCost += (minsSince(emp, monthStart.getTime()) / 60) * empRate(emp);
    if (wm <= 0) return null;
    // Unpaid interns are shown with their hours and an explicit £0 — their time
    // is real and worth seeing on the rota, it just carries no wage cost.
    if (empRate(emp) === 0) {
      return emp.unpaid || emp.empType === 'intern'
        ? `  • ${emp.name}: ${fmtH(wm)} — unpaid intern, £0 (correct, not missing data)`
        : `  • ${emp.name}: ${fmtH(wm)} — NO RATE SET, excluded from the totals`;
    }
    return `  • ${emp.name}: ${fmtH(wm)} × £${empRate(emp).toFixed(2)}/h = £${Math.round(c)}`;
  }).filter(Boolean);
  const domNow = new Date().getDate();
  const dim = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
  const projMonthCost = domNow ? Math.round((monthCost / domNow) * dim) : 0;
  // Only staff who SHOULD have a rate but don't are a data problem. An unpaid
  // intern on £0 is a fact about the business, not a gap in the records.
  const worked = (e) => minsSince(e, weekStart.getTime()) > 0;
  const unratedNames = payEmps.filter(e => empRate(e) === 0 && worked(e) && !(e.unpaid || e.empType === 'intern')).map(e => e.name);
  const unpaidNames  = payEmps.filter(e => empRate(e) === 0 && worked(e) &&  (e.unpaid || e.empType === 'intern')).map(e => e.name);
  const labourBlock = anyRates
    ? `\nEMPLOYEE LABOUR COST = WAGES, EVERYTHING CLOCKED (pay rate × ALL clocked hours, wages only — admin data). Use it for "what are we paying / wages" questions. It INCLUDES hours worked for pop-ups and catering orders, which SARNIE OS books to the event and removes from Deliveroo labour (Core, 20 + 24 Nov 2026) — so for Deliveroo labour £ or % quote the LABOUR PLAN block, never this one:\n  This week so far: £${Math.round(weekCost)} · Month to date: £${Math.round(monthCost)} · Projected month: £${projMonthCost}\n${labourLines.join('\n')}${
        unratedNames.length ? `\n  ⚠️ Worked this week but has NO pay rate set: ${unratedNames.join(', ')} — the totals above are UNDERSTATED by their hours. Say so if you quote a labour cost, and suggest adding their rate.` : ''}${
        unpaidNames.length ? `\n  ℹ️ Unpaid intern(s) this week: ${unpaidNames.join(', ')}. Their hours are real but cost £0 by design, so these totals are CORRECT — never describe them as understated, and never suggest putting a rate on an intern.` : ''}`
    : `\nEMPLOYEE LABOUR COST: no pay rates set yet — if Mark asks, tell him to add £/hr on each Employee Profile (Employee Management → Employee Profile, management only) to unlock labour costing.`;

  // ── Sales (live from SARNIE OS) + labour as a % of sales ──
  // Silent until the OS sales feed is wired up: no sales figure is better than
  // a made-up one, because every labour % downstream depends on it.
  // Customer quality (ratings, refunds, missing items) and the hourly split
  // live ONLY in SARNIE OS's trading feed — the costing brain cannot see them,
  // and asked about ratings it reports 0 stars while real ratings exist.
  const qualityBlock = tradingQualityBlock(await fetchTrading().catch(() => null));
  let salesBlock = '\nSALES: not connected yet — SARNIE OS is building the /api/sales daily feed. ' +
    'If Mark asks about revenue or labour-vs-sales, say plainly that the sales feed is not live yet and you will not guess a figure.';
  try {
    const sales = await fetchSales();
    if (sales?.days?.length) {
      const todayK = new Date().toLocaleDateString('en-CA', { timeZone: LDN });
      const weekK = new Date(weekStart).toLocaleDateString('en-CA', { timeZone: LDN });
      const monthK = new Date(monthStart).toLocaleDateString('en-CA', { timeZone: LDN });
      // Reporting baseline: once it has passed, no aggregate reaches back before
      // it, so an earlier patchy period can never distort a trend.
      const feedIssue = await getFeedIssue();
      const vatRate = await getVatRate();
      const baseline = await getBaseline();
      const baselineActive = todayK >= baseline;
      const bk = baselineActive ? baseline : null;
      const t = sumFrom(sales.days, todayK, bk), w = sumFrom(sales.days, weekK, bk), m = sumFrom(sales.days, monthK, bk);
      const todayCost = payEmps.reduce((s, e) => s + (minsSince(e, startOfToday.getTime()) / 60) * empRate(e), 0);
      const latest = [...sales.days].filter(countsForAverage).sort((a, b) => (a.date < b.date ? 1 : -1))[0];

      // The sales feed lags — it ends at `latest` (yesterday or earlier), while
      // wages accrue up to this minute. Dividing a full week of labour by a
      // part-week of sales produces garbage (81% instead of ~27%), so the labour
      // side is CAPPED to the last day sales actually cover, and the comparison
      // window is stated so the number can be read honestly.
      const salesEndMs = latest ? ldnMidnightOf(latest.date) + 86400000 : 0;
      // Match on the same SET of days, not merely the same end date. A day the
      // OS has no data for (20 Jul) still cost us wages, so counting that labour
      // against sales that exclude it inflates the ratio just as badly.
      const coveredDays = new Set(sales.days.filter(d => !isMissing(d)).map(d => d.date));
      const baselineMs = baselineActive ? ldnMidnightOf(baseline) : 0;
      const costOnCoveredDays = (fromMs) => payEmps.reduce((sum, e) => {
        let mins = 0;
        const floor = Math.max(fromMs, baselineMs);
        for (const key of coveredDays) {
          const ds = ldnMidnightOf(key);
          if (ds < floor || ds >= salesEndMs) continue;
          mins += minsBetween(e, ds, ds + 86400000);
        }
        return sum + (mins / 60) * empRate(e);
      }, 0);
      const alignedToday = coveredDays.has(todayK) ? todayCost : null;
      const alignedWeek  = salesEndMs > weekStart.getTime()  ? costOnCoveredDays(weekStart.getTime())  : null;
      const alignedMonth = salesEndMs > monthStart.getTime() ? costOnCoveredDays(monthStart.getTime()) : null;

      // Labour is measured against NET (after Deliveroo's commission, 25% since 26 Oct 2026) —
      // gross would flatter every ratio by roughly a third.
      // Labour % is measured against TURNOVER EX-VAT — standard restaurant
      // practice, and what the 25-35% benchmark actually refers to. Deliveroo's
      // commission is a cost of sale, not a reduction in turnover, so it does
      // NOT come off this denominator. Derived from orderValue, the one revenue
      // field reconciled to Deliveroo's own remittance statement.
      // orderValue is the sum of the feed's `gross`, which SARNIE OS documents
      // as ALREADY EX-VAT: "Post-offer order value — the figure Deliveroo
      // charges commission on. Ex-VAT. Deliveroo's Hub calls this NET SALES."
      // Dividing it by 1.20 again understated turnover by 16.7% and inflated
      // every labour percentage: on 7 Sep 2026 it reported £826.45 against the
      // Hub's £991.70 and called labour 38.4% "a few points hot", when the real
      // figure was 32.0% — inside the 25-35% band. No second deduction.
      const exT = t.orderValue;
      const exW = w.orderValue;
      const exM = m.orderValue;
      const baseNote = baselineActive
        ? ` Reporting baseline ${baseline}: nothing before that date is included.`
        : ` NOTE: sales reporting officially starts ${baseline}. Figures before then are PROVISIONAL — usable, but say so if Mark leans on them for a decision.`;
      // Deliveroo's Enterprise Data Reporting is T+1 BY DESIGN: a file dropped
      // today covers yesterday. So "today" is never in the feed, and rendering
      // "Today: net £0.00" would read as "no sales today" — the exact false-zero
      // we keep guarding against. State the absence instead of implying a zero.
      const todayInFeed = sales.days.some(d => d.date === todayK && isTraded(d));
      const todayLine = todayInFeed
        ? `Today: net ${fmtGBP(t.net)}${t.orders ? ` across ${t.orders} orders` : ''}`
        : `Today (${todayK}): NO FIGURE YET — Deliveroo reports T+1, so today's sales land tomorrow morning. This is NOT zero sales; never say the kitchen took nothing today. The freshest complete day is ${latest ? latest.date : 'unknown'}.`;
      const lagNote = latest && latest.date < todayK
        ? ` — sales run to ${latest.date} only (Deliveroo reports T+1, one day behind by design, not a fault), so every % below compares labour and sales over that SAME window, not up to today`
        : '';
      const gaps = (n) => n.missingDays ? ` (${n.missingDays} day(s) missing from OS history — excluded)` : '';
      salesBlock = feedIssue
        ? `\nSALES — ⛔ FEED UNDER INVESTIGATION, DO NOT QUOTE FIGURES.
  ${feedIssue}
  You must NOT give Mark a net sales figure or any labour-vs-sales percentage until this is resolved. If he asks, explain the problem in one line and say the number would be wrong. Order counts and the fact that a day traded are still reliable, so you may use those.
  Most recent day on file: ${latest ? latest.date : 'unknown'} (${latest ? `${latest.orders} orders` : 'n/a'}).`
        : `\nSALES (live from SARNIE OS — the source of truth for revenue). Labour % is measured against TURNOVER EX-VAT — the feed's order value, which SARNIE OS already reports ex-VAT (it is Deliveroo Hub's NET SALES). Do not deduct VAT from it again${lagNote}.${baseNote}
  ${todayLine}
  This week: turnover ex-VAT ${fmtGBP(exW)} (matches Deliveroo Hub NET SALES) over ${w.tradingDays} trading day(s)${gaps(w)}
  Month to date: turnover ex-VAT ${fmtGBP(exM)} (matches Deliveroo Hub NET SALES) over ${m.tradingDays} trading day(s)${gaps(m)}
  Most recent trading day on file: ${latest ? `${latest.date} — turnover ex-VAT ${fmtGBP(Number(latest.gross) || 0)} (this is the figure Deliveroo Hub shows as NET SALES)` : 'none'}
  ${m.estimated ? 'Note: at least one day had no commission figure, so the standard commission rate was assumed — treat as slightly approximate.\n  ' : ''}RULES YOU MUST FOLLOW:
  • Sundays are scheduled-closed — labour ÷ sales is undefined, not zero. Never average them in. If one ever DOES take money it still counts as revenue.
  • A trading day with no data is a GAP in the OS history, not a zero-sales day. Never describe one as "no sales".
  • Sales are ALWAYS one day behind (Deliveroo T+1). There is no same-day figure and there never will be on this feed. If Mark asks how today is going, say the figure arrives tomorrow morning — do not report today as £0, and do not treat the lag as a broken feed.
  • Say "ex-VAT turnover" when you quote the denominator, so Mark knows which figure it is. Deliveroo's commission is a COST OF SALE and does NOT reduce turnover — never subtract it before working out labour %.
  • Do NOT quote a "net sales" or payout figure from this feed. Its net field omits VAT on commission and per-statement fees, so it overstates the money actually banked by roughly 18%. Order value and ex-VAT turnover are reconciled and safe; payout is not.
  • Deliveroo commission is 25% of the inc-VAT order value since Mon 26 Oct 2026 (27% before); Deliveroo adds 20% VAT on the commission (reclaimable). The all-in channel cost (commission, its VAT, fees, offers we fund) varies week to week and is measured from the statements in SARNIE OS — if Mark asks what Deliveroo costs him, say that and quote 25% commission; do not give a fixed all-in %.
  • Labour % is NOT in this block. Quote labour % ONLY from the LABOUR PLAN block below (SARNIE OS's projection, the same figure both apps show).
  • The labour figures inside each % have ALREADY been trimmed to the days sales cover, so the percentages are like-for-like. The standalone labour £ totals in the EMPLOYEE LABOUR COST block run to today and are therefore LARGER — never divide those by these sales figures yourself.`;
    }
  } catch { /* fail soft — keep the "not connected" line */ }
  const monthHours = hoursLine(monthStart.getTime());

  // Weekly hours vs each employee's contracted/student target (+ remaining)
  // Student visa: 20h/week in university TERM, full-time in official vacations
  // (Mark, 28 Sep 2026). emp.termPeriods = [{ start, end|null }]; none recorded
  // = assume term (the cap applies), which was the behaviour before.
  // Must match inTermWeek in the kitchen app's src/lib/employeeHours.js.
  const ldnKeyOf = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const termStatus = (emp) => {
    const periods = Array.isArray(emp.termPeriods) ? emp.termPeriods.filter(p => p?.start) : [];
    if (!periods.length) return { inTerm: true, recorded: false };
    const mon = ldnKeyOf(weekStart.getTime() + 43200000);
    const sun = ldnKeyOf(weekStart.getTime() + 6 * 86400000 + 43200000);
    const inTerm = periods.some(p => p.start <= sun && (!p.end || p.end >= mon));
    const next = periods.map(p => p.start).filter(k => k > sun).sort()[0] || null;
    return { inTerm, recorded: true, next };
  };
  const goalFor = (emp) => {
    if (emp.empType === 'student') {
      const t = termStatus(emp);
      if (!t.inTerm) return { kind: 'vacation', next: t.next, label: 'student' };
      return { kind: 'cap', max: Number(emp.weeklyHours) || 20, label: 'student', termRecorded: t.recorded };
    }
    if (emp.empType === 'contract' && (emp.weeklyMin || emp.weeklyMax)) return { kind: 'range', min: Number(emp.weeklyMin) || 0, max: Number(emp.weeklyMax) || 0, label: 'contract' };
    if (emp.empType === 'casual' && Number(emp.weeklyHours) > 0) return { kind: 'target', target: Number(emp.weeklyHours), label: 'casual' };
    return null;
  };
  const weeklyTargetLines = employees.filter(e => e.active !== false).map(emp => {
    const g = goalFor(emp);
    if (!g) return null;
    const wList = timeEntries
      .filter(e => e.employeeId === emp.id && (e.clockOut ? new Date(e.clockOut).getTime() : nowMs) >= weekStart.getTime());
    const mins = wList.reduce((s, e) => s + entryMins(e, weekStart.getTime()), 0);
    const ph = placeholderNote(wList);
    if (g.kind === 'vacation') {
      return `  • ${emp.name} (student): ${fmtH(mins)} — university VACATION this week, no 20h cap (full-time allowed)${g.next ? `; term starts ${g.next}` : ''}${ph}`;
    }
    if (g.kind === 'cap') {
      const cap = g.max * 60;
      const status = mins > cap ? `${fmtH(mins - cap)} OVER the ${g.max}h limit` : `${fmtH(cap - mins)} left of ${g.max}h`;
      return `  • ${emp.name} (student, term time${g.termRecorded ? '' : ' assumed — no term dates on file'}): ${fmtH(mins)} of ${g.max}h — ${status}${ph}`;
    }
    if (g.kind === 'range') {
      const mn = g.min * 60, mx = g.max * 60;
      const status = mins < mn ? `${fmtH(mn - mins)} below the ${g.min}h minimum` : mins > mx ? `${fmtH(mins - mx)} over the ${g.max}h maximum` : `within ${g.min}–${g.max}h target`;
      return `  • ${emp.name} (contract ${g.min}–${g.max}h): ${fmtH(mins)} — ${status}${ph}`;
    }
    const t = g.target * 60;
    const status = mins >= t ? `target met` : `${fmtH(t - mins)} left of ${g.target}h`;
    return `  • ${emp.name} (target ${g.target}h): ${fmtH(mins)} — ${status}${ph}`;
  }).filter(Boolean);

  // Recent clock in/out log (last 40 shifts, newest first) — lets the agent
  // answer "who clocked in/out" and break down hours by any day/week/month.
  const recentShifts = [...timeEntries]
    .sort((a, b) => new Date(b.clockIn) - new Date(a.clockIn))
    .slice(0, 40)
    .map(e => {
      const inT = new Date(e.clockIn);
      const dayStr = inT.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' });
      const inStr = inT.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
      const outStr = e.clockOut ? new Date(e.clockOut).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }) : 'still on shift';
      const dur = fmtH(entryMins(e, 0));
      return `  • ${nameFor(e.employeeId, e.employeeName)} — ${dayStr}: ${inStr} → ${outStr} (${dur})${e.autoClockOut ? ' [AUTO-CLOSED — placeholder finish, forgot to clock out]' : ''}${e.editedBy ? ' [edited]' : ''}`;
    });

  // Explicit "clocked in today" list (exact in→out times) so reports are precise.
  const clockedInToday = timeEntries
    .filter(e => new Date(e.clockIn).getTime() >= startOfToday.getTime())
    .sort((a, b) => new Date(a.clockIn) - new Date(b.clockIn))
    .map(e => {
      const inS = new Date(e.clockIn).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
      const outS = e.clockOut ? new Date(e.clockOut).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }) : 'on shift now';
      return `  • ${nameFor(e.employeeId, e.employeeName)}: ${inS} → ${outS} (${fmtH(entryMins(e, 0))})`;
    });

  const employeeBlock = `
EMPLOYEE MANAGEMENT (clock in/out & hours — Monday is the start of the week):
  CLOCKED IN TODAY (${clockedInToday.length}) — this is the COMPLETE list of everyone who clocked in today; nobody else did:
${clockedInToday.length ? clockedInToday.join('\n') : '  • Nobody has clocked in today'}
  Currently on shift (${onShift.length}): ${onShift.length ? onShift.join(', ') : 'nobody clocked in'}
  Hours TODAY:
${todayHours.length ? todayHours.join('\n') : '  • None recorded'}
  Hours THIS WEEK (from Monday):
${weekHours.length ? weekHours.join('\n') : '  • None recorded'}
  Hours THIS MONTH:
${monthHours.length ? monthHours.join('\n') : '  • None recorded'}
  WEEKLY HOURS vs TARGET (student = weekly limit, contract = min–max, casual = target):
${weeklyTargetLines.length ? weeklyTargetLines.join('\n') : '  • No targets set'}
  RECENT CLOCK IN/OUT LOG (newest first — use this to break down any specific day/week/month or list who clocked in/out):
${recentShifts.length ? recentShifts.join('\n') : '  • No shifts recorded'}`;

  // ── Employee profiles & certificates (Team tab) ──
  const certLine = (c) => {
    const nm = c.name || c.fileName || 'certificate';
    if (!c.expiry) return `${nm} (no expiry set)`;
    const days = Math.floor((new Date(c.expiry) - nowMs) / 86400000);
    const state = days < 0 ? `EXPIRED ${-days}d ago` : days <= 60 ? `expires in ${days}d ⚠️` : `valid to ${new Date(c.expiry).toLocaleDateString('en-GB', { timeZone: 'Europe/London' })}`;
    return `${nm} — ${state}`;
  };
  const profileLine = (emp) => {
    const type = emp.empType === 'student' ? `student (weekly cap ${Number(emp.weeklyHours) || 20}h)`
      : emp.empType === 'contract' ? `contract (${Number(emp.weeklyMin) || 0}–${Number(emp.weeklyMax) || 0}h/wk)`
      : emp.empType === 'casual' ? `casual (target ${Number(emp.weeklyHours) || 0}h/wk)`
      : 'no employment type set';
    const started = emp.startDate ? `, started ${new Date(emp.startDate).toLocaleDateString('en-GB', { timeZone: 'Europe/London' })}` : '';
    const certs = (emp.certs || []);
    const certStr = certs.length ? certs.map(certLine).join('; ') : 'none on file';
    // Clock-in PINs live in the protected employee_pins table, never in this
    // blob — that was deliberate, so a staff session cannot read them. `emp.pin`
    // has therefore been undefined for everyone since the move, and this line
    // told Mark "no clock-in PIN" for all six staff who DO have one, which then
    // framed a whole answer around a clock system that was working fine.
    // `pinSet` is the flag the app writes for exactly this purpose.
    const pin = (emp.pinSet || emp.pin) ? 'clock-in PIN set' : 'no clock-in PIN';
    return `  • ${emp.name} — ${emp.role || 'Staff'}, ${type}${started}. ${pin}. Certificates: ${certStr}`;
  };
  const activeEmps = employees.filter(e => e.active !== false);
  const inactiveEmps = employees.filter(e => e.active === false).map(e => e.name);
  const certAll = employees.flatMap(e => (e.certs || []).map(c => ({ who: e.name, ...c })))
    .filter(c => c.expiry).map(c => ({ ...c, days: Math.floor((new Date(c.expiry) - nowMs) / 86400000) }));
  const certExpired = certAll.filter(c => c.days < 0);
  const certSoon = certAll.filter(c => c.days >= 0 && c.days <= 60);
  const profilesBlock = `
EMPLOYEE PROFILES & CERTIFICATES (Team tab — profiles, employment type & weekly targets, right-to-work / training certificates with expiry):
${activeEmps.length ? activeEmps.map(profileLine).join('\n') : '  • No active employees on file'}${inactiveEmps.length ? `\n  Inactive/archived: ${inactiveEmps.join(', ')}` : ''}
  CERTIFICATE ALERTS: ${certExpired.length ? `${certExpired.length} EXPIRED (${certExpired.map(c => `${c.who}: ${c.name || c.fileName}`).join(', ')})` : 'none expired'}; ${certSoon.length ? `${certSoon.length} expiring within 60 days (${certSoon.map(c => `${c.who}: ${c.name || c.fileName} in ${c.days}d`).join(', ')})` : 'none expiring within 60 days'}.`;

  // ── KPI snapshot (computed across all sections, for clean reports) ──
  const cid = (c) => c.checklist_id || c.checklistId;
  const sid = (c) => c.section_id || c.sectionId;
  const dailyToday = todayC.filter(c => cid(c) === 'daily');
  const secSet = new Set(dailyToday.map(sid));
  const fullDay = secSet.has('full');
  const secMark = (s) => (fullDay || secSet.has(s)) ? 'done' : 'NOT done';
  const cookToday = todayC.filter(c => cid(c) === 'cookchill').length;
  const hotToday  = todayC.filter(c => cid(c) === 'hotholding').length;
  const deliveries = settings.delivery_log || [];
  const todayDeliv = deliveries.filter(d => new Date(d.date) >= startOfToday);
  const rejected = todayDeliv.filter(d => d.outcome === 'rejected').length;
  const partial  = todayDeliv.filter(d => d.outcome === 'partial').length;
  const tempFails = todayDeliv.reduce((n, d) => n + ((d.items || []).filter(i => {
    const t = parseFloat(i.temp);
    if (i.type === 'ambient' || isNaN(t)) return false;
    if (i.type === 'chilled') return t > 8;
    if (i.type === 'frozen')  return t > -15;
    if (i.type === 'hot')     return t < 63;
    return false;
  }).length), 0);
  const suppliers = settings.suppliers || [];
  const expiredCerts = suppliers.reduce((n, s) => n + ((s.certificates || []).filter(c => c.expiryDate && new Date(c.expiryDate) < new Date()).length), 0);

  // ── Suppliers & items (live from SARNIE OS) + kitchen-held certificates ──
  const catalogLines = liveCatalog
    ? liveCatalog.map(s => {
        const items = s.items || [];
        const cats = [...new Set(items.map(i => i.category).filter(Boolean))].slice(0, 4).join(', ');
        return `  • ${s.name} — ${items.length} item${items.length !== 1 ? 's' : ''}${cats ? ` (${cats})` : ''}${s.leadTimeDays != null ? `, lead time ${s.leadTimeDays}d` : ''}${s.deliveryDays?.length ? `, delivers ${[].concat(s.deliveryDays).join('/')}` : ''}`;
      }).join('\n')
    : '  • Live item feed unreachable right now — say so if asked for item-level detail rather than guessing.';
  const certLines = suppliers.flatMap(s => (s.certificates || []).map(c => {
    if (!c.expiryDate) return `  • ${s.name} — ${c.name || 'certificate'}: no expiry set`;
    const days = Math.floor((new Date(c.expiryDate) - Date.now()) / 86400000);
    const state = days < 0 ? `EXPIRED ${-days}d ago ❌` : days <= 60 ? `expires in ${days}d ⚠️ (${c.expiryDate})` : `valid to ${c.expiryDate}`;
    return `  • ${s.name} — ${c.name || 'certificate'}: ${state}`;
  }));
  const supplierBlock = `
SUPPLIERS & ITEM CATALOGUE (live from SARNIE OS — the source of truth; changes made there reach the delivery screen in ~10 min):
${catalogLines}
  SUPPLIER CERTIFICATES (kitchen-held, EHO — flag anything expired or ≤60 days):
${certLines.length ? certLines.join('\n') : '  • No supplier certificates on file'}`;

  // ── Ordering & stock (live from SARNIE OS) ──
  // The catalogue above says WHAT we buy; this says what has to be ordered TODAY and
  // what runs out first. Time-critical in a way nothing else in this context is: a
  // missed Lebanos cutoff costs a week, because they deliver once.
  const orderingBlock = await buildOrderingBlock();

  // ── Recent deliveries (last 7 days) ──
  const weekDeliv = deliveries
    .filter(d => new Date(d.date) >= ldnMidnight(7))
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, 15);
  const delivLines = weekDeliv.map(d => {
    const day = new Date(d.date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: LDN });
    const fails = (d.items || []).filter(i => {
      const t = parseFloat(i.temp);
      if (i.type === 'ambient' || isNaN(t)) return false;
      return (i.type === 'chilled' && t > 8) || (i.type === 'frozen' && t > -15) || (i.type === 'hot' && t < 63);
    }).length;
    return `  • ${day} — ${d.supplierName || 'Unknown supplier'}: ${d.outcome || 'accepted'}, ${(d.items || []).length} item${(d.items || []).length !== 1 ? 's' : ''}${fails ? `, ${fails} TEMP FAIL${fails !== 1 ? 'S' : ''} ❌` : ''}${d.signedByName ? `, signed ${d.signedByName}` : ''}`;
  });
  const deliveryBlock = `
DELIVERIES — LAST 7 DAYS (${weekDeliv.length}):
${delivLines.length ? delivLines.join('\n') : '  • None logged this week'}`;

  // ── EHO READINESS — verbatim from the /api/compliance feed (single source of
  // truth). Use these exact colours/flags for any "EHO ready" or /eho rundown so
  // it matches the feed word-for-word. ──
  const dot = { green: '🟢', amber: '🟡', red: '🔴' };
  const ehoBlock = compliance
    ? `
EHO READINESS (live compliance feed — use these EXACT statuses & flags for any "are we EHO ready" / RAG rundown):
  Overall: ${compliance.summary}
  Areas:
${(compliance.areas || []).map(a => `    ${dot[a.status] || '•'} ${a.status.toUpperCase()} — ${a.area}: ${a.detail}`).join('\n')}
  Flags needing attention now (${(compliance.flags || []).length}):
${(compliance.flags || []).length ? compliance.flags.map(f => `    ⚠️ ${f}`).join('\n') : '    ✅ none'}`
    : `
EHO READINESS: live compliance feed unavailable right now — if asked, say the readiness feed can't be reached and fall back to the KPI snapshot above rather than inventing a status.`;
  const menu = settings.allergen_menu?.menus?.[0];
  const menuItems = menu?.items?.length || 0;

  // Probe calibration (DK-016) — computed here so the KPI snapshot can use it
  const probeAll = settings.probe_calibration || [];
  const cals = probeAll.filter(e => e.kind === 'cal').sort((a, b) => new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date));
  const lastCal = cals[0];
  const calDays = lastCal ? Math.floor((Date.now() - new Date(lastCal.createdAt || lastCal.date)) / 86400000) : null;
  // Two-point weekly calibration (DK-016): BOTH ice (0°C) AND boiling (100°C)
  // must be logged this week to count as complete.
  const calsThisWeek = cals.filter(e => new Date(e.createdAt || e.date) >= weekStart);
  const hasIce  = calsThisWeek.some(e => e.method === 'ice');
  const hasBoil = calsThisWeek.some(e => e.method === 'boil');
  const bothPoints = hasIce && hasBoil;
  const pendingPoint = !hasIce ? 'ice-water (0°C)' : !hasBoil ? 'boiling-water (100°C)' : null;
  const calDue = !bothPoints; // due until both points are done this week

  // ── Hot-holding BOARD (the live source) ──
  // Hot holding is a board in the app: an item is STARTED, probed through
  // service, and only becomes a 'hotholding' completion when it is CLOSED as
  // served/discarded. So completions alone undercount — an item left open (as
  // Beef was on 29 Sep 2026) has real readings and no log. Until this block the
  // model only ever saw a COUNT, and /temps asked it to list readings it had
  // never been given. Every reading below is verbatim from the board.
  const board = Array.isArray(settings.hh_board) ? settings.hh_board : [];
  const hhT = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  const hhD = (iso) => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' });
  const since2d = ldnMidnight(1).getTime();
  const hhItems = board.filter(it => {
    const st = new Date(it.startTime || it.readings?.[0]?.time || 0).getTime();
    return st >= since2d || !it.outcome;
  }).sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
  const hhLines = hhItems.map(it => {
    const rs = (it.readings || []).filter(r => r && r.time);
    const start = it.startTime || rs[0]?.time;
    const end = it.outcomeTime || null;
    const heldMin = Math.round(((end ? new Date(end) : new Date()) - new Date(start)) / 60000);
    let maxGap = 0;
    for (let i = 1; i < rs.length; i++) maxGap = Math.max(maxGap, (new Date(rs[i].time) - new Date(rs[i - 1].time)) / 60000);
    const lastToEnd = end && rs.length ? (new Date(end) - new Date(rs[rs.length - 1].time)) / 60000 : 0;
    const below = rs.filter(r => Number(r.temp) < 63);
    const notes = [];
    if (!it.outcome) notes.push(heldMin > 720 ? `STILL OPEN on the board after ${Math.floor(heldMin / 60)}h — never closed, so it has NOT been logged as a hot-holding record` : 'open (in progress)');
    if (below.length) notes.push(`${below.length} reading(s) BELOW 63°C`);
    if (heldMin > 240 && it.outcome) notes.push(`held ${Math.floor(heldMin / 60)}h${heldMin % 60}m — over the 4-hour policy`);
    // 10-min grace, same as the breach report (Mark, 9 Oct 2026).
    if (Math.max(maxGap, lastToEnd) > 130) notes.push(`gap of ${Math.round(Math.max(maxGap, lastToEnd))} min without a probe (policy: every 2h, 10 min grace)`);
    return `  • ${hhD(start)} — ${String(it.foodItem || '?').trim()}${it.batchNumber ? ` (batch ${it.batchNumber})` : ''}: `
      + rs.map(r => `${hhT(r.time)} ${r.temp}°C${r.type ? ` ${r.type}` : ''}${r.signedByName ? ` by ${r.signedByName}` : ''}`).join(', ')
      + ` → ${it.outcome ? `${it.outcome} ${hhT(end)}` : 'no outcome yet'}${notes.length ? `  ⚠ ${notes.join('; ')}` : ''}`;
  });
  const hotHoldBlock = `
HOT-HOLDING BOARD (verbatim from the app's hot-holding board — today, yesterday, and anything still open; policy on file: hold ≥63°C, probe every 2 hours, discard after 4 hours total). A hot-holding LOG only exists once an item is closed with an outcome; the readings below are the ground truth for temperatures:
${hhLines.length ? hhLines.join('\n') : '  • No hot-holding items today or yesterday'}`;

  const kpiBlock = `
KPI SNAPSHOT (today — computed, use these for clean reports):
  🧹 CLEANING — Opening: ${secMark('opening')}; Service/During: ${secMark('during')}; Closing: ${secMark('closing')}
  🌡️ FOOD SAFETY — Cook-chill entries today: ${cookToday}; Hot-holding entries today: ${hotToday}
  🌡️ PROBE CALIBRATION (two-point weekly) — ${bothPoints ? 'both ice & boiling done this week ✓' : pendingPoint ? `${pendingPoint} still needed this week (DUE)` : 'never done (DUE)'}
  🚚 DELIVERIES — Today: ${todayDeliv.length} (rejected: ${rejected}, partial: ${partial}, temperature failures: ${tempFails})
  🏢 SUPPLIERS — Expired certificates: ${expiredCerts}
  🥜 ALLERGENS — Matrix items declared: ${menuItems}
  👷 EMPLOYEES — On shift now: ${onShift.length}; staff with hours today: ${todayHours.length}`;

  // ── Compliance trends (from last ~35 days of completions) ──
  const dayKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const dailyByDay = {};
  recentC.filter(c => cid(c) === 'daily').forEach(c => { (dailyByDay[dayKey(c.date)] ||= new Set()).add(sid(c)); });
  const dayComplete = (set) => set.has('full') || (set.has('opening') && set.has('during') && set.has('closing'));
  const lastNkeys = (n) => [...Array(n)].map((_, i) => { const d = new Date(); d.setDate(d.getDate() - i); return dayKey(d); });
  const daily7 = lastNkeys(7).filter(k => dailyByDay[k] && dayComplete(dailyByDay[k])).length;
  const daily30 = lastNkeys(30).filter(k => dailyByDay[k] && dayComplete(dailyByDay[k])).length;
  const weeklyDone = recentC.some(c => cid(c) === 'weekly' && new Date(c.date) >= weekStart);
  const monthlyDone = recentC.some(c => cid(c) === 'monthly' && new Date(c.date) >= monthStart);
  const allergenRev = recentC.filter(c => cid(c) === 'allergen_monthly').sort((a, b) => new Date(b.date) - new Date(a.date))[0];
  const allergenTxt = allergenRev
    ? `last on ${new Date(allergenRev.date).toLocaleDateString('en-GB', { timeZone: 'Europe/London' })} (${Math.floor((Date.now() - new Date(allergenRev.date)) / 86400000)} days ago)`
    : 'no review in the last 35 days';
  const set7 = new Set(lastNkeys(7));
  const cook7 = recentC.filter(c => cid(c) === 'cookchill' && set7.has(dayKey(c.date))).length;
  const hot7 = recentC.filter(c => cid(c) === 'hotholding' && set7.has(dayKey(c.date))).length;

  const complianceBlock = `
COMPLIANCE TRENDS (rolling, computed):
  Daily cleaning fully completed: ${daily7}/7 days (last week), ${daily30}/30 days (last month)
  Weekly deep clean (this week): ${weeklyDone ? 'done' : 'NOT yet'}
  Monthly audit (this month): ${monthlyDone ? 'done' : 'NOT yet'}
  Allergen 4-weekly review: ${allergenTxt}
  Food-safety logs last 7 days: cook-chill ${cook7}, hot-holding ${hot7}`;

  // ── Fridge temperature analytics (per appliance, from daily Opening/Closing) ──
  // Matches the in-app dashboard "Fridge temperatures — 30 days" card.
  const FRIDGE_TASKS = {
    'd-o-3': 'Fridge #1 Single Door Upright', 'd-c-11c': 'Fridge #1 Single Door Upright',
    'd-o-2': 'Fridge #2 Three Door Counter',  'd-c-11b': 'Fridge #2 Three Door Counter',
    'd-o-4': 'Fridge #3 Three Door Salad',    'd-c-11d': 'Fridge #3 Three Door Salad',
    'd-o-1': 'Fridge #4 Under Counter',       'd-c-11a': 'Fridge #4 Under Counter',
    // Mid-service round, added 26 Sep 2026.
    'd-d-f1': 'Fridge #1 Single Door Upright', 'd-d-f2': 'Fridge #2 Three Door Counter',
    'd-d-f3': 'Fridge #3 Three Door Salad',    'd-d-f4': 'Fridge #4 Under Counter',
  };
  const fridgeStat = (t) => (t <= 5 ? 'PASS' : t <= 8 ? 'WARN' : 'FAIL');
  const set30 = new Set(lastNkeys(30));
  const fridgeReadings = {};
  recentC.filter(c => cid(c) === 'daily' && set30.has(dayKey(c.date))).forEach(c => {
    const temps = c.temperatures || {};
    Object.entries(temps).forEach(([tid, val]) => {
      const name = FRIDGE_TASKS[tid]; if (!name) return;
      const t = parseFloat(val); if (isNaN(t)) return;
      const period = tid.startsWith('d-o') ? 'am' : 'pm'; // Opening = morning, Closing = evening
      (fridgeReadings[name] ||= []).push({ date: c.date, t, period });
    });
  });
  const fridgeLines = Object.entries(fridgeReadings).map(([name, arr]) => {
    arr.sort((a, b) => new Date(a.date) - new Date(b.date));
    const n = arr.length;
    const pass = arr.filter(r => fridgeStat(r.t) === 'PASS').length;
    const fails = arr.filter(r => fridgeStat(r.t) === 'FAIL').length;
    const warns = arr.filter(r => fridgeStat(r.t) === 'WARN').length;
    const passRate = Math.round((pass / n) * 100);
    const avg = Math.round((arr.reduce((s, r) => s + r.t, 0) / n) * 10) / 10;
    const latest = arr[n - 1].t;
    const am = arr.filter(r => r.period === 'am'), pm = arr.filter(r => r.period === 'pm');
    const avgOf = (a) => a.length ? Math.round((a.reduce((s, r) => s + r.t, 0) / a.length) * 10) / 10 : null;
    const amAvg = avgOf(am), pmAvg = avgOf(pm);
    const ampm = (amAvg != null || pmAvg != null) ? `; morning avg ${amAvg != null ? amAvg + '°C' : 'n/a'}, evening avg ${pmAvg != null ? pmAvg + '°C' : 'n/a'}` : '';
    let drift = '';
    if (n >= 6) {
      const k = Math.floor(n / 3), e = arr.slice(0, k), l = arr.slice(n - k);
      const d = Math.round((l.reduce((s, r) => s + r.t, 0) / l.length - e.reduce((s, r) => s + r.t, 0) / e.length) * 10) / 10;
      if (d >= 1) drift = ` — TRENDING WARMER (+${d}°C, check before it fails)`;
    }
    return `  • ${name}: ${passRate}% pass (${n} readings, avg ${avg}°C, latest ${latest}°C${ampm}${fails ? `, ${fails} FAIL` : ''}${warns ? `, ${warns} warn` : ''})${drift}`;
  }).sort();
  const fridgeBlock = `
FRIDGE TEMPERATURE ANALYTICS (last 30 days, per appliance — fridge temps are recorded THREE times daily: the Opening, During Service and Closing checks (the Service round started 26 Sep 2026; before that it was twice); FSA limit ≤5°C, ≤8°C tolerable, >8°C = fail). There is a dedicated Fridge Temperature report in the app (Reports → Fridges) and it's also included in the EHO Records Pack:
${fridgeLines.length ? fridgeLines.join('\n') : '  • No fridge temperatures logged in the last 30 days'}`;

  // ── KPI dashboard: this week vs last (mirrors the in-app dashboard) ──
  const STRUCT_NOTE = /^(hh-(type|food|time|stage|batch|outcome|duration|readings)|cc-(food|batch|cookStart|method|chillBatch|storageFd|storageBatch|storageType|storageUB|storageLabel))/;
  const noteCount = (c) => {
    const tn = c.taskNotes || c.task_notes || {};
    let k = Object.entries(tn).filter(([key, v]) => v && String(v).trim() && !STRUCT_NOTE.test(key)).length;
    if ((c.notes || '').trim()) k++;
    return k;
  };
  const compliancePct = (recs) => {
    if (!recs.length) return null;
    const vals = recs.map(c => { const t = Object.values(c.tasks || {}); return t.length ? t.filter(Boolean).length / t.length : 0; });
    return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100);
  };
  const wkStartMs = weekStart.getTime(), prevStartMs = wkStartMs - 7 * 86400000;
  const inWin = (from, to) => recentC.filter(c => { const t = new Date(c.date).getTime(); return t >= from && t < to; });
  const curWk = inWin(wkStartMs, nowMs + 1), prevWk = inWin(prevStartMs, wkStartMs);
  const activeDaysOf = (recs) => new Set(recs.map(c => dayKey(c.date))).size;
  const flaggedSum = (recs) => recs.reduce((s, c) => s + noteCount(c), 0);
  const delta = (cur, prev, suffix = '') => {
    if (cur == null) return 'n/a';
    if (prev == null) return `${cur}${suffix} (no prior week)`;
    const d = Math.round((cur - prev) * 10) / 10;
    return `${cur}${suffix} (${d > 0 ? '+' : ''}${d}${suffix} vs last week)`;
  };
  const trendVals = lastNkeys(14).map(k => compliancePct(recentC.filter(c => dayKey(c.date) === k))).filter(v => v != null);
  const trendAvg = trendVals.length ? Math.round(trendVals.reduce((a, b) => a + b, 0) / trendVals.length) : null;
  const kpiDashBlock = `
KPI DASHBOARD (this week vs last — the same figures the manager sees on the app dashboard; week starts Monday):
  Compliance %: ${delta(compliancePct(curWk), compliancePct(prevWk), '%')}
  Records logged: ${delta(curWk.length, prevWk.length)}
  Flagged items (genuine notes/corrective actions only): ${delta(flaggedSum(curWk), flaggedSum(prevWk))}
  Active days: ${delta(activeDaysOf(curWk), activeDaysOf(prevWk))} of 7
  14-day compliance trend average: ${trendAvg != null ? trendAvg + '%' : 'n/a'}`;

  // ── Probe thermometer calibration (DK-016) — narrative block ──
  const methodName = (m) => (m === 'boil' ? 'boiling water' : 'ice water');
  const lastWipe = probeAll.filter(e => e.kind === 'wipe').sort((a, b) => new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date))[0];
  const probeBlock = `
PROBE CALIBRATION (DK-016 — TWO-POINT, weekly: ice water 0°C AND boiling water 100°C, ±1°C; both points are required each week):
  This week: ice point ${hasIce ? 'done ✓' : 'NOT done'}, boiling point ${hasBoil ? 'done ✓' : 'NOT done'}. STATUS: ${bothPoints ? 'up to date (both points this week).' : `DUE NOW — ${pendingPoint || 'no calibration'} still needed this week.`}
  ${lastCal
    ? `Most recent: ${new Date(lastCal.createdAt || lastCal.date).toLocaleDateString('en-GB', { timeZone: 'Europe/London' })} (${calDays} day${calDays !== 1 ? 's' : ''} ago) — ${methodName(lastCal.method)} read ${lastCal.reading}°C, ${lastCal.pass ? 'PASS' : 'FAIL'}.`
    : 'No calibration on record.'}
  ${lastWipe ? `Probe wipes: ${lastWipe.inStock ? 'in stock' : 'OUT of stock' + (lastWipe.reordered ? ' (re-ordered)' : ' (NOT re-ordered)')} as of ${new Date(lastWipe.date).toLocaleDateString('en-GB', { timeZone: 'Europe/London' })}.` : 'Probe wipe stock: not checked recently.'}`;

  // ── HACCP / compliance document library ──
  const docs = settings.documents || [];
  const byCat = {};
  docs.forEach(d => { (byCat[d.category || 'Other'] ||= []).push(d.title || d.name || 'Untitled'); });
  const docBlock = `
DOCUMENT LIBRARY (HACCP & compliance documents on file — ${docs.length} total):
${docs.length ? Object.entries(byCat).map(([cat, titles]) => `  • ${cat} (${titles.length}): ${titles.slice(0, 8).join('; ')}${titles.length > 8 ? '; …' : ''}`).join('\n') : '  • No documents on file'}`;

  const nowLdn = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: LDN });

  // ── Trading hours: nothing is "late" before the kitchen opens ──
  const DAY_KEYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const sched = settings.schedule || {};
  const ldnNowD = new Date(new Date().toLocaleString('en-US', { timeZone: LDN }));
  const todayKeyLdn = new Date().toLocaleDateString('en-CA', { timeZone: LDN });
  // schedule.specialHours[date] = one-off hours for that date (festive days, 9 Nov 2026).
  const todaySched = sched.specialHours?.[todayKeyLdn]
    ? { ...(sched[DAY_KEYS[(ldnNowD.getDay() + 6) % 7]] || {}), open: true, ...sched.specialHours[todayKeyLdn] }
    : (sched[DAY_KEYS[(ldnNowD.getDay() + 6) % 7]] || {});
  const closedToday = todaySched.open === false || (Array.isArray(sched.closures) && sched.closures.includes(todayKeyLdn));
  const toM = (s, fb) => { const [h, m] = String(s || fb).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  const nowM = ldnNowD.getHours() * 60 + ldnNowD.getMinutes();
  const openM = toM(todaySched.openTime, '08:00'), closeM = toM(todaySched.closeTime, '22:00');
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const tradingBlock = closedToday
    ? `TRADING HOURS: the kitchen is CLOSED today — nothing is due. Do NOT chase any checks or call anything overdue.`
    : `TRADING HOURS: open ${hm(openM)}–${hm(closeM)} today; it is now ${hm(nowM)}. ${
        nowM < openM
          ? `⚠️ PRE-SERVICE — the kitchen has NOT opened yet. The opening clean, fridge temps and today's logs are NOT due and are NOT late. Never chase them before ${hm(openM)}; do not call the day red or "0% done" — the day simply hasn't started.`
          : nowM > closeM ? 'After close — the closing clean is the last thing expected.' : 'Open / in service.'
      }`;

  return `
TODAY: ${today} — right now it is ${nowLdn} (Europe/London; every time below is London time)
${tradingBlock}
${kpiBlock}
${hotHoldBlock}

ACTIVE STAFF: ${users.map(u => `${u.name} (${u.role})`).join(', ')}

TODAY'S COMPLETIONS (${todayC.length}):
${todayC.length ? todayC.map(fmt).join('\n') : '  • None yet'}

YESTERDAY'S COMPLETIONS (${yesterdayC.length}):
${yesterdayC.length ? yesterdayC.map(fmt).join('\n') : '  • None recorded'}

EXPECTED DAILY CHECKLISTS:
  • Opening clean (morning section) — INCLUDES the fridge temperature checks (all fridges/saladette probed & logged at opening)
  • Closing clean (closing section) — INCLUDES the fridge temperature checks again at close
  NOTE: Fridge temperature checks are part of the daily cleaning checklist (Opening + Closing sections), NOT a separate log. If Opening and Closing are completed, fridge temps ARE covered — do not report them as missing.

${complianceBlock}
${kpiDashBlock}
${fridgeBlock}
${probeBlock}
${ehoBlock}
${supplierBlock}
${orderingBlock}
${deliveryBlock}

${employeeBlock}
${labourBlock}
${salesBlock}
${await labourPlanBlock()}
${qualityBlock}
${profilesBlock}
${docBlock}

RECENT AUDIT EVENTS:
${audit.slice(0, 10).map(a => `  • ${new Date(a.timestamp).toLocaleString('en-GB', { timeZone: 'Europe/London' })} — ${a.action}: ${a.detail || ''}`).join('\n')}
`.trim();
}


// LABOUR PLAN (labour projection contract v2, approved by Mark 2 Nov 2026).
// SARNIE OS owns sales, the band (18–28% since 2 Nov 2026, editable in the OS) and the
// projection; the bot quotes it verbatim so the kitchen app, the OS and the
// bot never disagree. Fail-soft: if the OS can't be reached, say so — never
// fall back to a local estimate.
async function labourPlanBlock() {
  try {
    const token = process.env.SUPPLIER_FEED_TOKEN || (await getSetting('sarnie_supplier_feed_token'));
    if (!token) return '\nLABOUR PLAN: not configured — do not give any labour % figure.';
    const r = await fetch('https://sarnie-inventory-app.vercel.app/api/intel/labour-plan?site=SS-ISL', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return `\nLABOUR PLAN: SARNIE OS returned HTTP ${r.status} — do not give any labour % figure; say the labour plan is unavailable.`;
    const d = await r.json();
    const g = (n) => (Number.isFinite(n) ? `£${Math.round(n).toLocaleString('en-GB')}` : 'n/a');
    const pr = (label, p) => (p ? `${label}: ${p.pct}% (${g(p.cost)}) — ${String(p.status).toUpperCase()}${p.hoursToCut > 0 ? ` · cut ${p.hoursToCut}h to reach the top of the band` : ''}${p.hoursAvailable > 0 ? ` · ${p.hoursAvailable}h still available in band` : ''}` : `${label}: not available`);
    const t = d.target || {}, b = d.budget || {}, a = d.actual || {}, sl = d.sales || {};
    return `\nLABOUR PLAN (live from SARNIE OS, week ${d.week?.id || '?'} — the ONLY source for labour %; quote these numbers, never recompute):
  Target band: ${t.minPct}–${t.maxPct}% of ${d.definition || d.basis || 'sales before commission, ex-VAT'}.
  Sales: ${g(sl.actualToDate)} to date + ${g(sl.forecastRemaining)} forecast = ${g(sl.projected)} projected.
  Actual so far (DELIVEROO labour: wages + employer costs, finished days, event work removed): ${g(a.cost)}, ${a.hours}h, ${a.pct}%.
  This is the figure to quote for "labour" / "labour cost" against Deliveroo. The EMPLOYEE LABOUR COST block is WAGES (everything clocked, including work booked to events; off-site event hours worked after clocking out are not in it — they sit only on the event) — different on event days by design.
  ${pr('On pace', d.projected?.onPace)}
  ${pr(d.planBasis === 'rota' ? "If everyone works this week's rota" : 'If everyone works their contract max (no rota imported)', d.projected?.ifPlanned)}
  Budget to stay in band: ${g(b.atMin)}–${g(b.atMax)} (${b.hoursAtMin}–${b.hoursAtMax}h).
  ${Array.isArray(d.assumptions) && d.assumptions.length ? `Assumptions: ${d.assumptions.join(' | ')}` : ''}`;
  } catch (e) {
    return `\nLABOUR PLAN: unreachable (${e.message}) — do not give any labour % figure.`;
  }
}
