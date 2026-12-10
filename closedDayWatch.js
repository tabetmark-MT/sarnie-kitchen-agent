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
//
// SHORT DAYS (specialHours, e.g. 29 Dec 15:00–21:00, 31 Dec 10:00–15:00).
// Mark, 9 Dec 2026: flag only a shift still open more than 2 hours after the
// close. Prep before opening and the 31 Dec deep clean after closing are normal
// work, so a clock-in or a check outside the hours is NOT flagged by itself.
// (On 29 Dec the 22:30 auto clock-out comes first, so in practice this is 31 Dec.)
//
// WHO (Decision Log 9 Dec: Mark away 23 Dec–4 Jan, flags also go to Seif and the
// shift lead). Telegram: Mark + Seif, always. Head chef: a push to the kitchen
// TABLET (Mark, 9 Dec); since 10 Dec every Islington device with the app's
// notifications on (the tablet alone proved unreliable), only inside
// HEAD_CHEF_WINDOW — see kitchenPush().
import { getSiteSettingStrict, getCompletionsRangeStrict, getWatchStateStrict, getTimeEntries, setWatchState, markRun, HOME_SITE } from './supabase.js';
import { hoursFromSchedule } from './complianceWatch.js';
import { fetchSales } from './sales.js';

const LDN = 'Europe/London';
const ldnDate = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: LDN });
const ldnTime = (iso) => new Date(iso).toLocaleTimeString('en-GB', { timeZone: LDN, hour: '2-digit', minute: '2-digit' });
const dayLabel = (key) => new Date(`${key}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const esc = (s) => String(s ?? '').replace(/[<>&]/g, '');

const LATE_AFTER_CLOSE = 120;   // minutes (Mark, 9 Dec 2026)
// Mark away 23 Dec–4 Jan (Decision Log 9 Dec): the head chef's tablet gets the flags too.
export const HEAD_CHEF_WINDOW = { from: '2026-12-23', to: '2027-01-04' };
export const inHeadChefWindow = (now = new Date()) => {
  const d = ldnDate(now); return d >= HEAD_CHEF_WINDOW.from && d <= HEAD_CHEF_WINDOW.to;
};
const minsInDay = (iso) => {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: LDN, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).reduce((a, x) => (a[x.type] = x.value, a), {});
  return Number(p.hour) * 60 + Number(p.minute);
};
const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

const WHAT = {
  daily: 'Daily checklist', weekly: 'Deep clean', cookchill: 'Cooling log', hotholding: 'Hot-holding log',
  delivery: 'Delivery', allergen_monthly: 'Allergen review',
};

// Every read here is STRICT (throws on error): a failed read must not look like
// "nothing happened" (and still mark the watcher alive), and a failed read of
// the already-sent list must not re-send everything. A throw = this run sends
// nothing and is not marked; the next hourly run retries.
// Mark, 9 Dec 2026: 1–3 orders on a closed day are customer PRE-ORDERS for the
// next open day (the feed dates an order by when it was placed; e.g. Sun 29 Nov:
// one placed 10:01, delivered Monday, plus cancelled attempts). Those go in the
// morning debrief, not an alert. 4+ alerts: that looks like the store showing
// open on Deliveroo.
export const ORDERS_ALERT_AT = 4;
const ORDERS_LOOKBACK_DAYS = 10;   // the OS sales feed can land days late (its own 7-day self-heal); under the 14-day state prune

export async function runClosedDayWatch({ site = HOME_SITE, now = new Date() } = {}) {
  const today = ldnDate(now);
  const yesterday = ldnDate(new Date(now.getTime() - 86400000));
  const sched = await getSiteSettingStrict(site, 'schedule');
  const hoursOn = (d) => hoursFromSchedule(sched, d);   // one read per run
  const closedDays = [];
  const shortDays = {};                            // date -> closeAt (minutes)
  for (const d of [yesterday, today]) {
    const h = hoursOn(d);
    if (h.known && !h.open) closedDays.push(d);   // unknown calendar: never claim "closed"
    else if (h.known && h.special) shortDays[d] = h.closeAt;
  }

  const state = await getWatchStateStrict('closed_day_watch');
  const seen = (k) => !!state[k];
  const alerts = [];

  if (closedDays.length || Object.keys(shortDays).length) {
    // Clock-ins (time_entries.site since K3).
    const entries = await getTimeEntries(new Date(now.getTime() - 3 * 86400000).getTime(), site);
    const nowMins = minsInDay(now.toISOString());
    for (const e of entries) {
      const d = ldnDate(e.clockIn);
      if (closedDays.includes(d)) {
        const k = `clock_${e.id}:${d}`;
        if (seen(k)) continue;
        const out = e.clockOut ? `, out ${ldnTime(e.clockOut)}` : ', still clocked in';
        alerts.push({ key: k, day: d, kind: 'closed', what: 'clock-in', text: `${esc(e.employeeName) || 'Someone'} clocked in at ${ldnTime(e.clockIn)}${out}.` });
        continue;
      }
      // Short day: a shift still open, or closed, more than 2h after the close.
      if (shortDays[d] == null) continue;
      const close = shortDays[d];
      const limit = close + LATE_AFTER_CLOSE;
      const k = `late_${e.id}:${d}`;
      if (seen(k)) continue;
      const who = esc(e.employeeName) || 'Someone';
      if (e.clockOut) {
        const outLate = ldnDate(e.clockOut) > d || minsInDay(e.clockOut) > limit;
        const auto = e.autoClockOut ? ' by the automatic clock-out (nobody clocked out)' : '';
        if (outLate) alerts.push({ key: k, day: d, kind: 'late', close, open: false, text: `${who} clocked out at ${ldnTime(e.clockOut)}${auto}, more than 2 hours after the ${fmt(close)} close (in at ${ldnTime(e.clockIn)}).` });
      } else if (d < today || nowMins > limit) {
        alerts.push({ key: k, day: d, kind: 'late', close, open: true, text: `${who} is still clocked in, more than 2 hours after the ${fmt(close)} close (in at ${ldnTime(e.clockIn)}).` });
      }
    }
  }

  if (closedDays.length) {
    // Checklists, temperatures, cooling, hot-holding logs, deliveries.
    const rows = await getCompletionsRangeStrict(3, site);
    for (const r of rows) {
      const d = ldnDate(r.date);
      if (!closedDays.includes(d)) continue;
      const k = `entry_${r.id}:${d}`;
      if (seen(k)) continue;
      const what = WHAT[r.checklist_id] || `Checklist ${esc(r.checklist_id || '')}`;
      const sec = r.section_id ? ` (${esc(r.section_id)})` : '';
      const by = r.completed_by_name || r.signed_by;
      alerts.push({ key: k, day: d, kind: 'closed', what: r.checklist_id === 'delivery' ? 'delivery' : 'check', text: `${what}${sec} logged at ${ldnTime(r.date)}${by ? ` by ${esc(by)}` : ''}.` });
    }

    // Probe readings on the hot-holding board (written there before any log is).
    const board = await getSiteSettingStrict(site, 'hh_board');
    for (const it of Array.isArray(board) ? board : []) {
      for (const rd of it.readings || []) {
        if (!rd?.time) continue;
        const d = ldnDate(rd.time);
        if (!closedDays.includes(d)) continue;
        const k = `probe_${it.id || it.startTime}_${rd.time}:${d}`;
        if (seen(k)) continue;
        alerts.push({ key: k, day: d, kind: 'closed', what: 'check', text: `Hot-holding probe reading on ${esc(it.foodItem) || 'an item'} at ${ldnTime(rd.time)}.` });
      }
    }
  }

  // Orders (SARNIE OS sales feed, Islington). A closed day that took orders
  // means the store showed open somewhere (Deliveroo Partner Hub). Checked over
  // the last 10 days every run, not just today/yesterday: the feed is T+1 and
  // can land later, and a late day must still be caught.
  let salesReachable = false;
  const preorders = [];
  if (site === HOME_SITE) {
    const sales = await fetchSales().catch(() => null);
    salesReachable = !!sales;
    const from = ldnDate(new Date(now.getTime() - ORDERS_LOOKBACK_DAYS * 86400000));
    for (const day of sales?.days || []) {
      if (!day?.date || day.date < from || day.date > today) continue;
      const orders = Number(day.orders) || 0;
      if (orders <= 0) continue;
      if (orders < ORDERS_ALERT_AT) {
        // Pre-orders: noted for the morning debrief (once per day; the count kept current).
        const pk = `preorder:${day.date}`;
        const h0 = hoursOn(day.date);
        if (h0.known && !h0.open && (!state[pk] || state[pk].n !== orders)) {
          // Already alerted under the old any-order rule (e.g. 29 Nov) = already told.
          const alerted = Object.keys(state).some((x) => x.startsWith('orders_') && x.endsWith(`:${day.date}`));
          preorders.push({ key: pk, day: day.date, n: orders, reported: alerted || (!!state[pk]?.reported && state[pk].n >= orders) });
        }
        continue;
      }
      const k = `orders_${orders}:${day.date}`;     // a later, HIGHER count reports again
      const already = Object.keys(state).some((x) => {
        const m = x.match(/^orders_(\d+):(\d{4}-\d{2}-\d{2})$/);
        return m && m[2] === day.date && Number(m[1]) >= orders;   // same or lower (revised) count: once only
      });
      if (already) continue;
      const h = hoursOn(day.date);
      if (!(h.known && !h.open)) continue;
      alerts.push({ key: k, day: day.date, kind: 'closed', what: 'order', text: `<b>${orders} order${orders === 1 ? '' : 's'}</b> in the sales feed — the store must show closed on Deliveroo (Partner Hub).` });
    }
  }

  // Proof of life only once every read above succeeded.
  if (site === HOME_SITE) await markRun('closed_day_watch');
  // Pre-order notes need no delivery to be recorded, so store them now.
  if (preorders.length) {
    for (const p of preorders) state[p.key] = { n: p.n, at: new Date().toISOString(), reported: p.reported };
    await setWatchState('closed_day_watch', state);
  }
  return { ok: true, site, closedDays, shortDays, alerts, state, salesReachable, preorders: preorders.length };
}

export async function markClosedDayAlerted(state, keys) {
  for (const k of keys) state[k] = new Date().toISOString();
  await setWatchState('closed_day_watch', state);
}

export function formatClosedDayWatch(r) {
  if (!r?.alerts?.length) return null;
  const anyClosed = r.alerts.some((a) => a.kind === 'closed');
  const lines = [anyClosed ? '🚪 <b>Activity on a closed day — Islington</b>' : '🕒 <b>Short day: still working after close — Islington</b>'];
  for (const d of [...new Set(r.alerts.map((a) => a.day))].sort()) {
    const dayAlerts = r.alerts.filter((x) => x.day === d);
    const late = dayAlerts.find((x) => x.kind === 'late');
    const note = late ? `short day, closes ${fmt(late.close)}` : 'closed on the kitchen calendar';
    lines.push('', `<b>${dayLabel(d)}</b> (${note})`);
    for (const a of dayAlerts) lines.push(`• ${a.text}`);
  }
  lines.push('');
  if (anyClosed) lines.push('Closed day: if this was an agreed visit, nothing to do. If not, find out who and why.');
  if (r.alerts.some((a) => a.kind === 'late')) lines.push('Short day: prep and the deep clean are expected; more than 2 hours after close is worth a call.');
  lines.push(`<i>Source: kitchen calendar · clock-in records · kitchen checklists · hot-holding board${r.salesReachable ? ' · SARNIE OS sales feed' : ''} — checked ${new Date().toLocaleTimeString('en-GB', { timeZone: LDN, hour: '2-digit', minute: '2-digit' })}</i>`);
  return lines.join('\n');
}

// Sent to Mark + Seif only when the kitchen's copy (every Islington device with
// notifications on, Mark 10 Dec) did NOT arrive anywhere.
// res = sendPush() result ({ sent, devices, failed, errors }) or { error }.
export function tabletFailNote(res, what) {
  if (!res || res.sent > 0) return null;
  const why = res.error ? `the send failed (${esc(res.error)})`
    : !res.devices ? 'no Islington phone or tablet has notifications turned on (in the app: Dashboard → Notifications on this device → Turn on)'
    : `delivery failed (${esc((res.errors || []).join('; ').slice(0, 200))})`;
  return `⚠️ <b>Kitchen phones NOT notified</b> — ${what}: ${why}. The kitchen has not seen this one; it is not retried.`;
}

// The kitchen's copy, for every Islington phone/tablet with notifications on: no names (shared devices),
// just what the calendar says and what was seen. Mark and Seif get the detail.
export function kitchenPush(r, now = new Date()) {
  if (!r?.alerts?.length) return null;
  const today = ldnDate(now);
  const when = (d) => (d === today ? 'today' : dayLabel(d));
  const closed = r.alerts.filter((a) => a.kind === 'closed');
  if (closed.length) {
    const days = [...new Set(closed.map((a) => a.day))].sort();
    const n = (w) => closed.filter((a) => a.what === w).length;
    const one = { 'clock-in': 'clock-in', check: 'check', delivery: 'delivery', order: 'order alert' };
    const plural = { 'clock-in': 'clock-ins', check: 'checks', delivery: 'deliveries', order: 'order alerts' };
    const bits = Object.keys(one).filter((w) => n(w)).map((w) => `${n(w)} ${n(w) === 1 ? one[w] : plural[w]}`);
    const on = days.map(when).join(' and ');
    const lateN = r.alerts.filter((a) => a.kind === 'late').length;
    const also = lateN ? ` Also ${lateN} late finish${lateN === 1 ? '' : 'es'} after a short day.` : '';
    return { title: `🚪 Kitchen closed ${on}`, body: `The kitchen calendar says closed ${on}, but activity was recorded: ${bits.join(', ')}.${also} Mark and Seif have been told.`, url: '/', tag: 'closed-day' };
  }
  const late = r.alerts.filter((a) => a.kind === 'late');
  const open = late.filter((a) => a.open).length;
  const d = late[0].day;
  const close = fmt(late[0].close);
  return open
    ? { title: '🕒 Still clocked in after close', body: `${open} shift${open === 1 ? ' is' : 's are'} still open more than 2 hours after the ${close} close. Clock out when you finish. Mark and Seif have been told.`, url: '/', tag: 'late-shift' }
    : { title: '🕒 Late finish', body: `${late.length} shift${late.length === 1 ? '' : 's'} ended more than 2 hours after the ${close} close ${when(d)}. Mark and Seif have been told.`, url: '/', tag: 'late-shift' };
}

// For the morning debrief: closed days with 1–3 orders not yet mentioned.
// Returns { text, keys } or null. Never throws (the debrief must still go).
export async function preorderDebriefLine() {
  try {
    const state = await getWatchStateStrict('closed_day_watch');
    const items = Object.entries(state).filter(([k, v]) => k.startsWith('preorder:') && v && typeof v === 'object' && !v.reported)
      .map(([k, v]) => ({ k, day: k.slice('preorder:'.length), n: Number(v.n) || 0 })).sort((a, b) => a.day.localeCompare(b.day));
    if (!items.length) return null;
    const list = items.map((i) => `${dayLabel(i.day)}: ${i.n}`).join(' · ');
    return { keys: items.map((i) => i.k), text: `🛵 <b>Orders on closed days (likely pre-orders)</b> — ${list}. Fewer than ${ORDERS_ALERT_AT} a day, so no alert: customers can order ahead for the next open day. ${ORDERS_ALERT_AT}+ in a day would alert.` };
  } catch (e) { console.error('[ClosedDayWatch] preorder line failed:', e.message); return null; }
}
export async function markPreordersReported(keys) {
  const state = await getWatchStateStrict('closed_day_watch');
  for (const k of keys) if (state[k] && typeof state[k] === 'object') state[k].reported = true;
  await setWatchState('closed_day_watch', state);
}
