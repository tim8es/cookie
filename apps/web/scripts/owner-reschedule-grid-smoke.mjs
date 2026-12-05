// Used by the existing isolated real-owner browser smoke only.
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { evaluate, poll, requireDom } from "./browser-smoke.mjs";

export async function verifyOwnerRescheduleGrid(cdp, { origin, tenantId, bookingId, locationId, date, ownerEditRoot, startMove }) {
  const path = `/v1/organizations/${tenantId}/owner-calendar/${bookingId}/reschedule`;
  const slotsPath = path + "/slots";
  const expectedOrigin = new URL(origin).origin;
  const grid = `(${ownerEditRoot})?.querySelector('.owner-reschedule-presentation')`;
  const dateButton = day => `(${grid})?.querySelector(${JSON.stringify(`button[data-date="${day}"]`)})`;
  const slotButton = id => `(${grid})?.querySelector(${JSON.stringify(`button[data-slot-start="${id}"]`)})`;
  const monthButton = label => `(${grid})?.querySelector(${JSON.stringify(`button[aria-label="${label}"]`)})`;
  const ids = () => evaluate(cdp, `Array.from((${grid})?.querySelectorAll('button[data-slot-start]')??[],b=>b.dataset.slotStart).sort()`);
  const click = async expression => {
    assert.equal(await evaluate(cdp, `(()=>{const b=${expression};if(!b||b.disabled||b.getAttribute('aria-disabled')==='true'||!b.getClientRects().length)return false;b.click();return true})()`), true, "Missing operable reschedule grid control");
  };
  const settle = async () => {
    await evaluate(cdp, "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
    await pause(300); // bounded observation, also exceeds the existing calendar debounce
  };
  const requests = [];
  let posts = 0;
  cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
    const url = new URL(request.url);
    if (url.origin !== expectedOrigin) return;
    if (request.method === "GET" && url.pathname === slotsPath) requests.push({ date: url.searchParams.get("localDate"), location: url.searchParams.get("locationId") });
    if (request.method === "POST" && url.pathname === path) posts++;
  });
  const oneRead = async (before, day) => {
    await poll("selected date slots request", () => requests.length > before);
    await settle();
    assert.deepEqual(requests.slice(before), [{ date: day, location: locationId }]);
  };
  const zeroReads = async (before, label) => {
    await settle();
    assert.equal(requests.length, before, label);
  };
  const assertNoPost = async () => {
    await settle();
    assert.equal(posts, 0, "Grid selection/preparation must not submit a mutation");
  };
  const neighbor = new Date(date + "T00:00:00Z");
  neighbor.setUTCDate(neighbor.getUTCDate() + (neighbor.getUTCDate() === 1 ? 1 : -1));
  const other = neighbor.toISOString().slice(0, 10);
  assert.equal(other.slice(0, 7), date.slice(0, 7), "Adjacent fixture date must be in the same month");

  // Capture genuine authorized slot responses; only one wrong-date body is injected.
  // The second GET really reaches PostgreSQL/API. No second in-flight UI selection
  // is forced through the busy guard. This tests stale response content, not a race.
  await evaluate(cdp, `(()=>{const send=window.fetch;const p=${JSON.stringify(slotsPath)};const initial=${JSON.stringify(date)};const other=${JSON.stringify(other)};
    const m={first:null,last:null,held:false,injected:0,release:null,restore:()=>{window.fetch=send}};
    window.__kukiGridRead=m;
    window.fetch=async function(input,init){const u=new URL(String(input),location.href);const reply=await send.call(window,input,init);
      if(u.origin!==location.origin||u.pathname!==p||init?.method!=='GET'||reply.status!==200)return reply;
      const day=u.searchParams.get('localDate');const body=await reply.clone().json();
      if(day===initial){if(!m.first)m.first=body;m.last=body;}
      if(day===other&&m.first&&m.injected===0){await new Promise(done=>{m.release=done;m.held=true});m.injected++;return Response.json(m.first,{status:200});}
      return reply;
    };})()`);
  let serverIds;
  try {
    await startMove();
    await requireDom(cdp,"stage2 grid loaded for original date",`!!(${grid})&&(${dateButton(date)})?.getAttribute('aria-pressed')==='true'&&window.__kukiGridRead?.first!==null&&(${grid})?.querySelectorAll('button[data-slot-start]').length>0`);
    await oneRead(0, date);
    const first = await evaluate(cdp,"window.__kukiGridRead.first");
    assert.equal(first.localDate,date);
    const originalStart = date + "T06:00:00.000Z"; // existing synthetic booking fixture
    assert.equal(first.timeZone, await evaluate(cdp,`(${grid})?.querySelector('.time-panel .context')?.textContent.trim().replace('Часовой пояс филиала: ','')`));
    serverIds = first.slots.map(s=>s.startAt).filter(id=>id!==originalStart).sort();
    assert.ok(serverIds.length>0,"Fixture must provide a real alternative interval");
    assert.deepEqual(await ids(),serverIds,"Grid must equal the genuine server response minus the original start");
    assert.ok((await evaluate(cdp,`(${dateButton(other)})?.getAttribute('aria-label')`))?.endsWith('Не проверено'));

    const beforeMonth = requests.length;
    await click(monthButton("Следующий месяц"));
    await requireDom(cdp,"month changed without selecting a date",`!(${dateButton(date)})&&!!(${grid})`);
    await zeroReads(beforeMonth,"Next month must not prefetch slots");
    await click(monthButton("Предыдущий месяц"));
    await requireDom(cdp,"original month retains selected date",`(${dateButton(date)})?.getAttribute('aria-pressed')==='true'`);
    await zeroReads(beforeMonth,"Previous month must not prefetch slots");
    await click(dateButton(date));
    await zeroReads(beforeMonth,"Repeated selected date must not refetch slots");
    assert.deepEqual(await ids(),serverIds,"Month browsing and repeated date must preserve the verified grid");

    await click(dateButton(other));
    await requireDom(cdp,"other date real response held",`window.__kukiGridRead?.held===true&&(${dateButton(other)})?.getAttribute('aria-pressed')==='true'&&!!(${grid})?.querySelector('.time-panel [role=status]')`);
    await oneRead(beforeMonth, other);
    assert.deepEqual(await ids(),[],"Previous date slots must disappear while the next date loads");
    await evaluate(cdp,"window.__kukiGridRead.release()");
    await requireDom(cdp,"wrong-date response rejected",`window.__kukiGridRead?.injected===1&&!!(${grid})?.querySelector('.time-panel [role=alert]')&&(${dateButton(other)})?.getAttribute('aria-label')?.endsWith('Не проверено')`);
    await zeroReads(beforeMonth+1,"Invalid stale body must not auto-retry");
    assert.deepEqual(await ids(),[],"A stale response must not render another date's intervals");
    assert.equal(await evaluate(cdp,`(${grid})?.querySelector('.summary dd:nth-of-type(2)')?.textContent.trim()`),"Не выбрано");

    await click(dateButton(date));
    await requireDom(cdp,"return to original date with fresh authorized slots",`(${dateButton(date)})?.getAttribute('aria-pressed')==='true'&&(${grid})?.querySelectorAll('button[data-slot-start]').length>0`);
    await oneRead(beforeMonth+1,date);
    const fresh=await evaluate(cdp,"window.__kukiGridRead.last");
    assert.equal(fresh.localDate,date);
    serverIds=fresh.slots.map(s=>s.startAt).filter(id=>id!==originalStart).sort();
    assert.deepEqual(await ids(),serverIds);
    await assertNoPost();
  } finally {
    await evaluate(cdp,"(()=>{const m=window.__kukiGridRead;m?.release?.();m?.restore();delete window.__kukiGridRead})()");
  }
  return {
    assertNoPost,
    async selectSlot(id) {
      assert.ok(serverIds.includes(id),"Requested interval must exist in the fresh actual response");
      const before=requests.length;
      const label=await evaluate(cdp,`(${slotButton(id)})?.getAttribute('aria-label')`);
      await click(slotButton(id));
      await requireDom(cdp,"server interval selected in grid",`(${slotButton(id)})?.getAttribute('aria-pressed')==='true'`);
      assert.equal(await evaluate(cdp,`(${grid})?.querySelector('.summary dd:nth-of-type(2)')?.textContent.trim()`),label,"Summary must reflect exact selected interval");
      await zeroReads(before,"Selecting a verified slot must not read slots again");
      await assertNoPost();
    },
    async assertUnknownGridLocked() {
      const before=requests.length, writes=posts;
      // Stage2 deliberately uses aria-disabled + guarded callbacks for these controls.
      const controls=`Array.from((${grid})?.querySelectorAll('button[data-date],button[data-slot-start],.month-heading button,.time-panel > button')??[])`;
      await requireDom(cdp,"unknown locks date/month/slot/reload controls",`(${controls}).length>3&&(${controls}).every(b=>b.disabled||b.getAttribute('aria-disabled')==='true')`);
      await evaluate(cdp,`(${controls}).forEach(b=>b.click())`);
      await zeroReads(before,"Unknown must not read slots on grid gestures");
      assert.equal(posts,writes,"Unknown grid gestures must not submit another mutation");
    },
  };
}
