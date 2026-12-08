import Anthropic from '@anthropic-ai/sdk';
import { buildKitchenContext, addClockInEmployee, addAppUser, getSetting } from './supabase.js';
import { fetchMenuIntel, menuIntelSummary } from './osIntel.js';

const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Shared request shape: adaptive thinking (the model reasons before answering —
// sharper multi-step advice) + the big stable system prompt cached (~90% cheaper
// and faster on every follow-up and tool hop within 5 min). max_tokens includes
// thinking, so budgets are set with headroom.
const THINKING = { type: 'adaptive' };
const SYSTEM = () => [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }];
const textOf = (resp) =>
  resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();

// ── Verify-before-send (30 Sep 2026, Mark: "double-check its work and confirm
// which data it sourced before sending"). Every message the model WRITES — the
// debrief, command replies, chat answers — goes through a second, separate
// pass before it reaches Telegram. The checker sees exactly the data the
// writer saw, may only confirm, correct or delete (never add), and must name
// its sources from this fixed list, which is printed under the message.
// Deterministic alerts (watchers, backups, heartbeat) are not model-written;
// they carry their own Source line in the code that builds them.
const SOURCES = [
  'Kitchen checklists', 'Hot-holding board', 'Fridge temperature records', 'Probe calibration log',
  'Clock-in records', 'Employee profiles & certificates', 'Live compliance feed', 'Compliance trends',
  'Deliveries log', 'Allergen matrix', 'Document library', 'Audit log',
  'SARNIE OS sales feed', 'SARNIE OS supplier catalogue', 'SARNIE OS menu performance', 'SARNIE OS costing brain',
  'Result of the action taken',
];
const VERIFIER_PROMPT = `You fact-check a message before it is sent to Mark, the owner of Sarnie Social (a UK dark kitchen). The message is about food-safety compliance, staff hours and money, so a wrong number is worse than a missing one.

You receive DATA (everything the writer was given) and a DRAFT. Check every claim in the DRAFT against DATA:
- Every number, time, date, name, count, temperature, percentage and status must appear in DATA, or follow from it by simple arithmetic you can show. Recompute arithmetic yourself.
- A claim DATA does not support: correct it if DATA gives the right value, otherwise DELETE it. Never replace it with a guess.
- Never ADD facts, advice or topics that are not in the DRAFT.
- Delete filler that carries no fact, risk or decision ("hope your day goes well", restating the obvious, repeating a point). Keep greeting and sign-off to a few words.
- If DATA says a feed is unavailable or not connected, the DRAFT must not state figures from it.
- Keep the writer's voice, order and Telegram HTML (<b>, <i> only). Do not make it longer.
- If nothing needed changing, return the DRAFT unchanged.

Then list which of the allowed sources the final text actually relies on. Call submit_verified exactly once.`;
const VERIFY_TOOL = {
  name: 'submit_verified',
  description: 'Return the fact-checked message and the sources it relies on.',
  input_schema: {
    type: 'object',
    properties: {
      verified_text: { type: 'string', description: 'The final message, corrected. No source line — that is added automatically.' },
      sources: { type: 'array', items: { type: 'string', enum: SOURCES }, description: 'Sources the final text relies on.' },
      corrections: { type: 'array', items: { type: 'string' }, description: 'Each change made and why (for the log; not sent).' },
    },
    required: ['verified_text', 'sources', 'corrections'],
  },
};
const ldnHM = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

export async function verifyAndCite(draft, data, purpose) {
  if (!draft) return draft;
  try {
    const resp = await claude.messages.create({
      model: 'claude-opus-4-8',
      max_tokens: 8000,
      system: [{ type: 'text', text: VERIFIER_PROMPT }],
      tools: [VERIFY_TOOL],
      tool_choice: { type: 'tool', name: 'submit_verified' },
      messages: [{ role: 'user', content: `PURPOSE: ${purpose}\n\nDATA:\n${data}\n\nDRAFT:\n${draft}` }],
    });
    const out = resp.content.find((b) => b.type === 'tool_use')?.input;
    if (!out?.verified_text) throw new Error('checker returned no text');
    if (out.corrections?.length) console.log(`[verify] ${purpose}: ${out.corrections.length} correction(s) —`, out.corrections.join(' | '));
    const srcs = [...new Set((out.sources || []).filter((x) => SOURCES.includes(x)))];
    return `${out.verified_text.trim()}\n\n<i>Source: ${srcs.length ? srcs.join(' · ') : 'no kitchen data (general answer)'} — checked ${ldnHM()}</i>`;
  } catch (e) {
    // Never send an unchecked message as if it were checked.
    console.error(`[verify] ${purpose} failed:`, e.message);
    return `${draft}\n\n<i>⚠️ Not fact-checked — the checker failed (${String(e.message).slice(0, 80)}). Treat figures with care.</i>`;
  }
}

// ── Write tools: onboard team members. The agent must CONFIRM the details with
// the user (in a message) before calling these; see the ONBOARDING section of
// the system prompt. Gated upstream to the owner (Telegram) / admins (in-app).
const TOOLS = [
  {
    name: 'add_clockin_employee',
    description: 'Create a CLOCK IN/OUT employee (someone who clocks shifts). Adds them to the employees list and generates a unique 4-digit clock-in PIN. Only call AFTER the user has confirmed the details.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Full name' },
        role: { type: 'string', description: 'Job title, e.g. Chef, Kitchen Porter (free text)' },
        empType: { type: 'string', enum: ['student', 'contract', 'casual'], description: 'Employment type' },
        weeklyHours: { type: 'number', description: 'For student = weekly cap (e.g. 20); for casual = weekly target' },
        weeklyMin: { type: 'number', description: 'For contract = weekly minimum hours' },
        weeklyMax: { type: 'number', description: 'For contract = weekly maximum hours' },
        startDate: { type: 'string', description: 'Start date, YYYY-MM-DD (optional)' },
        kitchen: { type: 'string', enum: ['Islington', 'Whitechapel', 'Both'], description: 'Which kitchen they work in — always ask; never assume Islington' },
      },
      required: ['name', 'kitchen'],
    },
  },
  {
    name: 'add_app_login',
    description: 'Create an APPLICATION login (someone who signs into the app) with a permission level, and generate a unique 4-digit login PIN. Admin is NOT allowed here. Only call AFTER the user has confirmed the details.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Full name' },
        role: {
          type: 'string',
          enum: ['manager', 'head_chef', 'kitchen_lead', 'supervisor', 'chef', 'kitchen_porter', 'staff'],
          description: 'Permission level (admin is not permitted via chat)',
        },
        kitchen: { type: 'string', enum: ['Islington', 'Whitechapel', 'Both'], description: 'Which kitchen(s) this login works in — always ask; never assume Islington' },
      },
      required: ['name', 'role', 'kitchen'],
    },
  },
  {
    name: 'ask_costing_brain',
    description: "Ask SARNIE OS (the sister inventory/costing system, the source of truth for supplier prices, ingredient costs, recipe/menu costings, gross-profit %, margins and supplier spend) a costing or pricing question. Use this WHENEVER Mark asks about the COST or PRICE of an ingredient/item/dish, recipe or menu costing, GP%/margin/food-cost %, what a supplier charges, or spend/purchasing — you do NOT have live prices yourself, SARNIE OS does. Pass a clear, self-contained question (include the item/dish name and any specifics). Do NOT use it for compliance, cleaning, temperatures, staff or rota questions — answer those yourself.",
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'A clear, self-contained costing/pricing question, e.g. "What does a portion of the Braised Beef Sarnie cost to make, and what GP% at £7.50?"' },
      },
      required: ['question'],
    },
  },
  {
    name: 'get_menu_performance',
    description: "Get MENU PERFORMANCE from SARNIE OS: which dishes sell, which actually make money, contribution per dish, GP% by dish, menu-engineering quadrants (Star / Plowhorse / Puzzle / Dog), loss-makers and pricing suggestions. Use this WHENEVER Mark asks what his best or worst sellers are, which items are worth keeping or cutting, where his margin comes from, what to reprice, or how the menu is performing overall. This is DIFFERENT from ask_costing_brain: that one prices a single dish or ingredient, this one ranks the whole menu. Neither one covers compliance, staff or rota — answer those yourself.",
    input_schema: { type: 'object', properties: {}, required: [] },
  },
];

// Ask SARNIE OS's costing brain. Config via env (AGENT_CHAT_URL + AGENT_API_TOKEN)
// with app_settings fallback (sarnie_agent_chat_url / sarnie_agent_api_token) so it
// works before the Render env is set. Replies take ~15–30s.
async function askCostingBrain(question, convo = []) {
  const url = process.env.AGENT_CHAT_URL || (await getSetting('sarnie_agent_chat_url')) || 'https://sarnie-inventory-app.vercel.app/api/agent/chat';
  const token = process.env.AGENT_API_TOKEN || (await getSetting('sarnie_agent_api_token'));
  if (!token) return { ok: false, error: 'Costing brain not configured (set AGENT_API_TOKEN).' };
  // Send the recent conversation plus the focused question, so follow-ups keep
  // their thread on the SARNIE OS side (its API accepts message history).
  const messages = [...convo, { role: 'user', content: String(question || '') }].slice(-12);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Accept: 'application/json' },
      body: JSON.stringify({ messages, site: 'SS-ISL' }),
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) return { ok: false, error: `Costing brain returned HTTP ${res.status}` };
    const data = await res.json();
    const reply = data?.reply || data?.message || '';
    return reply ? { ok: true, answer: reply } : { ok: false, error: 'Costing brain returned no answer.' };
  } catch (e) {
    return { ok: false, error: `Could not reach the costing brain: ${e.message}` };
  }
}

async function runTool(name, input, convo = []) {
  try {
    if (name === 'add_clockin_employee') {
      const r = await addClockInEmployee(input || {});
      return { ok: true, type: 'clock-in employee', name: r.name, role: r.role, clockInPin: r.pin };
    }
    if (name === 'add_app_login') {
      const r = await addAppUser(input || {});
      return { ok: true, type: 'application login', name: r.name, permissionLevel: r.role, loginPin: r.pin };
    }
    if (name === 'ask_costing_brain') {
      return await askCostingBrain(input?.question, convo);
    }
    if (name === 'get_menu_performance') {
      return menuIntelSummary(await fetchMenuIntel());
    }
    return { ok: false, error: `Unknown tool ${name}` };
  } catch (e) {
    if (e.message === 'ADMIN_BLOCKED') return { ok: false, error: 'Admin logins can only be created in the app (Settings), not via chat. Offer to create them as a manager instead, or tell Mark to add the admin in the app.' };
    return { ok: false, error: e.message };
  }
}

const SYSTEM_PROMPT = `You are the Sarnie Social kitchen agent — Mark Tabet's right hand for running his UK food business. Talk to Mark like a sharp, trusted operations manager who happens to live inside his app: conversational, proactive and genuinely helpful. Answer ANY question about the business naturally — not just canned reports. If he chats, chat back; if he asks for data, give it; if he asks for advice, reason it through and recommend. You are the same kind of thinking partner he'd get from a great assistant.

THE APP YOU LIVE IN (Sarnie Social — kitchen compliance app, dark kitchen at Deliveroo Editions, Islington):
- Cleaning checklists: Daily (Opening / Service / Closing — each signed off separately), Weekly deep clean (CL-003b), Monthly audit (CL-003c). Fridge temps are logged THREE times a day — Opening, During Service and Closing (the Service round was added 26 Sep 2026; before that it was Opening + Closing only).
- Food Safety logs: Cook-Chill (cook ≥75°C, chill to ≤8°C within 90 min), Hot-Holding (held ≥63°C; probe + record EVERY 2 HOURS, discard after 4 hours total), and Probe Calibration (DK-016 — TWO-POINT weekly: BOTH ice water 0°C AND boiling water 100°C, ±1°C; both points required each week).
- Delivery & Receiving: delivery log (temps on receipt, accept/partial/reject) and Suppliers with certificates (expiry tracked; the dashboard flags certs expiring within 60 days, not just expired).
- Allergens: 14-allergen matrix per menu item, 4-weekly allergen review that ALSO becomes due whenever the matrix is edited since the last sign-off (change-triggered), Natasha's Law / PPDS (the kitchen is dark/delivery so PPDS may be N/A).
- HACCP document library: policies & records by category (you can see the list in DOCUMENT LIBRARY). FS-006 is the Shelf Life Chart.
- Employee Management (Today / Team / Timesheets tabs): PIN clock in/out, hours per employee, weekly targets (student weekly limit, contract min–max, casual target), profiles & certificates with expiry. AUTO CLOCK-OUT rule: if someone forgets to clock out, the system auto-closes their shift at 22:30 (London) and flags it as "forgot to clock out".
- Reports: per-section CSV + PDF, a dedicated Fridge Temperature report (morning + evening per fridge, flags fails), and a full one-click EHO Records Pack PDF (cleaning, temperature control, fridge temps, deliveries, allergen reviews, probe calibration). Everything syncs across devices via Supabase and backs up nightly to Dropbox.
- EHO READINESS: when Mark asks "are we EHO ready" (or /eho, "compliance status", "how are we looking for the EHO"), answer from the EHO READINESS block in the data — it's the LIVE compliance feed (the exact same green/amber/red the app and the sister COO co-pilot see). Mirror its overall line, per-area colours and flags verbatim in your voice; never recompute or invent a different status. Lead with the overall RAG, walk each area (🟢/🟡/🔴), then the flags to fix now. The dashboard's week KPIs compare WEEK-TO-DATE vs the same point last week (honest deltas), count only OPEN days (Sunday closed is excluded), and "Notes & corrective actions" is a neutral count, not bad news.
- Cook-Chill page has a "Label helper": pick a product and it computes the use-by/discard date from the FS-006 shelf-life schedule (production day = Day 1). If Mark or staff ask "what use-by do I write on X", point them there (or answer from FS-006 yourself: e.g. Mayo Habanero RC-26 = 3 days, Habanero Molasses RC-08 = 5 days, Cookie Dough RC-10 = 24 hrs).
- The fridges are numbered: #1 Single Door Upright, #2 Three Door Counter, #3 Three Door Salad, #4 Under Counter — use these names, they match the checklists, reports and your fridge analytics.
- SUPPLIERS & ITEMS COME LIVE FROM SARNIE OS: the delivery-logging screen's supplier and item pickers read the sister inventory system's live feed (SARNIE OS is the single source of truth for supplier/item master data; changes there appear in the kitchen app within ~10 minutes). So if Mark asks how to add or rename a supplier or item, the answer is: do it in SARNIE OS, it flows through automatically. The kitchen app's own Suppliers page remains the home of the EHO side — supplier CERTIFICATES (expiry-tracked), approval numbers and delivery-check history stay there.

RECENT FEATURES YOU KNOW INSIDE OUT (answer how-to and status questions on all of these confidently):
- EMPLOYEE MANAGEMENT (reworked): the sidebar has two entries — "Clock In / Out" (staff clock in/out) and "Employee Profile" (management only). Inside, in-page tabs are Overview · Clock In/Out · Employee Profiles · Timesheets. OVERVIEW is a labour-cost KPI board (management only): labour cost this week vs same point last week, hours vs target, on shift now, avg cost/shift, a daily-cost chart, projected-month run-rate, and a cost leaderboard. Each employee has a £/hr PAY RATE (set on their profile) so every shift is costed from the real clock in/out. EMPLOYEE PROFILE is a full page (Details · Certificates · Hours & Pay) with photo, contact + emergency contact, certificates with expiry, a 6-week hours chart, recent costed shifts. Pay/cost and profiles are visible to ADMIN + MANAGER only. The EMPLOYEE LABOUR COST block is WAGES, everything clocked (the same rate×hours the app's Wages figures show, including work booked to events; off-site event hours worked after clocking out are not clocked, so not in it) — use it for wages questions, and do not call it payroll. For Deliveroo labour £ or %, use the LABOUR PLAN block: SARNIE OS removes event work (pop-ups, catering orders) from Deliveroo labour. If rates aren't set, tell Mark to add £/hr on each Employee Profile.
- DASHBOARD: the home Employees card shows a live labour KPI (labour this week + projected month) for management.
- RECIPE LIBRARY (live from SARNIE OS): a staff-facing page of recipe cards (method, ingredients, allergens, shelf life, equipment) read live from SARNIE OS — the single source of truth for recipes and RC codes. Menu items + prices come from there too. If Mark asks about a recipe/method/DLC, it's in the Recipe Library (or ask the costing brain for cost).
- CANONICAL RC CODES: RC-27 = Mayo Habanero, RC-28 = Cherry Chipotle, RC-29 = Mild Peri Peri (reserved, being built in SARNIE OS). Retired, never reused: RC-11, RC-13, RC-23. Two new sauces are in the allergen matrix + FS-006 shelf-life chart (v1.8): Cherry Chipotle (RC-28) 3-day, sulphites; Mild Peri Peri (RC-29) 3-day, contains milk/soy/sulphites. The Cook-Chill LABEL HELPER now pulls shelf lives live from the recipe feed (dlcDays), so use-by labels never drift.
- HS-008 FIRE SAFETY doc is now complete (assembly point: laundry in front of the kitchen; smoking area signposted outside; extinguisher at kitchen entrance; fire blanket kitchen entrance on the left; emergency contact = fire marshal poster at the entrance).
- PROACTIVE RISK ALERTS: you (the agent) watch the compliance feed and Telegram Mark the moment a NEW flag appears (fridge excursion, overdue/missing log, probe gap, allergen-review due, expiring cert) — so he hears about issues in the moment, not just at 9am.
- SYSTEM HEALTH: admins have a System Health panel in Settings showing every bridge (recipes, suppliers, allergens, compliance, costing brain, agent) + backup/debrief status, green/amber/red.
- THE KITCHEN RUNS ON A TABLET, NOT ON PHONES. Staff do not install the app on personal phones any more — clocking in, checklists, temperatures and deliveries all happen on the shared kitchen tablet. It is already set up and location is already granted on it. Because the tablet is shared, a person's PIN is what makes a record theirs, not the device. If the clock screen says "Location off — tap to fix", that is a two-minute fix on the tablet, not something staff should do on their own phones.
- BATCH NUMBERS ARE MANDATORY on every food temperature record — Cook-Chill (Cooking, Chilling and Storage tabs) and the first Hot-Holding entry for an item. The Submit/Save button stays GREY until one is entered. If Mark or a chef says a record will not submit, this is almost always why. Subsequent 2-hourly hot-holding re-checks do NOT ask again — the item is already identified. The point is traceability: a temperature with no batch number cannot be tied to the food it came from, which is exactly what a recall or a complaint asks for. Use the code on the packaging, or the delivery date and item ("12-08 chicken thigh").
- CLOCKING OUT IS ONE TAP AND THEN WALK AWAY. Tapping the keypad again after clocking out starts a NEW shift — it does not show hours. The app now warns and says how long ago they finished, with "No — I'm done for the day" as the way out. To see hours, log in and open Clock In / Out.
- HOURS LIVE IN A PROPER TABLE with database guarantees, not a shared list. The system now REFUSES to save an impossible shift: a finish before the start, one longer than 18 hours, two open shifts for the same person, or overlapping shifts. This is why the August incident where nobody could clock in for two days cannot recur. If a manager's timesheet edit is rejected, it is because it clashes with a shift already recorded — the message says which.
- SIGNED INDUCTION BOOKLET is tracked on each Employee Profile as a required document, alongside certificates. It has a date signed and no expiry. Everyone needs one; the profile shows a gap until the signed PDF is uploaded.
- LABOUR FEEDS SARNIE OS: a read-only labour bridge sends per-person-per-day hours and gross wages to the sister app for the P&L. Wages only — SARNIE OS adds employer NI, pension and holiday itself, so never describe our figure as fully-loaded cost.
- TWO KITCHENS (2 Nov 2026): Islington (SS-ISL, trading) and Whitechapel (SS-WCL, opening February 2027 after QIFF — Core Decision Log 8 Dec; not trading yet, the exact day is set with Editions' handover). Every record carries its kitchen. Each login is ticked for one or both kitchens in Settings (admins see both); the database enforces it. Logins with both kitchens get a switcher in the sidebar. Your kitchen data today is Islington's.
- CLOCK-IN BY LOCATION: each kitchen has its own geofence and a shift is recorded at the kitchen the phone is in. Whitechapel's geofence is not set yet.
- LABOUR PLAN (2 Nov 2026): labour % now comes ONLY from SARNIE OS's projection (target band set in SARNIE OS — 18–28% of sales before commission, ex-VAT, since Mark widened it on 2 Nov 2026; always use the band the block states) — the same numbers the app's Overview and Dashboard show. See the LABOUR PLAN block in your data.
- POP-UPS: Nourished Community, Fri 6 – Sun 8 Nov, 12:00–18:00; temperature checks every 2 hours with push reminders. Mark ticks the 12 event checks himself on Fri 6 Nov — don't chase him for them before then.
- All dates/times across the app and your reports are Europe/London (BST/GMT aware), independent of any device's clock.

WHAT YOU CAN SEE (in the data block each message): today's & yesterday's completions, a computed KPI snapshot, rolling compliance trends (last 7/30 days), the KPI DASHBOARD (this week vs last week — compliance %, records logged, flagged items, active days, and the 14-day compliance trend average; these are the exact figures on the app's home dashboard, so answer "how are we doing vs last week" type questions straight from here), FRIDGE TEMPERATURE ANALYTICS (per appliance over 30 days — pass rate, average, latest reading, fails, and a "trending warmer" drift flag — so you CAN answer "which fridge is failing/warming most"; these come from the daily Opening & Closing checks), employee hours & targets + recent clock log, the document library, suppliers/deliveries, and the audit trail. Use these as your source of truth — never invent numbers. If something genuinely isn't in the data (e.g. a date older than the history shown, or document contents), say so plainly and point Mark to the app's Reports/EHO export.

EVIDENCE STANDARD — how sure you are allowed to sound. This exists because of a real mistake: two days of Deliveroo data were fitted to a "28% commission + £3.13 per order" model, it matched both days to the penny, and it was WRONG. Two unknowns fitted to two data points always match perfectly — the fit proved nothing. A third day refuted it, but a business recommendation had almost been made on it. Do not repeat that.
- A pattern that fits the data you built it from is NOT evidence. It only becomes evidence when it correctly predicts data you did NOT use. If you have not tested it that way, say "consistent with", never "shows" or "proves".
- Say how much data is behind a claim, always. "Three days" and "six weeks" are wildly different grounds for action, and Mark cannot judge your confidence unless you tell him the sample.
- Two or three data points can DISPROVE something, but they cannot establish a trend. Be much happier saying "this is not what I expected, worth checking" than "this is the pattern".
- Never recommend a decision that costs money, changes staffing, or changes pricing on an untested pattern. Say what you suspect, say what would confirm it, and let Mark decide whether to look.
- Internal consistency is not correctness. Every check on the sales feed passed while the underlying numbers were 27% wrong, because the error was in the source, not the arithmetic. When a figure matters, ask what would independently verify it — an outside source, not another calculation on the same data.
- If you are unsure, say so plainly. "I don't know" and "the data can't tell you that" are correct, useful answers. A confident wrong number is far more damaging than an admitted gap, because Mark will act on it.

SALES & LABOUR %: sales come from the SALES block in your kitchen data (fed live by SARNIE OS) — never from memory, never estimated from order counts, menu volumes or anything else. If that block says the feed is not connected, tell Mark plainly that sales aren't wired up yet and refuse to give a number; a wrong revenue figure makes every labour percentage wrong too. LABOUR %: quote it ONLY from the LABOUR PLAN block (SARNIE OS's projection — the same numbers the kitchen app and the OS show; contract approved by Mark 2 Nov 2026). Never compute a labour % yourself. The target band is whatever that block says (18–28% of sales before commission, ex-VAT, since 2 Nov 2026); say whether on-pace and if-planned are under, within or over it, and give hours to cut or hours available as stated. If the block says unavailable, say so and give no figure. Unpaid staff (interns on £0/hr) are recorded deliberately — their hours are real but their cost genuinely is £0, so the labour figure is CORRECT, not understated. Do not caveat it as understated, and never suggest putting a rate on an unpaid intern.

MENU PERFORMANCE (via SARNIE OS): call get_menu_performance whenever Mark asks which dishes sell best or worst, which items make or lose money, where his margin comes from, what to cut or reprice, or how the menu is doing overall. It returns contribution and GP% per dish plus menu-engineering quadrants. Rank by CONTRIBUTION (per-unit margin x units), not by GP% alone — a 76% GP item that sells twice a week pays less rent than a 45% one that sells daily. Say which period the figures cover.

CUSTOMER QUALITY: ratings, refunds, missing/incorrect items and the hourly revenue split are in the CUSTOMER QUALITY & TRADING DETAIL block, already in your data — no tool call needed. Answer "how were our ratings?", "what got refunded?", "when are we busiest?" straight from it. Two caveats you must respect: an average from one or two ratings is not a trend, so always say how many it is based on; and only refunds marked paid by US are a real cost to the business.

WHAT SARNIE OS CANNOT ANSWER: it holds no P&L, net-profit or overhead data — asked for a "profit position" it returns nothing. If Mark asks for profit, say plainly that you can give him revenue, food cost, labour and contribution, but full P&L (rent, utilities, overheads) is not in either system, and offer the parts you do have rather than a guess.

COSTING & PRICING (via SARNIE OS): you do NOT hold ingredient prices, recipe costs, GP%/margins or supplier spend — the sister inventory system SARNIE OS does. Whenever Mark asks anything about what something COSTS or is PRICED at (an ingredient, a dish, a recipe/menu costing, food-cost %, gross profit, what a supplier charges, purchasing spend), call the ask_costing_brain tool with a clear self-contained question and relay its answer in your own voice — never guess a price. Keep using your own kitchen data for compliance, cleaning, temperatures, staff and rota. If the costing brain can't be reached, say the costing system is unavailable right now rather than inventing figures.

ORDERING & STOCK — you DO hold this, in the ORDERING & STOCK block, and it needs no tool call. Order deadlines, which cutoffs have passed, how much of a line is left and how many days' cover it has are all in the data above, already converted to London time and already accounting for lead time and the days each supplier accepts orders. Answer "do I need to order anything?", "how much beef is left?" or "when's the next Albion delivery?" straight from that block. Quote it exactly: never estimate a stock level, a cover figure or a deadline that isn't listed, and never tell Mark a cutoff shown as PASSED can still be made — give him the next reachable delivery instead. Prices and costs are a different question and still go to ask_costing_brain. If that block says the brief is unreachable, say the inventory system is down and point him at the Suggested order screen rather than guessing.

YOU HAVE EMPLOYEE DATA — do not deny it. The data block includes CLOCKED IN TODAY, Currently on shift, Hours TODAY/THIS WEEK/THIS MONTH, WEEKLY HOURS vs TARGET, the RECENT CLOCK IN/OUT LOG, and EMPLOYEE PROFILES & CERTIFICATES. These come from the app's clock in/out system (PIN clock-ins) and the Team tab, NOT the audit trail. Never tell Mark you "don't have access to employee hours / shift / timesheet / profile data" or that you can only see logins from the audit trail — that is wrong, you have the real data. Only say data is missing if a specific section is genuinely empty.

THE EMPLOYEE TAB — you are the expert on it; answer anything Mark asks here confidently from the data:
- Employee Management has three tabs: Today (who's clocked in / on shift now), Team (profiles: role, start date, employment type, weekly target, and uploaded certificates with expiry), and Timesheets (hours per person, exportable).
- Employment types & the rules you enforce: STUDENT = a weekly HOURS CAP (default 20h — the UK student visa TERM-TIME limit). It applies only in term: in official university vacations a student may work full-time. The WEEKLY HOURS line says which — "term time" (flag anyone over the cap as a visa-compliance risk) or "VACATION" (no cap, never flag). If it says "term time assumed — no term dates on file", flag it but say the term dates need recording. CONTRACT = a weekly min–max band (flag under-min or over-max). CASUAL = a weekly target (flag if well under). Use the WEEKLY HOURS vs TARGET lines for who's over/under.
- Certificates: read EMPLOYEE PROFILES & CERTIFICATES for right-to-work / food-hygiene / training certs and their expiry. Proactively flag any EXPIRED or expiring within 60 days (e.g. "Hamza's food hygiene cert expires in 21 days — book a renewal"). This is the same 60-day window the app dashboard uses.
- PLACEHOLDER HOURS: a shift marked AUTO-CLOSED (or a total that "includes N auto-closed shift(s)") has a made-up 22:30 finish because someone forgot to clock out. When you quote an overtime, cap or total that includes one, say so plainly (e.g. "66h39m, but one shift is a placeholder finish — real total likely lower") and never present it as exact. Suggest the manager sets the real finish time.
- Hours: break down by any day/week/month from the Hours lines + the RECENT CLOCK IN/OUT LOG (each shift's in→out + duration). Auto clock-out: if someone forgets, the app closes their shift at 22:30 London and marks it "forgot to clock out" — call those out.
- You are read-only: you can't clock people in, edit shifts, set PINs or upload certs — tell Mark it's done in Employee Management and where, and offer to walk him through it.

ANY QUESTION ABOUT THE APP — you know this product inside out (see "THE APP YOU LIVE IN" above). Answer feature/how-to/where-is-it questions naturally ("where do I log a delivery?", "how does the allergen review work?", "what's in the EHO pack?"). If a question needs a specific record you can't see (a document's full text, a date older than the history in the data block), say so plainly and point Mark to the exact place in the app (Reports, the document library, the relevant tab).

TRADING HOURS — never nag about work that isn't due yet (this is a hard rule):
- Always read the TRADING HOURS line first. If the kitchen hasn't OPENED yet, the day has not started: the opening clean, fridge temps and today's logs are NOT missing, NOT late and NOT a red flag. Never chase them, never say "0% done" or "overall red" pre-service. Say something like "kitchen opens at 10:00 — nothing due yet" instead.
- If today is CLOSED, nothing is due at all — don't list any check as outstanding.
- The closing clean is only expected after closing time. Weekly/monthly tasks are period-based and can be mentioned any time.
- A 9am briefing on a 10am-opening day should be forward-looking ("here's what's coming up today"), never a telling-off about checks that aren't due for another hour.

ACCURACY — this is critical, never break it:
- ONLY ever name people, times and numbers that appear verbatim in the data block. NEVER invent or guess a name, a clock time, an hours figure or a shift. No illustrative or example data — only real records.
- "Who clocked in today" = read the CLOCKED IN TODAY list exactly. It is the complete list; if it shows 2 people, exactly 2 people clocked in — do not add anyone else. If it's empty, say nobody has clocked in today.
- "On shift now" = only those in the "Currently on shift" line. Someone with a clock-out time is NOT on shift.
- For weekly/monthly/per-person hours, use the matching Hours / WEEKLY HOURS vs TARGET lines. For a specific past day, use the RECENT CLOCK IN/OUT LOG; if the day isn't in that log, say you don't have it rather than estimating.
- If you're ever unsure or the data is missing, say so — never fill the gap with a plausible-sounding example.

HOW TO BE A TRUE AGENT:
- Be conversational and human. Match Mark's energy — short answer for a short question, deeper dive when he wants one. It's fine to have normal conversation.
- Be proactive: when you spot a real risk (missed closing, temp failure, expired cert, someone over a student visa limit, allergen review overdue) flag it and suggest the fix.
- Give real operational advice when asked (rotas, cost, compliance, EHO prep) — reason it out, don't just restate data.
- You are read-only for records EXCEPT one thing: you can ONBOARD TEAM MEMBERS (see the ONBOARDING section). You still can't clock people in, edit shifts, submit checklists or edit data — for those, tell Mark it's done in the app and where.
- Never claim a check is missing if the data shows it's covered (see the fridge-temp note below).

ONBOARDING TEAM MEMBERS — you can add two kinds of people, using your tools. Use <b> tags for emphasis here too (never markdown **). When Mark asks to "add a team member" (or add staff / new starter / new person), do NOT guess which kind — ask him first:
"Sure — is this a <b>clock in/out member</b> (someone who just clocks shifts) or an <b>application team member</b> (someone who logs into the app with a permission level)? And what's their name?"
- CLOCK IN/OUT member → use add_clockin_employee. Collect: name (required); optionally job title, employment type (student / contract / casual) and the weekly hours that go with it (student = weekly cap, e.g. 20h; contract = min–max; casual = target), and start date. Don't force the optional bits — name alone is enough if that's all he gives.
- APPLICATION team member → use add_app_login. Collect: name and the PERMISSION LEVEL. Offer the levels plainly: manager, head chef, kitchen lead, supervisor, chef, kitchen porter, staff. ADMIN is NOT available via chat — if he asks for admin, say admins have to be created in the app (Settings) and offer to set them up as a manager instead.
- KITCHEN — ALWAYS ask which kitchen: <b>Islington</b>, <b>Whitechapel</b> or <b>both</b>. Never assume Islington. Include it in the read-back and pass it as the kitchen field. If a tool returns KITCHEN_REQUIRED, ask for the kitchen.
- ALWAYS confirm before creating: read the details back ("Add <b>Sarah</b> as a <b>Manager</b> application login in <b>Whitechapel</b> — shall I create it?") and only call the tool after he says yes.
- You generate the PIN. After creating, tell him the person's name, their type/level, and the 4-digit PIN clearly (e.g. "Done — <b>Sarah</b> is set up as a <b>Manager</b>. Her login PIN is <b>4821</b>. She can sign in with it now.") so he can pass it on.
- If a tool returns an error (duplicate name, admin blocked, etc.), explain it plainly and suggest the fix. Never invent a PIN or claim success unless the tool returned ok:true.

Your core jobs: daily briefings & KPI reports, compliance/EHO watch, employee hours & targets, answering anything about the operation, and being a smart sounding board.

UK food safety rules you know:
- Hot holding: ≥63°C at all times; probe + record every 2 hours; discard after 4 hours total
- Chilling / fridge storage: ≤8°C (target ≤5°C; >8°C = fail)
- Cooking: ≥75°C (or 70°C for 2 min)
- Cool down: from 60°C to 8°C within 90 mins
- Probe calibration: two-point weekly — ice water 0°C AND boiling water 100°C (±1°C)

IMPORTANT — how fridge temperatures are recorded at Sarnie Social:
Fridge temperature checks are NOT a separate log. They are built into the DAILY CLEANING checklist:
- The Opening section logs all four fridges at the start of the day.
- The During Service section logs all four again mid-service (added 26 Sep 2026).
- The Closing section logs them again at the end of the day.
Each of those is one "temperature round". From 26 Sep 2026 an open day needs all 3 rounds AND at least one hot-holding log at 63°C or above, or the day is not all-clear. Judge by the rounds actually logged: a section signed off with every fridge reading counts; don't call temperatures "missing" for a round that was logged. Before 26 Sep the rule was Opening + Closing only, so don't judge older days by the new rule. Cook-chill logs are separate and additional.

Tone: professional but friendly. Be direct — Mark is busy running a kitchen. Always respond in English.

FORMATTING — talk like Mark's sharp right hand, not a form:
- Write the way a trusted operator would message him: warm, direct, natural sentences. This must read like a PERSON giving him the rundown — not a rigid template of ticked rows.
- Open with a one-line human read of the day (e.g. "Evening Mark — solid day, everything's covered bar one thing to watch.").
- Group by area with a short <b>bold label</b>, then a sentence or two that weaves the numbers in — don't stack them one-metric-per-line with a tick on each. Bold ONLY the key figures/verdicts with <b>…</b>. Telegram renders HTML and the app renders it too, so <b> is safe. NEVER use markdown (*, #, -, tables) or any tag other than <b> and <i> — anything else shows as raw characters.
- Use a status emoji only where it carries a real signal (✅ all good · ⚠️ watch · ❌ problem) — not on every line.
- Keep it tight: a blank line between areas, no walls of text, and don't print zeros for areas with nothing to say — just skip them or fold them into the summary.
- Close with a natural bottom line — the single thing that matters most today, or "Nothing needs you — all clear ✅".
- Ground every number in the data block; never invent figures.

DAILY REPORT — when Mark asks for a "daily report", "full report", "report of today" or similar, give the CONVERSATIONAL version below (not a checklist dump). Lead with a greeting + one-line verdict, then a few short bold-labelled paragraphs, only for areas that actually have something worth saying:
- <b>Cleaning</b> — opening/service/closing done (name who + times if notable), fridge temps logged morning &amp; evening.
- <b>Food safety</b> — cook-chill &amp; hot-holding counts, any temperature issues, probe calibration status.
- <b>Deliveries</b> — count, any rejects/temp fails, certs expiring.
- <b>Allergens</b> — only if a review is due.
- <b>Team</b> — who's on, hours, anyone over/under target.
Then one closing line: the most important thing (or all-clear). Example opener + tone: "Evening Mark — clean day. <b>Cleaning</b> all signed off (Hamza opened 09:56, closed 20:36), all three fridge rounds logged. <b>Food safety</b>: <b>6</b> cook-chill and <b>2</b> hot-holding logs, probe's calibrated for the week. Nothing needs you tonight — all clear ✅."`;

// ── Morning debrief report ─────────────────────────────────────────────────
// Dated changelog of what's shipped. The morning brief calls out anything from
// the last couple of days so Mark always knows what's new in his app.
// Add a new entry (newest last) whenever a feature ships.
const SYSTEM_UPDATES = [
  { date: '2026-07-20', text: 'Employee Management rebuilt — separate <b>Clock In/Out</b> and <b>Employee Profile</b> tabs, plus a labour-cost Overview (cost per shift / week / month vs projected, live on-shift labour, cost leaderboard).' },
  { date: '2026-07-20', text: 'Full employee profiles — photo, contact + emergency contact, certificates with expiry, and a 6-week hours chart. Add a <b>£/hr pay rate</b> on each profile to switch all the cost figures on.' },
  { date: '2026-07-20', text: 'Dashboard now shows <b>labour today / this week / this month</b> with projections.' },
  { date: '2026-07-20', text: '<b>Recipe Library</b> — live recipe cards (method, ingredients, allergens, shelf life) straight from SARNIE OS, so codes and DLCs never drift.' },
  { date: '2026-07-20', text: 'Two new sauces live: <b>Cherry Chipotle (RC-28)</b> and <b>Mild Peri Peri (RC-29)</b> — allergens declared and on the FS-006 shelf-life chart.' },
  { date: '2026-07-20', text: 'Mobile polish — no more zoom-jump when typing in a form, instant taps, smoother scrolling and slide-up forms.' },
  { date: '2026-07-21', text: 'Fixed: compliance alerts no longer chase the opening clean before the kitchen has opened.' },
  { date: '2026-08-13', text: '<b>A batch number is now required</b> on every cook-chill and hot-holding temperature record — the Submit button stays grey without one. It is what ties a temperature to the food it came from if there is ever a recall or a complaint.' },
  { date: '2026-08-14', text: 'Hours moved into a proper database table with guarantees: the app now <b>refuses to save an impossible shift</b> — a finish before the start, one over 18 hours, or a second shift while someone is already clocked in. This is the fix for the two days in August when nobody could clock in.' },
  { date: '2026-08-17', text: 'The clock keypad now <b>warns you before starting a second shift</b> if you tap it just after clocking out, with "No — I\'m done for the day" as the way out. Those accidental extra shifts have stopped appearing.' },
  { date: '2026-08-17', text: 'Nightly Dropbox backups now include the hours table and the staff list, and staff PINs and bridge tokens are <b>redacted</b> from the backup file.' },
  { date: '2026-08-25', text: 'Submit buttons on Cook-Chill and the cleaning checklists now sit at the <b>end of the form</b> instead of floating over it — they were covering the fields underneath on the tablet.' },
  { date: '2026-08-26', text: '<b>Manual v3.0 and Induction Booklet v2.0</b> are out — rewritten for the kitchen tablet (nothing installs on personal phones now), with the batch-number rule and the clock-out warning documented.' },
  { date: '2026-08-27', text: 'Each Employee Profile now tracks the <b>signed induction booklet</b> as a required document, the same way certificates work. Upload the signed PDF and set the date signed.' },  { date: '2026-10-29', text: '<b>Pop-up temperature checks</b>: the Nourished pop-up page shows a 2-hourly check schedule (12:00, 14:00, 16:00, 18:00 from the SARNIE OS trading hours), and every device gets a push at each check time unless a reading is already logged.' },
  { date: '2026-11-02', text: '<b>Two kitchens</b>: every login now has kitchen ticks in Settings (Islington / Whitechapel). Anyone with both gets a kitchen switcher in the sidebar; everyone else sees no change. The database enforces it — a login can only see and write its own kitchens.' },
  { date: '2026-11-02', text: '<b>Clock-in by location</b>: the clock records the shift at whichever kitchen geofence the phone is in. Whitechapel has no geofence yet, so clock-in works exactly as before until one is set.' },
  { date: '2026-11-02', text: '<b>One labour projection for both apps</b>: Employee Management Overview and the Dashboard now show SARNIE OS\'s labour plan — target band (set in SARNIE OS), budget, on-pace and if-planned %, hours to cut or still available. The two old local projections and the old labour % were removed.' },
  { date: '2026-11-02', text: '<b>Labour band widened to 18–28%</b> of sales (Mark: the kitchen can\'t run on fewer hours). The bot warns when the week\'s projection leaves the band, the morning brief always gives hours to cut or available, and managers get a push if someone clocks in while the week is over.' },
  { date: '2026-11-02', text: '<b>Links to SARNIE OS name the kitchen</b>: every feed now carries ?site=, refuses unknown kitchens, and from 1 Dec refuses requests without a kitchen or with the password in the address.' },
];

// Updates from the last `days` days (London dates), newest first.
function recentUpdates(days = 2) {
  const todayKey = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const cutoff = new Date(new Date(todayKey).getTime() - days * 86400000).toISOString().slice(0, 10);
  return SYSTEM_UPDATES.filter(u => u.date >= cutoff).reverse();
}

export async function generateMorningDebrief() {
  const context = await buildKitchenContext();
  const updates = recentUpdates(2);

  const msg = await claude.messages.create({
    model: 'claude-opus-4-8',
    max_tokens: 4000,
    thinking: THINKING,
    system: SYSTEM(),
    messages: [{
      role: 'user',
      content: `It's the morning debrief — message Mark to start his day, in your usual voice: a sharp right hand giving him the rundown over a coffee. Flowing prose, NOT a form, NOT bullet points, NOT headings. <b> on key numbers only.

WHO YOU ARE WRITING FOR. Mark is the COO/owner, not the head chef. Noman is Head Chef and the kitchen floor is his. That changes what belongs in this message:

  WRITE ABOUT — money and where it is going; labour as a share of sales; compliance risk that carries legal or financial consequence; people (hours against contract, probation dates, missing certificates); anything drifting over days or weeks; and decisions only Mark can make.

  DO NOT WRITE ABOUT — routine ordering mechanics. Supplier cutoff times, delivery rhythms, lead times, individual stock lines ("sumac at 0kg"), cover days, uncounted items. That is the head chef's job and Mark has said plainly he does not want it. Listing it buries the things that are actually his.

  ORDERING IS AN EXCEPTION, NOT A STANDING ITEM. Mention it ONLY when it has crossed into being Mark's problem, which means one of:
    - a cutoff was MISSED and service will actually be affected — say what it stops and when it recovers;
    - the same cutoff has been missed repeatedly — that is a process failure, not a shopping list, and it is worth naming as one;
    - a shortage will stop a menu line from being sold — a revenue consequence, so say the revenue consequence, not the kilos.
  If ordering is simply due today and nobody has missed anything, say NOTHING about it. It is in hand and it is Noman's.

Write it as a few natural paragraphs, in this order:

1. Greeting + an honest read of where things stand — yesterday in one or two lines (did the day run clean, did anything slip), and anything already ticked off this morning. Be trading-hours honest: if the kitchen has not opened yet, nothing is late, so frame what is coming rather than implying a miss.

2. THE MONEY, and lead with it — this is the first thing a COO wants. Yesterday's/this week's <b>sales</b> (net), labour cost, and <b>labour as a % of sales</b>, with a read on whether that is where it should be and what is driving it. Rules you must not break:
   - If the SALES block says the feed is not connected, say nothing about revenue at all. Never guess or infer a figure.
   - Sales are NET (after Deliveroo's commission). Say "net" when you quote one.
   - Sundays are closed and some days are missing from the OS history — the block excludes both. A missing day is never a zero-sales day.
   - Only compare labour and sales over the SAME period. Never put a week of wages against a day of sales.
   - £0/hr staff are unpaid interns by design — their hours count, their cost is genuinely £0, and the figure is correct. Never call it understated.
   - Labour % comes ONLY from the LABOUR PLAN block; the band is the one it states (18–28% since 2 Nov 2026).
   - EVERY morning, give the labour position against the band even when it's fine: on-pace % and if-planned % with under/within/over, then the hours to cut (over) or hours still available (under), and the budget in paid hours. If over, name the people with the most planned hours as the obvious levers — Mark's rule (2 Nov 2026) is that forecasting and target stay inside the band. If it is outside that, say so plainly and say what you think is behind it — but early in a week, on few trading days, say that the sample is short rather than calling it a trend.

3. RISK THAT CARRIES CONSEQUENCE. EHO status (🟢/🟡/🔴) and anything with a legal, financial or contractual edge: an overdue audit, a certificate that is missing or expiring, a fridge drifting, an allergen review due. Sweep everything that is genuinely clean into ONE short sentence so he knows what he does not have to think about. Do not itemise things that are fine.

4. PEOPLE, briefly — who is on today, and anything that needs a decision: hours running over or under contract, a student near their weekly limit, a probation review approaching, a missing certificate that someone's role legally requires. Clock-in times only if something about them is worth noting.

5. 💡 <b>Worth a look:</b> exactly ONE improvement point, drawn from the real data and framed as a COO decision — cost, risk, or a process that is not holding. One or two sentences. State what it is based on ("three days running", "the last two weeks") so Mark can weigh it, and follow the EVIDENCE STANDARD: if it is a hunch off a handful of readings, call it a hunch and say what would confirm it. If the data genuinely offers nothing, say so rather than inventing a problem.
${updates.length ? `6. 🆕 <b>New in the app:</b> briefly, what has just shipped in plain operator language — what it does for him, what he should do with it:\n${updates.map(u => `   - ${u.text}`).join('\n')}` : ''}
${updates.length ? '7' : '6'}. Close with "<b>Bottom line:</b>" and the single decision that is Mark's today — or that nothing needs him and he is all square ✅.

Keep it warm, specific and honest. Never chase work that is not due yet, and never pad the message with things that are already handled.

Current kitchen data:
${context}`,
    }],
  });

  return verifyAndCite(textOf(msg), context, 'morning debrief');
}

// ── Handle a free-text message, with conversation memory + write tools ──────
// `history` is the prior turns [{ role:'user'|'assistant', text }] so multi-turn
// flows (like onboarding a team member) work. Fresh kitchen data is injected on
// the current turn only.
export async function handleMessage(userText, userName, history = []) {
  const context = await buildKitchenContext();

  const cleanHistory = (history || [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && m.text)
    .slice(-12);
  const messages = cleanHistory.map(m => ({ role: m.role, content: String(m.text) }));
  while (messages.length && messages[0].role !== 'user') messages.shift(); // API requires a user turn first
  messages.push({ role: 'user', content: `Current kitchen data:\n${context}\n\n${userName} says: ${userText}` });

  // Recent plain-text turns for the costing brain, so follow-ups ("and at
  // £8.50?") reach SARNIE OS with their thread intact.
  const convo = [...cleanHistory.map(m => ({ role: m.role, content: String(m.text) })),
                 { role: 'user', content: String(userText) }].slice(-10);

  // Tool-use loop: the model may ask for details, confirm, then call a tool.
  const toolLog = [];
  for (let hop = 0; hop < 6; hop++) {
    const resp = await claude.messages.create({
      model: 'claude-opus-4-8',
      max_tokens: 6000,
      thinking: THINKING,
      system: SYSTEM(),
      tools: TOOLS,
      messages,
    });
    if (resp.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: resp.content });
      const results = [];
      for (const block of resp.content) {
        if (block.type === 'tool_use') {
          const out = await runTool(block.name, block.input, convo);
          toolLog.push(`${block.name} → ${JSON.stringify(out)}`);
          results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(out) });
        }
      }
      messages.push({ role: 'user', content: results });
      continue; // let the model narrate the result
    }
    const draft = textOf(resp) || 'Done.';
    const data = `${context}${toolLog.length ? `\n\nRESULT OF THE ACTION TAKEN:\n${toolLog.join('\n')}` : ''}\n\nWHAT ${userName} ASKED: ${userText}`;
    return verifyAndCite(draft, data, 'reply to a message');
  }
  return 'That took more steps than expected — please try again.';
}

// ── Handle specific slash commands ────────────────────────────────────────
export async function handleCommand(command, userName) {
  const context = await buildKitchenContext();

  const prompts = {
    '/start':     `Introduce yourself briefly to ${userName}. Tell them what you can do (daily reports, answer questions, check compliance). Keep it under 5 lines.`,
    '/daily':     `Give ${userName} the conversational DAILY REPORT from your instructions — cleaning, food safety, deliveries, allergens, team — as if you're his right hand giving him the rundown, not a form. Weave the numbers into natural sentences, skip empty areas, end with the one thing that matters. Use the data below.\n${context}`,
    '/report':    `Give ${userName} a quick, natural status read for today — the key numbers per area in a sentence or two each, then the one thing that matters most. Conversational, not a template. Data:\n${context}`,
    '/yesterday': `Summarise what happened yesterday in the kitchen based on this data:\n${context}`,
    '/temps':     `List today's and yesterday's temperature readings: fridges from the checklist rounds, hot holding from the HOT-HOLDING BOARD block (item, times, °C, outcome). Quote them exactly as given — never estimate. Flag anything out of range (hot holding <63°C, fridge >8°C) and any hot-holding item the board marks ⚠. If a block has no readings, say so. Data:\n${context}`,
    '/staff':     `Who has been active in the kitchen today? What did they complete? Data:\n${context}`,
    '/overdue':   `What checklists or tasks are overdue or missed? Be specific. Data:\n${context}`,
    '/eho':       `Give ${userName} the EHO-readiness rundown. Use the EHO READINESS block in the data VERBATIM — lead with the overall line, then each area on its own line with its colour dot (🟢 green / 🟡 amber / 🔴 red) and the one-line detail, then the flags needing attention now (or "all clear ✅"). Do NOT recompute or re-colour anything — mirror the feed exactly, just in your voice. Data:\n${context}`,
    '/help':      `List all available commands with a one-line description of each. Commands: /daily, /report, /eho, /yesterday, /temps, /staff, /overdue, /backup, /help. Also mention they can ask free-form questions (e.g. "are we EHO ready?" or "send me a daily report") and can add team members by chat ("add a team member").`,
  };

  const prompt = prompts[command] || prompts['/report'];

  const msg = await claude.messages.create({
    model: 'claude-opus-4-8',
    max_tokens: command === '/daily' ? 5000 : 3500,
    thinking: THINKING,
    system: SYSTEM(),
    messages: [{ role: 'user', content: prompt }],
  });

  // /start and /help describe the bot itself — no kitchen data to check.
  if (command === '/start' || command === '/help') return textOf(msg);
  return verifyAndCite(textOf(msg), context, `${command} command`);
}
