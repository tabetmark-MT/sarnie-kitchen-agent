// Closed-day watch — anything that happens in Islington on a day it is shut.
//
// Mark, 9 Dec 2026 (relayed by SARNIE OS for the festive closure 24–28 Dec,
// 1 Jan, 3 Jan): "flag any anomaly on the closed days". The compliance watcher
// goes silent on a closed day on purpose (27 Sep 2026: it nagged about an
// opening checklist on a shut Sunday). This is the other half: on a closed day
// the right amount of activity is NONE, so any of it is worth a look.
//
// What counts as a closed day is the kitchen app's own calendar, read exactly as
// complianceWatch reads it (schedule.<weekday>.open, schedule.closures,
// schedule.specialHours). Nothing is hard-coded for Christmas, so ordinary
// Sundays are covered too — Oct–Dec 2026 had no activity on any Sunday, so this
// costs no noise.
//
// Checked, for TODAY and YESTERDAY (yesterday catches the evening after the last
// hourly run, and the sales feed, which lands the next day):
//   - a clock-in at Islington on that day;
//   - any checklist, temperature, cooling, hot-holding or delivery entry;
//   - a probe reading on the hot-holding board;
//   - orders in the SARNIE OS sales feed (daily totals only — order times are
//     not in the feed, so "outside the hours on 29/31 Dec" is SARNIE OS's check).
// Each item is reported ONCE (keyed by its own id), marked only after delivery.
import { getSiteSetting, getCompletionsRange, getTimeEntries, getWatchState, setWatchState, markRun, HOME_SITE } from './supabase.js';
import { hoursOn } from './complianceWatch.js';
import { fetchSales } from './sales.js';

const LDN = 'Europe/London';
const ldnDate = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: LDN });
const ldnTime = (iso) => new Date(iso).toLocaleTimeString('en-GB', { timeZone: LDN, hour: '2-digit', minute: '2-digit' });
const dayLabel = (key) => new Date(`${key}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const esc = (s) => String(s ?? '').replace(/[<>&]/g, '');

const WHAT = {
  daily: 'Daily checklist', weekly: 'Deep clean', cookchill: 'Cooling log', hotholding: 'Hot-holding log',
  delivery: 'Delivery', allergen_monthly: 'Allergen review',
};

export async function runClosedDayWatch({ site = HOME_SITE, now = new Date() } = {}) {
  const today = ldnDate(now);
  const yesterday = ldnDate(new Date(now.getTime() - 86400000));
  const closedDays = [];
  for (const d of [yesterday, today]) {
    const h = await hoursOn(d, site);
    if (h.known && !h.open) closedDays.push(d);   // unknown calendar: never claim "closed"
  }
  if (site === HOME_SITE) await markRun('closed_day_watch');
  if (!closedDays.length) return { ok: true, closedDays, alerts: [], state: {} };

  const state = await getWatchState('closed_day_watch');
  const seen = (k) => !!state[k];
  const alerts = [];

  // Clock-ins (time_entries.site since K3).
  const entries = await getTimeEntries(new Date(now.getTime() - 3 * 86400000).getTime(), site);
  for (const e of entries) {
    const d = ldnDate(e.clockIn);
    if (!closedDays.includes(d)) continue;
    const k = `clock_${e.id}:${d}`;
    if (seen(k)) continue;
    const out = e.clockOut ? `, out ${ldnTime(e.clockOut)}` : ', still clocked in';
    alerts.push({ key: k, day: d, text: `${esc(e.employeeName) || 'Someone'} clocked in at ${ldnTime(e.clockIn)}${out}.` });
  }

  // Checklists, temperatures, cooling, hot-holding logs, deliveries.
  const rows = await getCompletionsRange(3, site);
  for (const r of rows) {
    const d = ldnDate(r.date);
    if (!closedDays.includes(d)) continue;
    const k = `entry_${r.id}:${d}`;
    if (seen(k)) continue;
    const what = WHAT[r.checklist_id] || `Checklist ${esc(r.checklist_id || '')}`;
    const sec = r.section_id ? ` (${esc(r.section_id)})` : '';
    const by = r.completed_by_name || r.signed_by;
    alerts.push({ key: k, day: d, text: `${what}${sec} logged at ${ldnTime(r.date)}${by ? ` by ${esc(by)}` : ''}.` });
  }

  // Probe readings on the hot-holding board (written there before any log is).
  const board = await getSiteSetting(site, 'hh_board').catch(() => null);
  for (const it of Array.isArray(board) ? board : []) {
    for (const rd of it.readings || []) {
      if (!rd?.time) continue;
      const d = ldnDate(rd.time);
      if (!closedDays.includes(d)) continue;
      const k = `probe_${it.id || it.startTime}_${rd.time}:${d}`;
      if (seen(k)) continue;
      alerts.push({ key: k, day: d, text: `Hot-holding probe reading on ${esc(it.foodItem) || 'an item'} at ${ldnTime(rd.time)}.` });
    }
  }

  // Orders (SARNIE OS sales feed, Islington). A closed day that took orders
  // means the store showed open somewhere (Deliveroo Partner Hub).
  let salesReachable = false;
  if (site === HOME_SITE) {
    const sales = await fetchSales().catch(() => null);
    salesReachable = !!sales;
    for (const day of sales?.days || []) {
      if (!closedDays.includes(day.date)) continue;
      const orders = Number(day.orders) || 0;
      if (orders <= 0) continue;
      const k = `orders_${orders}:${day.date}`;     // a later, higher count reports again
      if (seen(k)) continue;
      alerts.push({ key: k, day: day.date, text: `<b>${orders} order${orders === 1 ? '' : 's'}</b> in the sales feed — the store must show closed on Deliveroo (Partner Hub).` });
    }
  }

  return { ok: true, site, closedDays, alerts, state, salesReachable };
}

export async function markClosedDayAlerted(state, keys) {
  for (const k of keys) state[k] = new Date().toISOString();
  await setWatchState('closed_day_watch', state);
}

export function formatClosedDayWatch(r) {
  if (!r?.alerts?.length) return null;
  const lines = ['🚪 <b>Activity on a closed day — Islington</b>'];
  for (const d of [...new Set(r.alerts.map((a) => a.day))].sort()) {
    lines.push('', `<b>${dayLabel(d)}</b> (closed on the kitchen calendar)`);
    for (const a of r.alerts.filter((x) => x.day === d)) lines.push(`• ${a.text}`);
  }
  lines.push('', 'If this was an agreed visit, nothing to do. If not, find out who and why.');
  lines.push(`<i>Source: kitchen calendar · clock-in records · kitchen checklists · hot-holding board${r.salesReachable ? ' · SARNIE OS sales feed' : ''} — checked ${new Date().toLocaleTimeString('en-GB', { timeZone: LDN, hour: '2-digit', minute: '2-digit' })}</i>`);
  return lines.join('\n');
}
