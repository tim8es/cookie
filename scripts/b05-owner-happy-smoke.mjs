// Only called by the disposable verify-demo launcher. No intercepted HTTP.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { Pool } from "pg";
import { evaluate, fill, poll, requireDom, checkWidth } from "../apps/web/scripts/browser-smoke.mjs";

export async function verifyB05Happy(cdp, origin, databaseUrl, tenantId, example, pressButton, setPhase) {
  assert.ok(example, "B05-HAPPY-01 requires the disposable seeded demo");
  const db = new URL(databaseUrl);
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/cookie_manual");
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const path = "/v1/organizations/" + tenantId + "/owner-calendar";
  const requests = [];
  const calendarReads = [];
  // Passive CDP observation: do not replace fetch, enable Fetch interception,
  // modify responses, or issue mutation requests from the test itself.
  cdp.onEvent("Network.requestWillBeSent", ({ requestId, request }) => {
    const url = new URL(request.url);
    if (url.origin === origin && request.method === "POST" &&
        url.pathname.startsWith(path + "/") && /\/(reschedule|cancel)$/.test(url.pathname)) {
      requests.push({ requestId, path: url.pathname, statuses: [] });
    }
  });
  cdp.onEvent("Network.responseReceived", ({ requestId, response }) => {
    const url = new URL(response.url);
    if (url.origin !== origin) return;
    for (const request of requests.filter((entry) => entry.requestId === requestId && entry.path === url.pathname)) {
      request.statuses.push(response.status);
    }
    if (url.pathname === path && response.status === 200) calendarReads.push(requestId);
  });

  const fixtures = [
    { width: 375, height: 812, start: "07:00", move: "09:00" },
    { width: 1280, height: 800, start: "11:00", move: "13:00" },
  ].map((fixture) => ({ ...fixture, id: randomUUID(), customerId: randomUUID() }));
  const at = (time) => new Date(example.date + "T" + time + ":00.000Z");
  const plusHour = (date) => new Date(date.getTime() + 60 * 60000);
  const read = async (id) => {
    const result = await pool.query(`SELECT id::text, tenant_id::text, customer_id::text,
      staff_id::text, location_id::text, service_id::text, status,
      start_at, end_at, occupied_until, cancelled_at,
      service_duration_minutes_snapshot, post_service_buffer_minutes_snapshot,
      price_kopecks_snapshot::text AS price
      FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid`, [tenantId, id]);
    assert.equal(result.rowCount, 1, "Expected exactly one persisted Booking");
    return result.rows[0];
  };
  const effects = async (id) => (await pool.query(`SELECT
    (SELECT count(*)::int FROM cookie_booking.time_change_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS moves,
    (SELECT count(*)::int FROM cookie_booking.booking_state_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS cancels,
    (SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.reschedule') AS move_receipts,
    (SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.cancel') AS cancel_receipts,
    (SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.rescheduled' AND payload->>'bookingId'=$2::text) AS move_events,
    (SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.cancelled' AND payload->>'bookingId'=$2::text) AS cancel_events`,
    [tenantId, id])).rows[0];
  const expectedEffects = (moves, cancels) => ({ moves, cancels, move_receipts: moves,
    cancel_receipts: cancels, move_events: moves, cancel_events: cancels });
  const countBookings = async () => (await pool.query(
    "SELECT count(*)::int AS count FROM cookie_booking.bookings WHERE tenant_id=$1::uuid", [tenantId])).rows[0].count;
  const matching = (id, operation) => requests.filter((r) => r.path === path + "/" + id + "/" + operation);
  const oneSuccess = (id, operation) => {
    const sent = matching(id, operation);
    assert.equal(sent.length, 1, operation + ": exactly one POST");
    assert.deepEqual(sent[0].statuses, [200], operation + ": first POST must receive HTTP 200");
  };
  const awaitSuccess = async (id, operation, beforeReads) => {
    await poll(operation + " original HTTP 200", () => matching(id, operation).some((r) => r.statuses.includes(200)));
    oneSuccess(id, operation);
    await poll(operation + " refreshed calendar HTTP 200", () => calendarReads.length > beforeReads);
  };

  try {
    setPhase("seed two isolated visits");
    assert.equal(await countBookings(), 0, "Fresh disposable demo required");
    // Existing demo seed publishes a Moscow 10:00–18:00 shift with a 60-minute
    // service. Reuse the persisted-booking fixture pattern from real-owner smoke.
    // The two fixtures occupy different times; no conflict case is exercised.
    for (const fixture of fixtures) {
      await pool.query("INSERT INTO cookie_customers.customers(tenant_id,id) VALUES($1,$2)", [tenantId, fixture.customerId]);
      await pool.query(`INSERT INTO cookie_booking.bookings (tenant_id,id,customer_id,staff_id,location_id,service_id,status,
        start_at,end_at,occupied_until,service_duration_minutes_snapshot,post_service_buffer_minutes_snapshot,price_kopecks_snapshot)
        VALUES($1,$2,$3,$4,$5,$6,'Confirmed',$7::timestamptz,$7::timestamptz+interval '60 minutes',
        $7::timestamptz+interval '60 minutes',60,0,$8)`,
        [tenantId, fixture.id, fixture.customerId, example.staffId, example.locationId, example.serviceId, at(fixture.start), example.price]);
      assert.deepEqual(await effects(fixture.id), expectedEffects(0, 0));
    }
    assert.equal(await countBookings(), fixtures.length);
    await pressButton(cdp, "Календарь");
    await requireDom(cdp, "B05 branch ready", "document.querySelector('.owner-calendar select')?.value===" + JSON.stringify(example.locationId) + " && document.querySelector('.owner-calendar input[type=date]')?.disabled===false");
    await fill(cdp, ".owner-calendar input[type=date]", example.date, "change");
    for (const fixture of fixtures) {
      const { id, width, height } = fixture;
      setPhase(width + "x" + height + " open confirmed visit");
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      const scope = '.owner-booking-detail[data-booking-id="' + id + '"]';
      const root = "document.querySelector(" + JSON.stringify(scope) + ")";
      const row = root + "?.closest('.schedule-summary')";
      const visibleRow = async (status, start) => {
        const expected = JSON.stringify([start.toISOString(), plusHour(start).toISOString()]);
        await requireDom(cdp, "B05 visible persisted row " + status, `(()=>{
          const row=${row}; if(!row?.getClientRects().length)return false;
          const fmt=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'});
          const interval=${expected}.map(value=>fmt.format(new Date(value))).join(' — ');
          return row.querySelector('.status-pill')?.textContent.trim()===${JSON.stringify(status)} &&
            [...row.querySelectorAll('p')].some(p=>p.textContent.trim()===interval);
        })()`);
      };
      const click = async (selector, description) => {
        await requireDom(cdp, description, `(()=>{const b=${selector};return b?.getClientRects().length&&!b.disabled})()`);
        assert.equal(await evaluate(cdp, `(()=>{const b=${selector};if(!b||b.disabled||!b.getClientRects().length)return false;b.scrollIntoView({block:'nearest'});b.click();return true})()`), true);
      };
      const action = (label) => click(`[...(${root}?.querySelectorAll('button')??[])].find(b=>b.textContent.trim()===${JSON.stringify(label)})`, label);
      const open = () => click(root + "?.querySelector('button[aria-expanded=false]')", "B05 open details");
      const detailFields = async (status, start) => {
        await requireDom(cdp, "B05 fresh visible detail " + status, `(()=>{
          const dl=${root}?.querySelector('dl');if(!dl?.getClientRects().length)return false;
          const fmt=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'});
          const fields={${JSON.stringify("Номер записи")}:${JSON.stringify(id)},${JSON.stringify("Статус")}:${JSON.stringify(status)},
            ${JSON.stringify("Начало")}:fmt.format(new Date(${JSON.stringify(start.toISOString())})),
            ${JSON.stringify("Стоимость записи")}:new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB'}).format(${Number(example.price)}/100)};
          return Object.entries(fields).every(([name,value])=>[...dl.querySelectorAll('dt')].some(dt=>dt.textContent===name&&dt.nextElementSibling?.textContent===value));
        })()`);
      };
      const unlocked = () => requireDom(cdp, "B05 navigation unlocked", "!document.querySelector('.owner-operation-navigation-notice') && document.querySelector('.owner-calendar input[type=date]')?.disabled===false && document.querySelector('.owner-calendar select')?.disabled===false");
      const before = await read(id);
      assert.equal(before.status, "Confirmed");
      assert.equal(before.id, id);
      assert.equal(before.customer_id, fixture.customerId);
      assert.equal(before.staff_id, example.staffId);
      assert.equal(before.location_id, example.locationId);
      assert.equal(before.service_id, example.serviceId);
      assert.equal(before.price, example.price);
      assert.deepEqual(before.start_at, at(fixture.start));
      await visibleRow("Подтверждена", before.start_at);
      await open();
      await detailFields("Подтверждена", before.start_at);
      setPhase(width + "x" + height + " ordinary reschedule");
      await action("Перенести время");
      const movedStart = at(fixture.move);
      const slot = scope + " .owner-calendar-move button[data-slot-start="+JSON.stringify(movedStart.toISOString())+"]";
      await requireDom(cdp, "B05 server-provided free time", "document.querySelector("+JSON.stringify(slot)+")?.getAttribute('aria-disabled')==='false'");
      await evaluate(cdp, "document.querySelector("+JSON.stringify(slot)+").click()");
      await action("Проверить новое время");
      await requireDom(cdp, "B05 explicit move confirmation", root + "?.innerText.includes('исходная стоимость сохранятся')");
      assert.equal(matching(id, "reschedule").length, 0, "No move before confirmation");
      assert.deepEqual(await read(id), before);
      let beforeReads = calendarReads.length;
      await action("Подтвердить перенос");
      await awaitSuccess(id, "reschedule", beforeReads);
      await visibleRow("Подтверждена", movedStart);
      await unlocked();
      const moved = await read(id);
      assert.deepEqual(moved, { ...before, start_at: movedStart, end_at: plusHour(movedStart), occupied_until: plusHour(movedStart) });
      assert.deepEqual(await effects(id), expectedEffects(1, 0));
      await open();
      await detailFields("Подтверждена", movedStart);
      await checkWidth(cdp, "B05 moved detail " + width);
      setPhase(width + "x" + height + " ordinary cancellation");
      await action("Отменить запись");
      await requireDom(cdp, "B05 explicit cancel confirmation", root + "?.innerText.includes('Отменить подтверждённую запись для клиента?')");
      assert.equal(matching(id, "cancel").length, 0, "No cancellation before confirmation");
      assert.deepEqual(await read(id), moved);
      beforeReads = calendarReads.length;
      await action("Подтвердить отмену");
      await awaitSuccess(id, "cancel", beforeReads);
      await visibleRow("Отменена салоном", movedStart);
      await unlocked();
      const cancelled = await read(id);
      assert.ok(cancelled.cancelled_at instanceof Date, "Cancellation timestamp persisted");
      assert.deepEqual(cancelled, { ...moved, status: "CancelledByBusiness", cancelled_at: cancelled.cancelled_at });
      assert.deepEqual(await effects(id), expectedEffects(1, 1));
      await open();
      await detailFields("Отменена салоном", movedStart);
      await requireDom(cdp, "B05 cancelled detail has no mutation/retry action", `!([...(${root}?.querySelectorAll('button')??[])].some(b=>['Перенести время','Отменить запись','Повторить исходный перенос','Повторить исходную отмену'].includes(b.textContent.trim())))`);
      await checkWidth(cdp, "B05 cancelled detail " + width);
      fixture.final = cancelled;
      console.log("B05-HAPPY-01 " + width + "x" + height + ": UI + HTTP + DB assertions complete");
    }
    // Observe through both full journeys and a bounded final settling window.
    // This proves no repeat POST during the observed scenario, not forever.
    setPhase("final request and persistence checks");
    await pause(500);
    for (const fixture of fixtures) {
      oneSuccess(fixture.id, "reschedule");
      oneSuccess(fixture.id, "cancel");
      assert.deepEqual(await read(fixture.id), fixture.final);
      assert.deepEqual(await effects(fixture.id), expectedEffects(1, 1));
    }
    assert.equal(requests.length, 4, "Only the four confirmed owner mutations are allowed");
    assert.equal(await countBookings(), fixtures.length, "No replacement or duplicate Booking");
    console.log("PASS B05-HAPPY-01: 375x812 + 1280x800; four first-attempt HTTP 200 mutations; unchanged identity/snapshots; one audit/receipt/outbox per operation; no repeated POST.");
  } finally {
    await pool.end();
  }
}
