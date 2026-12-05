// B05-CONFLICT-01, exact #513. Run from scripts/ in the repository.
// Attach to two already authenticated, independent synthetic browser pages.
// No mutation through SQL, no HTTP interception, no launcher modification.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { Pool } from "pg";
import {
  createClient, evaluate, requireDom, poll, fill,
} from "../apps/web/scripts/browser-smoke.mjs";

const HEAD = "03db711435ec9b8e7fd01c9430d90e304cb49ac9";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const env = (name) => {
  const value = process.env[name];
  assert.ok(value, `Missing ${name}`);
  return value;
};
const uuid = (name) => {
  const value = env(name);
  assert.ok(UUID.test(value), `Invalid ${name}`);
  return value;
};
const js = JSON.stringify;
const dom = (selector) => `document.querySelector(${js(selector)})`;
const list = (selector) => `[...document.querySelectorAll(${js(selector)})]`;
const visible = (expression) => `(()=>{const e=${expression};return !!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility==='visible';})()`;

function config() {
  assert.equal(process.env.CI, "true", "CI=true required");
  assert.equal(process.env.B05_SYNTHETIC_ONLY, "1", "Explicit synthetic-only opt-in required");
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), HEAD,
    "Use the exact detached #513 source head");
  const origin = new URL(env("B05_ORIGIN"));
  assert.ok(origin.protocol === "http:" && origin.hostname === "127.0.0.1" && origin.port &&
    !origin.username && !origin.password && origin.pathname === "/" && !origin.search && !origin.hash,
    "Only explicit loopback HTTP origin is allowed");
  const databaseUrl = env("TEST_DATABASE_URL");
  const db = new URL(databaseUrl);
  assert.ok(["postgres:", "postgresql:"].includes(db.protocol) && db.hostname === "127.0.0.1" &&
    db.port && ["/cookie_ci", "/cookie_manual"].includes(db.pathname) && !db.search && !db.hash,
    "Requires dedicated loopback cookie_ci or cookie_manual (never a shared DB)");
  const endpoint = (name) => {
    const url = new URL(env(name));
    assert.ok(url.protocol === "ws:" && url.hostname === "127.0.0.1" && url.port &&
      /^\/devtools\/page\/[A-Za-z0-9_-]+$/.test(url.pathname) && !url.username && !url.password && !url.search && !url.hash,
      `Invalid loopback page endpoint: ${name}`);
    return url.href;
  };
  const ownerEndpoint = endpoint("B05_OWNER_CDP");
  const clientEndpoint = endpoint("B05_CLIENT_CDP");
  assert.notEqual(ownerEndpoint, clientEndpoint, "Separate authenticated pages required");
  const tenant = uuid("B05_TENANT_ID"), original = uuid("B05_ORIGINAL_ID"), blocker = uuid("B05_BLOCKER_ID");
  assert.notEqual(original, blocker);
  const date = env("B05_DATE"), target = env("B05_TARGET_UTC");
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(date + "T00:00:00Z").toISOString().slice(0, 10), date);
  assert.match(target, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
  assert.equal(new Date(target).toISOString(), target);
  assert.ok(Date.parse(target) > Date.now(), "Future synthetic target required");
  return { origin: origin.origin, databaseUrl, ownerEndpoint, clientEndpoint, tenant, original, blocker, date, target };
}

// Passive observation only: store method/path/status, never headers or tokens.
function observe(cdp, origin, allowed) {
  const records = [];
  const pending = new Map();
  cdp.onEvent("Network.requestWillBeSent", ({ requestId, request }) => {
    const url = new URL(request.url);
    if (url.origin !== origin || !allowed.has(url.pathname)) return;
    const item = { requestId, method: request.method, path: url.pathname, finished: false };
    if (request.method === "POST" && request.postData) {
      try { item.newStartAt = JSON.parse(request.postData).newStartAt; } catch { /* not a move command */ }
    }
    records.push(item);
    pending.set(requestId, item);
  });
  cdp.onEvent("Network.responseReceived", ({ requestId, response }) => {
    const item = pending.get(requestId);
    if (item) item.status = response.status;
  });
  cdp.onEvent("Network.loadingFinished", ({ requestId }) => {
    const item = pending.get(requestId);
    if (item) item.finished = true;
  });
  return {
    records,
    matching: (method, path, offset = 0) => records.slice(offset).filter(r => r.method === method && r.path === path),
    async body(item) {
      await poll("observed HTTP response complete", () => item.finished);
      const result = await cdp.send("Network.getResponseBody", { requestId: item.requestId });
      return JSON.parse(result.base64Encoded ? Buffer.from(result.body, "base64").toString("utf8") : result.body);
    },
  };
}

async function press(cdp, scope, label) {
  const expression = `${list(scope + " button")}.find(b=>b.textContent.trim()===${js(label)}&&!b.disabled&&b.getClientRects().length)`;
  await requireDom(cdp, label, expression);
  assert.equal(await evaluate(cdp, `(()=>{const b=${expression};if(!b)return false;b.scrollIntoView({block:'nearest'});b.click();return true;})()`), true);
}
async function attach(endpoint, origin) {
  const cdp = createClient(endpoint);
  try {
    await cdp.ready;
    assert.equal(await evaluate(cdp, "location.origin"), origin, "Page must belong to the specified isolated runtime");
    await cdp.send("Network.enable");
    return cdp;
  } catch (error) { cdp.close(); throw error; }
}

async function main() {
  const c = config();
  const pool = new Pool({ connectionString: c.databaseUrl, max: 1, options: "-c default_transaction_read_only=on" });
  let owner, client;
  try {
    assert.equal((await pool.query("SHOW transaction_read_only")).rows[0].transaction_read_only, "on");
    const bookings = async () => (await pool.query(
      "SELECT to_jsonb(b) AS snapshot FROM cookie_booking.bookings b WHERE tenant_id=$1::uuid ORDER BY id", [c.tenant],
    )).rows.map(r => r.snapshot);
    const effects = async () => (await pool.query(`SELECT
      (SELECT count(*)::int FROM cookie_booking.time_change_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits,
      (SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.reschedule') AS receipts,
      (SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.rescheduled' AND payload->>'bookingId'=$2::text) AS events`, [c.tenant, c.original])).rows[0];
    const baseline = await bookings();
    assert.equal(baseline.length, 2, "Start with exactly two synthetic bookings in this tenant");
    const a = baseline.find(b => b.id === c.original), b = baseline.find(b => b.id === c.blocker);
    assert.ok(a && b, "Both prepared booking IDs must exist");
    for (const row of [a,b]) {
      assert.equal(row.status, "Confirmed");
      assert.ok(Date.parse(row.start_at) > Date.now());
    }
    for (const field of ["tenant_id", "location_id", "staff_id", "service_id"]) assert.equal(a[field], b[field], `Same ${field} required`);
    const targetMs = Date.parse(c.target);
    const durationMs = (a.service_duration_minutes_snapshot + a.post_service_buffer_minutes_snapshot) * 60000;
    assert.ok(Number.isFinite(durationMs) && durationMs > 0);
    assert.ok(baseline.every(row => targetMs >= Date.parse(row.occupied_until) || targetMs + durationMs <= Date.parse(row.start_at)), "Target must initially be free of both prepared visits");
    const effectsBefore = await effects();
    owner = await attach(c.ownerEndpoint, c.origin);
    client = await attach(c.clientEndpoint, c.origin);
    await requireDom(owner, "verified owner", dom(".real-owner-nav"));
    await requireDom(client, "verified client review", `${dom('[aria-label="Клиентский вход staging"] h1')}?.innerText==='Вход клиента подтверждён' && !${dom(".real-owner-nav")}`);
    const api = `/v1/organizations/${c.tenant}`;
    const calendarPath = api + "/owner-calendar", movePath = calendarPath + "/" + c.original + "/reschedule", slotsPath = movePath + "/slots";
    const createPath = api + "/staging-customer-bookings";
    const onet = observe(owner, c.origin, new Set([calendarPath, movePath, slotsPath]));
    const cnet = observe(client, c.origin, new Set([createPath]));
    const rootSel = `.owner-booking-detail[data-booking-id="${c.original}"]`;
    const root = dom(rootSel);
    const calendar = ".owner-calendar";
    const branchSel = calendar + " select";
    const dateSel = calendar + " input[type=date]";
    const branch = dom(branchSel), dateInput = dom(dateSel);
    const nav = `${list('.real-owner-nav button[data-screen="calendar"]')}.find(b=>!b.disabled&&b.getClientRects().length)`;
    await requireDom(owner, "calendar navigation", nav);
    await evaluate(owner, `(${nav}).click()`);
    await requireDom(owner, "calendar branch options", `${branch}?.options.length>0 && !${branch}.disabled`);
    if (await evaluate(owner, `${branch}.value`) !== a.location_id) await fill(owner, branchSel, a.location_id, "change");
    await requireDom(owner, "selected branch", `${branch}?.value===${js(a.location_id)} && ${dateInput}?.disabled===false`);
    await press(owner, calendar + ' [data-component="Segment"]', "День");
    await requireDom(owner, "day selection enabled", `${dateInput}?.disabled===false`);
    await fill(owner, dateSel, c.date, "change");
    await requireDom(owner, "both original and blocker displayed", `${dateInput}?.value===${js(c.date)} && ${root}?.querySelector('button[aria-expanded=false]')?.disabled===false && !!${dom(`.owner-booking-detail[data-booking-id="${c.blocker}"]`)}`);
    await press(owner, rootSel, "Подробнее");
    const readDetail = () => evaluate(owner, `(()=>{const d=${root}?.querySelector('dl');return d?Object.fromEntries([...d.querySelectorAll('dt')].map(x=>[x.textContent,x.nextElementSibling?.textContent])):null;})()`);
    await requireDom(owner, "original detail loaded", `${root}?.querySelector('dl') && ${root}.innerText.includes('Подтверждена')`);
    const originalDetail = await readDetail();
    assert.equal(originalDetail["Номер записи"], c.original);
    assert.equal(originalDetail["Статус"], "Подтверждена");

    // A: an already occupied slot must be absent in real server data and UI.
    const beforeSlots = onet.records.length;
    await press(owner, rootSel, "Перенести время");
    await poll("real owner slot GET", () => onet.matching("GET", slotsPath, beforeSlots).find(r=>r.status===200&&r.finished));
    const slotResponse = onet.matching("GET", slotsPath, beforeSlots);
    assert.equal(slotResponse.length, 1);
    const available = await onet.body(slotResponse[0]);
    assert.equal(available.localDate, c.date);
    assert.ok(Array.isArray(available.slots) && available.slots.length > 0);
    const dates = new Intl.DateTimeFormat("en-CA", { timeZone: available.timeZone, year:"numeric", month:"2-digit", day:"2-digit" });
    const localDate = (value) => {
      const parts = Object.fromEntries(dates.formatToParts(new Date(value)).map(x=>[x.type,x.value]));
      return `${parts.year}-${parts.month}-${parts.day}`;
    };
    for (const value of [a.start_at, b.start_at, c.target]) assert.equal(localDate(value), c.date);
    const starts = available.slots.map(s=>s.startAt);
    assert.ok(!starts.includes(new Date(b.start_at).toISOString()), "Occupied B must not be offered by server");
    assert.ok(available.slots.every(s=>Date.parse(s.startAt) >= Date.parse(b.occupied_until) || Date.parse(s.startAt)+durationMs <= Date.parse(b.start_at)), "No overlapping interval with B may be offered");
    assert.ok(starts.includes(c.target), "The target for case B must initially be offered");
    const slotSel = rootSel + " .owner-calendar-move button[data-slot-start]";
    const visibleStarts = starts.filter(start=>start!==new Date(a.start_at).toISOString());
    await requireDom(owner, "owner options match real response", `${list(slotSel)}.map(o=>o.dataset.slotStart).sort().join('|')===${js([...visibleStarts].sort().join('|'))}`);
    assert.equal(onet.matching("POST", movePath).length, 0);
    assert.deepEqual(await bookings(), baseline);
    assert.deepEqual(await effects(), effectsBefore);
    console.log("PASS B05-CONFLICT-A: occupied interval absent from live slots and UI; no POST; original unchanged.");

    // B: choose a real free slot, then a normal client books it before confirmation.
    await evaluate(owner, dom(slotSel+"[data-slot-start="+js(c.target)+"]")+".click()");
    await press(owner, rootSel, "Проверить новое время");
    const confirm = `${list(rootSel+" button")}.find(b=>b.textContent.trim()==='Подтвердить перенос'&&!b.disabled&&b.getClientRects().length)`;
    await requireDom(owner, "owner confirmation prepared", confirm);
    assert.equal(onet.matching("POST", movePath).length, 0);
    const panel = '[aria-label="Клиентская витрина staging"]';
    const review = dom(panel + " .customer-choice-summary");
    const localTime = new Intl.DateTimeFormat("en-GB", { timeZone: available.timeZone, hour:"2-digit", minute:"2-digit", hourCycle:"h23" }).format(new Date(c.target));
    await requireDom(client, "client review of identical target (no reservation)", `${review}?.innerText.includes(${js(c.date+" · "+localTime)}) && ${review}?.innerText.includes('Время не забронировано')`);
    await press(client, panel, "Записаться");
    await poll("actual client create HTTP 201", ()=>cnet.matching("POST",createPath).find(r=>r.status===201&&r.finished));
    await requireDom(client, "client sees confirmed booking", `${dom(panel)}?.innerText.includes('Создание записи подтверждено')`);
    assert.equal(cnet.matching("POST",createPath).length,1);
    const afterClient = await bookings();
    assert.equal(afterClient.length,3);
    const added = afterClient.filter(row=>!baseline.some(old=>old.id===row.id));
    assert.equal(added.length,1);
    const occupied = added[0];
    assert.equal(occupied.status,"Confirmed");
    for (const field of ["tenant_id","location_id","staff_id","service_id"]) assert.equal(occupied[field],a[field]);
    assert.equal(new Date(occupied.start_at).toISOString(),c.target);
    assert.deepEqual(afterClient.filter(row=>row.id!==occupied.id),baseline,"Client booking must not change A or B");
    assert.deepEqual(await effects(),effectsBefore);
    // Do NOT refresh the owner's prepared confirmation or force a disabled action.
    await requireDom(owner,"original confirmation still available",confirm);
    const postOffset = onet.records.length;
    await press(owner, rootSel, "Подтвердить перенос");
    try { await poll("real conflict response",()=>onet.matching("POST",movePath,postOffset).find(r=>r.status!==undefined)); }
    catch (e) {
      console.error("CONFLICT OBSERVED", JSON.stringify(onet.records.slice(postOffset).map(r=>({method:r.method,status:r.status,finished:r.finished}))));
      console.error("CONFLICT STATE", await evaluate(owner, `(()=>{const root=${root};return {pending:!!root?.innerText.includes("Подтвердить перенос"), unknown:!!root?.innerText.includes("неизвестен"), feedback:document.querySelector(".owner-calendar")?.innerText.includes("Перенос не выполнен.")}})()`));
      throw e;
    }
    const moves = onet.matching("POST",movePath,postOffset);
    assert.equal(moves.length,1);
    assert.equal(moves[0].status,409,"Expected real occupied-slot HTTP 409, not an auth or network error");
    const submittedTime = moves[0].newStartAt ?? JSON.parse((await owner.send(
      "Network.getRequestPostData", { requestId: moves[0].requestId },
    )).postData).newStartAt;
    assert.equal(submittedTime,c.target,"The submitted time must be the selected server-provided instant");
    // The application handles HTTP 409 without reading the body; CDP may
    // record responseReceived but no loadingFinished when that body is abandoned.
    // Prove occupancy independently from the client receipt, DB and fresh GET.
    console.log("OBSERVED B05-CONFLICT-B HTTP 409 after the real client booking");
    await poll("fresh calendar GET after conflict",()=>onet.matching("GET",calendarPath,postOffset).some(r=>r.status===200&&r.finished));
    await requireDom(owner,"calendar reloaded with original visit",`${root}?.querySelector('button[aria-expanded=false]')?.disabled===false && ${root}?.closest('.schedule-summary')?.querySelector('.status-pill')?.textContent==='Подтверждена'`);
    // Check durable, visible feedback before reopening the card. Do not pass a
    // conflict that only appears in logs or an unmounted component.
    const failureText = "Перенос не выполнен. Запись или свободный интервал изменились.";
    const conflictNotice = `${list(".owner-calendar p, .owner-calendar [role=status], .owner-calendar [role=alert]")}.find(e=>e.textContent.includes(${js(failureText)})&&e.getClientRects().length&&getComputedStyle(e).visibility==='visible')`;
    let visibleConflict = false;
    try { await requireDom(owner,"visible conflict feedback after refresh",visible(conflictNotice)); visibleConflict=true; } catch { /* Report separately after durable-state checks. */ }
    assert.equal(await evaluate(owner,`${dom(calendar)}?.innerText.includes('Перенос подтверждён сервером')`),false);
    assert.equal(await evaluate(owner,`${dom(calendar)}?.innerText.includes('Повторить исходный перенос')`),false);
    await press(owner, rootSel, "Подробнее");
    await requireDom(owner,"fresh original detail after conflict",`${root}?.querySelector('dl')`);
    assert.deepEqual(await readDetail(),originalDetail,"Original visible detail must be unchanged");
    const refreshSlotsOffset = onet.records.length;
    await press(owner, rootSel, "Перенести время");
    await poll("new owner slots after refusal",()=>onet.matching("GET",slotsPath,refreshSlotsOffset).some(r=>r.status===200&&r.finished));
    const freshSlots = onet.matching("GET",slotsPath,refreshSlotsOffset);
    assert.equal(freshSlots.length,1);
    const refreshed = await onet.body(freshSlots[0]);
    assert.equal(refreshed.localDate,c.date);
    assert.equal(refreshed.timeZone,available.timeZone);
    assert.ok(Array.isArray(refreshed.slots)&&refreshed.slots.length>0);
    assert.ok(refreshed.slots.every(s=>Date.parse(s.startAt)>=Date.parse(occupied.occupied_until)||Date.parse(s.startAt)+durationMs<=Date.parse(occupied.start_at)),"Newly occupied interval must be excluded on fresh read");
    await requireDom(owner,"updated UI options after conflict",`${list(slotSel+" option")}.filter(o=>o.value).map(o=>o.value).join('|')===${js(refreshed.slots.map(s=>s.startAt).join('|'))}`);
    assert.deepEqual(await bookings(),afterClient,"All three persisted rows must remain unchanged by refused move");
    assert.deepEqual(await effects(),effectsBefore,"No new move audit/receipt/outbox for rejected command");
    await pause(500);
    assert.equal(onet.matching("POST",movePath).length,1,"No automatic repeat POST during the scenario and observation window");
    assert.equal(cnet.matching("POST",createPath).length,1);
    assert.deepEqual(await bookings(),afterClient);
    assert.deepEqual(await effects(),effectsBefore);
    console.log("PASS B05-CONFLICT-B/DB: actual 409, original and blockers unchanged, no new move effects or repeat POST.");
    assert.equal(visibleConflict,true,"B05-CONFLICT-B/UI: conflict feedback was not visible after calendar refresh");
    console.log("PASS B05-CONFLICT-B/UI: visible conflict feedback and original confirmed detail.");
    console.log("PASS B05-CONFLICT-01");
  } finally {
    owner?.close(); client?.close(); await pool.end();
  }
}

main().catch(error=>{
  // Assertion/checkpoint diagnostics; never dump a raw network response or connection URL.
  const message = error instanceof assert.AssertionError || /^Timeout: /.test(error.message)
    ? error.message : error.name;
  console.error("B05-CONFLICT-01 FAILED: " + message);
  process.exitCode=1;
});
