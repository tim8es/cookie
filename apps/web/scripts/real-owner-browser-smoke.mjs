// Real compiled owner workflow over loopback HTTP + actual PostgreSQL.
// No mock API or verifier; a synthetic Telegram initData proof is generated
// using an ephemeral test-only HMAC key. Never run this against real data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Pool } from "pg";
import {
  browserBinary, freePort, poll, getLocal, createClient, evaluate,
  requireDom, fill, submitValidForm, checkWidth, checkLabeledControls,
} from "./browser-smoke.mjs";
import { startChromiumWithRetry } from "../../../scripts/f1-chromium-startup.mjs";
import { verifyOwnerBookingDetail } from "./owner-booking-detail-smoke.mjs";
import { verifyOwnerRescheduleGrid } from "./owner-reschedule-grid-smoke.mjs";

import { issueStagingGrant } from "../../../dist/packages/domain-entitlement/src/staging.js";
import { provisionStagingCustomer } from "../../../dist/packages/domain-customers/src/staging-customer.js";
import { runMigrations } from "../../../dist/packages/platform-db/src/migrations.js";
import { provisionOwnerWorkspace } from "../../../dist/packages/platform-identity/src/provision-owner-workspace.js";
import { createTelegramMiniAppProofVerifier } from "../../../dist/packages/platform-identity/src/telegram-init-data.js";
import { linkVerifiedTelegramOwner } from "../../../dist/packages/platform-identity/src/link-telegram-owner.js";
import { runSqlTransaction } from "../../../dist/packages/platform-db/src/transaction.js";
import { prepareLegacyTelegramMigration } from "../../../dist/packages/platform-identity/src/legacy-telegram-migration-preparation.js";
import { activateLegacyTelegramMigration } from "../../../dist/packages/platform-identity/src/legacy-telegram-migration-activation.js";

function isolatedDatabase() {
  if (process.env.CI !== "true" || !process.env.TEST_DATABASE_URL) {
    throw new Error("Requires CI=true and dedicated TEST_DATABASE_URL");
  }
  const url = new URL(process.env.TEST_DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.pathname !== "/cookie_ci") {
    throw new Error("Refusing real-owner smoke outside loopback cookie_ci");
  }
  return process.env.TEST_DATABASE_URL;
}

function signedProof(botToken, userId) {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: randomUUID(),
    user: JSON.stringify({ id: userId, first_name: "Synthetic" }),
  };
  const check = Object.entries(fields)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => name + "=" + value).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

async function seed(pool, botToken, userHashSecret, userId) {
  await runMigrations(pool, resolve("db/migrations"));
  const identityId = randomUUID();
  await pool.query("INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)", [identityId]);
  const owner = await provisionOwnerWorkspace(pool, {
    ownerIdentityId: identityId,
    organizationName: "Synthetic browser salon",
    locationName: "Synthetic Central",
    timeZone: "Europe/Moscow",
    idempotencyKey: randomUUID(),
  });
  const verify = createTelegramMiniAppProofVerifier({ botToken, maxAgeSeconds: 300 });
  await linkVerifiedTelegramOwner(pool, verify, userHashSecret, {
    tenantId: owner.tenantId,
    ownerIdentityId: identityId,
    rawInitData: signedProof(botToken, userId),
    consentConfirmed: true,
  });
  return { ...owner, identityId };
}

async function startServer(env, origin) {
  // Main is the deployment entrypoint. Do not print process logs: signed proof
  // and ephemeral credentials must never be included in public CI output.
  const child = spawn(process.execPath, ["dist/apps/api/src/main.js"], {
    env, stdio: "ignore",
  });
  try {
    await poll("compiled API readiness", async () => {
      if (child.exitCode !== null) throw new Error("Compiled API exited");
      const response = await getLocal(origin + "health/ready");
      return response.status === 200 && JSON.parse(response.text).status === "ready";
    }, 18000);
    return child;
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((done) => child.once("exit", done));
  child.kill("SIGTERM");
  const ended = await Promise.race([exited.then(() => true), pause(4000).then(() => false)]);
  if (!ended) {
    child.kill("SIGKILL");
    await exited;
    throw new Error("Compiled API did not shut down gracefully");
  }
}

async function stopBrowser(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const closed = new Promise((done) => child.once("close", done));
  child.kill("SIGTERM");
  await Promise.race([closed, pause(800)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([closed, pause(800)]);
  }
  if (child.exitCode === null && child.signalCode === null) throw new Error("Chromium child could not be reaped");
}

async function button(cdp, label) {
  // Use the same reachable desktop/mobile owner navigation as the user.
  const ownerScreens = { "Обзор": "home", "Услуги": "services", "Мастера": "staff", "Филиалы": "locations", "Расписание": "schedule", "Календарь": "calendar", "Оформление": "appearance", "Онлайн-запись": "booking" };
  const target = ownerScreens[label];
  if (target && await evaluate(cdp, "Boolean(document.querySelector(\'.real-owner-nav\'))")) {
    const selector = JSON.stringify(".real-owner-nav button[data-screen=" + target + "]");
    const found = await evaluate(cdp, "(() => {const find=()=>[...document.querySelectorAll(" + selector + ")].find(el=>el.getClientRects().length&&!el.disabled);const b=find();if(b){b.click();return true;}const more=document.querySelector(\'.real-owner-nav .mobile-nav button[aria-controls=mobile-more-panel]\');if(more?.getClientRects().length){more.click();return false;}return false;})()");
    if (!found) {
      await requireDom(cdp, "mobile navigation section " + target, "[...document.querySelectorAll(" + selector + ")].some(el=>el.getClientRects().length&&!el.disabled)");
      await evaluate(cdp, "[...document.querySelectorAll(" + selector + ")].find(el=>el.getClientRects().length&&!el.disabled).click()");
    }
    return;
  }
  if ((label === "Выйти" || label === "Сменить кабинет") &&
      await evaluate(cdp, "Boolean(document.querySelector('.real-owner-nav'))")) {
    const findTrigger = "[...document.querySelectorAll('.workspace-account button.rhythm-popover-trigger')].find(el=>el.getClientRects().length)";
    if (!await evaluate(cdp, "Boolean(" + findTrigger + ")")) {
      await evaluate(cdp, "document.querySelector('.real-owner-nav .mobile-nav button[aria-controls=mobile-more-panel]').click()");
    }
    await requireDom(cdp, "workspace account trigger", "Boolean(" + findTrigger + ")");
    await evaluate(cdp, "(" + findTrigger + ").click()");
  }
  // Authentication may be restoring on mount. Await the enabled control,
  // not merely its presence, before attempting the user's next action.
  if (label === "Я представляю бизнес" || label === "Войти через Telegram") {
    await requireDom(cdp, "auth control ready: " + label,
      "[...document.querySelectorAll('button')].some(el=>el.getClientRects().length&&!el.disabled&&el.textContent.trim()===" + JSON.stringify(label) + ")");
  }
  // Actual rendered button + native click, no direct function invocation.
  const clicked = await evaluate(cdp,
    "(() => {const b=[...document.querySelectorAll('button')].find(el=>el.getClientRects().length&&!el.disabled&&el.textContent.trim()===" +
    JSON.stringify(label) + ");if(!b)return false;b.click();return true})()");
  assert.equal(clicked, true, "Missing enabled button: " + label);
}

async function viewport(cdp, width, height) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
}

async function checkAuthEntryWidth(cdp, screen) {
  await checkWidth(cdp,screen);
  await requireDom(cdp,screen+" fits usable viewport",`(()=>{
    const root=document.documentElement;
    const entry=document.querySelector('.identity-auth-page');
    const card=entry?.querySelector('.identity-auth-card');
    if(!entry||!card||root.scrollWidth>root.clientWidth+1||
      document.body.scrollWidth>root.clientWidth+1)return false;
    const controls=[...card.querySelectorAll('button[data-slot=button],input[data-slot=input]')];
    return controls.length>0&&[entry,card,...controls].every(node=>{
      const rect=node.getBoundingClientRect();
      return rect.left>=-1&&rect.right<=root.clientWidth+1&&
        node.scrollWidth<=node.clientWidth+1;
    });
  })()`);
  await checkLabeledControls(cdp,screen);
}

// Evidence only: never compare synthetic rows to a reference with different
// data or claim visual approval. Capture only checked, synthetic real states.
const visualDir = resolve("apps/web/artifacts/real-runtime-visual");
const visualWidths = [[320,568],[375,812],[768,900],[1366,900],[1440,900]];
const authVisualWidths = visualWidths.filter(([width]) => [320,375,1366].includes(width));
// Exact synthetic visit facts from the pinned RC9.4 original, branch Central.
// Use equal-height mobile visual captures; the normal 320x568 smoke remains separate.
const dayVisualWidths = [[320,812],[375,812],[1366,900]];
const dayFixture = {date:"2026-11-23",branch:"Центр",timeZone:"Europe/Moscow",
  visits:[
    {time:"10:00",customer:"Клиент 01",staff:"Анна К.",service:"Женская стрижка",minutes:60,priceKopecks:280000},
    {time:"11:00",customer:"Клиент 02",staff:"Мария В.",service:"Окрашивание в один тон",minutes:120,priceKopecks:540000},
    {time:"13:00",customer:"Клиент 03",staff:"Анна К.",service:"Укладка",minutes:45,priceKopecks:180000},
  ]};
const visualStates = {
  "B-01-role-choice": { screen:"B-01", actor:"anonymous", state:"role-choice" },
  "B-01-login": { screen:"B-01", actor:"anonymous", state:"telegram-login" },
  "B-01-registration": { screen:"B-01", actor:"anonymous", state:"telegram-registration" },
  "B-03-empty-day": { screen:"B-03", actor:"owner", state:"authorized-empty-day" },
  "B-04-month": { screen:"B-04", actor:"owner", state:"authorized-month-summary" },
  "B-04-day-visits": { screen:"B-04", actor:"owner", state:"authorized-confirmed-day-visits" },
  "B-05-confirmed-detail": { screen:"B-05", actor:"owner", state:"confirmed-detail" },
  "B-05-reschedule-slots": { screen:"B-05", actor:"owner", state:"reschedule-slots" },
  "B-05-cancel-confirmation": { screen:"B-05", actor:"owner", state:"cancel-confirmation" },
  "B-06-service-directory": { screen:"B-06", actor:"owner", state:"populated-directory" },
  "B-07-staff-directory": { screen:"B-07", actor:"owner", state:"populated-directory" },
  "B-08-published-schedule": { screen:"B-08", actor:"owner", state:"published-shift" },
  "B-09-location-directory": { screen:"B-09", actor:"owner", state:"populated-directory" },
  "C-06-confirmed": { screen:"C-06", actor:"customer", state:"server-confirmed-staging" },
};
const visualRecords = [];
const authCaptureControls = {
  "B-01-login": {
    heading:"Вход в kuki",
    labels:["Войти через Telegram","Создать учётную запись","Назад к выбору сценария"],
  },
  "B-01-registration": {
    heading:"Создать учётную запись",
    labels:["Зарегистрироваться через Telegram","Уже есть учётная запись? Войти","Назад к выбору сценария"],
  },
};
function captureWidths(key) {
  return key==="B-04-day-visits" ? dayVisualWidths : Object.hasOwn(authCaptureControls,key) ? authVisualWidths : visualWidths;
}

async function checkAuthCapture(cdp, key, width) {
  const expected = authCaptureControls[key];
  await checkAuthEntryWidth(cdp,key+" "+width+"px");
  const geometry = await evaluate(cdp,`(() => {
    const root=document.documentElement;
    const entry=document.querySelector(".identity-auth-entry");
    const card=entry?.querySelector(".identity-auth-card");
    if (!card) return null;
    const buttons=[...card.querySelectorAll("button[data-slot=button]")];
    return {heading:card.querySelector("#identity-auth-title")?.textContent.trim(),
      usable:root.clientWidth,document:root.scrollWidth,body:document.body.scrollWidth,
      scrollX,scrollY,viewportHeight:innerHeight,
      controls:${JSON.stringify(expected.labels)}.map(label=>{
        const matches=buttons.filter(node=>node.textContent.trim()===label);
        const node=matches[0];
        if(matches.length!==1||!node)return {label,count:matches.length};
        const {left,right,top,bottom,width,height}=node.getBoundingClientRect();
        const hit=document.elementFromPoint(left+width/2,top+height/2);
        const range=document.createRange();
        range.selectNodeContents(node);
        const lines=[...range.getClientRects()];
        return {label,count:1,left,right,top,bottom,width,height,
          visible:node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}),
          enabled:!node.disabled,hit:node.contains(hit),
          textFits:lines.length>0&&lines.every(r=>r.left>=left-1&&r.right<=right+1&&r.top>=top-1&&r.bottom<=bottom+1)};
      })};
  })()`);
  console.log("B01_AUTH_GEOMETRY "+JSON.stringify({key,width,geometry}));
  assert.ok(geometry&&geometry.heading===expected.heading&&
    geometry.document<=geometry.usable+1&&geometry.body<=geometry.usable+1&&
    Math.abs(geometry.scrollX)<=1&&Math.abs(geometry.scrollY)<=1&&
    geometry.controls.length===expected.labels.length&&
    geometry.controls.every(c=>c.count===1&&c.visible&&c.enabled&&c.hit&&c.textFits&&
      c.width>0&&c.height>0&&c.left>=-1&&c.right<=geometry.usable+1&&
      c.top>=-1&&c.bottom<=geometry.viewportHeight+1),
    "B-01 auth controls must be visible and reachable in capture: "+key+" "+width);
  return geometry;
}

// Day-only regression: compare document and body to usable layout width,
 // not nominal innerWidth (which includes a classic vertical scrollbar).
async function measureB04Document(cdp, width, probeLegacy = false) {
  const geometry=await evaluate(cdp,`(()=>{
    const root=document.documentElement,body=document.body;
    const measure=()=>({innerWidth,usable:root.clientWidth,document:root.scrollWidth,
      body:body.scrollWidth,bodyWidth:body.getBoundingClientRect().width,
      bodyMinWidth:getComputedStyle(body).minWidth,scrollX});
    const fixed=measure();
    let legacy=null;
    if(${JSON.stringify(probeLegacy)} && fixed.usable<320){
      // Reproduce only the previous computed min-width, without changing
      // fixture, route or controls; restore the style before taking any PNG.
      const previous=body.style.getPropertyValue("min-width");
      const priority=body.style.getPropertyPriority("min-width");
      try{body.style.setProperty("min-width","320px");legacy=measure();}
      finally{
        if(previous)body.style.setProperty("min-width",previous,priority);
        else body.style.removeProperty("min-width");
      }
      window.scrollTo(0,scrollY);
    }
    return {fixed,legacy,restored:measure()};
  })()`);
  console.log("B04_DOCUMENT_WIDTH "+JSON.stringify({width,geometry}));
  for(const m of [geometry.fixed,geometry.restored]){
    assert.ok(m.document<=m.usable+1&&m.body<=m.usable+1&&Math.abs(m.scrollX)<=1,
      "B-04 day document exceeds usable clientWidth: "+JSON.stringify(m));
  }
  if(width===320&&geometry.fixed.usable<320){
    assert.equal(geometry.fixed.bodyMinWidth,"0px");
    if(probeLegacy){
      assert.equal(geometry.legacy?.bodyMinWidth,"320px");
      assert.ok(geometry.legacy.document>geometry.legacy.usable+1&&
        geometry.legacy.bodyWidth>geometry.legacy.usable+1,
        "B-04 legacy min-width must reproduce the document overflow: "+JSON.stringify(geometry));
    }
  }
  return geometry;
}

// Capture matched rules from the compiled page itself, not a source-only guess.
async function inspectB04SegmentCascade(cdp, width) {
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const {root}=await cdp.send("DOM.getDocument");
  const {nodeId}=await cdp.send("DOM.querySelector",{nodeId:root.nodeId,
    selector:'.owner-calendar-is-day .calendar-toolbar .rhythm-segment[data-component="Segment"] > button[data-slot="button"][aria-pressed="true"]'});
  assert.ok(nodeId,"B-04 selected native Segment button must match the exact Day selector");
  const [matched,computed]=await Promise.all([
    cdp.send("CSS.getMatchedStylesForNode",{nodeId}),
    cdp.send("CSS.getComputedStyleForNode",{nodeId}),
  ]);
  const relevant=name=>/^(height|min-height|min-block-size|box-sizing|padding(?:-block(?:-start|-end)?|-top|-bottom)?|transition(?:-property|-duration|-timing-function)?)$/.test(name);
  const rules=(matched.matchedCSSRules??[]).map(({rule,matchingSelectors})=>({
    selector:rule.selectorList.text,matchingSelectors:matchingSelectors.map(i=>rule.selectorList.selectors[i]?.text),
    origin:rule.origin,styleSheetId:rule.styleSheetId,range:rule.style.range,
    media:rule.media?.map(m=>({text:m.text,active:m.mediaList?.map(q=>q.active)})),
    declarations:rule.style.cssProperties.filter(p=>!p.disabled&&p.parsedOk!==false&&relevant(p.name))
      .map(p=>({name:p.name,value:p.value,important:p.important??false})),
  })).filter(r=>r.declarations.length);
  const values=Object.fromEntries(computed.computedStyle.filter(p=>relevant(p.name)).map(p=>[p.name,p.value]));
  console.log("B04_SEGMENT_CASCADE "+JSON.stringify({width,computed:values,rules}));
  assert.equal(values["box-sizing"],"border-box");
  assert.equal(values["transition-property"],"color, background-color, border-color, box-shadow");
  if(width<=600){
    assert.equal(values["min-height"],"44px");
    assert.equal(values["min-block-size"],"44px");
    assert.ok(rules.some(r=>r.selector.includes("owner-calendar-is-day")&&r.selector.includes("rhythm-segment")&&
      r.declarations.some(p=>p.name==="min-height"&&p.value==="44px")),
      "B-04 compiled Day Segment rule must match the actual native button");
  }
  return {computed:values,rules};
}

async function captureRealVisual(cdp, key, metricStorageKey) {
  assert.ok(Object.hasOwn(visualStates,key),"Unknown visual evidence state");
  const previous = await evaluate(cdp,"({width:innerWidth,height:innerHeight,x:scrollX,y:scrollY})");
  const priorPanelScroll = await evaluate(cdp,"document.querySelector('dialog[open]')?.scrollTop ?? 0");
  try {
    for (const [width,height] of captureWidths(key)) {
      await viewport(cdp,width,height);
      if(key==="B-04-day-visits"&&width<=600){
        // Check the first rendered frame after resizing, before any capture
        // work or transition settling; no waiting for 44px to become true.
        const resized=await evaluate(cdp,`(async()=>{
          await new Promise(r=>requestAnimationFrame(r));
          const buttons=[...document.querySelectorAll('.owner-calendar-is-day .calendar-toolbar .rhythm-segment > button[data-slot="button"]')];
          return buttons.map(b=>({name:b.textContent.trim(),height:b.getBoundingClientRect().height,
            minHeight:getComputedStyle(b).minHeight,transition:getComputedStyle(b).transitionProperty,
            animations:b.getAnimations().map(a=>({property:a.transitionProperty??null,playState:a.playState}))}));
        })()`);
        console.log("B04_SEGMENT_FIRST_FRAME "+JSON.stringify({width,buttons:resized}));
        assert.equal(resized.length,3);
        assert.ok(resized.every(b=>b.height>=44&&b.minHeight==="44px"&&
          !b.animations.some(a=>["height","min-height","min-block-size","padding-top","padding-bottom"].includes(a.property))),
          "B-04 Day Segment must remain at least 44px immediately after resize: "+JSON.stringify(resized));
      }
      if(key==="B-04-day-visits"){
        // Match the prototype's responsive disclosure using the real UI control.
        const expanded=width===1366;
        await evaluate(cdp,`(()=>{
          const toggle=document.querySelector(".owner-timeline-toggle");
          if(toggle&&toggle.getAttribute("aria-expanded")!==String(${expanded}))toggle.click();
        })()`);
        await requireDom(cdp,"B-04 responsive day capture",`document.querySelector(".owner-timeline-toggle")?.getAttribute("aria-expanded")===String(${expanded}) &&
          Boolean(document.querySelector(".owner-day-timeline"))===${expanded} &&
          document.querySelector('[data-component=Segment] button[aria-pressed=true]')?.textContent.trim()==="День" &&
          document.querySelector(".owner-calendar input[type=date]")?.value===${JSON.stringify(dayFixture.date)} &&
          document.querySelectorAll(".day-visits-list [data-component=VisitRow]").length===3 &&
          !document.querySelector("dialog[open]")`);
      }
      if(key==="B-04-day-visits"){
        // Activate the actual header control via native keyboard events at every viewport.
        const selector='[data-component="PageHeader"] .rhythm-metrics-toggle';
        await requireDom(cdp,"B-04 header metric toggle ready",`document.querySelector(${JSON.stringify(selector)})?.disabled===false`);
        const snapshot=()=>evaluate(cdp,`(()=>{
          const b=document.querySelector(${JSON.stringify(selector)}),g=document.getElementById(b.getAttribute("aria-controls"));
          const r=b.getBoundingClientRect();
          return {expanded:b.getAttribute("aria-expanded"),hidden:g.hidden,display:getComputedStyle(g).display,
            name:b.getAttribute("aria-label"),focus:document.activeElement===b,hit:b.contains(document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2)),
            width:r.width,height:r.height,tabIndex:b.tabIndex,unique:document.querySelectorAll(".rhythm-metrics-toggle").length,
            targetMatches:g===document.querySelector(".calendar-day-metrics .rhythm-metrics-grid"),
            noteVisible:document.querySelector(".calendar-day-metric-note").checkVisibility(),
            preference:localStorage.getItem(${JSON.stringify(metricStorageKey)})};
        })()`);
        await evaluate(cdp,`(async()=>{window.scrollTo(0,0);document.querySelector(${JSON.stringify(selector)}).focus({preventScroll:true});
          await new Promise(r=>requestAnimationFrame(r));})()`);
        const before=await snapshot();
        assert.ok(before.focus&&before.hit&&before.width>=44&&before.height>=44&&before.tabIndex===0&&before.unique===1&&before.targetMatches&&before.noteVisible);
        assert.equal(before.expanded,"true");
        const activate=async(mode,expanded)=>{
          const enter=mode==="Enter",key=enter?"Enter":" ",code=mode,windowsVirtualKeyCode=enter?13:32,text=enter?"\r":" ";
          await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key,code,windowsVirtualKeyCode,text,unmodifiedText:text});
          await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode});
          await requireDom(cdp,"B-04 metric "+mode+" state",`document.querySelector(${JSON.stringify(selector)})?.getAttribute("aria-expanded")==="${expanded}" &&
            document.querySelector(".calendar-day-metrics .rhythm-metrics-grid").hidden===${!expanded}`);
          const state=await snapshot();
          assert.ok(state.focus&&state.hit&&state.width>=44&&state.height>=44&&state.noteVisible&&state.targetMatches&&state.unique===1);
          assert.equal(state.name,expanded?"Скрыть показатели":"Показать показатели");
          assert.equal(state.display==="none",!expanded);
          assert.equal(state.preference,expanded?"shown":"hidden","B-04 preference must persist the actual keyboard action");
          await measureB04Document(cdp,width);
          return state;
        };
        const collapsed=await activate("Enter",false);
        const restored=await activate("Space",true);
        console.log("B04_HEADER_METRIC_TOGGLE "+JSON.stringify({width,before,collapsed,restored}));
        await evaluate(cdp,`document.querySelector(${JSON.stringify(selector)}).blur()`);
      }
      const documentGeometry=key==="B-04-day-visits" ? await measureB04Document(cdp,width,width===320) : undefined;
      const measure = anchor => evaluate(cdp,`(async()=>{
        window.scrollTo(0,0);
        const label = ({
          "B-05-cancel-confirmation":"Подтвердить отмену",
        })[${JSON.stringify(key)}];
        if (label) {
          const button = [...(document.querySelector("dialog[open]")?.querySelectorAll("button") ?? [])]
            .find(node=>node.textContent.trim()===label);
          if (!button) throw new Error("Missing B-05 capture target");
          button.scrollIntoView({block:"center",behavior:"instant"});
        }
        await document.fonts.ready;
        const panel = ${JSON.stringify(key)}==="B-04-day-visits" ? document.querySelector(".day-visits") : null;
        if(panel){
          const scroller=panel.querySelector(".day-visits-scroll");
          if(scroller)scroller.scrollTop=0;
        }
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        if(panel && ${JSON.stringify(anchor)}!==null){
          window.scrollTo({top:scrollY+panel.getBoundingClientRect().top-${JSON.stringify(anchor)},left:0,behavior:"instant"});
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        }
        const box=node=>{const {left,top,right,bottom,width,height}=node.getBoundingClientRect();return {left,top,right,bottom,width,height}};
        const nav=document.querySelector(".verified-owner-shell .mobile-nav");
        const navTop=nav?.getClientRects().length ? box(nav).top : innerHeight;
        const wordsFit=node=>{
          if(!node)return false;
          const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
          for(let text=walker.nextNode();text;text=walker.nextNode()){
            for(const match of text.data.matchAll(/[^\\s]+/g)){
              const range=document.createRange();
              range.setStart(text,match.index);
              range.setEnd(text,match.index+match[0].length);
              const rects=[...range.getClientRects()];
              if(!rects.length||rects.some(r=>Math.abs(r.top-rects[0].top)>1))return false;
            }
          }
          return node.scrollWidth<=node.clientWidth+1 || getComputedStyle(node).display==="inline";
        };
        const dayLayout=panel?.closest(".calendar-day-layout");
        const calendarCard=dayLayout?.querySelector(":scope > .calendar-day-card");
        const inspector=dayLayout?.querySelector(":scope > .calendar-inspector");
        const toolbar=calendarCard?.querySelector(".calendar-toolbar");
        const dateStrip=calendarCard?.querySelector(".rhythm-date-strip");
        const segment=toolbar?.querySelector('[data-component="Segment"]');
        const move=toolbar?.querySelector(".calendar-move");
        const control=node=>({name:node.getAttribute("aria-label")||node.labels?.[0]?.textContent.trim()||node.textContent.trim(),
          bounds:box(node),enabled:!node.disabled,tabIndex:node.tabIndex,visible:node.checkVisibility(),
          wordsFit:node.matches("button")?wordsFit(node):true,
          computed:{height:getComputedStyle(node).height,minHeight:getComputedStyle(node).minHeight,
            minBlockSize:getComputedStyle(node).minBlockSize,boxSizing:getComputedStyle(node).boxSizing,
            paddingBlockStart:getComputedStyle(node).paddingBlockStart,paddingBlockEnd:getComputedStyle(node).paddingBlockEnd,
            transitionProperty:getComputedStyle(node).transitionProperty,transitionDuration:getComputedStyle(node).transitionDuration},
          animations:node.getAnimations().map(a=>({property:a.transitionProperty??null,playState:a.playState}))});
        const metric=dayLayout?.parentElement?.querySelector(":scope > .calendar-day-metrics");
        const metricStrip=metric?.querySelector('[data-component="MetricStrip"]');
        const metricToggle=document.querySelector('[data-component="PageHeader"] .rhythm-metrics-toggle');
        const metricNote=metric?.querySelector(".calendar-day-metric-note");
        const eventList=calendarCard?.querySelector(".owner-calendar-groups");
        const dayGeometry=panel ? {scrollX,scrollY,panel:box(panel),navTop,
          composition:{
            metrics:metric?box(metric):null,metricStrip:metricStrip?box(metricStrip):null,
            metricGrid:metricStrip?box(metricStrip.querySelector(".rhythm-metrics-grid")):null,
            metricToggle:metricToggle?{...control(metricToggle),expanded:metricToggle.getAttribute("aria-expanded"),
              controls:metricToggle.getAttribute("aria-controls"),inHeader:!!metricToggle.closest('[data-component="PageHeader"]'),
              targetMatches:document.getElementById(metricToggle.getAttribute("aria-controls"))===metricStrip?.querySelector(".rhythm-metrics-grid"),
              duplicateCount:document.querySelectorAll(".rhythm-metrics-toggle").length}:null,
            metricNote:metricNote?{bounds:box(metricNote),text:metricNote.textContent.trim()}:null,
            metricValues:[...metricStrip?.querySelectorAll(".rhythm-metric")??[]].map(n=>({value:n.querySelector("strong")?.textContent.trim(),label:n.querySelector("span")?.textContent.trim()})),
            eventList:eventList?box(eventList):null,
            eventGroups:[...eventList?.querySelectorAll(".owner-calendar-group")??[]].map(group=>{
              const style=getComputedStyle(group),heading=group.querySelector("h3");
              return {bounds:box(group),heading:heading?.textContent.trim(),headingBounds:heading?box(heading):null,
                borderWidth:style.borderTopWidth,paddingInlineStart:style.paddingInlineStart,
                fits:group.scrollWidth<=group.clientWidth+1};
            }),
            events:[...eventList?.querySelectorAll(".day-visit-summary")??[]].map(row=>{
              const button=row.querySelector(".owner-booking-detail > button");
              const content=row.querySelector(".day-visit-content");
              return {bounds:box(row),service:content.querySelector("strong")?.textContent.trim(),
                staff:content.querySelector(".day-visit-staff")?.textContent.trim(),
                interval:content.querySelector(".day-visit-interval")?.textContent.trim(),
                price:content.querySelector(".day-visit-price")?.textContent.trim(),
                status:content.querySelector(".status-pill")?.textContent.trim(),
                action:button?{...control(button),wholeRecord:button.contains(content)&&
                  !button.querySelector("button,a,input,select,textarea,[tabindex],[contenteditable]")&&
                  button.getAttribute("aria-expanded")==="false"}:null,
                fits:row.scrollWidth<=row.clientWidth+1&&content.scrollWidth<=content.clientWidth+1};
            })
          },
          topControls:{
            header:box(document.querySelector('[data-component="PageHeader"]')),
            toolbar:box(toolbar),dateStrip:box(dateStrip),segment:box(segment),move:box(move),
            dateStripClient:dateStrip.clientWidth,dateStripScroll:dateStrip.scrollWidth,
            fields:[...toolbar.querySelectorAll("select,input")].map(control),
            moveButtons:[...move.querySelectorAll("button")].map(control),
            dateNavigation:move?.querySelector(".day-date-controls")?{
              branch:control(move.querySelector("select")),today:control(move.querySelector(".day-branch-tools button")),
              previous:control(move.querySelector(".day-date-controls button:first-child")),
              date:control(move.querySelector('input[type="date"]')),
              next:control(move.querySelector(".day-date-controls button:last-child")),
              inputValue:move.querySelector('input[type="date"]').value,
              inputFits:move.querySelector('input[type="date"]').scrollWidth<=move.querySelector('input[type="date"]').clientWidth+1,
              rows:[...toolbar.querySelectorAll("select,input,button")].map(node=>box(node).top)
                .sort((a,b)=>a-b).reduce((rows,y)=>{if(!rows.length||Math.abs(rows.at(-1)-y)>1)rows.push(y);return rows;},[]),
            }:null,
            segmentButtons:[...segment.querySelectorAll("button")].map(control),
            dates:[...dateStrip.querySelectorAll("button")].map(control),
          },
          layout:dayLayout ? box(dayLayout) : null,
          calendarCard:calendarCard ? box(calendarCard) : null,
          inspector:inspector ? box(inspector) : null,
          independentInspector:Boolean(calendarCard && inspector && inspector.contains(panel) && !calendarCard.contains(panel)),
          usableWidth:document.documentElement.clientWidth,
          panelScroll:panel.querySelector(".day-visits-scroll")?.scrollTop??0,
          rows:[...panel.querySelectorAll(".day-visits-list [data-component=VisitRow]")].map(row=>({
            time:row.querySelector(".rhythm-trailing")?.textContent.trim(),
            service:row.querySelector(".rhythm-copy strong")?.textContent.trim(),
            staff:row.querySelector(".rhythm-copy small")?.textContent.trim(),
            status:row.querySelector(".rhythm-copy small:last-child")?.textContent.trim(),
            bounds:box(row),visible:row.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}),
            name:row.getAttribute("aria-label"),
            compactCopy:(()=>{
              const copy=row.querySelector(".rhythm-copy"),staff=copy.querySelector("small"),status=copy.querySelector("small:last-child");
              return {staff:box(staff),status:box(status),copy:box(copy),
                fontSize:getComputedStyle(staff).fontSize,staffVisible:staff.checkVisibility(),statusVisible:status.checkVisibility(),
                fits:copy.scrollWidth<=copy.clientWidth+1};
            })(),
            nativeAction:row.matches("button[type=button]:not(:disabled)")&&row.tabIndex===0&&
              !row.querySelector("button,a,input,select,textarea,[tabindex],[contenteditable]")&&
              row.getAttribute("aria-label")?.startsWith("Открыть запись: "),
            separators:[row,row.parentElement].filter(node=>parseFloat(getComputedStyle(node).borderBottomWidth)>0&&getComputedStyle(node).borderBottomStyle!=="none").length,
            wordsFit:[...row.querySelectorAll(".rhythm-trailing,.rhythm-copy strong,.rhythm-copy small")].every(wordsFit),
            hit:(()=>{const b=box(row);return [b.top+3,(b.top+b.bottom)/2,b.bottom-3].every(y=>row.contains(document.elementFromPoint((b.left+b.right)/2,y)))})(),
          }))} : undefined;
        return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,dayGeometry,
          locale:navigator.language,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
          colorScheme:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light",
          fontFamily:getComputedStyle(document.body).fontFamily,
          route:location.pathname};
      })()`);
      // The independent desktop rail starts at the card top (~87px).
      const anchor=width===320?365:width===375?335:80;
      let topOfPage;
      if(key==="B-04-day-visits"){
        const top=await measure(null);
        assert.equal(top.dayGeometry.scrollY,0);
        assert.equal(top.dayGeometry.scrollX,0);
        const shot=await cdp.send("Page.captureScreenshot",{format:"png",fromSurface:true,captureBeyondViewport:false});
        const bytes=Buffer.from(shot.data,"base64");
        assert.ok(bytes.length>1500);
        assert.equal(bytes.readUInt32BE(16),width);
        assert.equal(bytes.readUInt32BE(20),height);
        const file=key+"-"+width+"-top.png";
        writeFileSync(join(visualDir,file),bytes,{flag:"wx"});
        const controls=top.dayGeometry.topControls;
        const composition=top.dayGeometry.composition;
        assert.ok(composition.metrics&&composition.metricStrip&&composition.metricToggle&&composition.eventList,
          "B-04 must render real metrics and event list");
        assert.ok(composition.metrics.bottom<=top.dayGeometry.layout.top+1&&
          Math.abs(composition.metrics.width-top.dayGeometry.layout.width)<=1,
          "B-04 metrics must precede and span the calendar split: "+JSON.stringify(composition));
        assert.ok(composition.metricToggle.enabled&&composition.metricToggle.tabIndex===0&&
          composition.metricToggle.bounds.height>=44&&composition.metricToggle.bounds.width>=44&&
          composition.metricToggle.bounds.left>=-1&&composition.metricToggle.bounds.right<=top.dayGeometry.usableWidth+1&&
          composition.metricToggle.name==="Скрыть показатели"&&composition.metricToggle.expanded==="true"&&
          composition.metricToggle.inHeader&&composition.metricToggle.targetMatches&&composition.metricToggle.duplicateCount===1,
          "B-04 metric disclosure must remain accessible in PageHeader: "+JSON.stringify(composition.metricToggle));
        assert.equal(composition.metricNote?.text,
          "Только подтверждённые записи за период. Время услуг — в границах периода, без буфера. Мастера — только с записями, не все доступные.");
        assert.ok(composition.metricNote.bounds.height>0&&composition.metricNote.bounds.right<=top.dayGeometry.usableWidth+1);
        assert.deepEqual(composition.metricValues.map(m=>m.label),["Подтверждённые записи","Забронировано","Мастера с записями"]);
        assert.equal(composition.metricValues[0].value,String(dayFixture.visits.length));
        assert.equal(composition.events.length,dayFixture.visits.length);
        assert.deepEqual(composition.events.map(e=>e.service).sort(),dayFixture.visits.map(v=>v.service).sort());
        assert.ok(composition.events.every(e=>e.staff&&e.interval&&e.price&&e.status==="Подтверждена"&&
          e.fits&&e.action?.enabled&&e.action.tabIndex===0&&e.action.name&&e.action.wholeRecord&&
          e.action.bounds.height>=44&&e.action.bounds.width>=44&&
          e.bounds.left>=-1&&e.bounds.right<=top.dayGeometry.usableWidth+1),
          "B-04 compact events must retain fields and reachable detail actions: "+JSON.stringify(composition));
        if(width<=600){
          const card=top.dayGeometry.calendarCard,list=composition.eventList;
          assert.ok(Math.abs(list.left-card.left-1)<=1&&Math.abs(card.right-list.right-1)<=1,
            "B-04 single mobile event surface must fill the inside of the existing panel: "+JSON.stringify({card,list}));
          assert.deepEqual(composition.eventGroups.map(g=>g.heading).sort(),[...new Set(dayFixture.visits.map(v=>v.staff))].sort());
          assert.ok(composition.eventGroups.every(g=>g.fits&&g.headingBounds.height>0&&g.borderWidth==="0px"&&g.paddingInlineStart==="0px"&&
            Math.abs(g.bounds.width-list.width)<=1),"B-04 keep real staff headings without nested card chrome");
          assert.ok(composition.events.every(e=>Math.abs(e.bounds.width-list.width)<=1&&
            Math.abs(e.action.bounds.width-e.bounds.width)<=1),"B-04 whole native event action uses full panel width");
          assert.ok(list.height<(width===320?551.125:500.734375),
            "B-04 flat mobile list must reduce height against exact #585 baseline");
        }
        console.log("B04_COMPOSITION "+JSON.stringify({width,composition}));
        const all=[...controls.fields,...controls.moveButtons,...controls.segmentButtons,...controls.dates];
        assert.deepEqual([controls.fields.length,controls.moveButtons.length,controls.segmentButtons.length,controls.dates.length],[2,3,3,7]);
        assert.ok(all.every(c=>c.name&&c.enabled&&c.visible&&c.tabIndex===0&&c.wordsFit&&
          c.bounds.left>=-1&&c.bounds.right<=top.dayGeometry.usableWidth+1&&
          c.bounds.width>=24&&c.bounds.height>=24),
          "B-04 day controls must remain named, enabled, focusable and fit usable width: "+JSON.stringify(controls));
        const nav=controls.dateNavigation;
        assert.ok(nav&&nav.inputValue===dayFixture.date&&nav.inputFits&&nav.date.name==="Начало периода",
          "B-04 date must be a named native input with its exact selected value: "+JSON.stringify(nav));
        assert.ok([nav.branch,nav.today,nav.previous,nav.date,nav.next].every(c=>c.enabled&&c.visible&&c.tabIndex===0&&c.bounds.height>=44&&c.bounds.width>=44),
          "B-04 date navigation retains five reachable 44px controls");
        assert.ok(Math.abs(nav.previous.bounds.top-nav.date.bounds.top)<=1&&Math.abs(nav.next.bounds.top-nav.date.bounds.top)<=1&&
          nav.previous.bounds.right<=nav.date.bounds.left+1&&nav.date.bounds.right<=nav.next.bounds.left+1,
          "B-04 native date must lie between the arrows in one row");
        assert.ok(Math.abs(nav.branch.bounds.bottom-nav.today.bounds.bottom)<=1,
          "B-04 Today must share the branch row");
        if(width<=600){
          assert.equal(nav.rows.length,3,"B-04 mobile toolbar must have exactly three control rows: "+JSON.stringify(nav.rows));
          assert.ok(controls.toolbar.height<269,"B-04 toolbar must be shorter than exact #583 baseline (269px)");
          for(const group of [[nav.previous,nav.date,nav.next],controls.segmentButtons,controls.dates]){
            assert.ok(group.every(c=>Math.abs(c.bounds.top-group[0].bounds.top)<=1&&c.bounds.height>=44),
              "B-04 day control group must fit one row with 44px targets: "+JSON.stringify(group));
          }
          assert.ok(controls.dateStripScroll<=controls.dateStripClient+1,
            "B-04 all seven dates must fit the date strip: "+JSON.stringify(controls));
        }
        if(width===1366){
          const segment=controls.segment,move=controls.move;
          const center=b=>(b.top+b.bottom)/2;
          assert.ok(move.right<=segment.left+1&&segment.right<=controls.toolbar.right+1&&
            Math.abs(center(nav.date.bounds)-center(controls.segmentButtons[0].bounds))<=5&&
            controls.segmentButtons.every(c=>c.bounds.width>=44&&c.bounds.height>=44&&
              Math.abs(c.bounds.top-controls.segmentButtons[0].bounds.top)<=1),
            "B-04 desktop native date and Segment must share one horizontal toolbar row with 44px controls: "+JSON.stringify(controls));
          assert.ok(controls.toolbar.height<141,
            "B-04 desktop toolbar must be shorter than the measured 141px baseline");
          console.log("B04_DESKTOP_TOOLBAR "+JSON.stringify({width,toolbar:controls.toolbar,move,segment,
            baselineHeight:141,referenceHeight:75,delta:controls.toolbar.height-141,nav,segmentButtons:controls.segmentButtons}));
        }
        if(width<=600) assert.equal(controls.toolbar.height,195,
          "B-04 desktop-only change must retain the measured mobile toolbar height");
        console.log("B04_DATE_NAVIGATION "+JSON.stringify({width,toolbar:controls.toolbar,nav}));
        console.log("B04_TOP_CONTROLS "+JSON.stringify({width,controls}));
        const segmentCascade=await inspectB04SegmentCascade(cdp,width);
        topOfPage={file,scrollAnchor:"page-start",dayGeometry:top.dayGeometry,documentGeometry,segmentCascade};
      }
      const metadata=await measure(key==="B-04-day-visits"?anchor:null);
      assert.equal(metadata.width,width);
      assert.equal(metadata.height,height);
      assert.equal(metadata.dpr,1);
      await checkWidth(cdp,"real visual "+key+" "+width);
      if(key==="B-04-day-visits"){
        const g=metadata.dayGeometry;
        assert.ok(g&&g.panel.width>0&&g.panel.height>0&&g.panelScroll===0&&Math.abs(g.scrollX)<=1);
        assert.ok(Math.abs(g.panel.top-anchor)<=2,"B-04 runtime panel anchor not reached: "+JSON.stringify(g));
        assert.ok(g.independentInspector&&g.layout&&g.inspector&&g.calendarCard,
          "B-04 day inspector must be outside the calendar card: "+JSON.stringify(g));
        assert.ok(Math.abs(g.panel.width-g.inspector.width)<=1&&g.panel.left>=-1&&g.panel.right<=g.usableWidth+1,
          "B-04 inspector panel must fill its own rail without horizontal overflow: "+JSON.stringify(g));
        if(width===1366){
          assert.ok(Math.abs(g.panel.width-280)<=1&&g.inspector.left>=g.calendarCard.right,
            "B-04 desktop rail must remain 280px beside the calendar: "+JSON.stringify(g));
        }else{
          assert.ok(Math.abs(g.panel.width-g.layout.width)<=1&&
            Math.abs(g.panel.left-g.calendarCard.left)<=1&&Math.abs(g.panel.right-g.calendarCard.right)<=1&&
            g.inspector.top>=g.calendarCard.bottom&&g.panel.width>=g.usableWidth-34,
            "B-04 mobile inspector must use the full workspace below the card: "+JSON.stringify(g));
        }
        assert.deepEqual(g.rows.map(({time,service,staff,status})=>({time:time?.slice(0,5),service,staff,status})),
          dayFixture.visits.map(({time,service,staff})=>({time,service,staff,status:"Подтверждена"})));
        assert.ok(g.rows.every(r=>r.visible&&r.bounds.width>0&&r.bounds.height>0&&r.bounds.top>=-1&&r.bounds.bottom<=height+1),
          "B-04 runtime visits must be in viewport: "+JSON.stringify(g));
        assert.ok(g.rows.every(r=>r.nativeAction&&r.separators===1&&r.wordsFit&&r.hit&&
          r.bounds.height>=44&&r.bounds.bottom<=g.navTop+0.5),
          "B-04 compact row must be a single reachable action, with intact words and no navigation overlap: "+JSON.stringify(g));
        const expectedTimes=dayFixture.visits.map(v=>new Intl.DateTimeFormat("ru-RU",{
          timeZone:dayFixture.timeZone,hour:"2-digit",minute:"2-digit",hourCycle:"h23",timeZoneName:"shortOffset"
        }).format(new Date(dayFixture.date+"T"+v.time+":00+03:00")));
        assert.deepEqual(g.rows.map(r=>r.time),expectedTimes,"B-04 must retain exact authorized time including GMT offset");
        assert.ok(g.rows.every(r=>r.name==="Открыть запись: "+[r.service,r.time,r.staff,r.status].join(", ")&&
          r.bounds.width>=44&&r.bounds.height>=44&&r.bounds.height<74.921875&&
          r.compactCopy.fontSize==="11px"&&r.compactCopy.staffVisible&&r.compactCopy.statusVisible&&r.compactCopy.fits&&
          Math.abs(r.compactCopy.staff.top-r.compactCopy.status.top)<=1&&
          r.compactCopy.staff.right<=r.compactCopy.status.left+1&&r.compactCopy.status.right<=r.compactCopy.copy.right+1),
          "B-04 compact inspector must keep both real supporting fields visible in one line for this fixture, with exact accessible name: "+JSON.stringify(g.rows));
        assert.ok(g.panel.height<291.765625,"B-04 inspector must reduce height from exact #587 baseline");
        console.log("B04_INSPECTOR_COMPACT "+JSON.stringify({width,panel:g.panel,rows:g.rows}));
        console.log("B04_DAY_GEOMETRY "+JSON.stringify({width,geometry:g}));
      }
      if (key === "B-06-service-directory" && width === 320) {
        await requireDom(cdp,"B-06 fits usable viewport at 320px",`(()=>{
          const root=document.documentElement;
          return root.scrollWidth<=root.clientWidth+1 &&
            document.body.scrollWidth<=root.clientWidth+1 && Math.abs(scrollX)<=1;
        })()`);
      }
      if (["B-05-confirmed-detail", "B-05-reschedule-slots"].includes(key) &&
          [320, 375, 1366].includes(width)) {
        const move = key === "B-05-reschedule-slots";
        const geometry = await evaluate(cdp, `(() => {
          const dialog = document.querySelector("dialog.owner-visit-shell[open]");
          const title = dialog?.querySelector("[data-visit-shell-title]");
          const close = dialog?.querySelector("button[data-visit-shell-close]");
          if (!dialog || !title || !close) return null;
          const h = title.getBoundingClientRect(), b = close.getBoundingClientRect();
          const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
          const range = document.createRange();
          range.selectNodeContents(title);
          return {
            move: dialog.classList.contains("reschedule"),
            size: getComputedStyle(title).fontSize,
            closeVisible: !close.disabled && close.contains(hit) &&
              b.width >= 43.5 && b.height >= 43.5 && b.left >= -0.5 &&
              b.right <= innerWidth + 0.5 && b.top >= -0.5 && b.bottom <= innerHeight + 0.5,
            separated: h.right <= b.left + 0.5 &&
              [...range.getClientRects()].every(rect => rect.right <= b.left + 0.5),
          };
        })()`);
        assert.deepEqual(geometry, {
          move, size: move ? (width === 1366 ? "42px" : "30px") : "22px",
          closeVisible: true, separated: true,
        }, "B-05 header geometry at " + width + "px");
      }
      if (key === "B-03-empty-day") {
        // innerWidth includes the classic scrollbar; compare to usable width.
        const layout = await evaluate(cdp, `(() => {
          const root = document.documentElement;
          const note = document.querySelector(".overview-context p.owner-form-note");
          const range = document.createRange();
          if (note) range.selectNodeContents(note);
          const lines = [...range.getClientRects()];
          return {
            usable: root.clientWidth, document: root.scrollWidth,
            body: document.body.scrollWidth,
            noteFits: !!note && note.scrollWidth <= note.clientWidth + 1 &&
              note.getBoundingClientRect().right <= root.clientWidth + 1 &&
              lines.length > 0 && lines.every(r => r.left >= -1 && r.right <= root.clientWidth + 1),
          };
        })()`);
        assert.ok(layout.document <= layout.usable + 1 &&
          layout.body <= layout.usable + 1 && layout.noteFits,
          "B-03 viewport/date context overflow at " + width + ": " + JSON.stringify(layout));
        const geometry = await evaluate(cdp, `(() => {
          const box = selector => {
            const node = document.querySelector(selector);
            if (!node) return null;
            const {top,bottom,left,right,width,height} = node.getBoundingClientRect();
            return {top,bottom,left,right,width,height};
          };
          return {
            metrics: box(".owner-day-overview [data-component=MetricStrip]"),
            feed: box(".overview-day-feed"), support: box(".overview-support"),
            focus: box(".overview-focus"),
          };
        })()`);
        const {metrics,feed,support,focus} = geometry;
        assert.ok(metrics?.height > 0 && feed?.height > 0 && support?.height > 0 && focus?.height > 0,
          "Overview composition missing at "+width);
        assert.ok(metrics.bottom <= Math.min(feed.top,support.top)+1, "Overview metrics must precede the board");
        assert.ok(Math.abs(focus.top-support.top)<=1, "Setup focus must lead support panels");
        if (width > 760) {
          assert.ok(Math.abs(feed.top-support.top)<=1 && feed.right<=support.left+1 && support.width>=279,
            "Overview desktop feed and support must be side by side");
        } else {
          assert.ok(feed.bottom<=support.top+1, "Overview narrow viewport must put the feed first");
        }
      }
      const authGeometry=Object.hasOwn(authCaptureControls,key)
        ? await checkAuthCapture(cdp,key,width) : undefined;
      const screenshot=await cdp.send("Page.captureScreenshot",{
        format:"png",fromSurface:true,captureBeyondViewport:false,
      });
      const png=Buffer.from(screenshot.data,"base64");
      assert.ok(png.length>1500,"Empty screenshot "+key);
      assert.equal(png.readUInt32BE(16),width);
      assert.equal(png.readUInt32BE(20),height);
      const file=key+"-"+width+".png";
      assert.ok(!visualRecords.some(r=>r.file===file),"Duplicate evidence "+file);
      writeFileSync(join(visualDir,file),png);
      // Strip arbitrary paths/query/hash: known route names only, no IDs.
      const route=metadata.route;
      delete metadata.route;
      const publicRoute=["/","/overview","/calendar","/services","/staff","/schedule","/locations"].includes(route)?route:"other";
      visualRecords.push({key,...visualStates[key],route:publicRoute,file,...metadata,
        actual:"CAPTURED",reference:"NOT RUN",diff:"NOT RUN",visualAcceptance:"NOT RUN",
        ...(authGeometry ? {authGeometry} : {}),
        ...(key==="B-04-day-visits" ? {dayFixture,scrollAnchor:"visit-panel-top",anchorTargetPx:anchor,anchorActualPx:metadata.dayGeometry.panel.top,topOfPage,
          comparability:"PANEL STRUCTURE ONLY",pixelAcceptance:"BLOCKED",
          comparisonReason:"Same confirmed visit times and services; original displays customer labels, runtime displays staff and status; other controls and fonts differ."} : {})});
      if (key === "B-06-service-directory" && width === 320) {
        // Preserve the ordinary top-of-page image; additionally show the
        // actual first service and its edit action after vertical scrolling.
        const scrolled = await evaluate(cdp, `(async()=>{
          const root=document.documentElement;
          const row=document.querySelector(".service-catalog [data-component=RecordRow]");
          const name=row?.querySelector(".rhythm-copy strong");
          const edit=row?.querySelector("button.rhythm-action");
          const nav=document.querySelector(".verified-owner-shell .mobile-nav");
          if (!row||!name||!edit||!nav) return null;
          row.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          const box=node=>{
            const {left,right,top,bottom,width,height}=node.getBoundingClientRect();
            return {left,right,top,bottom,width,height};
          };
          const hit=node=>{
            const r=box(node);
            return node.contains(document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2));
          };
          return {scrollY,scrollX,usable:root.clientWidth,document:root.scrollWidth,
            body:document.body.scrollWidth,row:box(row),edit:box(edit),
            navTop:box(nav).top,nameVisible:hit(name),editHit:hit(edit),
            enabled:!edit.disabled,label:edit.getAttribute("aria-label"),
            expectedLabel:"Изменить услугу: "+name.textContent.trim()};
        })()`);
        assert.ok(scrolled && scrolled.scrollY>0 && Math.abs(scrolled.scrollX)<=1 &&
          scrolled.document<=scrolled.usable+1 && scrolled.body<=scrolled.usable+1 &&
          scrolled.row.left>=-1 && scrolled.row.right<=scrolled.usable+1 &&
          scrolled.row.top>=0 && scrolled.row.bottom<=scrolled.navTop+1 &&
          scrolled.edit.width>=44 && scrolled.edit.height>=44 &&
          scrolled.nameVisible && scrolled.editHit && scrolled.enabled &&
          scrolled.label===scrolled.expectedLabel,
          "B-06 scrolled row and edit action must be reachable at 320px: "+JSON.stringify(scrolled));
        const screenshot=await cdp.send("Page.captureScreenshot",{
          format:"png",fromSurface:true,captureBeyondViewport:false,
        });
        const png=Buffer.from(screenshot.data,"base64");
        assert.ok(png.length>1500,"Empty B-06 scrolled screenshot");
        assert.equal(png.readUInt32BE(16),width);
        assert.equal(png.readUInt32BE(20),height);
        const scrolledFile="B-06-service-directory-scrolled-320.png";
        writeFileSync(join(visualDir,scrolledFile),png);
        visualRecords.at(-1).supplemental={file:scrolledFile,actual:"CAPTURED",
          state:"populated-directory-scrolled",...scrolled};
        await evaluate(cdp,"window.scrollTo(0,0)");
      }
    }
  } finally {
    await viewport(cdp,previous.width,previous.height);
    await evaluate(cdp, `(() => {
      window.scrollTo(${previous.x},${previous.y});
      const panel = document.querySelector("dialog[open]");
      if (panel) panel.scrollTop = ${priorPanelScroll};
    })()`);
  }
}

// Temporary read fixtures, after the existing calendar lifecycle checks. Never
// enable booking writes or call a mock API; only the guarded loopback test DB.
async function captureB04DayFixture(cdp,pool,owner){
  const tenant=owner.tenantId,location=owner.locationId;
  const metricStorageKey="kuki:owner:calendar:metrics:"+tenant;
  const storageSnapshot=()=>evaluate(cdp,`(()=>{
    const read=s=>Object.fromEntries(Array.from({length:s.length},(_,i)=>s.key(i)).sort().map(k=>[k,s.getItem(k)]));
    return {local:read(localStorage),session:read(sessionStorage)};
  })()`);
  const beforeStorage=await storageSnapshot();
  assert.deepEqual(beforeStorage,{local:{},session:{}},"B-04 synthetic fixture starts without browser storage");
  const staff=new Map(["Анна К.","Мария В."].map(name=>[name,randomUUID()]));
  const rows=dayFixture.visits.map(v=>({...v,serviceId:randomUUID(),customerId:randomUUID(),bookingId:randomUUID()}));
  const previous=await evaluate(cdp,"({width:innerWidth,height:innerHeight})");
  await runSqlTransaction(pool,async client=>{
    const branch=await client.query("SELECT time_zone FROM cookie_tenancy.locations WHERE tenant_id=$1 AND id=$2",[tenant,location]);
    assert.deepEqual(branch.rows,[{time_zone:dayFixture.timeZone}],"Expected the original synthetic Moscow branch");
    for(const [name,id] of staff){
      await client.query("INSERT INTO cookie_staff.staff_profiles(tenant_id,id,display_name,active,bookable) VALUES($1,$2,$3,true,false)",[tenant,id,name]);
      await client.query("INSERT INTO cookie_staff.location_assignments(tenant_id,staff_id,location_id) VALUES($1,$2,$3)",[tenant,id,location]);
    }
    for(const row of rows){
      const id=staff.get(row.staff);
      await client.query("INSERT INTO cookie_catalog.services(tenant_id,id,display_name,duration_minutes,base_price_kopecks) VALUES($1,$2,$3,$4,$5)",[tenant,row.serviceId,row.service,row.minutes,row.priceKopecks]);
      await client.query("INSERT INTO cookie_staff.service_assignments(tenant_id,staff_id,location_id,service_id) VALUES($1,$2,$3,$4)",[tenant,id,location,row.serviceId]);
      await client.query("INSERT INTO cookie_customers.customers(tenant_id,id) VALUES($1,$2)",[tenant,row.customerId]);
      await client.query(`INSERT INTO cookie_booking.bookings
        (tenant_id,id,customer_id,staff_id,location_id,service_id,status,start_at,end_at,occupied_until,service_duration_minutes_snapshot,post_service_buffer_minutes_snapshot,price_kopecks_snapshot)
        VALUES($1,$2,$3,$4,$5,$6,'Confirmed',$7::timestamptz,$7::timestamptz+$8::int*interval '1 minute',$7::timestamptz+$8::int*interval '1 minute',$8,0,$9)`,
        [tenant,row.bookingId,row.customerId,id,location,row.serviceId,dayFixture.date+"T"+row.time+":00+03:00",row.minutes,row.priceKopecks]);
    }
  });
  try {
    await viewport(cdp,1366,900);
    await button(cdp,"Филиалы");
    await requireDom(cdp,"B-04 visual calendar unmounted","location.pathname==='/locations'&&!document.querySelector('.owner-calendar')");
    await button(cdp,"Календарь");
    await requireDom(cdp,"B-04 visual calendar ready","document.querySelector('.calendar-toolbar select')?.disabled===false");
    await fill(cdp,".calendar-toolbar select",location,"change");
    await requireDom(cdp,"B-04 visual Moscow branch selected",`document.querySelector(".calendar-toolbar select")?.value===${JSON.stringify(location)} &&
      document.querySelector(".calendar-toolbar input[type=date]")?.disabled===false`);
    await fill(cdp,".calendar-toolbar input[type=date]",dayFixture.date,"change");
    await requireDom(cdp,"B-04 exact persisted fixture read",`document.querySelector(".calendar-toolbar input[type=date]")?.value===${JSON.stringify(dayFixture.date)} &&
      document.querySelector(".day-visits-head span")?.textContent.trim()==="3" &&
      ${JSON.stringify(rows.map(row=>row.bookingId))}.every(id=>!!document.querySelector('.owner-calendar-group [data-booking-id="'+id+'"]'))`);
    await captureRealVisual(cdp,"B-04-day-visits",metricStorageKey);
    // Exercise the real compact control order and day navigation at each capture viewport.
    const toolbar=".owner-calendar-is-day .calendar-toolbar";
    const dateSelector=toolbar+' input[type="date"]';
    const branchSelector=toolbar+" select";
    const todaySelector=toolbar+" .day-branch-tools button";
    const previousSelector=toolbar+" .day-date-controls button:first-child";
    const nextSelector=toolbar+" .day-date-controls button:last-child";
    const waitDate=async(value,label)=>requireDom(cdp,label,`document.querySelector(${JSON.stringify(dateSelector)})?.value===${JSON.stringify(value)} &&
      !!document.querySelector(".calendar-day-metrics [data-component=MetricStrip]") &&
      document.querySelector(${JSON.stringify(branchSelector)})?.value===${JSON.stringify(location)}`);
    const pressKey=async(key,code=key,virtual=key==="Enter"?13:key===" "?32:9)=>{
      const fields=key==="Enter"?{text:"\r",unmodifiedText:"\r"}:key===" "?{text:" ",unmodifiedText:" "}:{};
      await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key,code,windowsVirtualKeyCode:virtual,...fields});
      await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode:virtual});
    };
    for(const [width,height] of dayVisualWidths){
      await viewport(cdp,width,height);
      await evaluate(cdp,`(async()=>{window.scrollTo(0,0);document.querySelector(${JSON.stringify(branchSelector)}).focus({preventScroll:true});await new Promise(r=>requestAnimationFrame(r));})()`);
      const selectors=[branchSelector,todaySelector,previousSelector,dateSelector,nextSelector,toolbar+' [data-component="Segment"] button:first-child'];
      const active=()=>evaluate(cdp,`(${JSON.stringify(selectors)}).findIndex(s=>document.activeElement===document.querySelector(s))`);
      assert.equal(await active(),0);
      const order=[0];
      // Chromium's native date control has several internal tab stops.
      for(let i=0;i<16&&order.at(-1)!==5;i++){
        await pressKey("Tab","Tab",9);
        const index=await active();
        if(index!==order.at(-1))order.push(index);
      }
      assert.deepEqual(order,[0,1,2,3,4,5],"B-04 actual keyboard order must follow compact visual rows");
      await evaluate(cdp,`document.querySelector(${JSON.stringify(previousSelector)}).focus()`);
      await pressKey("Enter");
      await waitDate("2026-11-22","B-04 previous period via Enter");
      await evaluate(cdp,`document.querySelector(${JSON.stringify(nextSelector)}).focus()`);
      await pressKey(" ","Space",32);
      await waitDate(dayFixture.date,"B-04 next period via Space");
      const todayDate=await evaluate(cdp,`new Intl.DateTimeFormat("en-CA",{timeZone:${JSON.stringify(dayFixture.timeZone)},year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date())`);
      await evaluate(cdp,`document.querySelector(${JSON.stringify(todaySelector)}).focus()`);
      await pressKey("Enter");
      await waitDate(todayDate,"B-04 Today still navigates to branch-local day");
      await fill(cdp,dateSelector,dayFixture.date,"change");
      await waitDate(dayFixture.date,"B-04 native date choice restores fixture");
      await requireDom(cdp,"B-04 exact three persisted visits restored after date navigation",`document.querySelector(".day-visits-head span")?.textContent.trim()==="3" &&
        ${JSON.stringify(rows.map(row=>row.bookingId))}.every(id=>!!document.querySelector('.owner-calendar-group [data-booking-id="'+id+'"]'))`);
      await measureB04Document(cdp,width);
      console.log("B04_DATE_NAVIGATION_ACTIONS "+JSON.stringify({width,order,previous:"2026-11-22",next:dayFixture.date,today:todayDate,restored:dayFixture.date}));
    }
    assert.deepEqual(await storageSnapshot(),{local:{[metricStorageKey]:"shown"},session:beforeStorage.session},
      "B-04 keyboard actions may persist only their exact display preference");
    // Use the existing authorized detail route; exercise pointer, Enter and
    // Space on different persisted rows. No synthetic click handler or mutation.
    const detailGets=new Map(rows.map(row=>[row.bookingId,0]));
    cdp.onEvent("Network.requestWillBeSent",({request})=>{
      if(request.method!=="GET")return;
      const prefix="/v1/organizations/"+tenant+"/owner-calendar/";
      const path=new URL(request.url).pathname;
      const id=path.startsWith(prefix)?path.slice(prefix.length):"";
      if(detailGets.has(id))detailGets.set(id,detailGets.get(id)+1);
    });
    for(const [index,mode,width,height,mainCard=false] of [[0,"Enter",1366,900],[1,"pointer",1366,900],[2,"Space",375,812],[0,"pointer",320,568],
      [0,"Enter",1366,900,true],[2,"Space",375,812,true],[0,"pointer",320,568,true]]){
      await viewport(cdp,width,height);
      await measureB04Document(cdp,width);
      const target=mainCard?".day-visit-summary .owner-booking-detail > button":".day-visits-list button[data-component=VisitRow]";
      const hit=await evaluate(cdp,`(async()=>{
        const row=${mainCard}
          ? document.querySelector('.day-visit-summary .owner-booking-detail[data-booking-id="'+${JSON.stringify(rows[index].bookingId)}+'"] > button')
          : document.querySelectorAll(${JSON.stringify(target)})[${index}];
        if(!row)return null;
        row.scrollIntoView({block:"center",behavior:"instant"});
        row.focus({preventScroll:true});
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const b=row.getBoundingClientRect(),x=(b.left+b.right)/2,y=(b.top+b.bottom)/2;
        return {x,y,focused:document.activeElement===row,hit:row.contains(document.elementFromPoint(x,y))};
      })()`);
      assert.ok(hit?.focused&&hit.hit,"B-04 row action is not reachable");
      const id=rows[index].bookingId,before=detailGets.get(id);
      console.log("B04_ROW_ACTION start "+mode+" "+rows[index].time+" "+width+"px "+(mainCard?"main-card":"inspector"));
      if(mode==="pointer"){
        await cdp.send("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,x:hit.x,y:hit.y});
        await cdp.send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,x:hit.x,y:hit.y});
      }else{
        const enter=mode==="Enter",key=enter?"Enter":" ",code=mode,windowsVirtualKeyCode=enter?13:32;
        const text=enter?"\r":" ";
        await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key,code,windowsVirtualKeyCode,text,unmodifiedText:text});
        await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode});
      }
      await requireDom(cdp,"B-04 "+mode+" opens the corresponding protected visit",
        `document.querySelector("dialog.owner-visit-shell[open] .owner-visit-fields")?.innerText.includes(${JSON.stringify(id)})`);
      assert.equal(detailGets.get(id),before+1,"B-04 "+mode+" must issue exactly one protected detail GET");
      console.log("B04_ROW_ACTION opened "+mode+" "+rows[index].time+" "+width+"px "+(mainCard?"main-card":"inspector"));
      await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await requireDom(cdp,"B-04 visit sheet closed","!document.querySelector('dialog[open]')");
      assert.equal(detailGets.get(id),before+1,"Closing B-04 details must not reload them");
      if(mainCard) await requireDom(cdp,"B-04 main card focus restored",`document.activeElement===document.querySelector('.day-visit-summary .owner-booking-detail[data-booking-id="'+${JSON.stringify(id)}+'"] > button')`);
    }
    console.log("PASS B-04 inspector pointer, Enter and Space open exact persisted visits");
    assert.deepEqual(await storageSnapshot(),{local:{[metricStorageKey]:"shown"},session:beforeStorage.session},
      "B-04 inspector actions must not add other browser storage");
  } finally {
    // Restore only the preference written by this synthetic UI exercise.
    // Never clear storage wholesale or exempt unrelated keys from auth checks.
    await evaluate(cdp,`localStorage.removeItem(${JSON.stringify(metricStorageKey)})`);
    const restoredStorage=await storageSnapshot();
    assert.deepEqual(restoredStorage,beforeStorage,"B-04 must leave browser storage exactly as it found it");
    console.log("B04_FIXTURE_STORAGE_RESTORED "+JSON.stringify({localCount:Object.keys(restoredStorage.local).length,
      sessionCount:Object.keys(restoredStorage.session).length}));
    await runSqlTransaction(pool,async client=>{
      for(const row of rows){
        await client.query("DELETE FROM cookie_booking.bookings WHERE tenant_id=$1 AND id=$2",[tenant,row.bookingId]);
        await client.query("DELETE FROM cookie_customers.customers WHERE tenant_id=$1 AND id=$2",[tenant,row.customerId]);
        await client.query("DELETE FROM cookie_staff.service_assignments WHERE tenant_id=$1 AND staff_id=$2 AND location_id=$3 AND service_id=$4",[tenant,staff.get(row.staff),location,row.serviceId]);
        await client.query("DELETE FROM cookie_catalog.services WHERE tenant_id=$1 AND id=$2",[tenant,row.serviceId]);
      }
      for(const id of staff.values()){
        await client.query("DELETE FROM cookie_staff.location_assignments WHERE tenant_id=$1 AND staff_id=$2 AND location_id=$3",[tenant,id,location]);
        await client.query("DELETE FROM cookie_staff.staff_profiles WHERE tenant_id=$1 AND id=$2",[tenant,id]);
      }
    });
    await viewport(cdp,previous.width,previous.height);
  }
}

async function writeRealVisualManifest(cdp) {
  assert.equal(visualRecords.length,Object.keys(visualStates).reduce((total,key)=>total+captureWidths(key).length,0));
  for (const key of Object.keys(visualStates)) {
    assert.deepEqual(visualRecords.filter(r=>r.key===key).map(r=>r.width),captureWidths(key).map(v=>v[0]));
  }
  const browser=await cdp.send("Browser.getVersion");
  writeFileSync(join(visualDir,"manifest.json"),JSON.stringify({
    sourceHead:process.env.RC94_SOURCE_HEAD??null,testedSha:process.env.GITHUB_SHA??null,
    browser:browser.product,mode:"real-compiled-synthetic-postgresql",
    referenceRevision:"RC9.4",visualAcceptance:"NOT RUN",records:visualRecords,
  },null,2)+"\n");
}

async function load(cdp, origin, proof, previous) {
  if (previous) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: previous });
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    // Test harness provides only the SDK input shape, not user claims or
    // bearer/session state; the real server independently verifies HMAC.
    source: "window.Telegram={WebApp:{initData:" + JSON.stringify(proof) + "}};window.__cookieTestClockMs=0;const realNow=Date.now.bind(Date);Date.now=()=>realNow()+window.__cookieTestClockMs;",
  });
  await cdp.send("Page.navigate", { url: origin });
  return identifier;
}

async function enterTelegram(cdp, role) {
  if (role === "business") {
    await requireDom(cdp, "business role choice", "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Я представляю бизнес')");
    await button(cdp, "Я представляю бизнес");
  }
  await requireDom(cdp, "single Telegram-only login action", "!document.body.innerText.includes('email и пароль') && [...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='Войти через Telegram').length===1");
  await button(cdp, "Войти через Telegram");
}

async function loadAndEnterTelegram(cdp, origin, proof, previous, role) {
  const script = await load(cdp, origin, proof, previous);
  await enterTelegram(cdp, role);
  return script;
}

// Cold reloads in a disposable Chromium profile. The session cookie, if
// present, is intentionally preserved; HTTP cache and JS module memory are
// cold. Measure readiness inside the new document, not CDP polling latency.
async function benchmarkColdStart(cdp, surface, condition, requiredPath) {
  const profiles = [
    { name: "loopback", latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
    { name: "limited-150ms-1600-750kbps", latency: 150, downloadThroughput: 200000, uploadThroughput: 93750 },
  ];
  const source = `(() => {
    const check = () => {
      const resources = performance.getEntriesByType("resource").filter(r =>
        new URL(r.name).origin === location.origin && r.responseEnd > 0);
      if (!(${condition}) || !resources.some(r => new URL(r.name).pathname.endsWith(${JSON.stringify(requiredPath)}))) {
        requestAnimationFrame(check);
        return;
      }
      const readyMs = performance.now();
      const js = resources.filter(r => new URL(r.name).pathname.endsWith(".js"));
      const api = resources.filter(r => new URL(r.name).pathname.startsWith("/v1/"));
      const paint = performance.getEntriesByName("first-contentful-paint")[0];
      window.__kukiColdStart = {
        readyMs,
        fcpMs: paint?.startTime ?? null,
        jsTransferBytes: js.reduce((sum,r)=>sum+r.transferSize,0),
        jsDecodedBytes: js.reduce((sum,r)=>sum+r.decodedBodySize,0),
        jsCount: js.length,
        apiCount: api.length,
        authMethodsCount: api.filter(r=>new URL(r.name).pathname==="/v1/auth/methods").length,
        browserSessionCount: api.filter(r=>new URL(r.name).pathname==="/v1/auth/browser-session").length,
        identityAccountCount: api.filter(r=>new URL(r.name).pathname.startsWith("/v1/auth/identity/")).length,
        contextCount: api.filter(r=>new URL(r.name).pathname.endsWith("/session-context")).length,
        otherApiCount: api.filter(r=>{
          const path=new URL(r.name).pathname;
          return path!=="/v1/auth/methods" && path!=="/v1/auth/browser-session" &&
            !path.startsWith("/v1/auth/identity/") && !path.endsWith("/session-context");
        }).length,
      };
    };
    requestAnimationFrame(check);
  })()`;
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source });
  try {
    await viewport(cdp, 375, 812);
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    for (const { name, ...network } of profiles) {
      await cdp.send("Network.emulateNetworkConditions", { offline: false, ...network });
      const samples = [];
      for (let run=0; run<3; run++) {
        const oldOrigin = await evaluate(cdp, "performance.timeOrigin");
        await cdp.send("Page.reload", { ignoreCache: true });
        const sample = await poll("cold " + surface + " " + name, () =>
          evaluate(cdp, "performance.timeOrigin!==" + JSON.stringify(oldOrigin) + " && window.__kukiColdStart"), 45000);
        assert.ok(Number.isFinite(sample.readyMs) && sample.readyMs > 0);
        assert.ok(sample.jsCount > 0 && sample.jsDecodedBytes > 0 && sample.apiCount > 0);
        samples.push(sample);
      }
      const stats = key => {
        const values = samples.map(s=>s[key]).filter(Number.isFinite).sort((a,b)=>a-b);
        const round = n=>Math.round(n*10)/10;
        return values.length ? {n:values.length,min:round(values[0]),median:round(values[Math.floor(values.length/2)]),max:round(values.at(-1))} : null;
      };
      console.log("PERF_COLD_CI " + JSON.stringify({
        surface, profile:name, width:375, height:812, cacheDisabled:true,
        readyMs:stats("readyMs"), fcpMs:stats("fcpMs"),
        jsTransferBytes:stats("jsTransferBytes"), jsDecodedBytes:stats("jsDecodedBytes"),
        jsCount:stats("jsCount"), apiCount:stats("apiCount"),
        authMethodsCount:stats("authMethodsCount"), browserSessionCount:stats("browserSessionCount"),
        identityAccountCount:stats("identityAccountCount"), contextCount:stats("contextCount"),
        otherApiCount:stats("otherApiCount"),
      }));
    }
  } finally {
    await cdp.send("Network.emulateNetworkConditions", { offline:false, latency:0, downloadThroughput:-1, uploadThroughput:-1 });
    await cdp.send("Network.setCacheDisabled", { cacheDisabled:false });
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
}

// Read-only navigation measurements on this isolated synthetic CI workspace.
// Measure browser time, not CDP/polling latency. Report no URLs, IDs or payloads.
async function benchmarkOwnerNavigation(cdp) {
  await viewport(cdp, 1280, 800);
  const screens = [
    ["services", "/services", "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Edited Service') && !document.querySelector('.owner-form button[type=submit]')?.disabled"],
    ["calendar", "/calendar", "document.querySelector('.empty-mini')?.innerText.includes('За выбранный период записей нет') && document.querySelector('.owner-calendar input[type=date]')?.disabled===false"],
    ["schedule", "/schedule", "document.querySelector('.schedule-summary')?.innerText.includes('Synthetic E2E Staff') && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Обновить'&&!b.disabled)"],
    ["appearance", "/appearance", "document.querySelector('.brand-editor') && document.querySelector('.brand-presets button.active')?.textContent.includes('Ботаника')"],
  ];
  const samples = new Map(screens.map(([key]) => [key, []]));
  // Warm each route once; then measure 20 round trips through all four screens.
  for (let round = 0; round <= 20; round++) {
    for (const [key, path, condition] of screens) {
      const selector = ".real-owner-nav button[data-screen=" + key + "]";
      const sample = await evaluate(cdp, `(async()=> {
        const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .find(b=>b.getClientRects().length&&!b.disabled);
        if(!button || location.pathname===${JSON.stringify(path)}) throw new Error("benchmark navigation precondition");
        performance.clearResourceTimings();
        const begin = performance.now();
        let routeMs;
        button.click();
        while(performance.now()-begin<10000){
          if(routeMs===undefined && location.pathname===${JSON.stringify(path)} &&
            document.querySelector(${JSON.stringify(selector+"[aria-current=page]")})) routeMs=performance.now()-begin;
          if(routeMs!==undefined && (${condition})){
            const dataMs=performance.now()-begin;
            const requests=performance.getEntriesByType("resource")
              .filter(r=>r.startTime>=begin && r.responseEnd>0 && new URL(r.name).origin===location.origin && new URL(r.name).pathname.startsWith("/v1/"))
              .map(r=>({ms:r.duration,ttfb:r.responseStart-r.startTime}));
            return {routeMs,dataMs,requests};
          }
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }
        return {timeout:true,routeReady:routeMs!==undefined};
      })()`);
      assert.ok(!sample.timeout, "Benchmark section did not settle: " + key + ", routeReady=" + sample.routeReady);
      assert.ok(Number.isFinite(sample.dataMs) && sample.requests.length > 0, "Missing navigation timing: " + key);
      if (round > 0) samples.get(key).push(sample);
    }
  }
  function stats(values) {
    assert.ok(values.length > 0);
    const sorted = [...values].sort((a,b)=>a-b);
    const percentile = p => Math.round(sorted[Math.ceil(p*sorted.length)-1]*10)/10;
    return {n:sorted.length,p50:percentile(0.5),p95:percentile(0.95)};
  }
  for (const [screen, rows] of samples) {
    const requests = rows.flatMap(r=>r.requests);
    console.log("PERF_OWNER_CI " + JSON.stringify({
      profile:"loopback-pg-ci-1280x800-warm",screen,
      routeMs:stats(rows.map(r=>r.routeMs)),
      dataMs:stats(rows.map(r=>r.dataMs)),
      apiMs:stats(requests.map(r=>r.ms)),
      apiTtfbMs:stats(requests.map(r=>r.ttfb)),
      apiCount:stats(rows.map(r=>r.requests.length)),
    }));
  }
  await viewport(cdp, 375, 812);
}

async function waitForm(cdp, name) {
  await requireDom(cdp, name, "document.querySelector('.owner-form input') && document.querySelector('h1')");
}

// #304: exercise only the existing mounted-form same-key retry contract.
// The actual POST commits in the dedicated CI database. A browser-only lost
// response and subsequent synthetic conflict must not resolve uncertainty.
// No reload persistence, new route, recovery namespace or authorization change.
async function verifyMountedSetupRetry(cdp, pool, owner, kind) {
  const contract = {
    service: { suffix:"services", entity:"cookie_catalog.services", receipt:"cookie_catalog.service_create_receipts", id:"service_id", retry:"Повторить сохранение" },
    location: { suffix:"locations", entity:"cookie_tenancy.locations", receipt:"cookie_tenancy.location_create_receipts", id:"location_id", retry:"Повторить создание" },
    staff: { suffix:"staff", entity:"cookie_staff.staff_profiles", receipt:"cookie_staff.staff_create_receipts", id:"staff_id", retry:"Повторить сохранение" },
  }[kind];
  const endpoint="/v1/organizations/"+owner.tenantId+"/"+contract.suffix;
  // Table/column names are fixed by the three test cases, never user input.
  const snapshot=async()=> (await pool.query(
    "SELECT (SELECT count(*)::int FROM "+contract.entity+" WHERE tenant_id=$1::uuid) AS entities,"+
    "(SELECT count(*)::int FROM "+contract.receipt+" WHERE tenant_id=$1::uuid) AS receipts,"+
    "(SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM "+contract.entity+" e WHERE e.tenant_id=$1::uuid) AS records",
    [owner.tenantId])).rows[0];
  const before=await snapshot();
  const fields=await evaluate(cdp,"[...document.querySelectorAll('.owner-form input,.owner-form select')].map(e=>e.value)");
  await evaluate(cdp,"(()=>{"+
    "const original=window.fetch;const state={attempts:[],original};window.__kuki304Mounted=state;"+
    "window.fetch=async(input,init)=>{"+
      "if(init?.method!=='POST'||new URL(String(input),location.href).pathname!=="+JSON.stringify(endpoint)+")return original.call(window,input,init);"+
      "const attempt={key:new Headers(init.headers).get('idempotency-key'),body:init.body};state.attempts.push(attempt);"+
      "if(state.attempts.length===2){attempt.status=409;return Response.json({error:'idempotency-conflict'},{status:409});}"+
      "const response=await original.call(window,input,init);attempt.status=response.status;"+
      "if(response.status===201||response.status===200)attempt.id=(await response.clone().json())["+JSON.stringify(kind)+"]?.id;"+
      "if(state.attempts.length===1&&response.status===201)throw new Error('synthetic lost setup response after commit');"+
      "return response;};})()");
  const attempts=()=>evaluate(cdp,"window.__kuki304Mounted.attempts");
  const frozen="(()=>{const form=document.querySelector('.owner-form');if(!form)return false;const fields=[...form.querySelectorAll('input,select')];return fields.length>0&&fields.every(e=>e.disabled)&&form.querySelector('button[type=submit]')?.textContent.trim()==="+JSON.stringify(contract.retry)+"&&!form.querySelector('button[type=submit]').disabled&&!!document.querySelector('.alert-error')&&!document.querySelector('.alert-ok');})()";
  const assertFrozen=async()=>{
    await requireDom(cdp,"#304 "+kind+" mounted unresolved form",frozen);
    assert.deepEqual(await evaluate(cdp,"[...document.querySelectorAll('.owner-form input,.owner-form select')].map(e=>e.value)"),fields);
  };
  try {
    await submitValidForm(cdp,".owner-form");
    await assertFrozen();
    const first=await attempts();
    assert.equal(first.length,1);
    assert.equal(first[0].status,201);
    assert.ok(first[0].id&&first[0].key&&first[0].body);
    const committed=await snapshot();
    assert.equal(committed.entities,before.entities+1);
    assert.equal(committed.receipts,before.receipts+1);
    const receipt=await pool.query(
      "SELECT "+contract.id+"::text AS id FROM "+contract.receipt+
      " WHERE tenant_id=$1::uuid AND actor_identity_id=$2::uuid AND idempotency_key=$3",
      [owner.tenantId,owner.identityId,first[0].key]);
    assert.deepEqual(receipt.rows,[{id:first[0].id}]);
    assert.ok(committed.records.some(row=>row.id===first[0].id));
    // A later synthetic conflict does not prove the first commit failed.
    await button(cdp,contract.retry);
    await poll("#304 "+kind+" second response",async()=> (await attempts()).length===2);
    await assertFrozen();
    assert.ok(JSON.stringify(await snapshot())===JSON.stringify(committed));
    await button(cdp,contract.retry);
    await requireDom(cdp,"#304 "+kind+" confirmed same-key replay",
      "document.querySelector('.alert-ok') && !document.querySelector('.alert-error') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const final=await attempts();
    assert.equal(final.length,3);
    assert.deepEqual(final.map(a=>a.status),[201,409,200]);
    assert.equal(new Set(final.map(a=>a.key)).size,1);
    assert.equal(new Set(final.map(a=>a.body)).size,1);
    assert.equal(final[2].id,first[0].id);
    assert.ok(JSON.stringify(await snapshot())===JSON.stringify(committed),"Same-key replay must preserve committed entity and receipt");
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    console.log("PASS #304 mounted "+kind+": real 201 lost, later synthetic 409 remains unresolved, same key/body 200 resolves exact ID, one entity and receipt");
  } finally {
    await evaluate(cdp,"(()=>{const state=window.__kuki304Mounted;if(state){window.fetch=state.original;delete window.__kuki304Mounted;}})()");
  }
}

async function assertStored(pool, owner, locationId) {
  const result = await pool.query(
    `SELECT
       s.id::text AS service_id, s.display_name AS service_name,
       s.duration_minutes, s.post_service_buffer_minutes, s.base_price_kopecks::text AS price, s.active AS service_active, s.draft_revision,
       p.id::text AS staff_id, p.display_name AS staff_name, p.position_title,
       p.active AS staff_active, p.bookable, la.active AS location_active,
       sa.active AS assignment_active, la.location_id::text AS location_id
       FROM cookie_catalog.services s
       JOIN cookie_staff.service_assignments sa ON sa.tenant_id=s.tenant_id AND sa.service_id=s.id
       JOIN cookie_staff.staff_profiles p ON p.tenant_id=sa.tenant_id AND p.id=sa.staff_id
       JOIN cookie_staff.location_assignments la ON la.tenant_id=sa.tenant_id
         AND la.staff_id=sa.staff_id AND la.location_id=sa.location_id
      WHERE s.tenant_id=$1::uuid`,
    [owner.tenantId],
  );
  assert.equal(result.rowCount, 1, "Expected exactly one joined Service/Staff/Location");
  const row = result.rows[0];
  assert.equal(row.service_name, "Synthetic E2E Edited Service");
  assert.equal(row.duration_minutes, 50);
  assert.equal(row.post_service_buffer_minutes, 0);
  assert.equal(row.price, "125050");
  assert.equal(row.draft_revision, 1);
  assert.equal(row.staff_name, "Synthetic E2E Staff");
  assert.equal(row.position_title, "Stylist");
  assert.equal(row.staff_active, true);
  assert.equal(row.location_id, locationId);
  for (const key of ["service_active", "bookable", "location_active", "assignment_active"]) {
    assert.equal(row[key], false, "A draft was unexpectedly published: " + key);
  }
  const counts = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM cookie_catalog.services WHERE tenant_id=$1::uuid) AS services,
       (SELECT count(*)::int FROM cookie_staff.staff_profiles WHERE tenant_id=$1::uuid) AS staff,
       (SELECT count(*)::int FROM cookie_catalog.service_create_receipts WHERE tenant_id=$1::uuid) AS service_receipts,
       (SELECT count(*)::int FROM cookie_catalog.service_edit_receipts WHERE tenant_id=$1::uuid) AS edit_receipts,
       (SELECT count(*)::int FROM cookie_staff.staff_create_receipts WHERE tenant_id=$1::uuid) AS staff_receipts`,
    [owner.tenantId],
  );
  assert.deepEqual(counts.rows[0], { services: 1, staff: 1, service_receipts: 1, edit_receipts: 1, staff_receipts: 1 });
  return { serviceId: row.service_id, staffId: row.staff_id };
}

const BRANCH_NAME = "Synthetic E2E East";
const BRANCH_ZONE = "Asia/Yekaterinburg";

async function assertBranch(pool, owner) {
  const result = await pool.query(
    `SELECT id::text, display_name, time_zone FROM cookie_tenancy.locations
      WHERE tenant_id=$1::uuid ORDER BY id`,
    [owner.tenantId],
  );
  assert.equal(result.rowCount, 2, "Expected base and one browser-created Location");
  assert.ok(result.rows.some((row) => row.id === owner.locationId));
  const branch = result.rows.find((row) => row.display_name === BRANCH_NAME);
  assert.ok(branch, "Browser-created branch not present in PostgreSQL");
  assert.equal(branch.time_zone, BRANCH_ZONE);
  const receipt = await pool.query(
    `SELECT location_id::text FROM cookie_tenancy.location_create_receipts
      WHERE tenant_id=$1::uuid AND actor_identity_id=$2::uuid`,
    [owner.tenantId, owner.identityId],
  );
  assert.deepEqual(receipt.rows, [{ location_id: branch.id }]);
  return branch.id;
}

async function assertPlan(pool, owner, staffId, locationId, date) {
  const result = await pool.query(
    `SELECT id::text, staff_id::text, location_id::text,
            start_at, end_at, active, draft_revision
       FROM cookie_scheduling.shift_windows WHERE tenant_id=$1::uuid`,
    [owner.tenantId],
  );
  assert.equal(result.rowCount, 1, "Expected exactly one browser-created shift");
  const shift = result.rows[0];
  assert.equal(shift.staff_id, staffId);
  assert.equal(shift.location_id, locationId);
  // Yekaterinburg is UTC+05:00 for this current future local minute.
  assert.equal(shift.start_at.toISOString(), date + "T05:00:00.000Z");
  assert.equal(shift.end_at.toISOString(), date + "T13:00:00.000Z");
  assert.equal(shift.active, false, "A draft must never publish a shift");
  assert.equal(shift.draft_revision, 0);
  const evidence = await pool.query(
    `SELECT
      (SELECT count(*)::int FROM cookie_scheduling.shift_draft_receipts
       WHERE tenant_id=$1::uuid AND shift_id=$2::uuid AND operation='create') AS receipts,
      (SELECT count(*)::int FROM cookie_scheduling.shift_draft_audit
       WHERE tenant_id=$1::uuid AND shift_id=$2::uuid AND operation='create') AS audits,
      (SELECT count(*)::int FROM cookie_jobs.outbox_events
       WHERE tenant_id=$1::uuid AND topic='schedule.shift.draft.created') AS events`,
    [owner.tenantId, shift.id],
  );
  assert.deepEqual(evidence.rows[0], { receipts: 1, audits: 1, events: 1 });
  return shift.id;
}

async function requireOverview(cdp) {
  await button(cdp, "Обзор");
  await requireDom(cdp, "persisted organization and both branches",
    "document.querySelector('[data-component=PageHeader] h1')?.textContent.trim()==='Обзор' && " +
    "document.querySelector('[data-component=PageHeader]')?.innerText.includes('Synthetic browser salon') && " +
    "document.querySelector('.list-items')?.innerText.includes('Synthetic Central') && " +
    "document.querySelector('.list-items')?.innerText.includes(" + JSON.stringify(BRANCH_NAME) + ") && " +
    "document.querySelector('.list-items')?.innerText.includes(" + JSON.stringify(BRANCH_ZONE) + ")");
  await requireDom(cdp, "private customer staging link is scoped to this organization",
    "(() => {const a=[...document.querySelectorAll('a[data-slot=button]')].find(x=>x.textContent.includes('Открыть клиентский staging'));if(!a)return false;const u=new URL(a.href);return u.searchParams.get('surface')==='customer-staging'&&Boolean(u.searchParams.get('tenantId'));})()");
}

async function requireShift(cdp) {
  await button(cdp, "Расписание");
  await requireDom(cdp, "persisted inactive shift renders",
    "document.querySelector('.schedule-summary')?.innerText.includes('Synthetic E2E Staff') && " +
    "document.querySelector('.schedule-summary')?.innerText.includes(" + JSON.stringify(BRANCH_NAME) + ") && " +
    "document.querySelector('.schedule-summary')?.innerText.includes('Черновик') && " +
    "document.querySelector('.schedule-summary')?.innerText.includes(" + JSON.stringify(BRANCH_ZONE) + ")");
}

async function main() {
  const databaseUrl = isolatedDatabase();
  const pool = new Pool({ connectionString: databaseUrl, max: 3, application_name: "cookie-real-owner-browser-ci" });
  const botToken = "123456789:" + randomBytes(24).toString("base64url");
  const userHashSecret = randomBytes(32);
  const userId = randomInt(100000000, 999999999);
  const onboardingUserId = userId + 2_000_000_000;
  let browserData;
  let api, chrome, cdp;
  let moveOwnerBrowser, moveOwnerCdp;
  const errors = [], external = [], responses = [];
  let customerCreateRequests = 0;
  try {
    const owner = await seed(pool, botToken, userHashSecret, userId);
    const port = await freePort();
    const origin = "http://127.0.0.1:" + port + "/";
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production",
      DATABASE_URL: databaseUrl, HOST: "127.0.0.1", PORT: String(port),
      COOKIE_WEB_DIST: resolve("apps/web/dist"),
      COOKIE_TELEGRAM_AUTH_MODE: "enabled",
      COOKIE_TELEGRAM_SELF_REGISTRATION_MODE: "enabled",
      COOKIE_TELEGRAM_OIDC_MODE: "enabled",
      COOKIE_TELEGRAM_OIDC_CLIENT_ID: "123456789",
      COOKIE_TELEGRAM_OIDC_CLIENT_SECRET: randomBytes(32).toString("base64url"),
      COOKIE_TELEGRAM_OIDC_REDIRECT_URI: "https://cookie-e2e.invalid/auth/telegram/callback",
      COOKIE_TELEGRAM_OIDC_COOKIE_KEY: randomBytes(32).toString("hex"),
      COOKIE_STAGING_PUBLICATION_MODE: "enabled",
      COOKIE_STAGING_APPEARANCE_MODE: "enabled",
      COOKIE_STAGING_OWNER_CANCEL_CUTOFF_MINUTES: "0",
      COOKIE_STAGING_OWNER_RESCHEDULE_CUTOFF_MINUTES: "0",
      COOKIE_TELEGRAM_USER_HMAC_SECRET: userHashSecret.toString("hex"),
      COOKIE_TELEGRAM_BOT_TOKEN: botToken,
      COOKIE_PUBLIC_ORIGIN: "https://cookie-e2e.invalid",
    };
    api = await startServer(env, origin);
    const started = await startChromiumWithRetry({
      startAttempt: async () => {
        const dir = mkdtempSync(join(tmpdir(), "cookie-real-owner-"));
        try {
          const port = await freePort();
          const chrome = spawn(browserBinary(), [
            "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
            "--disable-background-networking", "--no-first-run",
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=" + port,
            "--user-data-dir=" + dir,
            "about:blank",
          ], { stdio: "ignore" });
          const handle = { chrome, dir, port };
          chrome.once("error", () => { handle.startupError = "spawn failed"; });
          return handle;
        } catch (error) {
          rmSync(dir, { recursive: true, force: true });
          throw error;
        }
      },
      probe: async ({ port }) => {
        const response = await getLocal("http://127.0.0.1:" + port + "/json/list");
        return JSON.parse(response.text).find((page) => page.type === "page" && page.webSocketDebuggerUrl);
      },
      disposeAttempt: async ({ chrome, dir }) => {
        await stopBrowser(chrome);
        rmSync(dir, { recursive: true, force: true });
      },
    });
    chrome = started.handle.chrome;
    browserData = started.handle.dir;
    const target = started.ready;
    cdp = createClient(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    cdp.onEvent("Runtime.exceptionThrown", () => errors.push("uncaught page exception"));
    cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (request.url.startsWith(origin) && request.method === "POST" && new URL(request.url).pathname.endsWith("/staging-customer-bookings")) customerCreateRequests++;
      if (/^https?:/.test(request.url) && !request.url.startsWith(origin)) {
        external.push("external request blocked");
      }
    });
    cdp.onEvent("Network.responseReceived", ({ response }) => {
      if (response.url.startsWith(origin)) {
        responses.push({ path: new URL(response.url).pathname, status: response.status });
      }
    });
    await viewport(cdp, 375, 812);

    rmSync(visualDir,{recursive:true,force:true});
    mkdirSync(visualDir,{recursive:true});
    let script = await load(cdp, origin, "", undefined);
    await requireDom(cdp, "self-service role selection before authentication",
      "document.body.innerText.includes('Вход и регистрация') && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Я представляю бизнес') && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Я клиент')");
    await poll("auth methods response", () => responses.some((r) => r.path === "/v1/auth/methods" && r.status === 200));
    const ownerChunk = (r) => /^\/assets\/RealOwnerWorkspace-[^/]+\.js$/.test(r.path);
    const deferredOwnerRoute = (r) => /^\/assets\/RealOwner(?:Overview|Calendar|Staff|Locations|Schedule|Appearance|Services)Page-[^/]+\.js$/.test(r.path);
    assert.equal(responses.filter(ownerChunk).length,0,"Owner workspace loaded before verification");
    assert.equal(responses.filter(deferredOwnerRoute).length,0,"Owner page loaded before verification");
    for (const [width, height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkAuthEntryWidth(cdp,"B-01 role selection "+width+"px");
    }
    await viewport(cdp,375,812);

    await captureRealVisual(cdp,"B-01-role-choice");
    await benchmarkColdStart(cdp, "anonymous-auth",
      "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Я представляю бизнес'&&!b.disabled) && !document.querySelector('.real-owner-nav')",
      "/v1/auth/methods");
    assert.equal(responses.filter(ownerChunk).length,0,"Cold anonymous loads must not download owner workspace");
    assert.equal(responses.filter(deferredOwnerRoute).length,0,"Cold anonymous loads must not download owner routes");

    const onboardingOrganization = "Synthetic onboarding salon";
    const onboardingLocation = "Synthetic onboarding branch";
    script = await load(cdp, origin, signedProof(botToken, onboardingUserId), script);
    await requireDom(cdp, "business signup role", "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Я представляю бизнес')");
    await button(cdp, "Я представляю бизнес");
    await requireDom(cdp,"login heading focused","document.activeElement?.id==='identity-auth-title' && document.activeElement.textContent==='Вход в kuki'");
    for (const [width,height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkAuthEntryWidth(cdp,"B-01 login "+width+"px");
    }
    await viewport(cdp,375,812);
    await requireDom(cdp,"B-01 login capture ready","[...document.querySelectorAll('.identity-auth-entry button')].some(b=>b.textContent.trim()==='Войти через Telegram'&&!b.disabled)");
    await captureRealVisual(cdp,"B-01-login");
    await button(cdp, "Создать учётную запись");
    await requireDom(cdp,"registration heading focused","document.activeElement?.id==='identity-auth-title' && document.activeElement.textContent==='Создать учётную запись'");
    for (const [width,height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkAuthEntryWidth(cdp,"B-01 registration "+width+"px");
    }
    await viewport(cdp,375,812);
    await requireDom(cdp, "single Telegram registration action", "[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='Зарегистрироваться через Telegram').length===1");
    await captureRealVisual(cdp,"B-01-registration");
    await evaluate(cdp, "window.__cookieOrganizationLookupCount=0;const nativeFetch=window.fetch.bind(window);window.fetch=(input,init)=>{const path=new URL(String(input),window.location.href).pathname;if(path==='/v1/auth/identity/organizations'&&window.__cookieOrganizationLookupCount++===0)return Promise.resolve(new Response(null,{status:503}));return nativeFetch(input,init);};");
    await button(cdp, "Зарегистрироваться через Telegram");
    await requireDom(cdp, "organization lookup failure keeps workspace creation closed",
      "window.__cookieOrganizationLookupCount===1 && document.body.innerText.includes('Вход подтверждён, но данные учётной записи не загрузились. Повторите загрузку.') && !document.querySelector('#organization-name')");
    await button(cdp, "Повторить загрузку");
    await requireDom(cdp, "workspace form offers IANA zones and UTC offsets",
      "window.__cookieOrganizationLookupCount===2 && document.querySelector('#organization-name') && document.querySelector('#location-name') && document.querySelector('#identity-time-zone')?.tagName==='SELECT' && document.querySelector('#identity-time-zone')?.value===Intl.DateTimeFormat().resolvedOptions().timeZone && [...document.querySelectorAll('#identity-time-zone option')].some(o=>o.value==='Europe/Moscow'&&o.textContent.includes('UTC+03:00')) && document.body.innerText.includes('относительно UTC')");
    for (const [width, height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"owner workspace signup "+width+"px");
      await checkLabeledControls(cdp,"owner workspace signup "+width+"px");
    }
    await viewport(cdp,375,812);
    await fill(cdp,"#organization-name",onboardingOrganization);
    await fill(cdp,"#location-name",onboardingLocation);
    await evaluate(cdp,"(()=>{const s=document.querySelector('#identity-time-zone');s.value='Europe/Moscow';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    assert.equal(responses.filter(ownerChunk).length,0,"Unverified identity must not load owner workspace");
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);window.__rc94WorkspacePosts=0;window.fetch=(input,init)=>{if(init?.method==='POST'&&new URL(String(input),location.href).pathname==='/v1/auth/owner/workspace')window.__rc94WorkspacePosts++;return send(input,init);};const form=document.querySelector('.identity-auth-fields');if(!form?.checkValidity())throw Error('invalid workspace form');const button=form.querySelector('button[type=submit]');button.click();button.click();})()");
    const workspaceResponse=await poll("owner workspace API response",()=>responses.find(r=>r.path==="/v1/auth/owner/workspace"));
    assert.equal(workspaceResponse.status,201,"Owner workspace response should create a workspace; UI: "+(await evaluate(cdp,"document.body.innerText")).slice(-500));
    await requireDom(cdp,"new owner navigation after signup","document.querySelector('.real-owner-nav')");
    await poll("owner workspace loaded only after verification",()=>responses.some(r=>ownerChunk(r)&&r.status===200));
    await poll("services loaded on demand",()=>responses.some(r=>/^\/assets\/RealOwnerServicesPage-[^/]+\.js$/.test(r.path)&&r.status===200));
    assert.equal(responses.filter(r=>deferredOwnerRoute(r)&&!r.path.includes("RealOwnerServicesPage-")).length,0,"Default services should not load other owner pages");
    await button(cdp,"Обзор");
    await poll("overview loaded on demand",()=>responses.some(r=>/^\/assets\/RealOwnerOverviewPage-[^/]+\.js$/.test(r.path)&&r.status===200));
    await requireDom(cdp,"new owner workspace appears after signup",
      "document.querySelector('[data-component=PageHeader]')?.innerText.includes("+JSON.stringify(onboardingOrganization)+") && document.querySelector('.list-items')?.innerText.includes("+JSON.stringify(onboardingLocation)+")");
    const onboardingRows=await pool.query(
      `SELECT o.id::text AS tenant_id,l.id::text AS location_id,l.time_zone
         FROM cookie_tenancy.organizations o
         JOIN cookie_tenancy.locations l ON l.tenant_id=o.id
        WHERE o.display_name=$1 AND l.display_name=$2`,
      [onboardingOrganization,onboardingLocation],
    );
    assert.equal(onboardingRows.rowCount,1);
    assert.equal(await evaluate(cdp,"window.__rc94WorkspacePosts"),1,"Same-task workspace double click must issue only one POST");
    assert.equal(onboardingRows.rows[0].time_zone,"Europe/Moscow");

    // Global identity remains authenticated across reload and explicit role
    // switch. No fresh Telegram proof or client-side credential storage.
    const beforeRestore = responses.length;
    await cdp.send("Page.reload", { ignoreCache: true });
    await poll("server-confirmed browser session restoration", () =>
      responses.slice(beforeRestore).some(r=>r.path==="/v1/auth/browser-session"&&r.status===200));
    await requireDom(cdp, "last global owner workspace restored after reload",
      "document.querySelector('.real-owner-nav')");
    await button(cdp,"Обзор");
    await requireDom(cdp,"same verified organization restored",
      "document.querySelector('[data-component=PageHeader]')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
    assert.ok(responses.slice(beforeRestore).some(r=>r.path.endsWith("/session-context")&&r.status===200));
    await benchmarkColdStart(cdp, "restored-owner-overview",
      "!!document.querySelector('.real-owner-nav') && document.querySelector('[data-component=PageHeader]')?.innerText.includes("+JSON.stringify(onboardingOrganization)+") && document.querySelector('.list-items')?.innerText.includes("+JSON.stringify(onboardingLocation)+")",
      "/session-context");
    assert.equal(await evaluate(cdp,"performance.getEntriesByType('resource').some(r=>/RealOwnerServicesPage-[^/]+\\.js$/.test(r.name))"),false,"Cold overview must not download the services page");
    await requireDom(cdp,"restored overview retains advertised staging link",
      "!!document.querySelector('[aria-label=\"Клиентский тест staging\"] a')");
    assert.equal(await evaluate(cdp,"performance.getEntriesByType('resource').filter(r=>new URL(r.name).pathname==='/v1/auth/methods').length"),1,"Immediate restored overview must reuse the public methods read");
    const methodsBeforeRevisit=responses.filter(r=>r.path==="/v1/auth/methods").length;
    await button(cdp,"Услуги");
    await requireDom(cdp,"services opened after cold overview","location.pathname==='/services' && !!document.querySelector('.owner-form')");
    await button(cdp,"Обзор");
    await poll("overview revisit refreshes public methods",()=>responses.filter(r=>r.path==="/v1/auth/methods").length>methodsBeforeRevisit);
    await requireDom(cdp,"overview revisit staging link restored","!!document.querySelector('[aria-label=\"Клиентский тест staging\"] a')");
    await button(cdp, "Сменить кабинет");
    await requireDom(cdp, "returned to identity chooser without sign-in",
      "document.body.innerText.includes('Настройте kuki') && !document.querySelector('.real-owner-nav')");
    await button(cdp, "Я представляю бизнес");
    await requireDom(cdp,"business account section focus","document.activeElement?.matches('.identity-auth-section h2') && document.activeElement.textContent==='Кабинет организации'");
    await requireDom(cdp, "organization still available after switching",
      "document.querySelector('.identity-organization-list')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
    // Give only the new synthetic organization's identity a private test grant.
    // The original seeded salon retains its later no-grant acceptance test.
    const dualTenant = onboardingRows.rows[0].tenant_id;
    await issueStagingGrant(pool, dualTenant, 1, new Date(Date.now()+3600000).toISOString());
    await button(cdp,"Сменить сценарий");
    await requireDom(cdp,"role chooser focus restored","document.activeElement?.id==='identity-auth-title'");
    await requireDom(cdp,"dual role client choice available",
      "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Я клиент'&&!b.disabled)");
    await button(cdp,"Я клиент");
    await requireDom(cdp,"client account section focus","document.activeElement?.matches('.identity-auth-section h2') && document.activeElement.textContent==='Клиентская запись'");
    await requireDom(cdp,"explicit first client enrollment","document.querySelector('#customer-tenant-id') && !document.querySelector('#customer-tenant-id').disabled");
    await fill(cdp,"#customer-tenant-id",dualTenant);
    await evaluate(cdp,"document.querySelector('.identity-consent input').click()");
    await requireDom(cdp,"consented client enrollment ready","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Продолжить как клиент'&&!b.disabled)");
    const customerChunk = (r) => /^\/assets\/StagingCustomerGate-[^/]+\.js$/.test(r.path);
    assert.equal(responses.filter(customerChunk).length, 0, "Customer workspace loaded before entering it");
    await button(cdp,"Продолжить как клиент");
    await poll("customer workspace loaded on demand", () =>
      responses.some((r) => customerChunk(r) && r.status === 200));
    const clientGate = "document.querySelector('[aria-label=\"Клиентский вход staging\"] h1')?.textContent.trim()==='Вход клиента подтверждён' && !document.querySelector('.real-owner-nav')";
    await requireDom(cdp,"same identity enters client workspace",clientGate);
    const enrolled = await pool.query(
      "SELECT c.customer_id::text,c.identity_id::text FROM cookie_customers.staging_customer_identities c WHERE c.tenant_id=$1::uuid",
      [dualTenant],
    );
    assert.equal(enrolled.rowCount,1);
    const roles = await pool.query(
      "SELECT DISTINCT r.base_type FROM cookie_identity.roles r JOIN cookie_identity.role_assignments a ON a.tenant_id=r.tenant_id AND a.role_id=r.id WHERE r.tenant_id=$1::uuid AND a.identity_id=$2::uuid AND a.active AND r.active ORDER BY r.base_type",
      [dualTenant,enrolled.rows[0].identity_id],
    );
    assert.deepEqual(roles.rows.map(r=>r.base_type),["client","owner"]);
    const beforeClientReload=responses.length;
    await cdp.send("Page.reload",{ignoreCache:true});
    await poll("client cookie restored",()=>responses.slice(beforeClientReload).some(r=>r.path==="/v1/auth/browser-session"&&r.status===200));
    await requireDom(cdp,"client workspace restored after reload",clientGate);
    await button(cdp,"Сменить кабинет");
    await requireDom(cdp,"identity chooser after client workspace","document.body.innerText.includes('Настройте kuki') && !document.querySelector('.real-owner-nav')");
    await button(cdp,"Я представляю бизнес");
    await requireDom(cdp,"dual role owner membership","document.querySelector('.identity-organization-list')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
    await evaluate(cdp,"[...document.querySelectorAll('.identity-organization-list button')].find(b=>b.textContent.includes("+JSON.stringify(onboardingOrganization)+")&&!b.disabled).click()");
    await requireDom(cdp,"owner workspace reentered without authentication","document.querySelector('.real-owner-nav')");
    await button(cdp,"Сменить кабинет");
    await requireDom(cdp,"client choice after returning from owner","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Я клиент'&&!b.disabled)");
    await button(cdp,"Я клиент");
    await requireDom(cdp,"existing customer visible without new enrollment","document.querySelector('[aria-label=\"Клиентские организации\"]')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
    await evaluate(cdp,"document.querySelector('[aria-label=\"Клиентские организации\"] button').click()");
    await requireDom(cdp,"existing customer reentered",clientGate);
    assert.equal(responses.slice(beforeRestore).filter(r=>r.path.endsWith("/staging-customer/enroll")).length,1,"Existing client selection must not enroll again");
    assert.deepEqual((await pool.query("SELECT c.customer_id::text,c.identity_id::text FROM cookie_customers.staging_customer_identities c WHERE c.tenant_id=$1::uuid",[dualTenant])).rows,enrolled.rows);
    // Actual committed role revocation (not a mocked 403) must close only
    // the client workspace and preserve the independently valid identity.
    await requireDom(cdp,"customer catalog ready before role revocation","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Обновить каталог'&&!b.disabled)");
    const revokedClient=await pool.query(
      "UPDATE cookie_identity.role_assignments a SET active=false FROM cookie_identity.roles r WHERE a.tenant_id=$1::uuid AND a.identity_id=$2::uuid AND a.tenant_id=r.tenant_id AND a.role_id=r.id AND r.base_type='client' AND a.active",
      [dualTenant,enrolled.rows[0].identity_id],
    );
    assert.equal(revokedClient.rowCount,1);
    const beforeDenied=responses.length;
    await button(cdp,"Обновить каталог");
    await requireDom(cdp,"revoked client returns to authenticated chooser","document.body.innerText.includes('Настройте kuki') && document.body.innerText.includes('Доступ к клиентскому кабинету не подтверждён') && !document.querySelector('.real-owner-nav')");
    assert.ok(responses.slice(beforeDenied).some(r=>r.path.endsWith("/staging-customer-offers")&&r.status===403));
    await button(cdp,"Я представляю бизнес");
    await requireDom(cdp,"owner role survives client revocation","document.querySelector('.identity-organization-list')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
    await evaluate(cdp,"[...document.querySelectorAll('.identity-organization-list button')].find(b=>b.textContent.includes("+JSON.stringify(onboardingOrganization)+")&&!b.disabled).click()");
    await requireDom(cdp,"owner workspace still accessible","document.querySelector('.real-owner-nav')");
    await evaluate(cdp, "history.replaceState({...history.state,kukiEarlierRoute:true},'')");
    await button(cdp, "Календарь");
    await requireDom(cdp, "owner navigation retains verified workspace hint",
      "location.pathname==='/calendar' && history.state?.kukiWorkspace?.role==='business'");
    await button(cdp,"Сменить кабинет");
    await requireDom(cdp,"identity chooser before logout","document.body.innerText.includes('Настройте kuki') && !document.querySelector('.real-owner-nav')");
    assert.equal(responses.slice(beforeRestore).filter(r=>r.path==="/v1/auth/telegram/identity").length,0);
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    // Simulate a transport failure before the logout request reaches the API.
    // The HttpOnly cookie is therefore still live; reload must not restore it.
    await requireDom(cdp,"ready for failed logout","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Выйти из учётной записи'&&!b.disabled)");
    await evaluate(cdp,"(()=>{const original=window.fetch.bind(window);window.fetch=(input,init)=>new URL(String(input),location.href).pathname==='/v1/auth/identity/logout'?Promise.reject(new TypeError('synthetic offline')):original(input,init);})()");
    await button(cdp,"Выйти из учётной записи");
    await requireDom(cdp,"failed logout local access closed","document.body.innerText.includes('сервер не подтвердил отзыв') && !document.querySelector('.real-owner-nav')");
    assert.equal(await evaluate(cdp,"history.state?.kukiLogoutPending"),true);
    const beforeFailedLogoutReload=responses.length;
    // Re-open the existing Telegram identity explicitly using a fresh proof
    // after checking that normal reload did not silently restore its cookie.
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument",{identifier:script});
    const freshProof=signedProof(botToken,onboardingUserId);
    ({identifier:script}=await cdp.send("Page.addScriptToEvaluateOnNewDocument",{
      source:"window.Telegram={WebApp:{initData:"+JSON.stringify(freshProof)+"}};window.__cookieTestClockMs=0;const realNow=Date.now.bind(Date);Date.now=()=>realNow()+window.__cookieTestClockMs;",
    }));
    await cdp.send("Page.reload",{ignoreCache:true});
    await requireDom(cdp,"pending logout blocks automatic restore","document.body.innerText.includes('Автоматическое восстановление отключено') && !document.body.innerText.includes('Настройте kuki') && !document.querySelector('.real-owner-nav')");
    await poll("methods after failed logout reload",()=>responses.slice(beforeFailedLogoutReload).some(r=>r.path==="/v1/auth/methods"&&r.status===200));
    assert.ok(!responses.slice(beforeFailedLogoutReload).some(r=>r.path==="/v1/auth/browser-session"));
    const beforeBackReload = responses.length;
    await evaluate(cdp, "history.back()");
    await requireDom(cdp, "earlier owner history entry after failed logout",
      "history.state?.kukiEarlierRoute===true && history.state?.kukiLogoutPending!==true && !document.querySelector('.real-owner-nav')");
    await cdp.send("Page.reload", {ignoreCache:true});
    await requireDom(cdp, "failed logout blocks restore from earlier route",
      "document.body.innerText.includes('Автоматическое восстановление отключено') && !document.querySelector('.real-owner-nav')");
    await poll("methods after earlier route reload",()=>responses.slice(beforeBackReload).some(r=>r.path==="/v1/auth/methods"&&r.status===200));
    assert.ok(!responses.slice(beforeBackReload).some(r=>r.path==="/v1/auth/browser-session"));
    await button(cdp,"Я представляю бизнес");
    await requireDom(cdp,"explicit Telegram reauthentication ready","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Войти через Telegram'&&!b.disabled)");
    await button(cdp,"Войти через Telegram");
    await requireDom(cdp,"fresh identity after failed logout","document.body.innerText.includes('Настройте kuki') && document.querySelector('.identity-organization-list')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
    assert.equal(await evaluate(cdp,"history.state?.kukiLogoutPending===true"),false);
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    // A second actual Chromium tab shares the browser cookie but not its JS
    // memory or history hint. It must close the owner UI after the first logs out.
    const {targetId:secondId}=await cdp.send("Target.createTarget",{url:"about:blank"});
    const secondTarget=await poll("second browser tab",async()=>{
      const response=await getLocal("http://127.0.0.1:"+started.handle.port+"/json/list");
      return JSON.parse(response.text).find(page=>page.id===secondId&&page.webSocketDebuggerUrl);
    });
    const second=createClient(secondTarget.webSocketDebuggerUrl);
    try {
      await second.ready;
      await second.send("Page.enable");
      await second.send("Runtime.enable");
      await second.send("Network.enable");
      await second.send("Network.setBlockedURLs",{urls:["https://*"]});
      const secondResponses=[];
      second.onEvent("Runtime.exceptionThrown",()=>errors.push("uncaught second tab exception"));
      second.onEvent("Network.responseReceived",({response})=>{
        if(response.url.startsWith(origin)) secondResponses.push({path:new URL(response.url).pathname,status:response.status});
      });
      await viewport(second,375,812);
      await load(second,origin,"",undefined);
      await requireDom(second,"second tab restores shared identity","document.body.innerText.includes('Настройте kuki')");
      await button(second,"Я представляю бизнес");
      await requireDom(second,"second tab owner membership","document.querySelector('.identity-organization-list')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
      await evaluate(second,"[...document.querySelectorAll('.identity-organization-list button')].find(b=>b.textContent.includes("+JSON.stringify(onboardingOrganization)+")&&!b.disabled).click()");
      await requireDom(second,"second tab authenticated owner","document.querySelector('.real-owner-nav')");
      assert.ok(secondResponses.some(r=>r.path==="/v1/auth/browser-session"&&r.status===200));
      assert.ok(!secondResponses.some(r=>r.path==="/v1/auth/telegram/identity"));
      await requireDom(cdp,"first tab ready to sign out","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Выйти из учётной записи'&&!b.disabled)");
      await button(cdp,"Выйти из учётной записи");
      await requireDom(cdp,"global logout before separate-account test",
        "document.body.innerText.includes('Вы вышли') && !document.querySelector('.real-owner-nav')");
      await requireDom(second,"second tab closes revoked owner UI",
        "!document.querySelector('.real-owner-nav') && document.body.innerText.includes('Сессия в браузере изменилась или завершилась')");
      assert.ok(secondResponses.some(r=>r.path==="/v1/auth/browser-session"&&r.status===401));
      assert.equal(await evaluate(second,"localStorage.length + sessionStorage.length"),0);
    } finally {
      second.close();
      await cdp.send("Target.closeTarget",{targetId:secondId});
    }
    const logoutMarker = responses.length;
    script = await load(cdp, origin, "", script);
    await poll("revoked global session no longer restores",()=>responses.slice(logoutMarker).some(r=>r.path==="/v1/auth/browser-session"&&r.status===401));

    // A fast 503 from one account endpoint must not mask a later real 401
    // from another endpoint after PostgreSQL Identity session revocation.
    // This is a source-backed browser test, not a mock authorization decision.
    script = await load(cdp, origin, signedProof(botToken,onboardingUserId), script);
    await evaluate(cdp,`(()=>{const original=window.fetch.bind(window);
      window.fetch=(input,init)=>{
        const path=new URL(String(input),location.href).pathname;
        if(path==='/v1/auth/identity/providers')return Promise.resolve(new Response(null,{status:503}));
        if(path==='/v1/auth/identity/organizations')return new Promise(resolve=>{
          window.__kukiReleaseOrganizations=()=>resolve(original(input,init));
        });
        return original(input,init);
      };
    })()`);
    await enterTelegram(cdp,"business");
    await requireDom(cdp,"transient provider error permits retry until definitive denial",
      "typeof window.__kukiReleaseOrganizations==='function' && document.body.innerText.includes('Вход подтверждён, но данные учётной записи не загрузились. Повторите загрузку.') && document.body.innerText.includes('Настройте kuki')");
    const beforeAccountDenial = responses.length;
    assert.ok((await pool.query(
      "UPDATE cookie_identity.identity_sessions SET revoked_at=clock_timestamp() WHERE identity_id=$1::uuid AND issuer='cookie-telegram' AND revoked_at IS NULL",
      [enrolled.rows[0].identity_id],
    )).rowCount >= 1);
    await evaluate(cdp,"window.__kukiReleaseOrganizations()");
    await poll("actual PostgreSQL-revoked Identity account read returns 401",()=>responses.slice(beforeAccountDenial).some(r=>r.path==="/v1/auth/identity/organizations"&&r.status===401));
    await requireDom(cdp,"late 401 clears current global account chooser",
      "document.body.innerText.includes('Сессия завершилась. Войдите снова.') && !document.body.innerText.includes('Настройте kuki') && !document.querySelector('.identity-organization-list, .identity-provider-section, .real-owner-nav')");
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    console.log("PASS account denial after parallel transient error");

    const browserAuthResponsesBefore = responses.length;
    script = await load(cdp, origin, "", script);
    await poll("regular browser auth methods response", () =>
      responses.slice(browserAuthResponsesBefore).some((r) => r.path === "/v1/auth/methods" && r.status === 200),
    );
    await button(cdp, "Я представляю бизнес");
    await requireDom(cdp, "single regular-browser Telegram action",
      "!document.body.innerText.includes('email и пароль') && [...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='Войти через Telegram').length===1");
    await evaluate(cdp, "window.Telegram.WebApp.initData='synthetic-browser-only';window.__cookieTelegramAuthRequests=[];const nativeFetch=window.fetch.bind(window);window.fetch=(input,init)=>{const path=new URL(String(input),window.location.href).pathname;if(path==='/v1/auth/telegram/oidc/start'){window.__cookieTelegramAuthRequests.push(path);return Promise.resolve(new Response(null,{status:503}));}return nativeFetch(input,init);};");
    await button(cdp, "Войти через Telegram");
    await requireDom(cdp, "regular browser starts Telegram Web authorization",
      "window.__cookieTelegramAuthRequests.length===1 && window.__cookieTelegramAuthRequests[0]==='/v1/auth/telegram/oidc/start' && document.body.innerText.includes('Сервер недоступен или не подтвердил действие. Попробуйте ещё раз.')");

    // Malformed proof must not show authenticated UI or a synthetic fallback.
    script = await load(cdp, origin + "calendar", "invalid-synthetic-proof", script);
    await enterTelegram(cdp, "business");
    await requireDom(cdp, "forged proof rejected",
      "location.pathname==='/calendar' && document.body.innerText.includes('Не удалось подтвердить вход') && !document.querySelector('.real-owner-nav')");
    assert.ok(responses.some((r) => r.path === "/v1/auth/telegram/identity" && r.status === 401));
    script = await loadAndEnterTelegram(cdp, origin + "locations", signedProof(botToken, userId), script, "business");
    await requireDom(cdp, "authenticated direct location link",
      "location.pathname==='/locations' && document.querySelector('.real-owner-nav') && document.querySelector('.list-items')?.innerText.includes('Synthetic Central')");
    await evaluate(cdp, "window.__kukiNavigationMarker=1");
    await button(cdp, "Услуги");
    await requireDom(cdp, "owner click updates path without reload",
      "location.pathname==='/services' && window.__kukiNavigationMarker===1 && document.body.innerText.includes('Услуги и цены')");
    await requireDom(cdp, "only one owner page title",
      "document.querySelectorAll('main h1').length===1 && document.querySelector('[data-component=PageHeader] h1').textContent==='Услуги и цены'");
    await requireDom(cdp, "service action ready",
      "[...document.querySelectorAll('[data-component=PageHeader] button')].some(b=>b.textContent.trim()==='Новая услуга'&&!b.disabled)");
    await button(cdp, "Новая услуга");
    await requireDom(cdp, "new service focuses the real editor",
      "document.activeElement instanceof HTMLInputElement && document.activeElement.closest('.owner-form')!==null");
    await evaluate(cdp, "history.back()");
    await requireDom(cdp, "back restores locations",
      "location.pathname==='/locations' && window.__kukiNavigationMarker===1 && document.querySelector('[data-screen=locations][aria-current=page]')");
    await evaluate(cdp, "history.forward()");
    await requireDom(cdp, "forward restores services",
      "location.pathname==='/services' && window.__kukiNavigationMarker===1 && document.querySelector('[data-screen=services][aria-current=page]')");
    await requireDom(cdp, "shared owner shell without demo controls", "document.querySelector(\'.verified-owner-shell[data-cookie-mode=api] .sidebar\') && !document.querySelector(\'.demo-ribbon, .preview-control, .onboarding-header\')");
    await requireDom(cdp, "canonical runtime owner brand", "document.querySelector('.sidebar .brand strong')?.textContent.trim() === 'kuki.' && document.querySelector('.nav-links')?.getAttribute('aria-label') === 'Разделы kuki' && document.title === 'kuki — кабинет салона'");
    const appearanceChunk = (response) => /^\/assets\/RealOwnerAppearancePage-[^/]+\.js$/.test(response.path);
    assert.equal(responses.filter(appearanceChunk).length, 0, "Appearance module loaded before navigation");
    await button(cdp, "Оформление");
    await poll("appearance module downloaded on demand", () =>
      responses.some((response) => appearanceChunk(response) && response.status === 200),
    );
    await requireDom(cdp, "real appearance draft loaded", "document.querySelector('.brand-editor') && document.body.innerText.includes('Не опубликовано') && document.querySelector('.brand-presets button')");
    await checkWidth(cdp, "real appearance 375px");
    await requireDom(cdp,"narrow appearance starts in settings","document.querySelector('.brand-settings').getClientRects().length>0 && document.querySelector('.brand-preview').getClientRects().length===0");
    const appearanceBeforePreview = responses.filter(r=>r.path.includes("/appearance")).length;
    await evaluate(cdp, "[...document.querySelectorAll('.brand-presets button')].find(b=>b.textContent.includes('Ботаника')).click()");
    await button(cdp, "Предпросмотр");
    await requireDom(cdp,"draft preview is visible with unsaved state","document.querySelector('.brand-preview').getClientRects().length>0 && document.querySelector('.brand-settings').getClientRects().length===0 && document.querySelector('.brand-preview').innerText.includes('не опубликованная страница') && document.querySelector('.brand-view-switch').innerText.includes('несохранённые изменения')");
    for (const [width,height] of [[320,568],[375,812],[768,900]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"RC9.4 appearance preview "+width+"px");
      await requireDom(cdp,"preview retained at "+width,"document.querySelector('.brand-preview').getClientRects().length>0 && document.querySelector('.brand-settings').getClientRects().length===0");
    }
    await viewport(cdp,1280,800);
    await requireDom(cdp,"desktop settings and preview side by side","document.querySelector('.brand-settings').getClientRects().length>0 && document.querySelector('.brand-preview').getClientRects().length>0 && document.querySelector('.brand-view-switch').getClientRects().length===0");
    await checkWidth(cdp,"RC9.4 desktop appearance");
    await viewport(cdp,375,812);
    await button(cdp, "Настройки");
    await requireDom(cdp,"return to settings preserves draft","document.querySelector('.brand-settings').getClientRects().length>0 && document.querySelector('.brand-preview').getClientRects().length===0 && document.querySelector('.brand-presets button.active')?.textContent.includes('Ботаника')");
    assert.equal(responses.filter(r=>r.path.includes("/appearance")).length,appearanceBeforePreview,"Preview navigation must not save, publish or refetch");
    await button(cdp, "Сохранить черновик");
    await requireDom(cdp, "appearance saved on server", "document.body.innerText.includes('Черновик сохранён на сервере') && document.querySelector('.brand-presets button.active')?.textContent.includes('Ботаника')");
    const brand = await pool.query("SELECT draft_revision::text, draft_config, published_revision FROM cookie_appearance.organization_branding WHERE tenant_id=$1::uuid", [owner.tenantId]);
    assert.equal(brand.rows[0]?.draft_revision, "1");
    assert.equal(brand.rows[0]?.draft_config.presetId, "forest");
    assert.equal(brand.rows[0]?.published_revision, null);
    await button(cdp, "Услуги");
    await button(cdp, "Оформление");
    await requireDom(cdp, "persisted appearance reloaded", "document.querySelector('.brand-presets button.active')?.textContent.includes('Ботаника') && [...document.querySelectorAll('.brand-actions button')].find(b=>b.textContent.trim()==='Опубликовать')?.disabled && [...document.querySelectorAll('.brand-assets input')].every(i=>i.matches(':disabled'))");
    assert.equal(responses.filter(appearanceChunk).length, 1, "Appearance module requested again within the same document");
    assert.ok(responses.some(r => r.status === 404 && r.path.endsWith("/appearance/published")),
      "Owner must see 404 for a never-published appearance");
    assert.ok(responses.some(r => r.status === 200 && r.path.endsWith("/appearance/publication")),
      "Explicit staging mode must serve the authenticated owner capability endpoint");

    await button(cdp, "Онлайн-запись");
    await requireDom(cdp, "owner booking unavailable without customer identity", "document.querySelector('h1')?.textContent==='Онлайн-запись' && document.body.innerText.includes('Клиентская запись — отдельный вход') && !document.querySelector('.booking-form')");
    await button(cdp, "Услуги");
    await waitForm(cdp, "real service form");
    await checkWidth(cdp, "real services 375px");
    await checkLabeledControls(cdp, "real service form");
    await requireDom(cdp, "shared service editor", "document.querySelector('form[data-component=EntityEditor].owner-form')?.getAttribute('aria-busy')==='false'");
    assert.equal(await evaluate(cdp, "document.querySelector('.owner-form').checkValidity()"), false);
    await fill(cdp, ".owner-form input:not([type=number])", "Synthetic E2E Service");
    await fill(cdp, ".owner-form input[type=number]:nth-of-type(1)", "45");
    // Enter the business inputs explicitly, including the new buffer.
    await evaluate(cdp, "(() => {const n=document.querySelectorAll('.owner-form input[type=number]');n[0].value='45';n[0].dispatchEvent(new Event('input',{bubbles:true}));n[1].value='1200';n[1].dispatchEvent(new Event('input',{bubbles:true}));})()");
    await fill(cdp, ".owner-form input[name=post-service-buffer-minutes]", "15");
    await verifyMountedSetupRetry(cdp, pool, owner, "service");
    await requireDom(cdp, "persisted service renders",
      "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Service') && document.querySelector('.list-items')?.innerText.includes('Буфер: 15 мин') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const serviceReadsBeforeFilter = responses.filter(r=>r.path.endsWith("/services")).length;
    await fill(cdp, ".service-directory input[type=search]", "  SYNTHETIC E2E  ");
    await requireDom(cdp, "case insensitive service search", "document.querySelector('.list-items [data-component=RecordRow]')?.innerText.includes('Synthetic E2E Service')");
    await button(cdp, "Активные");
    await requireDom(cdp, "draft not shown in active filter", "document.querySelector('[data-component=EmptyState]')?.innerText.includes('Услуги не найдены') && !document.querySelector('.list-items')");
    await button(cdp, "Черновики");
    await requireDom(cdp, "draft filter restores record", "document.querySelector('.list-items [data-component=RecordRow]')?.innerText.includes('Synthetic E2E Service')");
    await fill(cdp, ".service-directory input[type=search]", "no-matching-service");
    await requireDom(cdp, "search empty differs from empty catalog", "document.querySelector('[data-component=EmptyState]')?.innerText.includes('Услуги не найдены') && !document.querySelector('.list-items')");
    await button(cdp, "Сбросить фильтры");
    await requireDom(cdp, "reset restores catalog", "document.querySelector('.service-directory input').value==='' && document.querySelector('.list-items [data-component=RecordRow]') && [...document.querySelectorAll('.service-directory [aria-pressed=true]')].some(b=>b.textContent.trim()==='Все')");
    assert.equal(responses.filter(r=>r.path.endsWith("/services")).length,serviceReadsBeforeFilter,"Filtering must use the existing server snapshot");
    for (const [width,height] of [[320,568],[375,812],[768,900],[1366,900],[1440,900]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"RC9.4 service directory "+width+"px");
      await checkLabeledControls(cdp,"RC9.4 service directory "+width+"px");
      await requireDom(cdp,"B-06 service row composition "+width,`(()=>{
        const row=document.querySelector('.service-catalog [data-component=RecordRow]');
        const copy=row?.querySelector(':scope > .rhythm-copy');
        const price=row?.querySelector(':scope > .rhythm-trailing');
        const icon=row?.querySelector(':scope > .service-record-icon');
        const button=row?.querySelector(':scope > button.rhythm-action');
        const editIcon=button?.querySelector('.service-edit-icon');
        const editText=button?.querySelector('.service-edit-text');
        if(!copy||!price||!icon||!button||!editIcon||!editText)return false;
        if(button.disabled||button.getAttribute('aria-label')!=='Изменить услугу: '+copy.querySelector('strong')?.textContent.trim()||
          button.textContent.trim()!=='Изменить')return false;
        if(${width>=768})return getComputedStyle(row).display==='flex'&&
          !icon.checkVisibility()&&!editIcon.checkVisibility()&&editText.checkVisibility();
        const c=copy.getBoundingClientRect(),p=price.getBoundingClientRect(),
          b=button.getBoundingClientRect(),i=icon.getBoundingClientRect();
        return getComputedStyle(row).display==='grid'&&icon.checkVisibility()&&
          editIcon.checkVisibility()&&!editText.checkVisibility()&&
          i.width===36&&i.height===36&&b.width>=44&&b.height>=44&&
          i.right<=c.left+1&&c.right<=b.left+1&&p.top>=c.bottom-1&&
          Math.abs(p.left-c.left)<=1&&p.right<=b.left+1&&
          row.scrollWidth<=row.clientWidth+1;
      })()`);
      const geometry=await evaluate(cdp,`(()=>{
        const catalog=document.querySelector('.service-catalog')?.getBoundingClientRect();
        const workspace=document.querySelector('.service-workspace')?.getBoundingClientRect();
        const editor=document.querySelector('.service-workspace .owner-form-panel')?.getBoundingClientRect();
        return !!catalog&&!!workspace&&!!editor&&Math.abs(catalog.width-workspace.width)<=1&&editor.top>=catalog.bottom;
      })()`);
      assert.ok(geometry,"Services catalog must span workspace with editor below at "+width+"px");
    }
    await viewport(cdp,375,812);
    await captureRealVisual(cdp,"B-06-service-directory");
    const initialBuffer = await pool.query("SELECT post_service_buffer_minutes FROM cookie_catalog.services WHERE tenant_id=$1::uuid", [owner.tenantId]);
    assert.deepEqual(initialBuffer.rows, [{post_service_buffer_minutes:15}]);
    await button(cdp, "Филиалы");
    await requireDom(cdp, "real locations loaded",
      "document.querySelector('h1')?.textContent.trim()==='Филиалы' && document.querySelector('.list-items')?.innerText.includes('Synthetic Central') && document.querySelector('.owner-form input')");
    await checkWidth(cdp, "real locations 375px");
    await checkLabeledControls(cdp, "real locations form");
    await requireDom(cdp, "shared location editor", "document.querySelector('form[data-component=EntityEditor].owner-form')?.getAttribute('aria-busy')==='false'");
    await button(cdp, "Новый филиал");
    await requireDom(cdp, "new location focuses name", "document.activeElement===document.querySelector('.owner-form input')");
    assert.equal(await evaluate(cdp, "document.querySelector('.owner-form').checkValidity()"), false);
    const requestsBeforeInvalidLocation = responses.filter(r=>r.path.endsWith("/locations")).length;
    await fill(cdp, ".owner-form input[placeholder='Студия на Невском']", BRANCH_NAME);
    await fill(cdp, ".owner-form input[placeholder='Europe/Moscow']", "Invalid/Timezone");
    await submitValidForm(cdp, ".owner-form");
    await requireDom(cdp, "invalid location timezone retains input", "document.querySelector('.alert-error')?.innerText.includes('IANA') && document.querySelectorAll('.owner-form input')[1]?.value==='Invalid/Timezone'");
    assert.equal(responses.filter(r=>r.path.endsWith("/locations")).length,requestsBeforeInvalidLocation,"Invalid timezone must not send a create request");
    await fill(cdp, ".owner-form input[placeholder='Europe/Moscow']", BRANCH_ZONE);
    await verifyMountedSetupRetry(cdp, pool, owner, "location");
    await requireDom(cdp, "browser-created branch saved",
      "document.querySelector('.list-items')?.innerText.includes(" + JSON.stringify(BRANCH_NAME) + ") && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const locationId = await assertBranch(pool, owner);
    const locationsBeforeFilter = responses.filter(r=>r.path.endsWith("/locations")).length;
    await fill(cdp, ".location-directory input[type=search]", BRANCH_ZONE.toUpperCase());
    await requireDom(cdp, "location search by time zone", "document.querySelector('.list-items [data-component=RecordRow]')?.innerText.includes("+JSON.stringify(BRANCH_NAME)+")");
    await fill(cdp, ".location-directory input[type=search]", "no-matching-branch");
    await requireDom(cdp, "no matching location", "document.querySelector('[data-component=EmptyState]')?.innerText.includes('Филиалы не найдены') && !document.querySelector('.list-items')");
    await button(cdp, "Сбросить поиск");
    await requireDom(cdp, "location search reset", "document.querySelector('.location-directory input').value==='' && document.querySelector('.list-items')?.innerText.includes('Synthetic Central') && document.querySelector('.list-items')?.innerText.includes("+JSON.stringify(BRANCH_NAME)+")");
    assert.equal(responses.filter(r=>r.path.endsWith("/locations")).length,locationsBeforeFilter,"Location filtering must not request new data");
    for (const [width,height] of visualWidths) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"RC9.4 location directory "+width+"px");
      await checkLabeledControls(cdp,"RC9.4 location directory "+width+"px");
      if(width<=680) await requireDom(cdp,"B-09 fits usable viewport "+width,`(()=>{
        const root=document.documentElement;
        return root.scrollWidth<=root.clientWidth+1&&document.body.scrollWidth<=root.clientWidth+1;
      })()`);
      const layout=await evaluate(cdp,`(()=>{
        const list=document.querySelector(".location-list");
        const editor=document.querySelector(".location-editor");
        const rows=[...list.querySelectorAll("[data-component=RecordRow]")];
        const a=list.getBoundingClientRect(),b=editor.getBoundingClientRect();
        return {listFirst:a.bottom<=b.top+1,aligned:Math.abs(a.left-b.left)<=1&&Math.abs(a.width-b.width)<=1,
          rows:rows.length,icons:rows.every(row=>row.querySelector(".location-pin svg[aria-hidden=true]")),
          labels:rows.every(row=>row.querySelector(".rhythm-copy strong")?.textContent.trim()&&row.querySelector(".rhythm-copy small")?.textContent.trim()),
          fits:rows.every(row=>row.scrollWidth<=row.clientWidth+1)};
      })()`);
      assert.ok(layout.listFirst&&layout.aligned&&layout.rows===2&&layout.icons&&layout.labels&&layout.fits,
        "Location directory composition failed at "+width+": "+JSON.stringify(layout));
    }
    await viewport(cdp,375,812);
    await captureRealVisual(cdp,"B-09-location-directory");
    await requireOverview(cdp);
    await fill(cdp, ".owner-day-overview select", locationId, "change");
    await requireDom(cdp, "selected branch day loaded from API",
      "document.querySelector('.owner-day-overview select')?.value==="+JSON.stringify(locationId)+" && document.querySelector('.owner-day-overview [data-component=MetricStrip]') && document.querySelector('.owner-day-overview')?.innerText.includes('На сегодня записей нет.')");
    await checkWidth(cdp, "real overview 375px");
    await captureRealVisual(cdp,"B-03-empty-day");
    await button(cdp, "Весь календарь");
    await requireDom(cdp, "overview shortcut preserves selected branch",
      "document.querySelector('.owner-calendar select')?.value==="+JSON.stringify(locationId)+" && document.querySelector('.owner-calendar input[type=date]')?.disabled===false");

    await button(cdp, "Мастера");
    await requireDom(cdp, "real staff page", "document.querySelector('h1')?.textContent.trim()==='Команда'");
    await requireDom(cdp, "real staff form", "document.querySelectorAll('.owner-form select').length===2");
    await checkWidth(cdp, "real staff 375px");
    await checkLabeledControls(cdp, "real staff form");
    await requireDom(cdp, "shared staff editor", "document.querySelector('form[data-component=EntityEditor].owner-form')?.getAttribute('aria-busy')==='false'");
    await button(cdp, "Добавить мастера");
    await requireDom(cdp, "new staff focuses name", "document.activeElement===document.querySelector('.owner-form input')");
    assert.equal(await evaluate(cdp, "document.querySelector('.owner-form').checkValidity()"), false);
    await fill(cdp, ".owner-form select", locationId, "change");
    assert.equal(await evaluate(cdp, "document.querySelector('.owner-form select').value"), locationId);
    await fill(cdp, ".owner-form input:nth-of-type(1)", "Synthetic E2E Staff");
    await evaluate(cdp, "(() => {const n=document.querySelectorAll('.owner-form input');n[0].value='Synthetic E2E Staff';n[0].dispatchEvent(new Event('input',{bubbles:true}));n[1].value='Stylist';n[1].dispatchEvent(new Event('input',{bubbles:true}));})()");
    await verifyMountedSetupRetry(cdp, pool, owner, "staff");
    await requireDom(cdp, "persisted staff renders",
      "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const staffReadsBeforeFilter = responses.filter(r=>r.path.endsWith("/staff")||r.path.endsWith("/services")).length;
    await fill(cdp, ".staff-directory input[type=search]", "  STYLIST  ");
    await requireDom(cdp, "staff search by specialization", "document.querySelector('.list-items [data-component=RecordRow]')?.innerText.includes('Synthetic E2E Staff')");
    await fill(cdp, ".staff-directory select", locationId, "change");
    await requireDom(cdp, "staff filter uses assigned location ID", "document.querySelector('.staff-directory select').value==="+JSON.stringify(locationId)+" && document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    await evaluate(cdp, "(()=>{const s=document.querySelector('.staff-directory select');s.value=[...s.options].find(o=>o.value&&o.value!=="+JSON.stringify(locationId)+").value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await requireDom(cdp, "other branch does not show staff", "document.querySelector('[data-component=EmptyState]')?.innerText.includes('Мастера не найдены') && !document.querySelector('.list-items')");
    await fill(cdp, ".staff-directory select", locationId, "change");
    await button(cdp, "Активированы");
    await requireDom(cdp, "unpublished staff not bookable", "document.querySelector('[data-component=EmptyState]')?.innerText.includes('Мастера не найдены')");
    await button(cdp, "Черновики");
    await requireDom(cdp, "draft staff filter", "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    await fill(cdp, ".staff-directory input[type=search]", "no-matching-staff");
    await requireDom(cdp, "staff search no results", "document.querySelector('[data-component=EmptyState]')?.innerText.includes('Мастера не найдены')");
    await button(cdp, "Сбросить фильтры");
    await requireDom(cdp, "staff filters reset", "document.querySelector('.staff-directory input').value==='' && document.querySelector('.staff-directory select').value==='' && document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    assert.equal(responses.filter(r=>r.path.endsWith("/staff")||r.path.endsWith("/services")).length,staffReadsBeforeFilter,"Staff filtering must not request new data");
    await requireDom(cdp,"team counts reflect persisted draft",
      "document.querySelector('.team-counts')?.innerText.includes('0 активировано') && document.querySelector('.team-counts')?.innerText.includes('1 черновиков')");
    for (const [width,height] of [[320,568],[375,812],[768,900],[1366,900],[1440,900]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"RC9.4 staff directory "+width+"px");
      if(width < 768) await requireDom(cdp,"B-07 fits usable viewport "+width,`(()=>{
        const root=document.documentElement;
        return root.scrollWidth<=root.clientWidth+1&&document.body.scrollWidth<=root.clientWidth+1;
      })()`);
      if(width === 320) {
        await requireDom(cdp,"team shows the first record before scrolling at 320px",`(()=>{
          const first=document.querySelector('.team-directory [data-component=RecordRow]');
          const toggle=document.querySelector('.team-filter-toggle');
          return !!first&&first.getBoundingClientRect().top<innerHeight&&toggle?.getAttribute('aria-expanded')==='false'&&!document.querySelector('#team-filter-fields')?.checkVisibility();
        })()`);
        await evaluate(cdp,"document.querySelector('.team-filter-toggle').focus()");
        for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent", {type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13,...(type==="keyDown"?{text:"\r",unmodifiedText:"\r"}:{})});
        await requireDom(cdp,"team filters open by keyboard",
          "document.querySelector('.team-filter-toggle')?.getAttribute('aria-expanded')==='true'&&document.querySelector('#team-filter-fields')?.checkVisibility()");
        await checkLabeledControls(cdp,"expanded team filters at 320px");
        for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent", {type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13,...(type==="keyDown"?{text:"\r",unmodifiedText:"\r"}:{})});
        await requireDom(cdp,"team filters close by keyboard",
          "document.querySelector('.team-filter-toggle')?.getAttribute('aria-expanded')==='false'&&!document.querySelector('#team-filter-fields')?.checkVisibility()");
      }
      await checkLabeledControls(cdp,"RC9.4 staff directory "+width+"px");
      const geometry=await evaluate(cdp,`(()=>{
        const directory=document.querySelector('.team-directory')?.getBoundingClientRect();
        const workspace=document.querySelector('.team-workspace')?.getBoundingClientRect();
        const editor=document.querySelector('.team-workspace .owner-form-panel')?.getBoundingClientRect();
        return !!directory&&!!workspace&&!!editor&&Math.abs(directory.width-workspace.width)<=1&&editor.top>=directory.bottom;
      })()`);
      assert.ok(geometry,"Team directory must span workspace with editor below at "+width+"px");
    }
    await viewport(cdp,375,812);
    await captureRealVisual(cdp,"B-07-staff-directory");
    await button(cdp, "Услуги");
    await requireDom(cdp, "service edit button", "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Service')");
    await button(cdp, "Изменить");
    await requireDom(cdp, "edit selected", "document.querySelector('.owner-form')?.innerText.includes('Сохранить изменения') && document.querySelector('input[name=post-service-buffer-minutes]')?.value==='15'");
    await requireDom(cdp, "edit focuses name input", "document.activeElement===document.querySelector('.owner-form input:not([type=number])')");
    const serviceWritesBeforeCancel = responses.filter(r=>r.path.endsWith("/services")||r.path.includes("/services/")).length;
    await fill(cdp, ".owner-form input:not([type=number])", "Unsaved synthetic edit");
    await button(cdp, "Отменить редактирование");
    await requireDom(cdp, "cancel returns to empty create form", "document.querySelector('.owner-form input')?.value==='' && document.querySelector('.owner-form button[type=submit]')?.innerText.includes('Сохранить черновик')");
    assert.equal(responses.filter(r=>r.path.endsWith("/services")||r.path.includes("/services/")).length,serviceWritesBeforeCancel);
    await button(cdp, "Изменить");
    await requireDom(cdp, "reopen uses persisted service", "document.querySelector('.owner-form input')?.value==='Synthetic E2E Service'");
    await evaluate(cdp, "(() => {const inputs=document.querySelectorAll('.owner-form input');const values=['Synthetic E2E Edited Service','50','1250.50','0'];inputs.forEach((input,i)=>{input.value=values[i];input.dispatchEvent(new Event('input',{bubbles:true}));});})()");
    await submitValidForm(cdp, ".owner-form");
    await requireDom(cdp, "edited service visible", "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Edited Service') && document.querySelector('.list-items')?.innerText.includes('50 мин') && document.querySelector('.list-items')?.innerText.includes('Буфер: 0 мин')");
    await checkWidth(cdp, "edited list 375px");
    await button(cdp, "Мастера");
    await requireDom(cdp, "assignment retains edited service", "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Edited Service')");
    const beforeRestart = await assertStored(pool, owner, locationId);
    assert.ok(responses.some((r) => r.status === 200 && r.path.endsWith('/services/' + beforeRestart.serviceId)));
    const scheduleChunk = (r) => /^\/assets\/RealOwnerSchedulePage-[^/]+\.js$/.test(r.path);
    assert.equal(responses.filter(scheduleChunk).length, 0, "Schedule editor loaded before navigation");
    await button(cdp, "Расписание");
    await poll("schedule editor loaded on demand", () =>
      responses.some((r) => scheduleChunk(r) && r.status === 200));
    await requireDom(cdp, "real schedule loaded with assigned branch",
      "document.querySelector('h1')?.textContent.trim()==='Рабочий график' && document.querySelectorAll('.owner-form input[type=datetime-local]').length===2 && " +
      "document.querySelector('.owner-form .owner-form-note')?.innerText.includes(" + JSON.stringify(BRANCH_ZONE) + ")");
    await checkWidth(cdp, "real schedule 375px");
    await checkLabeledControls(cdp, "real schedule form");
    await requireDom(cdp, "shared schedule editor", "document.querySelector('form[data-component=EntityEditor].owner-form')?.getAttribute('aria-busy')==='false'");
    await button(cdp, "Новая смена");
    await requireDom(cdp, "new shift focuses staff selection", "document.activeElement===document.querySelector('.owner-form select')");
    const date = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    await evaluate(cdp, "(() => {const fields=document.querySelectorAll('.owner-form input[type=datetime-local]');" +
      "const values=" + JSON.stringify([date + "T10:00", date + "T18:00"]) + ";" +
      "fields.forEach((field,index)=>{field.value=values[index];field.dispatchEvent(new Event('change',{bubbles:true}));});})()");
    await evaluate(cdp, "(()=>{const send=window.fetch.bind(window);let lost=false;window.__rc94ShiftKeys=[];window.__rc94ShiftBodies=[];window.__rc94ShiftReject=false;window.fetch=async(input,init)=>{if(init?.method==='POST'&&String(input).endsWith('/shift-plans')){window.__rc94ShiftKeys.push(new Headers(init.headers).get('idempotency-key'));window.__rc94ShiftBodies.push(init.body);if(window.__rc94ShiftReject){window.__rc94ShiftReject=false;return Response.json({error:'idempotency-conflict'},{status:409});}const response=await send(input,init);if(!lost&&response.status===201){lost=true;throw new Error('synthetic lost shift receipt');}return response;}return send(input,init);};})()");
    await submitValidForm(cdp, ".owner-form");
    await requireDom(cdp, "shift commit unknown locks original form", "document.querySelector('.alert-error')?.innerText.includes('Результат исходного сохранения смены не подтверждён') && [...document.querySelectorAll('.owner-form input,.owner-form select')].every(e=>e.disabled) && document.querySelector('.owner-form button[type=submit]')?.innerText==='Повторить сохранение смены' && !document.querySelector('.alert-ok')");
    const unknownShiftId = await assertPlan(pool, owner, beforeRestart.staffId, locationId, date);
    await requireDom(cdp, "unknown shift blocks refresh", "[...document.querySelectorAll('[data-component=PageHeader] button')].some(b=>b.textContent.trim()==='Обновить'&&b.disabled)");
    await evaluate(cdp, "window.__rc94ShiftReject=true");
    await button(cdp, "Повторить сохранение смены");
    await requireDom(cdp, "later conflict retains shift uncertainty", "window.__rc94ShiftKeys.length===2 && !window.__rc94ShiftReject && document.querySelector('.alert-error')?.innerText.includes('Результат исходного сохранения смены не подтверждён') && [...document.querySelectorAll('.owner-form input,.owner-form select')].every(e=>e.disabled) && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    await button(cdp, "Повторить сохранение смены");
    await requireDom(cdp, "browser shift draft and server confirmation",
      "document.querySelector('.schedule-summary')?.innerText.includes('Synthetic E2E Staff') && " +
      "document.querySelector('.schedule-summary')?.innerText.includes('Черновик') && " +
      "document.querySelector('.alert-ok')?.innerText.includes('Черновик сохранён') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const shiftId = await assertPlan(pool, owner, beforeRestart.staffId, locationId, date);
    assert.equal(shiftId,unknownShiftId,"Retry must resolve original persisted draft");
    const shiftAttempts = await evaluate(cdp,"({keys:window.__rc94ShiftKeys,bodies:window.__rc94ShiftBodies})");
    assert.equal(shiftAttempts.keys.length,3);
    assert.equal(new Set(shiftAttempts.keys).size,1);
    assert.equal(new Set(shiftAttempts.bodies).size,1);
    await benchmarkOwnerNavigation(cdp);
    // The compiled API mounts the real owner publish route only because BOTH
    // explicit staging flags are set, but a separately issued live Appearance
    // grant is still mandatory. No grant is seeded at onboarding.
    await button(cdp, "Услуги");
    await button(cdp, "Оформление");
    await requireDom(cdp, "owner publish disabled without a live Appearance grant",
      "document.querySelector('.brand-editor') && " +
      "[...document.querySelectorAll('.brand-actions button')].find(b=>b.textContent.trim()==='Опубликовать')?.disabled && " +
      "document.body.innerText.includes('Публикация недоступна')");
    const appearanceGrantId = randomUUID();
    await pool.query(
      "INSERT INTO cookie_entitlement.staging_appearance_grants (tenant_id,id,expires_at) VALUES ($1::uuid,$2::uuid,clock_timestamp()+interval '1 hour')",
      [owner.tenantId, appearanceGrantId]);
    await button(cdp, "Услуги");
    await button(cdp, "Оформление");
    await requireDom(cdp, "verified owner publication button enabled by server policy and grant",
      "document.querySelector('.brand-editor') && " +
      "[...document.querySelectorAll('.brand-actions button')].find(b=>b.textContent.trim()==='Опубликовать')?.disabled===false");
    await button(cdp, "Опубликовать");
    await requireDom(cdp, "actual owner publish POST confirmed by authoritative GET",
      "document.body.innerText.includes('Сервер подтвердил публикацию оформления версии 1') && " +
      "document.querySelector('.brand-state')?.innerText.includes('Опубликовано · версия 1')");
    assert.equal(responses.filter(r => r.status === 200 && r.path.endsWith("/appearance/publish")).length, 1,
      "Expected exactly one actual owner POST to publish");
    const appearanceAudit = await pool.query(
      "SELECT revision::text,grant_id::text,actor_identity_id::text FROM cookie_appearance.publication_audit WHERE tenant_id=$1::uuid",
      [owner.tenantId]);
    assert.deepEqual(appearanceAudit.rows, [{revision:"1",grant_id:appearanceGrantId,actor_identity_id:owner.identityId}],
      "Actual owner publish must create an atomic grant-bound actor audit");
    await requireDom(cdp, "real published snapshot read into owner browser",
      "document.querySelector('.brand-state')?.innerText.includes('Опубликовано · версия 1') && " +
      "document.body.innerText.includes('На сервере опубликована версия 1 (Ботаника)') && " +
      "document.body.innerText.includes('Черновик совпадает с опубликованной версией.') && " +
      "[...document.querySelectorAll('.brand-actions button')].find(b=>b.textContent.trim()==='Опубликовать')?.disabled");
    assert.ok(responses.some(r => r.status === 200 && r.path.endsWith("/appearance/published")),
      "Missing real authenticated published Appearance GET");
    await checkWidth(cdp, "published owner appearance 375px");

    // The browser may save a newer draft, but must keep showing the older
    // published version until an independently authorized publish succeeds.
    await evaluate(cdp, "[...document.querySelectorAll('.brand-presets button')].find(b=>b.textContent.includes('Горизонт')).click()");
    await button(cdp, "Сохранить черновик");
    await requireDom(cdp, "newer owner draft cannot impersonate published theme",
      "document.querySelector('.brand-presets button.active')?.textContent.includes('Горизонт') && " +
      "document.querySelector('.brand-state')?.innerText.includes('Опубликовано · версия 1') && " +
      "document.body.innerText.includes('Текущий черновик ещё не опубликован.') && " +
      "document.body.innerText.includes('Черновик сохранён на сервере')");
    const afterNewerDraft = await pool.query(
      "SELECT draft_revision::text, draft_config, published_revision::text, published_config FROM cookie_appearance.organization_branding WHERE tenant_id=$1::uuid",
      [owner.tenantId]);
    assert.equal(afterNewerDraft.rows[0]?.draft_revision, "2");
    assert.equal(afterNewerDraft.rows[0]?.draft_config.presetId, "ocean");
    assert.equal(afterNewerDraft.rows[0]?.published_revision, "1");
    assert.equal(afterNewerDraft.rows[0]?.published_config.presetId, "forest");

    // Keep the pre-existing warm navigation benchmark's Botanika fixture.
    await evaluate(cdp, "[...document.querySelectorAll('.brand-presets button')].find(b=>b.textContent.includes('Ботаника')).click()");
    await button(cdp, "Сохранить черновик");
    await requireDom(cdp, "restored draft remains distinct from published revision",
      "document.querySelector('.brand-presets button.active')?.textContent.includes('Ботаника') && " +
      "document.querySelector('.brand-state')?.innerText.includes('Опубликовано · версия 1') && " +
      "document.body.innerText.includes('Версия черновика: 3.') && " +
      "document.body.innerText.includes('Текущий черновик ещё не опубликован.')");
    assert.equal(await evaluate(cdp, "localStorage.length + sessionStorage.length"), 0,
      "Published appearance wrote browser storage");
    assert.equal(responses.filter((r) => r.status === 201 && r.path.endsWith("/locations")).length, 1);
    assert.equal(responses.filter((r) => r.status === 201 && r.path.endsWith("/shift-plans")).length, 1);
    assert.ok(responses.some((r) => r.status === 200 && r.path.endsWith("/workspace-overview")));
    assert.ok(responses.some((r) => r.status === 201 && r.path.endsWith("/services")));
    assert.ok(responses.some((r) => r.status === 201 && r.path.endsWith("/staff")));
    assert.equal(await evaluate(cdp, "localStorage.length + sessionStorage.length"), 0, "Real mode wrote browser storage");
    await button(cdp, "Выйти");
    await requireDom(cdp, "server logout confirmed", "document.body.innerText.includes('Вы вышли') && !document.querySelector('.real-owner-nav')");
    assert.ok(responses.some((r) => r.status === 204 && r.path === "/v1/auth/logout"));
    const revoked = await pool.query(
      "SELECT count(*)::int AS count FROM cookie_identity.opaque_sessions WHERE tenant_id=$1::uuid AND revoked_at IS NOT NULL",
      [owner.tenantId],
    );
    assert.equal(revoked.rows[0]?.count, 1, "Logout did not revoke actual DB bearer");

    await stopServer(api);
    api = await startServer(env, origin);
    script = await loadAndEnterTelegram(cdp, origin, signedProof(botToken, userId), script, "business");
    await requireDom(cdp, "service persisted after process restart",
      "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Edited Service')");
    await button(cdp, "Оформление");
    await requireDom(cdp, "published appearance persists across API restart",
      "document.querySelector('.brand-presets button.active')?.textContent.includes('Ботаника') && " +
      "document.querySelector('.brand-state')?.innerText.includes('Опубликовано · версия 1') && " +
      "document.body.innerText.includes('Версия черновика: 3.') && " +
      "document.body.innerText.includes('Текущий черновик ещё не опубликован.')");
    const appearanceAfterRestart = await pool.query(
      "SELECT draft_revision::text, published_revision::text, published_config FROM cookie_appearance.organization_branding WHERE tenant_id=$1::uuid",
      [owner.tenantId]);
    assert.equal(appearanceAfterRestart.rows[0]?.draft_revision, "3");
    assert.equal(appearanceAfterRestart.rows[0]?.published_revision, "1");
    assert.equal(appearanceAfterRestart.rows[0]?.published_config.presetId, "forest");
    await button(cdp, "Мастера");
    await requireDom(cdp, "staff persisted after process restart",
      "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    await requireOverview(cdp);
    await requireShift(cdp);
    assert.equal(await assertBranch(pool, owner), locationId);
    assert.equal(await assertPlan(pool, owner, beforeRestart.staffId, locationId, date), shiftId);
    await button(cdp, "Мастера");
    await requireDom(cdp, "staff after restart", "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    for (const [width, height] of [[320, 568], [768, 900], [1280, 800]]) {
      await viewport(cdp, width, height);
      await checkWidth(cdp, "real staff " + width + "px");
      await checkLabeledControls(cdp, "real staff " + width + "px");
      await button(cdp, "Услуги");
      await requireDom(cdp, "service list at " + width, "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Edited Service')");
      await checkWidth(cdp, "real services " + width + "px");
      if (width >= 681) {
        if (width === 1280) await viewport(cdp, width, 480);
        const trigger = ".sidebar-bottom .rhythm-popover-trigger";
        const target = await evaluate(cdp,
          "(() => {const b=document.querySelector(" + JSON.stringify(trigger) + ");if(!b)return null;const r=b.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return b.contains(document.elementFromPoint(x,y))?{x,y}:null;})()");
        assert.ok(target, "Workspace account must be clickable at " + width);
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...target });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...target });
        await requireDom(cdp, "account menu opened and focused at " + width,
          "Boolean(document.activeElement?.closest('.workspace-account [popover]'))");
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await requireDom(cdp, "account menu closed and focus returned at " + width,
          "document.activeElement?.matches(" + JSON.stringify(trigger) + ") && !document.querySelector('.workspace-account [popover]')?.matches(':popover-open')");
        if (width === 1280) await viewport(cdp, width, height);
      }
      await requireOverview(cdp);
      await checkWidth(cdp, "real overview " + width + "px");
      await checkLabeledControls(cdp, "real overview " + width + "px");
      await requireShift(cdp);
      await checkWidth(cdp, "real schedule " + width + "px");
      await checkLabeledControls(cdp, "real schedule " + width + "px");
      await button(cdp, "Мастера");
      await requireDom(cdp, "staff list at " + width, "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    }
    assert.deepEqual(await assertStored(pool, owner, locationId), beforeRestart, "Restart changed persisted IDs");
    // No grant is implicit: a trusted operator explicitly grants a single
    // synthetic staging seat before the owner can perform the activation.
    await requireDom(cdp, "no staging grant", "document.body.innerText.includes('Оператор ещё не выдал тестовое разрешение')");
    await issueStagingGrant(pool, owner.tenantId, 1, new Date(Date.now()+3600000).toISOString());
    await button(cdp, "Обновить лимит");
    await requireDom(cdp, "staging seat available", "document.body.innerText.includes('Активных мастеров: 0 / 1')");
    await evaluate(cdp, "(() => {const panel=document.querySelector('[aria-label=\"Тестовая активация мастеров\"]');const s=panel.querySelector('select');s.value=s.options[1].value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await requireDom(cdp, "staging selection", "document.querySelector('[aria-label=\"Тестовая активация мастеров\"] input[type=checkbox]')?.disabled===false");
    await evaluate(cdp, "document.querySelector('[aria-label=\"Тестовая активация мастеров\"] input[type=checkbox]').click()");
    await button(cdp, "Активировать для staging");
    await requireDom(cdp, "staging seat consumed", "document.body.innerText.includes('Активных мастеров: 1 / 1') && document.querySelector('.list-items')?.innerText.includes('Активирован')");
    const publication = await pool.query(
      "SELECT (SELECT count(*)::int FROM cookie_staff.staging_publication_receipts WHERE tenant_id=$1::uuid) AS receipts, (SELECT count(*)::int FROM cookie_staff.staff_profiles WHERE tenant_id=$1::uuid AND active AND bookable) AS seats, (SELECT count(*)::int FROM cookie_scheduling.shift_windows WHERE tenant_id=$1::uuid AND active) AS shifts",
      [owner.tenantId],
    );
    assert.deepEqual(publication.rows[0], {receipts:1,seats:1,shifts:0});
    assert.ok(responses.some(r=>r.status===201&&r.path.endsWith("/staging-publication")));
    await requireDom(cdp,"team counts reflect confirmed activation",
      "document.querySelector('.team-counts')?.innerText.includes('1 активировано') && document.querySelector('.team-counts')?.innerText.includes('0 черновиков')");
    await checkWidth(cdp, "activated staging staff");
    await button(cdp, "Расписание");
    await requireDom(cdp, "draft ready for explicit publication", "document.querySelector('.schedule-summary')?.innerText.includes('Черновик') && Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Подготовить публикацию')");
    await requireDom(cdp, "one shared week filter toolbar", "document.querySelectorAll('.schedule-directory').length===1 && document.querySelectorAll('.week-toolbar .schedule-directory select').length===2 && !!document.querySelector('.week-toolbar .week-range h2')");
    const scheduleReadsBeforeFilter = responses.filter(r=>r.path.endsWith("/shift-plans")||r.path.endsWith("/staging-shift-publication")||r.path.endsWith("/staff")||r.path.endsWith("/locations")).length;
    await fill(cdp, ".schedule-directory select:first-of-type", beforeRestart.staffId, "change");
    await requireDom(cdp, "staff schedule filter", "document.querySelector('.schedule-directory select').value==="+JSON.stringify(beforeRestart.staffId)+" && document.querySelector('.schedule-summary [data-component=RecordRow]')?.innerText.includes('Черновик')");
    await evaluate(cdp, "(()=>{const s=document.querySelectorAll('.schedule-directory select')[1];s.value=[...s.options].find(o=>o.value&&o.value!=="+JSON.stringify(locationId)+").value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await requireDom(cdp, "other branch has no matching draft", "document.querySelector('[data-component=EmptyState]')?.innerText.includes('Черновики не найдены') && !document.querySelector('.schedule-summary')");
    await button(cdp, "Сбросить фильтры");
    await requireDom(cdp, "schedule reset restores draft and publish action", "[...document.querySelectorAll('.schedule-directory select')].every(s=>s.value==='') && document.querySelector('.schedule-summary')?.innerText.includes('Черновик')");
    assert.equal(responses.filter(r=>r.path.endsWith("/shift-plans")||r.path.endsWith("/staging-shift-publication")||r.path.endsWith("/staff")||r.path.endsWith("/locations")).length,scheduleReadsBeforeFilter,"Schedule filtering must use existing reads");
    await button(cdp, "Подготовить публикацию");
    await requireDom(cdp, "confirmation before active shift", "document.querySelector('[aria-label=\"Подтверждение публикации смены\"]')");
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM cookie_scheduling.shift_windows WHERE tenant_id=$1::uuid AND active",[owner.tenantId])).rows[0].count,0);
    await button(cdp, "Подтвердить публикацию");
    await requireDom(cdp, "published shift read after commit", "document.querySelector('.schedule-summary [data-component=ScheduleRow]')?.innerText.includes('Опубликована в тестовом контуре')");
    await evaluate(cdp, "(()=>{const s=document.querySelectorAll('.schedule-directory select')[1];s.value=[...s.options].find(o=>o.value&&o.value!=="+JSON.stringify(locationId)+").value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await requireDom(cdp, "published shift filter no match", "[...document.querySelectorAll('[data-component=EmptyState]')].some(e=>e.innerText.includes('Опубликованные смены не найдены')) && !document.querySelector('[data-component=ScheduleRow]')");
    await button(cdp, "Сбросить фильтры");
    await requireDom(cdp, "published shift reset", "document.querySelector('[data-component=ScheduleRow]')?.innerText.includes('Опубликована в тестовом контуре')");
    for (const [width,height] of [[320,568],[375,812],[768,900],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"RC9.4 schedule directory "+width+"px");
      await checkLabeledControls(cdp,"RC9.4 schedule directory "+width+"px");
    }
    await viewport(cdp,375,812);
    const weekReadCount=responses.filter(r=>r.path.endsWith("/shift-plans")||r.path.endsWith("/staging-shift-publication")).length;
    await requireDom(cdp,"mobile date initially collapsed",
      "document.querySelector('.week-date-toggle')?.getAttribute('aria-expanded')==='false' && !document.querySelector('.schedule-week input[type=date]').checkVisibility()");
    await evaluate(cdp,"document.querySelector('.week-date-toggle').focus()");
    for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent",{type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13,...(type==="keyDown"?{text:"\r",unmodifiedText:"\r"}:{})});
    await requireDom(cdp,"mobile date available by keyboard",
      "document.querySelector('.week-date-toggle')?.getAttribute('aria-expanded')==='true' && document.querySelector('.schedule-week input[type=date]').checkVisibility()");
    await fill(cdp,".schedule-week input[type=date]",date,"change");
    await evaluate(cdp,"document.querySelector('.week-date-toggle').click()");
    await requireDom(cdp,"published shift visible in branch-local week",
      "!!document.querySelector('.week-mobile [data-week-date="+JSON.stringify(date)+"] [data-week-state=published]')");
    for(const [width,height] of [[320,568],[375,812],[768,900],[1366,900],[1440,900]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"RC9.4 week grid "+width+"px");
      await requireDom(cdp,"B-08 note order and usable viewport "+width,`(()=>{
        const root=document.documentElement,section=document.querySelector('.schedule-week');
        const notes=section&&[...section.querySelectorAll('.week-note-mobile,.week-note-desktop')].filter(e=>e.checkVisibility());
        if(!notes||notes.length!==1)return false;
        const note=notes[0], mobile=${width<768};
        if(!mobile)return note.classList.contains('week-note-desktop');
        const grid=section.querySelector('.week-mobile');
        return !!grid&&note.classList.contains('week-note-mobile')&&
          !!(grid.compareDocumentPosition(note)&Node.DOCUMENT_POSITION_FOLLOWING)&&
          root.scrollWidth<=root.clientWidth+1&&document.body.scrollWidth<=root.clientWidth+1;
      })()`);
      await requireDom(cdp,"date controls adapt to width "+width,`(()=>{
        const input=document.querySelector('.schedule-week input[type=date]'), toggle=document.querySelector('.week-date-toggle');
        if(!input||!toggle)return false;
        if(${width>=768})return input.checkVisibility()&&!toggle.checkVisibility();
        const selects=[...document.querySelectorAll('.schedule-week .schedule-directory > .field select')];
        if(selects.length!==2||!selects.every(e=>e.checkVisibility()))return false;
        const a=selects[0].getBoundingClientRect(),b=selects[1].getBoundingClientRect();
        return toggle.checkVisibility()&&!input.checkVisibility()&&toggle.getBoundingClientRect().height>=44&&
          a.height>=44&&b.height>=44&&Math.abs(a.top-b.top)<=2&&a.right<=b.left;
      })()`);
      const grid=await evaluate(cdp,`(()=>{
        const desktop=document.querySelector('.week-desktop');
        const mobile=document.querySelector('.week-mobile');
        return {desktop:!!desktop?.getClientRects().length,mobile:!!mobile?.getClientRects().length,
          columns:desktop?.querySelectorAll('[role=columnheader]').length,days:mobile?.querySelectorAll('.week-mobile-day').length};
      })()`);
      assert.deepEqual(grid,{desktop:width>=1100,mobile:width<1100,columns:8,days:7});
      if ([320,375,1366].includes(width)) {
        const cell = '[data-week-date='+JSON.stringify(date)+']';
        const desktop = '.week-desktop '+cell+' [data-week-state=published]';
        const mobile = '.week-mobile '+cell+' [data-week-state=published]';
        const full = await evaluate(cdp, `document.querySelector(${JSON.stringify(desktop+" > span")})?.textContent.trim()`);
        assert.ok(full?.includes("10:00") && full.includes("18:00") && full.includes(BRANCH_ZONE));
        if (width === 1366) {
          await requireDom(cdp,"desktop keeps full shift interval",`(()=>{
            const t=document.querySelector(${JSON.stringify(desktop)});
            return !!t?.getClientRects().length && !t.querySelector('summary') &&
              t.querySelector('small')?.textContent==='Опубликована в тестовом контуре';
          })()`);
        } else {
          const mobileSelector=JSON.stringify(mobile);
          await requireDom(cdp,"compact mobile shift and empty days "+width,`(()=>{
            const t=document.querySelector(${mobileSelector}),d=t?.closest('.week-mobile-day');
            const p=t?.closest('.week-mobile-person'),s=t?.querySelector('summary');
            if(!d||!p||!s||t.open)return false;
            const identity=p.querySelector(':scope > .week-mobile-identity');
            const name=identity?.querySelector(':scope > strong'),avatar=identity?.querySelector('.rhythm-avatar');
            if(!identity||!name||!avatar)return false;
            const h=d.querySelector('h3').getBoundingClientRect(),n=name.getBoundingClientRect();
            const r=t.getBoundingClientRect(),b=s.getBoundingClientRect();
            return h.right<=n.left+1 && n.right<=r.left+1 && b.height>=44 && r.height>=72 &&
              avatar.checkVisibility()===${width>360} && avatar.getAttribute('aria-hidden')==='true' &&
              [d,p,identity,t,s].every(e=>e.scrollWidth<=e.clientWidth+1) &&
              s.querySelector('.week-short-time')?.textContent.trim()==='10:00–18:00' &&
              s.querySelector('.week-branch')?.textContent.trim()===${JSON.stringify(BRANCH_NAME)} &&
              s.querySelector('small')?.textContent==='Опубликована в тестовом контуре' &&
              !t.querySelector('.week-full-time').checkVisibility() &&
              [...document.querySelectorAll('.week-mobile .week-mobile-day')].filter(e=>!e.querySelector('[data-week-state]'))
                .every(e=>e.querySelector('.week-empty')?.textContent.trim()==='Нет смен в текущей выдаче');
          })()`);
          await evaluate(cdp,`document.querySelector(${mobileSelector}).querySelector('summary').focus()`);
          for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent",{type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13,...(type==="keyDown"?{text:"\r",unmodifiedText:"\r"}:{})});
          await requireDom(cdp,"full interval accessible through native details",`(()=>{
            const t=document.querySelector(${mobileSelector}),p=t?.querySelector('.week-full-time');
            return t?.open && p?.checkVisibility() && p.textContent.trim()===${JSON.stringify(full)};
          })()`);
          for (const type of ["keyDown","keyUp"]) await cdp.send("Input.dispatchKeyEvent",{type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13,...(type==="keyDown"?{text:"\r",unmodifiedText:"\r"}:{})});
          await requireDom(cdp,"mobile disclosure closes",`!document.querySelector(${mobileSelector}).open`);
          await checkWidth(cdp,"compact B-08 "+width);
        }
      }
    }
    await viewport(cdp,375,812);
    const publishedWeekTile=".week-mobile [data-week-date="+JSON.stringify(date)+"] [data-week-state=published]";
    await evaluate(cdp,`document.querySelector('.schedule-week button[aria-label="Следующая неделя"]').click()`);
    await requireDom(cdp,"next week hides the original published shift",
      `!document.querySelector(${JSON.stringify(publishedWeekTile)})`);
    await evaluate(cdp,`document.querySelector('.schedule-week button[aria-label="Предыдущая неделя"]').click()`);
    await requireDom(cdp,"previous week restores the published shift",
      `!!document.querySelector(${JSON.stringify(publishedWeekTile)})`);
    assert.equal(responses.filter(r=>r.path.endsWith("/shift-plans")||r.path.endsWith("/staging-shift-publication")).length,weekReadCount,"Week projection must not issue new shift requests");
    await viewport(cdp,375,812);
    await captureRealVisual(cdp,"B-08-published-schedule");
    const shifts = await pool.query("SELECT id::text,active FROM cookie_scheduling.shift_windows WHERE tenant_id=$1::uuid",[owner.tenantId]);
    assert.equal(shifts.rowCount,1);
    assert.equal(shifts.rows[0].active,true);
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-shift-publication")));
    await requireDom(cdp,"server preview controls","document.querySelector('[aria-label=\"Предпросмотр записи staging\"] select')?.options.length===2");
    await evaluate(cdp,"(() => {const p=document.querySelector('[aria-label=\"Предпросмотр записи staging\"]');const s=p.querySelector('select');s.value=s.options[1].value;s.dispatchEvent(new Event('change',{bubbles:true}));const d=p.querySelector('input[type=date]');d.value="+JSON.stringify(date)+";d.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await button(cdp,"Проверить слоты");
    await requireDom(cdp,"server calculated preview","document.body.innerText.includes('Найдено слотов: 29.')");
    await requireDom(cdp,"schedule preview distinguishes visit and staff occupancy",
      "(()=>{const rows=[...document.querySelectorAll('.availability-preview [data-slot-start]')];return rows.length===29&&rows.every(r=>r.querySelector('[data-slot-service]')?.textContent.includes('Услуга:')&&r.querySelector('[data-slot-occupancy]')?.textContent.includes('Мастер занят до:')&&r.dataset.slotEnd===r.dataset.slotOccupiedUntil);})()");
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-availability")));
    await viewport(cdp,375,812);
    await checkWidth(cdp,"real availability 375px");
    await checkWidth(cdp, "published staging schedule");
    await checkLabeledControls(cdp, "published staging schedule");
    // Exercise the real server calculation with a nonzero buffer, without
    // changing the existing zero-buffer booking and recovery fixtures below.
    // Only this synthetic test tenant's catalog field is seeded temporarily.
    const setPreviewBuffer = (minutes, previous) => pool.query(
      "UPDATE cookie_catalog.services SET post_service_buffer_minutes=$3 WHERE tenant_id=$1::uuid AND id=$2::uuid AND post_service_buffer_minutes=$4",
      [owner.tenantId,beforeRestart.serviceId,minutes,previous],
    );
    assert.equal((await setPreviewBuffer(15,0)).rowCount,1);
    try {
      const previewRequestCount = responses.filter(r=>r.path.endsWith("/staging-availability")&&r.status===200).length;
      await button(cdp,"Проверить слоты");
      await requireDom(cdp,"nonzero server buffer reduces availability to 28 slots",
        "document.body.innerText.includes('Найдено слотов: 28.')");
      await requireDom(cdp,"nonzero buffer displays actual service and occupancy timestamps",
        "(()=>{const rows=[...document.querySelectorAll('.availability-preview [data-slot-start]')];const fmt=new Intl.DateTimeFormat('ru-RU',{timeZone:"+JSON.stringify(BRANCH_ZONE)+",year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZoneName:'shortOffset'});return rows.length===28&&rows.every(r=>{const start=Date.parse(r.dataset.slotStart),end=Date.parse(r.dataset.slotEnd),occupied=Date.parse(r.dataset.slotOccupiedUntil);return end-start===50*60000&&occupied-end===15*60000&&r.querySelector('[data-slot-service]')?.textContent.trim()===('Услуга: '+fmt.format(start)+' – '+fmt.format(end))&&r.querySelector('[data-slot-occupancy]')?.textContent.trim()===('Мастер занят до: '+fmt.format(occupied));});})()");
      const visibleSlots=await evaluate(cdp,"[...document.querySelectorAll('.availability-preview [data-slot-start]')].map(r=>({start:r.dataset.slotStart,end:r.dataset.slotEnd,occupied:r.dataset.slotOccupiedUntil}))");
      const publishedWindow=await pool.query(
        "SELECT start_at,end_at FROM cookie_scheduling.shift_windows WHERE tenant_id=$1::uuid AND id=$2::uuid AND active",
        [owner.tenantId,shifts.rows[0].id],
      );
      assert.equal(publishedWindow.rowCount,1);
      const windowStart=Date.parse(publishedWindow.rows[0].start_at);
      const windowEnd=Date.parse(publishedWindow.rows[0].end_at);
      assert.equal(Date.parse(visibleSlots[0].start),windowStart);
      assert.ok(visibleSlots.every(slot=>Date.parse(slot.occupied)<=windowEnd));
      assert.ok(Date.parse(visibleSlots.at(-1).occupied)+15*60000>windowEnd,
        "Next grid start must not fit including the buffer");
      assert.equal(responses.filter(r=>r.path.endsWith("/staging-availability")&&r.status===200).length,previewRequestCount+1);
      await checkWidth(cdp,"nonzero buffer preview 375px");
    } finally {
      assert.equal((await setPreviewBuffer(0,15)).rowCount,1);
    }
    await button(cdp,"Проверить слоты");
    await requireDom(cdp,"restored zero buffer uses fresh server preview",
      "document.body.innerText.includes('Найдено слотов: 29.') && [...document.querySelectorAll('.availability-preview [data-slot-start]')].length===29 && [...document.querySelectorAll('.availability-preview [data-slot-start]')].every(r=>r.dataset.slotEnd===r.dataset.slotOccupiedUntil)");
    console.log("PASS actual owner availability: nonzero 15-minute buffer, service/occupancy text, shift end bound and restored zero-buffer preview.");
    await button(cdp, "Выйти");
    await requireDom(cdp, "logout before shift persistence check", "document.body.innerText.includes('Вы вышли')");
    await stopServer(api);
    api = await startServer(env, origin);
    script = await loadAndEnterTelegram(cdp, origin, signedProof(botToken, userId), script, "business");
    await requireDom(cdp, "authenticated after schedule restart", "document.querySelector('.real-owner-nav')");
    await button(cdp,"Расписание");
    await requireDom(cdp,"published shift persisted after restart","document.querySelector('.schedule-summary')?.innerText.includes('Опубликована в тестовом контуре')");
    assert.deepEqual((await pool.query("SELECT id::text,active FROM cookie_scheduling.shift_windows WHERE tenant_id=$1::uuid",[owner.tenantId])).rows,shifts.rows);

    assert.deepEqual(shifts.rows,[{id:shiftId,active:true}],"Existing draft must be published, not replaced");
    await button(cdp, "Выйти");
    await requireDom(cdp, "owner logout before customer", "document.body.innerText.includes('Вы вышли')");
    const customerUserId = userId + 1000000000;
    await provisionStagingCustomer(pool,createTelegramMiniAppProofVerifier({botToken,maxAgeSeconds:300}),userHashSecret,{
      tenantId:owner.tenantId,rawInitData:signedProof(botToken,customerUserId),consentConfirmed:true,
    });
    const beforeWrongRole=responses.length;
    script=await loadAndEnterTelegram(cdp,origin,signedProof(botToken,customerUserId),script,"business");
    await requireDom(cdp,"legacy client rejected from business workspace",
      "document.body.innerText.includes('Не удалось подтвердить вход') && !document.querySelector('.real-owner-nav')");
    assert.ok(responses.slice(beforeWrongRole).some(r=>r.status===403&&r.path.endsWith("/session-context")));
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,customerUserId),script,"customer");
    await requireDom(cdp,"verified client context","document.querySelector('[aria-label=\"Клиентский вход staging\"] h1')?.innerText==='Вход клиента подтверждён' && !document.querySelector('.real-owner-nav')");
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-customer-context")));
    await checkWidth(cdp,"real client context");
    const panel='[aria-label="Клиентская витрина staging"]';
    const serviceChoice = "document.querySelector("+JSON.stringify(panel+" [data-component=ChoiceList] button")+")";
    await requireDom(cdp,"published client catalog",serviceChoice);
    await requireDom(cdp,"future booking steps and continue unavailable",
      "document.querySelectorAll("+JSON.stringify(panel+" .rhythm-steps button:disabled")+")?.length===3 && [...document.querySelectorAll("+JSON.stringify(panel+" button")+ ")].some(b=>b.textContent.trim()==='Продолжить'&&b.disabled)");
    await fill(cdp, panel+" input[type=search]", "несуществующая услуга");
    await requireDom(cdp,"no matching services","document.querySelector("+JSON.stringify(panel)+")?.innerText.includes('Услуги по вашему запросу не найдены')");
    await fill(cdp, panel+" input[type=search]", "");
    await requireDom(cdp,"service returns after clearing search",serviceChoice);
    await evaluate(cdp,serviceChoice+".click()");
    await button(cdp,"Продолжить");
    await requireDom(cdp,"next step heading receives focus",
      "document.activeElement?.matches("+JSON.stringify(panel+" [data-component=BookingLayout] h2")+") && document.activeElement.textContent==='Филиал и мастер'");
    const beforeSectionJump = responses.length;
    await button(cdp,"К моим записям");
    await requireDom(cdp,"history navigation focus","document.activeElement?.matches('[aria-label=\"Мои записи\"] h2')");
    await button(cdp,"К онлайн-записи");
    await requireDom(cdp,"booking navigation preserves active step","document.activeElement?.matches('[data-component=BookingLayout] h2') && document.activeElement.textContent==='Филиал и мастер'");
    assert.equal(responses.slice(beforeSectionJump).filter(r=>r.path.endsWith("/staging-customer-offers")||r.path.endsWith("/staging-customer-history")).length,0,"Section navigation must not remount or refetch");
    const choiceSelector = label => panel+' [data-component="ChoiceList"][aria-label="'+label+'"] button[data-component="ChoiceRow"]';
    const chooseBranchAndStaff = async () => {
      for (const label of ["Филиал", "Мастер"]) {
        const selector = choiceSelector(label);
        await requireDom(cdp,"available selection "+label,
          "document.querySelectorAll("+JSON.stringify(selector)+").length===1 && !document.querySelector("+JSON.stringify(selector)+").disabled");
        await evaluate(cdp,"document.querySelector("+JSON.stringify(selector)+").click()");
        await requireDom(cdp,"selected "+label,
          "document.querySelector("+JSON.stringify(selector+"[aria-pressed=true]")+")");
      }
    };
    await requireDom(cdp,"staff hidden before branch","!document.querySelector("+JSON.stringify(choiceSelector("Мастер"))+")");
    await chooseBranchAndStaff();
    for (const [width,height] of [[320,568],[375,812],[768,900],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"branch and staff choices "+width+"px");
      await checkLabeledControls(cdp,"branch and staff choices "+width+"px");
    }
    await viewport(cdp,375,812);
    await button(cdp,"Продолжить");
    await requireDom(cdp,"client date enabled","!document.querySelector("+JSON.stringify(panel+" input[type=date]")+")?.disabled");
    await evaluate(cdp,"(()=>{const d=document.querySelector("+JSON.stringify(panel+" input[type=date]")+");d.value="+JSON.stringify(date)+";d.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await button(cdp,"Найти свободное время");
    await requireDom(cdp,"real customer slots","document.querySelectorAll("+JSON.stringify(panel+" .customer-slot-choice")+")?.length===29");
    await evaluate(cdp,"document.querySelector("+JSON.stringify(panel+" .customer-slot-choice")+").click()");
    await evaluate(cdp,"document.querySelectorAll("+JSON.stringify(panel+" .rhythm-steps button") + ")[1].click()");
    const selectedChoices = "[...document.querySelectorAll("+JSON.stringify(panel+' [data-component="ChoiceRow"][aria-pressed="true"]')+")].map(b=>b.textContent.trim())";
    await requireDom(cdp,"selected branch and staff preserved on back",selectedChoices+".length===2");
    const chosenBranchAndStaff = await evaluate(cdp,selectedChoices);
    // Re-selecting an already selected branch must not clear valid downstream state.
    await evaluate(cdp,"document.querySelector("+JSON.stringify(choiceSelector("Филиал")+"[aria-pressed=true]")+").click()");
    assert.deepEqual(await evaluate(cdp,selectedChoices),chosenBranchAndStaff);
    await button(cdp,"Продолжить");
    await requireDom(cdp,"selected time preserved on return",
      "document.querySelector("+JSON.stringify(panel+" .customer-slot-choice[aria-pressed=true]")+")");
    await evaluate(cdp,"document.querySelectorAll("+JSON.stringify(panel+" .rhythm-steps button") + ")[1].click()");
    assert.deepEqual(await evaluate(cdp,
      selectedChoices), chosenBranchAndStaff);
    await button(cdp,"Продолжить");
    await button(cdp,"Продолжить");
    await requireDom(cdp,"slot is not reserved","document.querySelector("+JSON.stringify(panel+" .customer-choice-summary")+")?.innerText.includes('Время не забронировано')");
    await requireDom(cdp,"review displays the branch-local service interval",
      "document.querySelector("+JSON.stringify(panel+" .customer-choice-summary")+")?.innerText.includes("+JSON.stringify(date+" · 10:00")+") && document.querySelector("+JSON.stringify(panel+" .customer-choice-summary")+")?.innerText.includes('10:50')");
    for (const [width, height] of [[320, 568], [375, 812], [768, 900], [1280, 800]]) {
      await viewport(cdp, width, height);
      await checkWidth(cdp, "booking review " + width + "px");
      await checkLabeledControls(cdp, "booking review " + width + "px");
      await requireDom(cdp, "booking review retained at " + width,
        "document.querySelector("+JSON.stringify(panel+" [aria-current=step]")+")?.innerText.includes('Проверка') && document.querySelector("+JSON.stringify(panel+" [data-component=BookingTicket]")+")");
    }
    await viewport(cdp, 375, 812);
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-customer-offers")));
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-customer-slots")));
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM cookie_booking.bookings WHERE tenant_id=$1::uuid",[owner.tenantId])).rows[0].count,0);
    await checkWidth(cdp,"real customer offers");
    await checkLabeledControls(cdp,"real customer offers");
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    await button(cdp,"Выйти");
    await requireDom(cdp,"customer logout","document.body.innerText.includes('Вход клиента') && !document.querySelector('section[aria-label=\"Клиентская витрина staging\"]')");
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,userId),script,"customer");
    await requireDom(cdp,"owner rejected on client surface","document.body.innerText.includes('Не удалось подтвердить вход') && !document.querySelector('section[aria-label=\"Клиентская витрина staging\"]')");
    assert.ok(!(await evaluate(cdp,"Boolean(document.querySelector('.real-owner-nav'))")));
    assert.deepEqual(external, [], "Unexpected real-mode external network requests");
    assert.deepEqual(errors, [], "Unexpected browser runtime errors");
    // Main's suspended-tab expiry contract also applies to the client surface.
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,customerUserId),script,"customer");
    await requireDom(cdp,"client catalog before local expiry",serviceChoice);
    await evaluate(cdp,"window.__cookieTestClockMs=3600001;document.dispatchEvent(new Event('visibilitychange'));");
    await requireDom(cdp,"client fails closed on local expiry","!document.querySelector("+JSON.stringify(panel)+") && document.body.innerText.includes('Вход клиента') && !document.querySelector('.real-owner-nav')");
    script=await loadAndEnterTelegram(cdp,origin,signedProof(botToken,userId),script,"business");
    await requireDom(cdp,"owner for calendar","document.querySelector('.real-owner-nav')");
    // The production write API remains absent. Seed exactly one synthetic
    // persisted Booking in this isolated CI database to test read-only Calendar.
    let calendarShiftGets = 0;
    cdp.onEvent("Network.requestWillBeSent", ({request}) => {
      const url = new URL(request.url);
      if (url.origin === new URL(origin).origin && request.method === "GET" &&
          url.pathname === "/v1/organizations/"+owner.tenantId+"/staging-shift-publication") calendarShiftGets++;
    });
    await button(cdp,"Календарь");
    await requireDom(cdp,"empty real owner calendar","document.querySelector('.empty-mini')?.innerText.includes('За выбранный период записей нет')");
    const customerId = randomUUID();
    const bookingId = randomUUID();
    await pool.query("INSERT INTO cookie_customers.customers(tenant_id,id) VALUES($1,$2)",[owner.tenantId,customerId]);
    const insertCalendarFixture = (id,start) => pool.query(
      `INSERT INTO cookie_booking.bookings (tenant_id,id,customer_id,staff_id,location_id,service_id,status,start_at,end_at,occupied_until,service_duration_minutes_snapshot,post_service_buffer_minutes_snapshot,price_kopecks_snapshot)
       VALUES($1,$2,$3,$4,$5,$6,'Confirmed',$7::timestamptz,$7::timestamptz+interval '50 minutes',$7::timestamptz+interval '50 minutes',50,0,125050)`,
      [owner.tenantId,id,customerId,beforeRestart.staffId,locationId,beforeRestart.serviceId,start],
    );
    const overviewBooking = randomUUID();
    const todayResult = await pool.query("SELECT to_char(now() AT TIME ZONE $1, 'YYYY-MM-DD') AS day",[BRANCH_ZONE]);
    const overviewDate = todayResult.rows[0].day;
    await insertCalendarFixture(overviewBooking,overviewDate+"T06:00:00Z");
    const openOverviewVisit = async () => {
      await requireOverview(cdp);
      await fill(cdp,".owner-day-overview select",locationId,"change");
      await requireDom(cdp,"real overview visit available",
        "document.querySelector('.owner-day-overview select')?.value==="+JSON.stringify(locationId)+" && document.querySelectorAll('.owner-day-overview button[data-component=VisitRow]').length===1");
    };
    await openOverviewVisit();
    assert.equal(await evaluate(cdp,"(()=>{const b=document.querySelector('.owner-day-overview button[data-component=VisitRow]');b.focus();return document.activeElement===b && b.tabIndex===0 && !b.disabled && !b.hasAttribute('aria-expanded') && !b.querySelector('button,a,input,select,textarea,[tabindex],[contenteditable]') && b.getAttribute('aria-label').startsWith('Открыть запись: ');})()"),true);
    await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13,text:"\r",unmodifiedText:"\r"});
    await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13});
    // Existing assertion verifies the same authorized branch/date/detail target.
    await requireDom(cdp,"overview visit opens matching authorized branch/date/detail",
      "document.querySelector('.owner-calendar select')?.value==="+JSON.stringify(locationId)+" && document.querySelector('.owner-calendar input[type=date]')?.value==="+JSON.stringify(overviewDate)+" && document.querySelector('dialog.owner-visit-shell[open] .owner-visit-fields')?.innerText.includes("+JSON.stringify(overviewBooking)+") && document.querySelector('dialog.owner-visit-shell[open] .owner-visit-heading')?.innerText.includes('Synthetic E2E Edited Service')");
    for (const [width,height] of [[320,568],[375,812],[768,900],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"RC9.4 overview visit detail "+width+"px");
    }
    // Remove the isolated fixture from today's feed after the next overview read.
    // A fresh authorized calendar response must not open the now-stale target.
    await openOverviewVisit();
    await pool.query("DELETE FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",[owner.tenantId,overviewBooking]);
    await evaluate(cdp,"document.querySelector('.owner-day-overview button[data-component=VisitRow]').click()");
    await requireDom(cdp,"stale overview visit is not opened",
      "document.querySelector('.owner-calendar')?.innerText.includes('Запись больше не отображается') && !document.querySelector('.owner-booking-detail dl')");
    await insertCalendarFixture(bookingId,date+"T06:00:00Z");
    await evaluate(cdp,"(()=>{const s=document.querySelector(\'.owner-calendar select\');s.value="+JSON.stringify(locationId)+";s.dispatchEvent(new Event(\'change\',{bubbles:true}));})()");
    await requireDom(cdp,"calendar branch loaded","document.querySelector(\'.owner-calendar input[type=date]\')?.disabled===false && document.querySelector(\'.owner-calendar select\')?.value==="+JSON.stringify(locationId));
    await fill(cdp,".owner-calendar input[type=date]",date,"change");
    await requireDom(cdp,"calendar reads persisted Booking","document.querySelector('[aria-label=\"Записи за выбранный период\"]')?.innerText.includes('Synthetic E2E Edited Service') && document.querySelector('.status-pill')?.innerText.includes('Подтверждена')");
    await requireDom(cdp,"day uses real staff resource group","document.querySelector('.owner-calendar-group h3')?.innerText==='Synthetic E2E Staff' && document.querySelectorAll('.owner-calendar-group').length===1");
    // B-04: mount-time day disclosure, independent of manual disclosure.
    {
      const previous=await evaluate(cdp,"({width:innerWidth,height:innerHeight})");
      const enterDay=async width=>{
        await viewport(cdp,width,900);
        await button(cdp,"Филиалы");
        await requireDom(cdp,"B-04 calendar unmounted","location.pathname==='/locations' && !document.querySelector('.owner-calendar')");
        await button(cdp,"Календарь");
        await requireDom(cdp,"B-04 fresh day","location.pathname==='/calendar' && !!document.querySelector('.calendar-toolbar input[type=date]')");
        await fill(cdp,".calendar-toolbar select",locationId,"change");
        await fill(cdp,".calendar-toolbar input[type=date]",date,"change");
        await requireDom(cdp,"B-04 fixture ready",
          `document.querySelector('.calendar-toolbar select')?.value===${JSON.stringify(locationId)} &&
           document.querySelector('.calendar-toolbar input[type=date]')?.value===${JSON.stringify(date)} &&
           document.querySelector('[data-component=Segment] button[aria-pressed=true]')?.textContent.trim()==='День' &&
           !!document.querySelector('.owner-calendar-group [data-booking-id="${bookingId}"]') &&
           !!document.querySelector('.owner-timeline-toggle')`);
      };
      const assertTimeline=async (width,expanded)=>{
        const m=await evaluate(cdp,`(()=>{
          const b=document.querySelector('.owner-timeline-toggle');
          const grid=document.querySelector('.owner-day-timeline .owner-timeline-grid');
          return {width:innerWidth,expanded:b?.getAttribute('aria-expanded'),
            label:b?.textContent.trim(),visible:!!grid?.getClientRects().length,
            events:document.querySelectorAll('.owner-day-timeline .owner-timeline-button').length};
        })()`);
        assert.deepEqual(m,{width,expanded:String(expanded),
          label:expanded?"Скрыть сетку":"Показать сетку",visible:expanded,events:expanded?1:0});
        await checkWidth(cdp,"B-04 day "+width);
      };
      try {
        await enterDay(700); await assertTimeline(700,false);
        await enterDay(701); await assertTimeline(701,true);
        await button(cdp,"Скрыть сетку");
        await requireDom(cdp,"B-04 manual collapse","!document.querySelector('.owner-day-timeline')");
        await assertTimeline(701,false);
        await enterDay(701); await assertTimeline(701,true);
      } finally {
        await viewport(cdp,previous.width,previous.height);
      }
    }
    await evaluate(cdp,"(()=>{const b=document.querySelector('.owner-timeline-toggle');if(b?.getAttribute('aria-expanded')==='false')b.click();})()");
    await requireDom(cdp,"real day timeline contains persisted booking","document.querySelectorAll('.owner-day-timeline .owner-timeline-button').length===1 && document.querySelector('.owner-timeline-button')?.getAttribute('aria-label')?.includes('Synthetic E2E Edited Service')");
    // Count requests (including aborted ones), not just successful responses.
    const ownerDetailPath = "/v1/organizations/"+owner.tenantId+"/owner-calendar/"+bookingId;
    let ownerDetailGets = 0;
    cdp.onEvent("Network.requestWillBeSent", ({request}) => {
      const url = new URL(request.url);
      if (url.origin === new URL(origin).origin && request.method === "GET" && url.pathname === ownerDetailPath) ownerDetailGets++;
    });
    const timelineDetailStart = ownerDetailGets;
    await evaluate(cdp,"document.querySelector('.owner-timeline-button').click()");
    await requireDom(cdp,"timeline opens protected existing detail","document.querySelector('.owner-booking-detail dl')?.innerText.includes("+JSON.stringify(bookingId)+")");
    await checkWidth(cdp,"real day timeline");
    assert.equal(ownerDetailGets,timelineDetailStart+1,"One timeline activation must issue one protected detail GET");
    // The sheet is modal; release it before the existing availability checks.
    await requireDom(cdp,"visit sheet open","!!document.querySelector('dialog[open]')");
    await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    await requireDom(cdp,"timeline visit sheet closed","!document.querySelector('dialog[open]')");
    assert.equal(ownerDetailGets,timelineDetailStart+1,"Closing sheet must not reload detail");
    const availabilityReads = responses.filter(r=>r.path.endsWith("/staging-availability")).length;
    await button(cdp,"Проверить доступные интервалы");
    await requireDom(cdp,"calendar availability uses only selected branch",
      "document.querySelector('.owner-calendar-availability select')?.options.length===2 && !document.querySelector('.owner-calendar-availability input[type=date]')");
    assert.equal(responses.filter(r=>r.path.endsWith("/staging-availability")).length,availabilityReads);
    await evaluate(cdp,"(()=>{const s=document.querySelector('.owner-calendar-availability select');s.value=s.options[1].value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await button(cdp,"Проверить слоты");
    await requireDom(cdp,"calendar receives server slots without overlap with the existing visit",
      "(()=>{const starts=[...document.querySelectorAll('.owner-calendar-availability [data-slot-start]')];const start=Date.parse("+JSON.stringify(date+"T06:00:00Z")+");const end=start+50*60000;return starts.length>0&&starts.every(s=>Date.parse(s.dataset.slotStart)>=end||Date.parse(s.dataset.slotOccupiedUntil)<=start);})()");
    assert.equal(responses.filter(r=>r.path.endsWith("/staging-availability")).length,availabilityReads+1);
    await requireDom(cdp,"calendar preview exposes service end and occupancy separately",
      "(()=>{const rows=[...document.querySelectorAll('.owner-calendar-availability [data-slot-start]')];return rows.length>0&&rows.every(r=>r.querySelector('[data-slot-service]')?.textContent.includes('Услуга:')&&r.querySelector('[data-slot-occupancy]')?.textContent.includes('Мастер занят до:'));})()");
    for (const [width,height] of [[320,568],[375,812],[768,900],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"calendar availability "+width+"px");
      await checkLabeledControls(cdp,"calendar availability "+width+"px");
    }
    await button(cdp,"Скрыть доступные интервалы");
    await requireDom(cdp,"closing availability discards prior results","!document.querySelector('.owner-calendar-availability')");
    await button(cdp,"Проверить доступные интервалы");
    await requireDom(cdp,"reopen starts without stale slots","document.querySelector('.owner-calendar-availability select')?.options.length===2 && !document.querySelector('.owner-calendar-availability [data-slot-start]')");
    // B-04 read fixture: a second resource with a published shift, but no Booking.
    // The real publication of the original shift was already exercised above.
    const shiftOnlyStaff = randomUUID();
    const shiftOnlyId = randomUUID();
    const shiftOnlyName = "Synthetic E2E Shift Only";
    const fixtureTenant = owner.tenantId;
    try {
      await runSqlTransaction(pool, async client => {
        await client.query("INSERT INTO cookie_staff.staff_profiles(tenant_id,id,display_name,active,bookable) VALUES($1,$2,$3,true,false)",[fixtureTenant,shiftOnlyStaff,shiftOnlyName]);
        await client.query("INSERT INTO cookie_staff.location_assignments(tenant_id,staff_id,location_id,active) VALUES($1,$2,$3,true)",[fixtureTenant,shiftOnlyStaff,locationId]);
        assert.equal((await client.query(`INSERT INTO cookie_scheduling.shift_windows(tenant_id,id,staff_id,location_id,start_at,end_at,active)
          SELECT tenant_id,$2::uuid,$3::uuid,location_id,start_at,end_at,true
          FROM cookie_scheduling.shift_windows WHERE tenant_id=$1::uuid AND id=$4::uuid AND active`,
          [fixtureTenant,shiftOnlyId,shiftOnlyStaff,shiftId])).rowCount,1);
        await client.query(`INSERT INTO cookie_scheduling.shift_publish_audit(tenant_id,id,shift_id,actor_identity_id,correlation_id,previous_active,next_active)
          VALUES($1,$2,$3,$4,$5,false,true)`,[fixtureTenant,randomUUID(),shiftOnlyId,owner.identityId,"synthetic-b04:"+shiftOnlyId]);
      });
      const calendarShiftReads = responses.filter(r=>r.path.endsWith("/staging-shift-publication")).length;
      assert.equal(calendarShiftGets,0,"Calendar must not fetch published shifts before disclosure");
      assert.equal(await evaluate(cdp,"!!document.querySelector('.owner-calendar-shifts')"),false,"Shift panel must start closed");
      const twoResources = `(()=>{
        const grid=document.querySelector(".owner-timeline-grid");
        if(!grid)return false;
        const heads=[...grid.querySelectorAll(":scope > h3.owner-timeline-heading")];
        const lanes=[...grid.querySelectorAll(":scope > .owner-timeline-lane")];
        const booked=heads.findIndex(h=>h.textContent.trim()==="Synthetic E2E Staff");
        const shiftOnly=heads.findIndex(h=>h.textContent.trim()===${JSON.stringify(shiftOnlyName)});
        const rows=[...document.querySelectorAll(".owner-calendar-shifts [data-component=ScheduleRow]")];
        return heads.length===2&&lanes.length===2&&booked>=0&&shiftOnly>=0&&
          rows.length===2&&rows.some(r=>r.innerText.includes("Synthetic E2E Staff"))&&rows.some(r=>r.innerText.includes(${JSON.stringify(shiftOnlyName)}))&&
          lanes[booked].querySelectorAll(".owner-timeline-button").length===1&&lanes[booked].querySelectorAll(".owner-timeline-shift").length===1&&
          lanes[shiftOnly].querySelectorAll(".owner-timeline-button").length===0&&lanes[shiftOnly].querySelectorAll(".owner-timeline-shift").length===1&&
          document.querySelector(".owner-timeline-legend")?.innerText.includes("не свободный слот");
      })()`;
      await button(cdp,"Показать рабочие смены");
      await requireDom(cdp,"published shift-only resource beside booked resource",twoResources);
      assert.equal(responses.filter(r=>r.path.endsWith("/staging-shift-publication")).length,calendarShiftReads+1,"One published shift read on demand");
      assert.equal(calendarShiftGets,1);
      for (const [width,height] of [[320,568],[375,812],[768,900],[1280,800]]) {
        await viewport(cdp,width,height);
        await checkWidth(cdp,"real calendar shifts "+width+"px");
        await requireDom(cdp,"both resources survive viewport "+width,twoResources);
      }
      await button(cdp,"Скрыть рабочие смены");
      await requireDom(cdp,"hiding shifts removes shift-only resource without removing booking",
        "document.querySelectorAll('.owner-timeline-lane').length===1 && !document.querySelector('.owner-timeline-shift') && !!document.querySelector('.owner-timeline-button')");
      assert.equal(calendarShiftGets,1,"Resize and hide must not fetch shifts");
      await button(cdp,"Показать рабочие смены");
      await requireDom(cdp,"reopened shift panel restores both resources",twoResources);
      assert.equal(calendarShiftGets,2,"Exactly one additional read on explicit reopen");
      await button(cdp,"Неделя");
      await requireDom(cdp,"shift panel closes on period change","!document.querySelector('.owner-calendar-shifts') && !document.querySelector('.owner-timeline-shift') && !document.querySelector('.owner-calendar-availability')");
      await requireDom(cdp,"week reads persisted Booking","document.querySelector('[aria-label=\"Записи за выбранный период\"]')?.innerText.includes('Synthetic E2E Staff')");
      assert.equal(calendarShiftGets,2,"Period change must not fetch shifts");
    } finally {
      await runSqlTransaction(pool, async client => {
        await client.query("DELETE FROM cookie_scheduling.shift_publish_audit WHERE tenant_id=$1 AND shift_id=$2",[fixtureTenant,shiftOnlyId]);
        await client.query("DELETE FROM cookie_scheduling.shift_windows WHERE tenant_id=$1 AND id=$2",[fixtureTenant,shiftOnlyId]);
        await client.query("DELETE FROM cookie_staff.location_assignments WHERE tenant_id=$1 AND staff_id=$2",[fixtureTenant,shiftOnlyStaff]);
        await client.query("DELETE FROM cookie_staff.staff_profiles WHERE tenant_id=$1 AND id=$2",[fixtureTenant,shiftOnlyStaff]);
      });
    }
    await requireDom(cdp,"seven local day groups without duplicate booking","document.querySelectorAll('.owner-week-day').length===7 && document.querySelectorAll('.owner-week-day [data-booking-id]').length===1");
    // B-04: only the inner week region may overflow horizontally.
    {
      const previous=await evaluate(cdp,"({width:innerWidth,height:innerHeight,x:scrollX,y:scrollY})");
      const measure=()=>evaluate(cdp,`(()=>{
        const calendar=document.querySelector('.owner-calendar');
        const grid=calendar.querySelector('.owner-calendar-week');
        const scroll=calendar.querySelector('.owner-week-scroll[data-axis="x"]');
        const rects=[...grid.querySelectorAll(':scope > .owner-week-day')].map(n=>n.getBoundingClientRect());
        const root=document.documentElement, original=scroll.scrollLeft;
        scroll.scrollLeft=scroll.scrollWidth;
        const travel=scroll.scrollLeft;
        scroll.scrollLeft=original;
        return {width:innerWidth,columns:getComputedStyle(grid).gridTemplateColumns.split(/\\s+/).length,
          days:rects.length,x:new Set(rects.map(r=>Math.round(r.left))).size,
          y:new Set(rects.map(r=>Math.round(r.top))).size,
          usable:root.clientWidth,doc:root.scrollWidth,body:document.body.scrollWidth,
          outer:calendar.scrollWidth-calendar.clientWidth,inner:scroll.scrollWidth-scroll.clientWidth,
          travel,overflowX:getComputedStyle(scroll).overflowX,
          branch:calendar.querySelector('.calendar-toolbar select').value,
          date:calendar.querySelector('.calendar-toolbar input[type=date]').value,
          activeDay:calendar.querySelector('[data-component=DateStrip] button[aria-pressed=true]')?.getAttribute('aria-label'),
          period:calendar.querySelector('[data-component=Segment] button[aria-pressed=true]')?.textContent.trim(),
          bookings:[...grid.querySelectorAll('[data-booking-id]')].map(n=>n.dataset.bookingId)};
      })()`);
      const baseline=await measure();
      assert.equal(baseline.branch,locationId);
      assert.equal(baseline.date,date);
      assert.equal(baseline.period,"Неделя");
      assert.ok(baseline.activeDay);
      assert.deepEqual(baseline.bookings,[bookingId]);
      try {
        for(const width of [700,701,768,1366]){
          await viewport(cdp,width,900);
          await evaluate(cdp,"new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
          const m=await measure(), columns=width>700?7:1, diagnostic=JSON.stringify(m);
          assert.equal(m.width,width);
          assert.equal(m.days,7,diagnostic);
          assert.equal(m.columns,columns,diagnostic);
          assert.equal(m.x,columns,diagnostic);
          assert.equal(m.y,width>700?1:7,diagnostic);
          assert.ok(m.doc<=m.usable+1&&m.body<=m.usable+1&&m.outer<=1,diagnostic);
          assert.equal(m.overflowX,"auto",diagnostic);
          if(width===700) assert.ok(m.inner<=1,diagnostic);
          if(width===701||width===768) assert.ok(m.inner>1,diagnostic);
          if(m.inner>1) assert.ok(m.travel>0,diagnostic);
          for(const key of ["branch","date","activeDay","period","bookings"])
            assert.deepEqual(m[key],baseline[key],key+" changed at "+width);
        }
      } finally {
        await viewport(cdp,previous.width,previous.height);
        await evaluate(cdp,`window.scrollTo(${previous.x},${previous.y})`);
      }
    }
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/owner-calendar")));
    const monthReadsBefore=responses.filter(r=>r.path.endsWith("/owner-calendar-month")).length;
    const dayReadsBefore=responses.filter(r=>r.path.endsWith("/owner-calendar")).length;
    await button(cdp,"Месяц");
    const monthCell=".owner-month-day[data-day="+JSON.stringify(date)+"]";
    await requireDom(cdp,"month summary shows real booking count",
      "document.querySelector("+JSON.stringify(monthCell)+")?.getAttribute('aria-label')?.endsWith('записей: 1') && !document.querySelector('.owner-booking-detail')");
    assert.equal(responses.filter(r=>r.path.endsWith("/owner-calendar-month")).length,monthReadsBefore+1);
    assert.equal(responses.filter(r=>r.path.endsWith("/owner-calendar")).length,dayReadsBefore);
    for(const [width,height] of visualWidths) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"real owner month "+width+"px");
      await checkLabeledControls(cdp,"real owner month "+width+"px");
      const geometry=await evaluate(cdp,`(()=>{
        const grid=document.querySelector('.owner-month-grid');
        const days=[...grid.querySelectorAll('.owner-month-day')];
        const selected=days.filter(d=>d.dataset.selected==='true');
        const populated=days.filter(d=>d.querySelector('span'));
        const style=getComputedStyle(grid);
        return {columns:style.gridTemplateColumns.split(' ').length,gap:style.columnGap,
          minimumHeight:Math.min(...days.map(d=>d.getBoundingClientRect().height)),
          selected:selected.map(d=>d.dataset.day),
          populated:populated.map(d=>({date:d.dataset.day,count:d.querySelector('span').textContent.trim()})),
          emptyLabels:days.filter(d=>!d.querySelector('span')).every(d=>d.getAttribute('aria-label').endsWith('записей: 0'))};
      })()`);
      const toolbar=await evaluate(cdp,`(()=>{
        const root=document.querySelector(".owner-calendar-is-month"),bar=root.querySelector(".calendar-toolbar");
        const rect=n=>{const {left,top,right,bottom,width,height}=n.getBoundingClientRect();return {left,top,right,bottom,width,height};};
        const nodes=[bar.querySelector("select"),bar.querySelector(".day-branch-tools button"),bar.querySelector(".day-date-controls button:first-child"),
          bar.querySelector('input[type="month"]'),bar.querySelector(".day-date-controls button:last-child"),...bar.querySelectorAll('[data-component="Segment"] button')];
        return {bar:rect(bar),grid:rect(root.querySelector(".owner-month-grid")),usable:document.documentElement.clientWidth,
          month:nodes[3].value,monthLabel:nodes[3].labels?.[0]?.textContent.trim(),selected:nodes[7].getAttribute("aria-pressed"),
          controls:nodes.map(n=>({bounds:rect(n),enabled:!n.disabled,tabIndex:n.tabIndex,visible:n.checkVisibility(),fits:n.scrollWidth<=n.clientWidth+1})),
          scrollWidth:document.documentElement.scrollWidth};
      })()`);
      assert.equal(toolbar.month,date.slice(0,7),"Month picker preserves server-selected month");
      assert.equal(toolbar.monthLabel,"Месяц");
      assert.equal(toolbar.selected,"true");
      assert.ok(toolbar.controls.every(c=>c.enabled&&c.tabIndex===0&&c.visible&&c.fits&&c.bounds.height>=44&&c.bounds.width>=44&&
        c.bounds.left>=-1&&c.bounds.right<=toolbar.usable+1),"Month toolbar retains eight reachable 44px controls: "+JSON.stringify(toolbar));
      if(width<=600){
        const [branch,today,prev,month,next,day,week,segmentMonth]=toolbar.controls.map(c=>c.bounds);
        assert.ok(Math.abs(branch.top-today.top)<=1&&Math.abs(prev.top-month.top)<=1&&Math.abs(next.top-month.top)<=1&&
          Math.abs(day.top-week.top)<=1&&Math.abs(day.top-segmentMonth.top)<=1&&branch.bottom<=prev.top&&prev.bottom<=day.top,
          "Month controls share the three compact rows of the RC9.4-derived Day layout: "+JSON.stringify(toolbar));
        assert.ok(toolbar.bar.height<=200&&toolbar.scrollWidth<=toolbar.usable+1,
          "Month toolbar must no longer occupy most of the mobile viewport or overflow: "+JSON.stringify(toolbar));
      }
      console.log("B04_MONTH_TOOLBAR "+JSON.stringify({width,toolbar}));
      if([320,375,1366].includes(width)){
        const bar=".owner-calendar-is-month .calendar-toolbar";
        const selectors=[bar+" select",bar+" .day-branch-tools button",bar+" .day-date-controls button:first-child",
          bar+' input[type="month"]',bar+" .day-date-controls button:last-child",...Array.from({length:3},(_,i)=>bar+' [data-component="Segment"] button:nth-child('+(i+1)+')')];
        const active=()=>evaluate(cdp,`(${JSON.stringify(selectors)}).findIndex(s=>document.activeElement===document.querySelector(s))`);
        await evaluate(cdp,`document.querySelector(${JSON.stringify(selectors[0])}).focus()`);
        assert.equal(await active(),0);
        const order=[0];
        for(let i=0;i<20&&order.at(-1)!==7;i++){
          await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Tab",code:"Tab",windowsVirtualKeyCode:9});
          await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Tab",code:"Tab",windowsVirtualKeyCode:9});
          const index=await active();
          if(index!==order.at(-1))order.push(index);
        }
        assert.deepEqual(order,[0,1,2,3,4,5,6,7],"Month native Tab order follows the actual toolbar");
        await evaluate(cdp,"document.activeElement.blur();window.scrollTo(0,0)");
        console.log("B04_MONTH_KEYBOARD "+JSON.stringify({width,order}));
      }
      assert.equal(geometry.columns,7,"Month grid has seven columns");
      assert.equal(geometry.gap,"0px","Month grid is continuous");
      assert.ok(geometry.minimumHeight>=44,"Month day targets remain at least 44px tall");
      assert.deepEqual(geometry.selected,[date],"Selected day remains visible");
      assert.ok(geometry.populated.some(d=>d.date===date&&d.count==="1 виз."),"Server count remains visible");
      assert.ok(geometry.emptyLabels,"Zero counts omitted visually but retained in accessible labels");
    }
    await captureRealVisual(cdp,"B-04-month");
    // Use a native keyboard activation, then separately prove ordinary pointer drilldown.
    await evaluate(cdp,`document.querySelector(${JSON.stringify(monthCell)}).focus()`);
    await requireDom(cdp,"month selected day is keyboard focusable",`document.activeElement===document.querySelector(${JSON.stringify(monthCell)})`);
    await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13,text:"\r",unmodifiedText:"\r"});
    await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13});
    await requireDom(cdp,"month drilldown loads authorized day",
      "document.querySelector('.owner-calendar input[type=date]')?.value==="+JSON.stringify(date)+" && !!document.querySelector('[data-booking-id="+JSON.stringify(bookingId)+"]') && !document.querySelector('.owner-month-calendar')");
    assert.equal(responses.filter(r=>r.path.endsWith("/owner-calendar")).length,dayReadsBefore+1);
    console.log("B04_MONTH_DRILLDOWN "+JSON.stringify({mode:"Enter",date,bookingId}));
    await button(cdp,"Месяц");
    await requireDom(cdp,"month summary restored before pointer drilldown",`document.querySelector(${JSON.stringify(monthCell)})?.getAttribute("aria-label")?.endsWith("записей: 1")&&!document.querySelector(".owner-booking-detail")`);
    const point=await evaluate(cdp,`(()=>{const b=document.querySelector(${JSON.stringify(monthCell)});b.scrollIntoView({block:"center",behavior:"instant"});const r=b.getBoundingClientRect(),x=(r.left+r.right)/2,y=(r.top+r.bottom)/2;return {x,y,hit:b.contains(document.elementFromPoint(x,y))};})()`);
    assert.ok(point.hit,"Month selected day is reachable by pointer");
    await cdp.send("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,x:point.x,y:point.y});
    await cdp.send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,x:point.x,y:point.y});
    await requireDom(cdp,"month pointer drilldown loads the same authorized day",`document.querySelector('.owner-calendar input[type=date]')?.value===${JSON.stringify(date)}&&!!document.querySelector('[data-booking-id="'+${JSON.stringify(bookingId)}+'"]')&&!document.querySelector('.owner-month-calendar')`);
    assert.equal(responses.filter(r=>r.path.endsWith("/owner-calendar")).length,dayReadsBefore+2);
    assert.equal(responses.filter(r=>r.path.endsWith("/owner-calendar-month")).length,monthReadsBefore+2);
    console.log("B04_MONTH_DRILLDOWN "+JSON.stringify({mode:"pointer",date,bookingId}));
    await verifyOwnerBookingDetail(cdp, responses, {
      bookingId, duration: 50, buffer: 0, priceKopecks: "125050",
      status: "Подтверждена", tenantId: owner.tenantId, viewport, testLatePeriod: true,
    });
    for(const [width,height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"real owner calendar "+width+"px");
      await checkLabeledControls(cdp,"real owner calendar "+width+"px");
    }


    await captureB04DayFixture(cdp,pool,owner);
    await button(cdp, "Выйти");
    await requireDom(cdp, "calendar owner logout", "document.body.innerText.includes('Вы вышли')");
    // Launch a fresh verified session, then simulate tab resume after local expiry.
    script = await loadAndEnterTelegram(cdp, origin, signedProof(botToken, userId), script, "business");
    await requireDom(cdp, "fresh session for expiry", "document.querySelector('.real-owner-nav') && document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Edited Service')");
    await button(cdp, "Мастера");
    await requireDom(cdp, "protected staff before expiry", "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    await evaluate(cdp, "window.__cookieTestClockMs=3600001;document.dispatchEvent(new Event('visibilitychange'));");
    await requireDom(cdp, "cabinet fails closed on local session expiry", "document.body.innerText.includes('Срок действия сеанса истёк') && !document.querySelector('.real-owner-nav') && !document.body.innerText.includes('Synthetic E2E Staff')");
    assert.equal(await evaluate(cdp, "localStorage.length + sessionStorage.length"), 0);
    assert.deepEqual(errors, [], "Unexpected browser runtime errors after expiry");
    assert.deepEqual(external, [], "Unexpected external requests after expiry");
    // The previous browser path proved default-off. Restart with the separate
    // write switch only in this isolated synthetic CI process.
    await stopServer(api);
    api = await startServer({ ...env, COOKIE_STAGING_CUSTOMER_BOOKING_MODE: "enabled", COOKIE_STAGING_CUSTOMER_CANCEL_CUTOFF_MINUTES: "60", COOKIE_STAGING_CUSTOMER_RESCHEDULE_CUTOFF_MINUTES: "30" }, origin);
    script = await loadAndEnterTelegram(cdp, origin+"?surface=customer-staging", signedProof(botToken,customerUserId), script, "customer");
    await requireDom(cdp,"write-enabled customer catalog",serviceChoice);
    await evaluate(cdp,serviceChoice+".click()");
    await button(cdp,"Продолжить");
    await chooseBranchAndStaff();
    await button(cdp,"Продолжить");
    await fill(cdp,panel+" input[type=date]",date,"change");
    const slotPath = "/v1/organizations/" + owner.tenantId + "/staging-customer-slots";
    const beforeCreateSlotResponses = [];
    cdp.onEvent("Network.responseReceived", ({ requestId, response }) => {
      if (response.url.startsWith(origin) && new URL(response.url).pathname === slotPath)
        beforeCreateSlotResponses.push({ requestId, url: response.url, status: response.status });
    });
    const readSlotResponse = async (client, reads) => {
      assert.equal(reads.length, 1, "One fresh ordinary slot search");
      assert.equal(reads[0].status, 200);
      const { body, base64Encoded } = await client.send("Network.getResponseBody", { requestId: reads[0].requestId });
      assert.equal(base64Encoded, false);
      return JSON.parse(body);
    };
    await button(cdp,"Найти свободное время");
    await requireDom(cdp,"slots before actual booking","document.querySelector("+JSON.stringify(panel+" .customer-slot-choice")+")");
    const slotsBeforeCreate = await readSlotResponse(cdp, beforeCreateSlotResponses);
    await evaluate(cdp,"document.querySelector("+JSON.stringify(panel+" .customer-slot-choice")+").click()");
    await button(cdp,"Продолжить");
    await requireDom(cdp,"real write button","Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Записаться'&&!b.disabled)");
    // Dispatch two clicks in the same browser task, before Svelte can flush.
    // Count actual POSTs rather than relying only on the persisted row count.
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);window.__rc94CreateRequests=0;window.fetch=(input,init)=>{if(init?.method==='POST'&&String(input).endsWith('/staging-customer-bookings'))window.__rc94CreateRequests++;return send(input,init);};const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Записаться'&&!b.disabled);b.click();b.click();})()");
    await requireDom(cdp,"server-confirmed real booking","document.querySelector("+JSON.stringify(panel)+")?.innerText.includes('Создание записи подтверждено') && document.querySelector("+JSON.stringify(panel)+")?.innerText.includes('Фактическая стоимость')");
    await requireDom(cdp,"confirmation replaces booking steps and receives focus",
      "!document.querySelector("+JSON.stringify(panel+" [data-component=BookingLayout]")+") && document.activeElement?.matches("+JSON.stringify(panel+" .customer-choice-summary")+")");
    assert.equal(await evaluate(cdp,"window.__rc94CreateRequests"),1,"Same-task double click must produce one Create request");
    const realBooking = await pool.query(
      "SELECT b.id::text,b.status,b.price_kopecks_snapshot::text AS price FROM cookie_booking.bookings b JOIN cookie_customers.staging_customer_identities c ON c.tenant_id=b.tenant_id AND c.customer_id=b.customer_id WHERE b.tenant_id=$1::uuid",
      [owner.tenantId],
    );
    assert.equal(realBooking.rowCount,1);
    assert.equal(realBooking.rows[0].status,"Confirmed");
    assert.equal(realBooking.rows[0].price,"125050");
    const historyPanel = '[aria-label="Мои записи"]';
    const historyContains = "document.querySelector("+JSON.stringify(historyPanel)+")?.innerText.includes("+JSON.stringify(realBooking.rows[0].id)+")";
    await requireDom(cdp,"own persisted booking in cabinet",historyContains);
    const historyReadsBeforeFilter = responses.filter(r=>r.path.endsWith("/staging-customer-history")).length;
    const historyFilter = '[aria-label="Мои записи"] .history-filters';
    await requireDom(cdp,"history status filters ready","document.querySelector("+JSON.stringify(historyFilter+" [aria-pressed=true]")+")?.textContent.trim()==='Все' && [...document.querySelectorAll("+JSON.stringify(historyFilter+" button")+")].every(b=>!b.disabled)");
    await button(cdp,"Активные");
    await requireDom(cdp,"confirmed status filter retains own booking",historyContains);
    await button(cdp,"Отменённые");
    await requireDom(cdp,"empty filtered history differs from empty account","document.querySelector('[aria-label=\"Мои записи\"] [data-component=EmptyState]')?.innerText.includes('В выбранном разделе') && !document.querySelector('.customer-history li')");
    await button(cdp,"Показать все записи");
    await requireDom(cdp,"reset history filter restores booking",historyContains);
    assert.equal(responses.filter(r=>r.path.endsWith("/staging-customer-history")).length,historyReadsBeforeFilter,"History filters must not fetch again");
    await button(cdp,"Обновить записи");
    await requireDom(cdp,"server history after refresh",historyContains);
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-customer-history")));
    assert.ok(responses.some(r=>r.status===201&&r.path.endsWith("/staging-customer-bookings")));
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0,"Confirmed attempt marker must be removed");
    for(const [width,height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"confirmed customer booking "+width+"px");
    }
    await captureRealVisual(cdp,"C-06-confirmed");
    // Independent real-browser customer reschedule path: the same Confirmed
    // Booking changes only its UTC minute, not ID, service/staff/location,
    // price snapshot, or customer. All evidence is from live PostgreSQL.
    const beforeMove = await pool.query(
      "SELECT start_at,end_at,occupied_until,price_kopecks_snapshot::text AS price,service_id::text AS service,staff_id::text AS staff,location_id::text AS location FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [owner.tenantId, realBooking.rows[0].id],
    );
    assert.equal(beforeMove.rowCount, 1);
    const moveAt = date + "T10:00:00.000Z";
    assert.notEqual(beforeMove.rows[0].start_at.toISOString(), moveAt);

    // Keep the client document/receipt intact while a separate owner session
    // observes this exact Booking before and after the customer move.
    const browserVersion = JSON.parse((await getLocal(
      "http://127.0.0.1:" + started.handle.port + "/json/version",
    )).text);
    moveOwnerBrowser = createClient(browserVersion.webSocketDebuggerUrl);
    await moveOwnerBrowser.ready;
    const { browserContextId: moveOwnerContext } = await moveOwnerBrowser.send(
      "Target.createBrowserContext", { disposeOnDetach: true });
    const { targetId: moveOwnerTargetId } = await moveOwnerBrowser.send(
      "Target.createTarget", { url: "about:blank", browserContextId: moveOwnerContext });
    const moveOwnerTarget = await poll("isolated move owner target", async () => {
      const response = await getLocal("http://127.0.0.1:" + started.handle.port + "/json/list");
      return JSON.parse(response.text).find(page => page.id === moveOwnerTargetId && page.webSocketDebuggerUrl);
    });
    moveOwnerCdp = createClient(moveOwnerTarget.webSocketDebuggerUrl);
    await moveOwnerCdp.ready;
    await moveOwnerCdp.send("Page.enable");
    await moveOwnerCdp.send("Runtime.enable");
    await moveOwnerCdp.send("Network.enable");
    await moveOwnerCdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    moveOwnerCdp.onEvent("Runtime.exceptionThrown", () => errors.push("uncaught move owner exception"));
    moveOwnerCdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (/^https?:/.test(request.url) && !request.url.startsWith(origin)) external.push("external request blocked");
    });
    const moveOwnerResponses = [];
    moveOwnerCdp.onEvent("Network.responseReceived", ({ response }) => {
      if (response.url.startsWith(origin)) moveOwnerResponses.push({ path: new URL(response.url).pathname, status: response.status });
    });
    await viewport(moveOwnerCdp, 1280, 800);
    // Ordinary fresh customer search after confirmed Create, before any move.
    // Reuse this isolated context sequentially; preserve the original receipt.
    const freshSlotResponses = [];
    let freshSlotCreatePosts = 0;
    moveOwnerCdp.onEvent("Network.responseReceived", ({ requestId, response }) => {
      if (response.url.startsWith(origin) && new URL(response.url).pathname === slotPath)
        freshSlotResponses.push({ requestId, url: response.url, status: response.status });
    });
    moveOwnerCdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (request.url.startsWith(origin) && request.method === "POST" &&
        new URL(request.url).pathname.endsWith("/staging-customer-bookings")) freshSlotCreatePosts++;
    });
    const freshCustomerScript = await loadAndEnterTelegram(moveOwnerCdp, origin+"?surface=customer-staging", signedProof(botToken, customerUserId), undefined, "customer");
    const searchFreshCustomerSlots = async (phase) => {
      await requireDom(moveOwnerCdp, "fresh customer catalog "+phase, serviceChoice);
      await evaluate(moveOwnerCdp, serviceChoice+".click()");
      await button(moveOwnerCdp, "Продолжить");
      for (const label of ["Филиал", "Мастер"]) {
        const selector = choiceSelector(label);
        await requireDom(moveOwnerCdp, "fresh search selects "+label,
          "document.querySelectorAll("+JSON.stringify(selector)+").length===1 && !document.querySelector("+JSON.stringify(selector)+").disabled");
        await evaluate(moveOwnerCdp, "document.querySelector("+JSON.stringify(selector)+").click()");
        await requireDom(moveOwnerCdp, "fresh search selected "+label,
          "document.querySelector("+JSON.stringify(selector+"[aria-pressed=true]")+")");
      }
      await button(moveOwnerCdp, "Продолжить");
      await fill(moveOwnerCdp, panel+" input[type=date]", date, "change");
      await button(moveOwnerCdp, "Найти свободное время");
      await requireDom(moveOwnerCdp, "fresh customer slot list "+phase,
        "document.querySelector("+JSON.stringify(panel+" .customer-slot-choice")+")");
    };
    await searchFreshCustomerSlots("after confirmed Create");
    const slotsAfterCreate = await readSlotResponse(moveOwnerCdp, freshSlotResponses);
    const booked = beforeMove.rows[0];
    const expectedScope = { locationId: booked.location, serviceId: booked.service, staffId: booked.staff, localDate: date };
    for (const read of [beforeCreateSlotResponses[0], freshSlotResponses[0]])
      assert.deepEqual(Object.fromEntries(new URL(read.url).searchParams), expectedScope);
    assert.equal(slotsBeforeCreate.localDate, date);
    assert.equal(slotsAfterCreate.localDate, date);
    assert.equal(slotsBeforeCreate.timeZone, BRANCH_ZONE);
    assert.equal(slotsAfterCreate.timeZone, BRANCH_ZONE);
    assert.equal(booked.end_at.getTime(), booked.occupied_until.getTime(), "This synthetic offer has zero buffer");
    assert.equal(slotsBeforeCreate.slots[0].startAt, booked.start_at.toISOString());
    const expectedFreeSlots = slotsBeforeCreate.slots.filter(slot =>
      Date.parse(slot.endAt) <= booked.start_at.getTime() || Date.parse(slot.startAt) >= booked.occupied_until.getTime());
    assert.ok(expectedFreeSlots.length > 0 && expectedFreeSlots.length < slotsBeforeCreate.slots.length);
    assert.deepEqual(slotsAfterCreate.slots, expectedFreeSlots, "Fresh server slots exclude every overlap, retain every unaffected slot");
    const expectedLabels = await evaluate(moveOwnerCdp,
      "("+JSON.stringify(expectedFreeSlots)+").map(s=>new Intl.DateTimeFormat('ru-RU',{timeZone:"+JSON.stringify(BRANCH_ZONE)+",hour:'2-digit',minute:'2-digit',timeZoneName:'shortOffset'}).format(new Date(s.startAt)))");
    const renderedLabels = await evaluate(moveOwnerCdp,
      "[...document.querySelectorAll("+JSON.stringify(panel+" .customer-slot-choice")+")].map(b=>b.textContent.trim())");
    assert.deepEqual(renderedLabels, expectedLabels, "Fresh Chromium choices match server availability");
    assert.equal(freshSlotCreatePosts, 0, "Availability lookup does not create another Booking");
    const freshCustomerLogoutStart = moveOwnerResponses.length;
    await button(moveOwnerCdp, "Выйти");
    await poll("fresh search customer logout acknowledged", () => moveOwnerResponses.slice(freshCustomerLogoutStart).some(r =>
      ["/v1/auth/identity/logout", "/v1/auth/logout"].includes(r.path) && r.status === 204));
    await requireDom(moveOwnerCdp, "fresh search customer logged out", "!document.querySelector("+JSON.stringify(panel)+")");
    console.log("PASS fresh customer availability after confirmed Create: same resource/date, HTTP 200, all overlapping slots removed, unaffected slots retained in Chromium, no Create POST.");

    const moveOwnerScript = await loadAndEnterTelegram(moveOwnerCdp, origin, signedProof(botToken, userId), freshCustomerScript, "business");
    await requireDom(moveOwnerCdp, "separate move owner workspace", "document.querySelector('.real-owner-nav')");
    await button(moveOwnerCdp, "Календарь");
    await requireDom(moveOwnerCdp, "move owner branch selector ready",
      "document.querySelector('.owner-calendar select')?.options.length===2 && !document.querySelector('.owner-calendar select')?.disabled");
    await fill(moveOwnerCdp, ".owner-calendar select", locationId, "change");
    await requireDom(moveOwnerCdp, "move owner branch selected",
      "document.querySelector('.owner-calendar select')?.value==="+JSON.stringify(locationId)+" && !document.querySelector('.owner-calendar input[type=date]')?.disabled");
    await fill(moveOwnerCdp, ".owner-calendar input[type=date]", date, "change");
    const moveOwnerRow = '[aria-label="Записи за выбранный период"] .owner-booking-detail[data-booking-id=' + JSON.stringify(realBooking.rows[0].id) + ']';
    const moveOwnerShowsStart = value => `(() => {
      const matches = document.querySelectorAll(${JSON.stringify(moveOwnerRow)});
      const row = matches[0]?.closest('.day-visit-summary');
      const trigger = matches[0]?.querySelector(':scope > button[aria-expanded]');
      const intervals = [...(trigger?.querySelectorAll(':scope > .day-visit-content > .day-visit-interval') ?? [])]
        .filter(node => node.checkVisibility()).map(node => node.textContent.trim());
      const expected = new Intl.DateTimeFormat('ru-RU', {
        timeZone: ${JSON.stringify(BRANCH_ZONE)}, dateStyle: 'short', timeStyle: 'short',
      }).format(new Date(${JSON.stringify(new Date(value).toISOString())}));
      return matches.length === 1 && !!row && trigger?.checkVisibility() && !trigger.disabled &&
        trigger.querySelector(':scope > .day-visit-content > .status-pill')?.textContent.trim() === 'Подтверждена' &&
        intervals.length === 1 && intervals[0].split(' — ').length === 2 &&
        intervals[0].split(' — ')[0] === expected;
    })()`;
    const moveOwnerCardEvidence = () => evaluate(moveOwnerCdp,`(() => {
      const matches = document.querySelectorAll(${JSON.stringify(moveOwnerRow)});
      const row = matches[0]?.closest('.day-visit-summary');
      const trigger = matches[0]?.querySelector(':scope > button[aria-expanded]');
      return {count:matches.length,bookingId:matches[0]?.dataset.bookingId,
        legacyIntervalCount:row?.querySelectorAll(':scope > div > p').length,
        intervals:[...(trigger?.querySelectorAll(':scope > .day-visit-content > .day-visit-interval')??[])].map(node=>node.textContent.trim()),
        status:trigger?.querySelector(':scope > .day-visit-content > .status-pill')?.textContent.trim(),
        visible:trigger?.checkVisibility(),enabled:trigger?!trigger.disabled:false};
    })()`);
    try {
      await requireDom(moveOwnerCdp, "owner sees exact Booking before client move",
        moveOwnerShowsStart(beforeMove.rows[0].start_at));
    } finally {
      console.log("B04_EXACT_BOOKING_BEFORE_MOVE "+JSON.stringify(await moveOwnerCardEvidence()));
    }
    await cdp.send("Page.bringToFront");

    await requireDom(cdp,"customer visit starts collapsed","document.querySelector('.customer-history button[aria-expanded=false]') && ![...document.querySelectorAll('.customer-history button')].some(b=>b.textContent.trim()==='Перенести запись')");
    const historyBeforeOpen = responses.filter(r=>r.path.endsWith("/staging-customer-history")).length;
    await button(cdp,"Открыть запись");
    await requireDom(cdp,"customer detail expanded","document.querySelector('.customer-history button[aria-expanded=true]') && document.querySelector('.history-detail:not([hidden])')?.innerText.includes('Управление визитом')");
    await button(cdp,"Закрыть запись");
    await requireDom(cdp,"customer detail collapsed","document.querySelector('.customer-history button[aria-expanded=false]') && !document.querySelector('.history-detail:not([hidden])')");
    await button(cdp,"Открыть запись");
    await requireDom(cdp, "real client move action", "Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Перенести запись'&&!b.disabled)");
    assert.equal(responses.filter(r=>r.path.endsWith("/staging-customer-history")).length,historyBeforeOpen,"Opening details uses the existing verified snapshot");
    await button(cdp, "Перенести запись");
    await requireDom(cdp,"prepared move blocks refresh and retains safe exit","[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Обновить записи')?.disabled && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Отказаться от переноса'&&!b.disabled)");
    const beforeAbandonMove = responses.filter(r=>r.path.endsWith("/staging-customer-history")).length;
    await button(cdp,"Отказаться от переноса");
    await requireDom(cdp,"abandoning unsent move unlocks history","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Обновить записи'&&!b.disabled) && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Перенести запись'&&!b.disabled) && !document.querySelector('.history-draft-actions')");
    assert.equal(responses.filter(r=>r.path.endsWith("/staging-customer-history")).length,beforeAbandonMove,"Abandoning unsent move must not fetch history");
    await button(cdp, "Перенести запись");
    await requireDom(cdp, "server-local staging date and verified available slot",
      "(()=>{const panel=document.querySelector(" + JSON.stringify(historyPanel) + ");const datePicker=panel?.querySelector('input[type=date]');const select=panel?.querySelector('select');return datePicker?.value===" + JSON.stringify(date) +
      " && !panel.querySelector('input[type=datetime-local]') && [...(select?.options??[])].some(option=>option.value===" + JSON.stringify(moveAt) + ");})()");
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-customer-reschedule/"+realBooking.rows[0].id+"/slots")));
    await evaluate(cdp, "(()=>{const s=document.querySelector(" + JSON.stringify(historyPanel+" select") + ");s.value=" + JSON.stringify(moveAt) + ";s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await requireDom(cdp, "move selection is exactly a server-provided UTC instant",
      "document.querySelector(" + JSON.stringify(historyPanel+" select") + ")?.value===" + JSON.stringify(moveAt));
    for(const [width,height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"client branch-local slots "+width+"px");
      await checkLabeledControls(cdp,"client branch-local slots "+width+"px");
    }
    await button(cdp, "Проверить новое время");
    await requireDom(cdp, "explicit branch-zone move confirmation",
      "document.body.innerText.includes('Подтвердить перенос') && document.body.innerText.includes('исходная стоимость сохранятся')");
    const clientMoveUrl="/v1/organizations/"+owner.tenantId+"/staging-customer-reschedule/"+realBooking.rows[0].id;
    let clientMoveRequests=0;
    cdp.onEvent("Network.requestWillBeSent",({request})=>{
      if(request.url.startsWith(origin)&&request.method==="POST"&&new URL(request.url).pathname===clientMoveUrl)clientMoveRequests++;
    });
    // Only the first and final POST reach the server. Simulated intermediate
    // rejections test uncertainty handling, not actual permission revocation.
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);let lost=false;window.__kukiClientMoveKeys=[];window.__kukiClientMoveBodies=[];window.__kukiClientMoveRejections=[];window.__kukiClientMoveNext=null;window.fetch=async(input,init)=>{if(init?.method==='POST'&&String(input).split('?')[0].endsWith("+JSON.stringify(clientMoveUrl)+")){window.__kukiClientMoveKeys.push(new Headers(init.headers).get('idempotency-key'));window.__kukiClientMoveBodies.push(init.body);const rejection=window.__kukiClientMoveNext;if(rejection!==null){window.__kukiClientMoveNext=null;window.__kukiClientMoveRejections.push(rejection.status);return Response.json({error:rejection.code},{status:rejection.status});}const reply=await send(input,init);if(!lost&&reply.status===200){lost=true;throw new Error('synthetic lost customer move response');}return reply;}return send(input,init);};})()");
    await button(cdp, "Подтвердить перенос");
    const clientMoveUnknown="document.querySelector("+JSON.stringify(historyPanel)+")";
    await requireDom(cdp,"pending move blocks new booking entry","[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Новая запись')?.disabled && [...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Создать ещё запись')?.disabled");
    await requireDom(cdp,"pending move cannot close or switch detail","[...document.querySelectorAll('.customer-history button[aria-expanded]')].every(b=>b.disabled) && document.querySelector('.history-detail:not([hidden])')");
    await button(cdp,"К онлайн-записи");
    await requireDom(cdp,"pending move keeps receipt focus","document.activeElement?.matches('[aria-label=\"Клиентская витрина staging\"] .customer-choice-summary')");
    await button(cdp,"К моим записям");
    await requireDom(cdp,"pending move keeps history detail","document.activeElement?.matches('[aria-label=\"Мои записи\"] h2') && document.querySelector('.history-detail:not([hidden])')");
    await requireDom(cdp,"pending move disables status filters","[...document.querySelectorAll('.history-filters button')].length===3 && [...document.querySelectorAll('.history-filters button')].every(b=>b.disabled)");
    await requireDom(cdp,"client move commit not acknowledged",
      clientMoveUnknown+"?.innerText.includes('Результат переноса не подтверждён')&&[..."+clientMoveUnknown+".querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить исходный перенос'&&!b.disabled)&&!"+clientMoveUnknown+".innerText.includes('Перенос подтверждён сервером')");
    await requireDom(cdp,"unknown move allows history verification but not abandonment","[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Обновить записи'&&!b.disabled) && !document.querySelector('.history-draft-actions')");
    const readCommittedMove=()=>pool.query(
      "SELECT start_at,price_kopecks_snapshot::text AS price,service_id::text AS service,staff_id::text AS staff,location_id::text AS location,status FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [owner.tenantId,realBooking.rows[0].id],
    );
    const readMoveEffects=async()=> (await pool.query(
      "SELECT (SELECT count(*)::int FROM cookie_booking.time_change_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits,(SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.reschedule') AS receipts,(SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.rescheduled' AND payload->>'bookingId'=$2::text) AS events",
      [owner.tenantId,realBooking.rows[0].id],
    )).rows[0];
    const committedClientMove=await readCommittedMove();
    assert.equal(committedClientMove.rowCount,1);
    assert.equal(committedClientMove.rows[0].start_at.toISOString(),moveAt);
    assert.equal(committedClientMove.rows[0].status,"Confirmed");
    assert.deepEqual(await readMoveEffects(),{audits:1,receipts:1,events:1});
    assert.equal(clientMoveRequests,1,"Unknown move must not auto-retry");
    const rejectedMoves=[{status:409,code:"RESCHEDULE_CONFLICT"},{status:404,code:"BOOKING_NOT_FOUND"},{status:403,code:"forbidden"}];
    for(const [i,rejection] of rejectedMoves.entries()){
      const retryMarker=responses.length;
      await evaluate(cdp,"window.__kukiClientMoveNext="+JSON.stringify(rejection));
      await button(cdp,"Повторить исходный перенос");
      await requireDom(cdp,"customer move remains unknown after synthetic "+rejection.status,
        "window.__kukiClientMoveRejections.length==="+(i+1)+"&&"+clientMoveUnknown+"?.innerText.includes('Результат исходного переноса не подтверждён')&&[..."+clientMoveUnknown+".querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить исходный перенос'&&!b.disabled)&&!"+clientMoveUnknown+".innerText.includes('Перенос не выполнен')&&!"+clientMoveUnknown+".innerText.includes('Перенос подтверждён сервером')");
      if(rejection.status===403){
        assert.ok(responses.slice(retryMarker).some(r=>r.path.endsWith("/staging-customer-history")&&r.status===200),"Denied retry must revalidate the still-authorized customer context");
      }
      assert.equal(clientMoveRequests,1,"Synthetic rejection must not reach server");
      const keys=await evaluate(cdp,"window.__kukiClientMoveKeys");
      const bodies=await evaluate(cdp,"window.__kukiClientMoveBodies");
      assert.equal(keys.length,i+2);
      assert.ok(keys.every(key=>key===keys[0]));
      assert.equal(bodies.length,i+2);
      assert.ok(bodies.every(body=>body===bodies[0]));
      assert.deepEqual((await readCommittedMove()).rows,committedClientMove.rows);
      assert.deepEqual(await readMoveEffects(),{audits:1,receipts:1,events:1});
    }
    assert.deepEqual(await evaluate(cdp,"window.__kukiClientMoveRejections"),[409,404,403]);
    await button(cdp,"Повторить исходный перенос");
    await requireDom(cdp, "confirmed time-only move in customer cabinet",
      "document.querySelector(" + JSON.stringify(historyPanel) + ")?.innerText.includes('Перенос подтверждён сервером') && [...document.querySelectorAll('.customer-history li time')].some(t=>t.dateTime===" + JSON.stringify(moveAt) + ")");
    const afterMove = await pool.query(
      "SELECT start_at,price_kopecks_snapshot::text AS price,service_id::text AS service,staff_id::text AS staff,location_id::text AS location,status FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [owner.tenantId, realBooking.rows[0].id],
    );
    assert.equal(afterMove.rowCount, 1);
    assert.equal(afterMove.rows[0].start_at.toISOString(), moveAt);
    assert.equal(afterMove.rows[0].price, beforeMove.rows[0].price);
    for (const field of ["service", "staff", "location"])
      assert.equal(afterMove.rows[0][field], beforeMove.rows[0][field]);
    assert.equal(afterMove.rows[0].status, "Confirmed");
    const moveEvidence = await pool.query(
      "SELECT (SELECT count(*)::int FROM cookie_booking.time_change_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits, (SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.reschedule') AS receipts, (SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.rescheduled' AND payload->>'bookingId'=$2::text) AS events",
      [owner.tenantId, realBooking.rows[0].id],
    );
    assert.deepEqual(moveEvidence.rows[0], { audits: 1, receipts: 1, events: 1 });
    assert.equal(clientMoveRequests,2,"Only original and final replay may reach server");
    const clientMoveKeys=await evaluate(cdp,"window.__kukiClientMoveKeys");
    const clientMoveBodies=await evaluate(cdp,"window.__kukiClientMoveBodies");
    assert.equal(clientMoveKeys.length,5);
    assert.equal(typeof clientMoveKeys[0],"string");
    assert.ok(clientMoveKeys[0].length>=16);
    assert.ok(clientMoveKeys.every(key=>key===clientMoveKeys[0]));
    assert.equal(clientMoveBodies.length,5);
    assert.ok(clientMoveBodies.every(body=>body===clientMoveBodies[0]));
    assert.deepEqual(JSON.parse(clientMoveBodies[0]),{newStartAt:moveAt});
    assert.deepEqual(afterMove.rows,committedClientMove.rows);
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-customer-reschedule/"+realBooking.rows[0].id)));
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    for(const [width,height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"confirmed client move "+width+"px");
      await checkLabeledControls(cdp,"confirmed client move "+width+"px");
    }
    console.log("PASS real customer browser time-only move: unchanged Booking ID, price, service, staff and location, one audit/receipt/outbox.");
    await requireDom(moveOwnerCdp, "owner calendar refresh available",
      "[...document.querySelectorAll('[data-component=PageHeader] button')].some(b=>b.textContent.trim()==='Обновить'&&!b.disabled)");
    const moveOwnerRefreshStart = moveOwnerResponses.length;
    await button(moveOwnerCdp, "Обновить");
    await poll("fresh owner calendar HTTP 200 after customer move", () =>
      moveOwnerResponses.slice(moveOwnerRefreshStart).some(r => r.status === 200 &&
        r.path === "/v1/organizations/" + owner.tenantId + "/owner-calendar"));
    try {
      await requireDom(moveOwnerCdp, "same Confirmed Booking shows moved branch-local start",
        moveOwnerShowsStart(afterMove.rows[0].start_at));
      assert.equal(await evaluate(moveOwnerCdp, moveOwnerShowsStart(beforeMove.rows[0].start_at)), false);
    } finally {
      console.log("B04_EXACT_BOOKING_AFTER_MOVE "+JSON.stringify(await moveOwnerCardEvidence()));
    }
    // Reuse the ordinary customer search in the isolated context, after the
    // confirmed move and owner calendar refresh, but before any cancellation.
    const readMovedAvailabilityBooking = () => pool.query(
      "SELECT b.start_at,b.end_at,b.occupied_until,to_jsonb(b) AS booking FROM cookie_booking.bookings b WHERE b.tenant_id=$1::uuid AND b.id=$2::uuid",
      [owner.tenantId, realBooking.rows[0].id],
    );
    const movedAvailabilityBefore = await readMovedAvailabilityBooking();
    assert.equal(movedAvailabilityBefore.rowCount, 1);
    const moved = movedAvailabilityBefore.rows[0];
    assert.equal(moved.start_at.toISOString(), moveAt);
    assert.equal(moved.booking.status, "Confirmed");
    assert.equal(moved.end_at.getTime()-moved.start_at.getTime(), booked.end_at.getTime()-booked.start_at.getTime());
    assert.equal(moved.occupied_until.getTime()-moved.end_at.getTime(), booked.occupied_until.getTime()-booked.end_at.getTime());
    const ownerLogoutBeforeSearch = moveOwnerResponses.length;
    await button(moveOwnerCdp, "Выйти");
    await poll("move owner logout acknowledged before fresh customer search", () =>
      moveOwnerResponses.slice(ownerLogoutBeforeSearch).some(r =>
        ["/v1/auth/identity/logout", "/v1/auth/logout"].includes(r.path) && r.status === 204));
    await requireDom(moveOwnerCdp, "move owner logged out", "!document.querySelector('.real-owner-nav')");
    const afterMoveSlotMarker = freshSlotResponses.length;
    const beforeMoveSearchPosts = freshSlotCreatePosts;
    await loadAndEnterTelegram(moveOwnerCdp, origin+"?surface=customer-staging", signedProof(botToken, customerUserId), moveOwnerScript, "customer");
    await searchFreshCustomerSlots("after confirmed move");
    const moveSlotReads = freshSlotResponses.slice(afterMoveSlotMarker);
    const slotsAfterMove = await readSlotResponse(moveOwnerCdp, moveSlotReads);
    assert.deepEqual(Object.fromEntries(new URL(moveSlotReads[0].url).searchParams), expectedScope);
    assert.equal(slotsAfterMove.localDate, date);
    assert.equal(slotsAfterMove.timeZone, BRANCH_ZONE);
    const overlaps = (slot, interval) =>
      Date.parse(slot.startAt) < interval.occupied_until.getTime() &&
      Date.parse(slot.endAt) > interval.start_at.getTime();
    const expectedAfterMove = slotsBeforeCreate.slots.filter(slot => !overlaps(slot, moved));
    assert.deepEqual(slotsAfterMove.slots, expectedAfterMove, "Fresh slots must release the old interval, exclude the moved interval, and preserve all unaffected slots");
    const oldStart = booked.start_at.toISOString();
    assert.ok(!slotsAfterCreate.slots.some(slot => slot.startAt === oldStart));
    assert.ok(slotsAfterMove.slots.some(slot => slot.startAt === oldStart && slot.endAt === booked.end_at.toISOString()));
    assert.ok(slotsAfterCreate.slots.some(slot => slot.startAt === moveAt), "New interval was free before move");
    assert.ok(slotsAfterMove.slots.every(slot => !overlaps(slot, moved)), "New occupied interval has no overlapping choices");
    const unaffectedBeforeMove = slotsAfterCreate.slots.filter(slot => !overlaps(slot, booked) && !overlaps(slot, moved));
    const unaffectedAfterMove = slotsAfterMove.slots.filter(slot => !overlaps(slot, booked) && !overlaps(slot, moved));
    assert.ok(unaffectedBeforeMove.length > 0);
    assert.deepEqual(unaffectedAfterMove, unaffectedBeforeMove, "Unaffected choices are unchanged");
    const movedExpectedLabels = await evaluate(moveOwnerCdp,
      "("+JSON.stringify(slotsAfterMove.slots)+").map(s=>new Intl.DateTimeFormat('ru-RU',{timeZone:"+JSON.stringify(BRANCH_ZONE)+",hour:'2-digit',minute:'2-digit',timeZoneName:'shortOffset'}).format(new Date(s.startAt)))");
    const movedRenderedLabels = await evaluate(moveOwnerCdp,
      "[...document.querySelectorAll("+JSON.stringify(panel+" .customer-slot-choice")+")].map(b=>b.textContent.trim())");
    assert.deepEqual(movedRenderedLabels, movedExpectedLabels, "Fresh Chromium choices match the actual post-move HTTP response");
    assert.equal(freshSlotCreatePosts, beforeMoveSearchPosts, "Fresh availability must not create a Booking");
    assert.deepEqual((await readMovedAvailabilityBooking()).rows, movedAvailabilityBefore.rows, "Fresh search does not mutate the moved Booking");
    assert.deepEqual(await readMoveEffects(), moveEvidence.rows[0], "Fresh search does not add move effects");
    console.log("PASS fresh customer availability after confirmed move: same resource/date, HTTP 200, old interval released, new interval occupied, unaffected slots and UI match, no Booking mutation.");
    moveOwnerCdp.close();
    moveOwnerCdp = undefined;
    await moveOwnerBrowser.send("Target.disposeBrowserContext", { browserContextId: moveOwnerContext });
    moveOwnerBrowser.close();
    moveOwnerBrowser = undefined;
    await cdp.send("Page.bringToFront");
    console.log("PASS customer move reflected in owner's refreshed calendar: same Booking ID, new branch-local start, Confirmed.");
    await requireDom(cdp,"real cancel action","Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Отменить запись'&&!b.disabled)");
    await button(cdp,"Отменить запись");
    await button(cdp,"Подтвердить отмену");
    await requireDom(cdp,"confirmed persisted cancellation","document.querySelector("+JSON.stringify(historyPanel)+")?.innerText.includes('Отменена клиентом')");
    const realCancelled=await pool.query("SELECT status FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",[owner.tenantId,realBooking.rows[0].id]);
    assert.deepEqual(realCancelled.rows,[{status:"CancelledByClient"}]);
    const receiptCard = "document.querySelector("+JSON.stringify(panel+" .customer-choice-summary")+")";
    await requireDom(cdp,"creation receipt no longer presents cancelled booking as active",
      receiptCard+"?.innerText.includes('Запись изменена после создания') && !"+receiptCard+"?.innerText.includes('Время при создании') && !"+receiptCard+"?.innerText.includes('Статус на момент обновления списка: подтверждена')");
    const offersBeforeNewEntry = responses.filter(r=>r.path.endsWith("/staging-customer-offers")).length;
    await button(cdp,"Новая запись");
    await requireDom(cdp,"new selection returns to live catalog after cancellation",
      serviceChoice+" && !"+receiptCard);
    await requireDom(cdp,"new booking focuses live service step","document.activeElement?.matches('[data-component=BookingLayout] h2') && document.activeElement.textContent.trim()==='Выберите услугу' && !document.querySelector('[data-component=ChoiceList] button[aria-pressed=true]')");
    assert.equal(responses.filter(r=>r.path.endsWith("/staging-customer-offers")).length,offersBeforeNewEntry+1,"New entry must refresh offers exactly once");
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0,"Cancellation must not create a pending Create marker");
    await evaluate(cdp,serviceChoice+".click()");
    await button(cdp,"Продолжить");
    await chooseBranchAndStaff();
    await button(cdp,"Продолжить");
    await fill(cdp,panel+" input[type=date]",date,"change");
    await button(cdp,"Найти свободное время");
    await requireDom(cdp,"slots before lost response","document.querySelector("+JSON.stringify(panel+" .customer-slot-choice")+")");
    await evaluate(cdp,"document.querySelector("+JSON.stringify(panel+" .customer-slot-choice")+").click()");
    await button(cdp,"Продолжить");
    await requireDom(cdp,"second write available","Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Записаться'&&!b.disabled)");
    // Drop the real response only after the server has returned 201.
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);window.fetch=async(input,init)=>{const response=await send(input,init);if(init?.method==='POST'&&String(input).endsWith('/staging-customer-bookings')&&response.status===201)throw new Error('synthetic lost response');return response;};})()");
    await button(cdp,"Записаться");
    await requireDom(cdp,"uncertain actual committed result","document.querySelector("+JSON.stringify(panel)+")?.innerText.includes('Статус записи не подтверждён')");
    await requireDom(cdp,"unknown create blocks new history entry","[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Новая запись')?.disabled");
    await requireDom(cdp,"uncertain booking locks step navigation",
      "[...document.querySelectorAll("+JSON.stringify(panel+" .rhythm-steps button")+")].every(b=>b.disabled)");
    assert.equal(await evaluate(cdp,"sessionStorage.length"),1);
    const beforeRecovery=await pool.query("SELECT b.id::text FROM cookie_booking.bookings b JOIN cookie_customers.staging_customer_identities c ON c.tenant_id=b.tenant_id AND c.customer_id=b.customer_id WHERE b.tenant_id=$1 AND b.status='Confirmed'",[owner.tenantId]);
    assert.equal(beforeRecovery.rowCount,1,"Real second booking must already be committed");
    const successfulCreates=responses.filter(r=>r.status===201&&r.path.endsWith("/staging-customer-bookings")).length;
    const recoveryPostCount = customerCreateRequests;
    const recoveryProjection = () => pool.query(
      `SELECT
         (SELECT count(*)::int FROM cookie_booking.bookings WHERE tenant_id=$1::uuid) AS bookings,
         (SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND operation='booking.create') AS receipts,
         (SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.confirmed') AS events`,
      [owner.tenantId],
    );
    const beforeProjection = await recoveryProjection();
    const createPendingMarker=await evaluate(cdp,"sessionStorage.key(0)");
    const createPendingKey=await evaluate(cdp,"sessionStorage.getItem("+JSON.stringify(createPendingMarker)+")");
    assert.equal(typeof createPendingMarker,"string");
    assert.equal(typeof createPendingKey,"string");
    assert.ok(createPendingKey.length>=16);
    const assertCreateMarker=async()=>{
      assert.equal(await evaluate(cdp,"sessionStorage.length"),1);
      assert.equal(await evaluate(cdp,"sessionStorage.getItem("+JSON.stringify(createPendingMarker)+")"),createPendingKey);
      assert.deepEqual((await recoveryProjection()).rows,beforeProjection.rows);
    };
    const revokeCreateRole=async()=>{
      const revoked=await pool.query(
        `UPDATE cookie_identity.role_assignments a SET active=false
         FROM cookie_identity.roles r,cookie_customers.staging_customer_identities c
         WHERE a.tenant_id=$1::uuid AND c.tenant_id=a.tenant_id
           AND c.identity_id=a.identity_id AND r.tenant_id=a.tenant_id
           AND r.id=a.role_id AND r.base_type='client' AND a.active
         RETURNING a.id::text`,[owner.tenantId]);
      assert.equal(revoked.rowCount,1);
      return revoked.rows[0].id;
    };
    const restoreCreateRole=id=>pool.query("UPDATE cookie_identity.role_assignments SET active=true WHERE tenant_id=$1::uuid AND id=$2::uuid",[owner.tenantId,id]);
    const createDeniedUi="!document.querySelector("+JSON.stringify(historyPanel)+")&&!document.querySelector("+JSON.stringify(panel)+")";
    const deniedStatus=r=>r.status===401||r.status===403;
    const deniedReplayRole=await revokeCreateRole();
    try {
      const marker=responses.length;
      await button(cdp,"Повторить проверку записи");
      await poll("actual rejected create replay",()=>responses.slice(marker).some(r=>r.path.endsWith("/staging-customer-bookings")&&deniedStatus(r)));
      await poll("actual denied catalog after create replay",()=>responses.slice(marker).some(r=>r.path.endsWith("/staging-customer-offers")&&deniedStatus(r)));
      await requireDom(cdp,"revoked customer create replay closes protected UI",createDeniedUi);
      assert.equal(customerCreateRequests,recoveryPostCount+1);
      await assertCreateMarker();
    } finally { await restoreCreateRole(deniedReplayRole); }
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,customerUserId),script,"customer");
    await requireDom(cdp,"reload retains unresolved marker after revoked create retry","document.querySelector("+JSON.stringify(panel)+")?.innerText.includes('Статус предыдущей попытки неизвестен')");
    await assertCreateMarker();
    const deniedReceiptRole=await revokeCreateRole();
    try {
      const marker=responses.length;
      await button(cdp,"Найти подтверждение записи");
      await poll("actual denied create receipt recovery",()=>responses.slice(marker).some(r=>r.path.endsWith("/staging-customer-bookings/receipt")&&deniedStatus(r)));
      await poll("actual denied catalog after receipt lookup",()=>responses.slice(marker).some(r=>r.path.endsWith("/staging-customer-offers")&&deniedStatus(r)));
      await requireDom(cdp,"revoked receipt lookup closes protected customer UI",createDeniedUi);
      assert.equal(customerCreateRequests,recoveryPostCount+1);
      await assertCreateMarker();
    } finally { await restoreCreateRole(deniedReceiptRole); }
    console.log("PASS unknown customer Create: denied replay and receipt lookup clear revoked context, preserve original marker, no additional mutation.");
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,customerUserId),script,"customer");
    await requireDom(cdp,"reload retains unresolved marker","document.querySelector("+JSON.stringify(panel)+")?.innerText.includes('Статус предыдущей попытки неизвестен')");
    const recoveryReadOnlyPostCount=customerCreateRequests;
    await button(cdp,"Найти подтверждение записи");
    await requireDom(cdp,"receipt recovered by same key","document.querySelector("+JSON.stringify(panel)+")?.innerText.includes('Восстановлено по исходной операции')&&document.querySelector("+JSON.stringify(panel)+")?.innerText.includes("+JSON.stringify(beforeRecovery.rows[0].id)+")");
    assert.equal(await evaluate(cdp,"sessionStorage.length"),0);
    assert.equal(responses.filter(r=>r.status===201&&r.path.endsWith("/staging-customer-bookings")).length,successfulCreates);
    assert.ok(responses.some(r=>r.status===200&&r.path.endsWith("/staging-customer-bookings/receipt")));
    const afterRecovery=await pool.query("SELECT b.id::text FROM cookie_booking.bookings b JOIN cookie_customers.staging_customer_identities c ON c.tenant_id=b.tenant_id AND c.customer_id=b.customer_id WHERE b.tenant_id=$1 AND b.status='Confirmed'",[owner.tenantId]);
    assert.deepEqual(afterRecovery.rows,beforeRecovery.rows);
    assert.equal(customerCreateRequests,recoveryReadOnlyPostCount,"Receipt recovery must not send any Create POST, including failed requests");
    assert.deepEqual((await recoveryProjection()).rows,beforeProjection.rows,"Recovery must leave durable bookings, create receipts and outbox counts unchanged");
    await checkWidth(cdp,"cancelled customer booking");

    // The recovered second real Booking must survive a new API process and
    // freshly authenticated client/owner reads, not just a browser reload.
    const restartBookingId = beforeRecovery.rows[0].id;
    const durableBooking = async () => {
      const result = await pool.query(
        `SELECT
          (SELECT to_jsonb(b) FROM cookie_booking.bookings b
            WHERE b.tenant_id=$1::uuid AND b.id=$2::uuid) AS booking,
          (SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.operation,r.key_sha256),'[]'::jsonb)
            FROM cookie_booking.command_receipts r
            WHERE r.tenant_id=$1::uuid AND r.booking_id=$2::uuid) AS receipts,
          (SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.id),'[]'::jsonb)
            FROM cookie_jobs.outbox_events e
            WHERE e.tenant_id=$1::uuid AND e.payload->>'bookingId'=($2::uuid)::text) AS events,
          (SELECT count(*)::int FROM cookie_booking.bookings b
            WHERE b.tenant_id=$1::uuid) AS tenant_count`,
        [owner.tenantId, restartBookingId],
      );
      return result.rows[0];
    };
    // Separate real authorization regression on the recovered second Booking.
    // First attempt loses transport BEFORE any server write; then revoke the
    // actual customer role and retry. The original booking must be untouched.
    const beforeDeniedMove=await durableBooking();
    await requireDom(cdp,"second booking detail ready","[...document.querySelectorAll('.customer-history li')].some(row=>row.dataset.bookingId==="+JSON.stringify(restartBookingId)+" && row.querySelector('button[aria-expanded]')&&!row.querySelector('button[aria-expanded]').disabled)");
    await evaluate(cdp,"[...document.querySelectorAll('.customer-history li')].find(row=>row.dataset.bookingId==="+JSON.stringify(restartBookingId)+").querySelector('button[aria-expanded]').click()");
    await requireDom(cdp,"second booking ready for revocation during unknown move",
      "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Перенести запись'&&!b.disabled)");
    await button(cdp,"Перенести запись");
    const revokeMoveSelect=historyPanel+" select";
    await requireDom(cdp,"actual available slots for revoked move",
      "document.querySelector("+JSON.stringify(revokeMoveSelect)+")?.options.length>1");
    await evaluate(cdp,"(()=>{const s=document.querySelector("+JSON.stringify(revokeMoveSelect)+");s.value=s.options[1].value;s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await button(cdp,"Проверить новое время");
    const deniedMoveUrl="/v1/organizations/"+owner.tenantId+"/staging-customer-reschedule/"+restartBookingId;
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);window.fetch=async(input,init)=>{if(init?.method==='POST'&&String(input).split('?')[0].endsWith("+JSON.stringify(deniedMoveUrl)+")){window.fetch=send;throw new TypeError('synthetic offline before move');}return send(input,init);};})()");
    const beforeUnknownMove=responses.length;
    await button(cdp,"Подтвердить перенос");
    await requireDom(cdp,"second move unknown before revocation",
      "document.body.innerText.includes('Результат переноса не подтверждён')&&[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить исходный перенос'&&!b.disabled)");
    assert.deepEqual(await durableBooking(),beforeDeniedMove);
    assert.equal(responses.slice(beforeUnknownMove).filter(r=>r.path===deniedMoveUrl).length,0);
    const revokedMoveRoles=await pool.query(
      `UPDATE cookie_identity.role_assignments a SET active=false
       FROM cookie_identity.roles r,cookie_customers.staging_customer_identities c
       WHERE a.tenant_id=$1::uuid AND c.tenant_id=a.tenant_id
         AND c.identity_id=a.identity_id AND r.tenant_id=a.tenant_id
         AND r.id=a.role_id AND r.base_type='client' AND a.active
       RETURNING a.id::text`,[owner.tenantId]);
    assert.equal(revokedMoveRoles.rowCount,1);
    try {
      const deniedMarker=responses.length;
      await button(cdp,"Повторить исходный перенос");
      await poll("actual denied customer move retry",()=>responses.slice(deniedMarker).some(r=>r.path===deniedMoveUrl&&(r.status===401||r.status===403)));
      await poll("authoritative customer history denial after retry",()=>responses.slice(deniedMarker).some(r=>r.path.endsWith("/staging-customer-history")&&(r.status===401||r.status===403)));
      await requireDom(cdp,"revoked customer move closes protected history and catalog",
        "!document.querySelector("+JSON.stringify(historyPanel)+")&&!document.querySelector("+JSON.stringify(panel)+")&&!document.body.innerText.includes('Перенос подтверждён сервером')");
      assert.deepEqual(await durableBooking(),beforeDeniedMove);
      assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    } finally {
      await pool.query("UPDATE cookie_identity.role_assignments SET active=true WHERE tenant_id=$1::uuid AND id=ANY($2::uuid[])",[owner.tenantId,revokedMoveRoles.rows.map(r=>r.id)]);
    }
    console.log("PASS customer unknown move: actual role revocation denied retry and history, protected UI cleared, no mutation.");
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,customerUserId),script,"customer");
    await requireDom(cdp,"customer reauthenticated after synthetic role restoration",
      "document.querySelector("+JSON.stringify(historyPanel)+")?.innerText.includes("+JSON.stringify(restartBookingId)+")");
    const beforeBookingRestart = await durableBooking();
    assert.equal(beforeBookingRestart.booking.id, restartBookingId);
    assert.equal(beforeBookingRestart.booking.status, "Confirmed");
    assert.equal(beforeBookingRestart.tenant_count, 3, "Expected seeded, cancelled and recovered Booking");
    assert.equal(beforeBookingRestart.receipts.length, 1);
    assert.equal(beforeBookingRestart.receipts[0].operation, "booking.create");
    assert.equal(beforeBookingRestart.events.length, 1);
    assert.equal(beforeBookingRestart.events[0].topic, "booking.confirmed");
    const originalReceipt = beforeBookingRestart.receipts[0].result;
    assert.equal(originalReceipt.bookingId, restartBookingId);
    assert.equal(originalReceipt.priceKopecks, "125050");
    const restartStart = new Date(originalReceipt.startAt).toISOString();
    const restartEnd = new Date(originalReceipt.endAt).toISOString();
    const writesBeforeRestart = customerCreateRequests;
    const customerLogoutResponseStart = responses.length;
    await button(cdp, "Выйти");
    await poll("customer logout is acknowledged before Booking restart", () =>
      responses.slice(customerLogoutResponseStart).some((r) =>
        ["/v1/auth/identity/logout", "/v1/auth/logout"].includes(r.path) &&
          r.status === 204,
      ),
    );
    await requireDom(
      cdp,
      "customer logout closes private data before Booking restart",
      "!document.querySelector('[aria-label=\\\"Мои записи\\\"]') && !document.querySelector('[aria-label=\\\"Клиентская витрина staging\\\"]') && !document.body.innerText.includes('Вход клиента подтверждён')",
    );
    await stopServer(api);
    api = await startServer({ ...env, COOKIE_STAGING_CUSTOMER_BOOKING_MODE: "enabled", COOKIE_STAGING_CUSTOMER_CANCEL_CUTOFF_MINUTES: "60", COOKIE_STAGING_CUSTOMER_RESCHEDULE_CUTOFF_MINUTES: "30" }, origin);

    const historyResponseStart = responses.length;
    script = await loadAndEnterTelegram(cdp, origin+"?surface=customer-staging", signedProof(botToken, customerUserId), script, "customer");
    try {
      await poll("fresh client history HTTP 200 after Booking restart", () => responses.slice(historyResponseStart).some(r=>r.status===200&&r.path.endsWith("/staging-customer-history")));
    } catch (error) {
      const authResponses = responses.slice(historyResponseStart)
        .filter(r => r.path.includes("/auth/") || r.path.includes("/staging-customer"))
        .map(({ status, path }) => ({ status, path }));
      const screen = await evaluate(cdp, "document.body.innerText.slice(-800)");
      throw new Error(`${String(error)}; responses=${JSON.stringify(authResponses)}; screen=${JSON.stringify(screen)}`);
    }
    await requireDom(cdp, "own Booking survives restart with ID, status, price and times",
      "(()=>{const rows=[...document.querySelectorAll('[aria-label=\\\"Мои записи\\\"] .customer-history li')];const row=rows.find(r=>r.querySelector('.history-id')?.textContent.includes("+JSON.stringify(restartBookingId)+"));return rows.length===2&&row?.querySelector('.history-heading span')?.textContent==='Подтверждена'&&row.querySelectorAll('time')[0]?.dateTime==="+JSON.stringify(restartStart)+"&&row.querySelectorAll('time')[1]?.dateTime==="+JSON.stringify(restartEnd)+"&&row.innerText.replace(/\\s/g,'').includes('1250,50')&&rows.some(r=>r.querySelector('.history-id')?.textContent.includes("+JSON.stringify(realBooking.rows[0].id)+")&&r.querySelector('.history-heading span')?.textContent==='Отменена клиентом');})()");
    assert.equal(await evaluate(cdp, "localStorage.length + sessionStorage.length"), 0);
    assert.deepEqual(await durableBooking(), beforeBookingRestart);
    const beforeFreshOwnerLogout = responses.length;
    await button(cdp, "Выйти");
    await poll("customer logout before fresh owner calendar: acknowledged", () => responses.slice(beforeFreshOwnerLogout).some(r =>
      ["/v1/auth/identity/logout", "/v1/auth/logout"].includes(r.path) && r.status===204));
    await requireDom(cdp, "customer logout before fresh owner calendar: protected data closed",
      "document.body.innerText.includes('Вы вышли') && !document.querySelector('[aria-label=\"Мои записи\"]') && !document.querySelector('[aria-label=\"Клиентская витрина staging\"]') && !document.body.innerText.includes('Вход клиента подтверждён')");
    script = await loadAndEnterTelegram(cdp, origin, signedProof(botToken, userId), script, "business");
    await requireDom(cdp, "fresh owner after Booking restart", "document.querySelector('.real-owner-nav')");
    await button(cdp, "Календарь");
    await requireDom(cdp, "owner calendar initialized after Booking restart",
      "document.querySelector('.owner-calendar select')?.options.length===2 && !document.querySelector('.owner-calendar select')?.disabled");
    await evaluate(cdp, "(()=>{const s=document.querySelector('.owner-calendar select');s.value="+JSON.stringify(locationId)+";s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await requireDom(cdp, "persisted branch selected after restart",
      "document.querySelector('.owner-calendar select')?.value==="+JSON.stringify(locationId)+" && !document.querySelector('.owner-calendar input[type=date]')?.disabled");
    const calendarResponseStart = responses.length;
    await fill(cdp, ".owner-calendar input[type=date]", date, "change");
    await poll("fresh owner calendar HTTP 200 after Booking restart", () => responses.slice(calendarResponseStart).some(r=>r.status===200&&r.path.endsWith("/owner-calendar")));
    await requireDom(cdp, "actual persisted Booking visible in owner's calendar after restart",
      "(()=>{const rows=[...document.querySelectorAll('[aria-label=\\\"Записи за выбранный период\\\"] .schedule-summary')];const fmt=value=>new Intl.DateTimeFormat('ru-RU',{timeZone:"+JSON.stringify(BRANCH_ZONE)+",dateStyle:'short',timeStyle:'short'}).format(new Date(value));const interval=fmt("+JSON.stringify(restartStart)+")+' — '+fmt("+JSON.stringify(restartEnd)+");const price=new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB',maximumFractionDigits:2}).format(1250.5);return rows.length===3&&rows.filter(row=>row.innerText.includes(interval)&&row.innerText.includes(price)&&row.innerText.includes('Synthetic E2E Edited Service')&&row.innerText.includes('Synthetic E2E Staff')&&row.querySelector('.status-pill')?.innerText==='Подтверждена').length===1;})()");
    await verifyOwnerBookingDetail(cdp, responses, {
      bookingId: restartBookingId,
      duration: beforeBookingRestart.booking.service_duration_minutes_snapshot,
      buffer: beforeBookingRestart.booking.post_service_buffer_minutes_snapshot,
      priceKopecks: originalReceipt.priceKopecks,
      status: "Подтверждена", tenantId: owner.tenantId, viewport,
    });
    assert.deepEqual(await durableBooking(), beforeBookingRestart, "Fresh authenticated reads changed durable Booking/receipt/outbox");
    assert.deepEqual((await recoveryProjection()).rows, beforeProjection.rows);
    assert.equal(customerCreateRequests, writesBeforeRestart, "Restart recovery must not issue any Create POST");
    await button(cdp, "Выйти");
    await requireDom(cdp, "owner logout after Booking restart", "document.body.innerText.includes('Вы вышли') && !document.querySelector('.real-owner-nav')");
    assert.deepEqual(errors, [], "Unexpected browser runtime errors after Booking restart");
    assert.deepEqual(external, [], "Unexpected external requests after Booking restart");
    console.log("PASS actual UI-created Booking after compiled API restart: fresh client history and owner calendar, exact durable Booking/receipt/outbox, no repeated create.");

    // Preserve the direct cancellation test above. Independently lose the
    // second cancellation's actual committed response, then reconcile only
    // from a fresh server history read, without issuing another mutation.
    script = await loadAndEnterTelegram(cdp, origin+"?surface=customer-staging", signedProof(botToken, customerUserId), script, "customer");
    await requireDom(cdp,"restarted booking detail ready","[...document.querySelectorAll('.customer-history li')].some(row=>row.dataset.bookingId==="+JSON.stringify(restartBookingId)+" && row.querySelector('button[aria-expanded]')&&!row.querySelector('button[aria-expanded]').disabled)");
    await evaluate(cdp,"[...document.querySelectorAll('.customer-history li')].find(row=>row.dataset.bookingId==="+JSON.stringify(restartBookingId)+").querySelector('button[aria-expanded]').click()");
    await requireDom(cdp, "fresh client before lost cancellation response", "Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Отменить запись'&&!b.disabled)");
    // Separate pre-network unknown attempt followed by actual role revocation.
    // No cancellation reaches the server until the explicitly denied retry.
    const deniedCancelUrl="/v1/organizations/"+owner.tenantId+"/staging-customer-cancellation/"+restartBookingId;
    const beforeDeniedCancel=await durableBooking();
    await button(cdp,"Отменить запись");
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);window.fetch=async(input,init)=>{if(init?.method==='POST'&&String(input).endsWith("+JSON.stringify(deniedCancelUrl)+")){window.fetch=send;throw new TypeError('synthetic offline before cancel');}return send(input,init);};})()");
    const unknownCancelMarker=responses.length;
    await button(cdp,"Подтвердить отмену");
    await requireDom(cdp,"unknown cancellation before revocation",
      "document.body.innerText.includes('Результат отмены не подтверждён')&&[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить запрос отмены'&&!b.disabled)");
    assert.deepEqual(await durableBooking(),beforeDeniedCancel);
    assert.equal(responses.slice(unknownCancelMarker).filter(r=>r.path===deniedCancelUrl).length,0);
    const revokedCancelRoles=await pool.query(
      `UPDATE cookie_identity.role_assignments a SET active=false
       FROM cookie_identity.roles r,cookie_customers.staging_customer_identities c
       WHERE a.tenant_id=$1::uuid AND c.tenant_id=a.tenant_id
         AND c.identity_id=a.identity_id AND r.tenant_id=a.tenant_id
         AND r.id=a.role_id AND r.base_type='client' AND a.active
       RETURNING a.id::text`,[owner.tenantId]);
    assert.equal(revokedCancelRoles.rowCount,1);
    try {
      const deniedMarker=responses.length;
      await button(cdp,"Повторить запрос отмены");
      await poll("actual denied customer cancellation retry",()=>responses.slice(deniedMarker).some(r=>r.path===deniedCancelUrl&&(r.status===401||r.status===403)));
      await poll("authoritative customer history denial after cancellation retry",()=>responses.slice(deniedMarker).some(r=>r.path.endsWith("/staging-customer-history")&&(r.status===401||r.status===403)));
      await requireDom(cdp,"revoked customer cancellation closes private history and catalog",
        "!document.querySelector("+JSON.stringify(historyPanel)+")&&!document.querySelector("+JSON.stringify(panel)+")&&!document.body.innerText.includes('Запись отменена сервером')");
      assert.deepEqual(await durableBooking(),beforeDeniedCancel);
      assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    } finally {
      await pool.query("UPDATE cookie_identity.role_assignments SET active=true WHERE tenant_id=$1::uuid AND id=ANY($2::uuid[])",[owner.tenantId,revokedCancelRoles.rows.map(r=>r.id)]);
    }
    console.log("PASS customer unknown cancellation: actual role revocation denied retry and history, protected UI cleared, no mutation.");
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,customerUserId),script,"customer");
    await requireDom(cdp,"restarted booking detail ready","[...document.querySelectorAll('.customer-history li')].some(row=>row.dataset.bookingId==="+JSON.stringify(restartBookingId)+" && row.querySelector('button[aria-expanded]')&&!row.querySelector('button[aria-expanded]').disabled)");
    await evaluate(cdp,"[...document.querySelectorAll('.customer-history li')].find(row=>row.dataset.bookingId==="+JSON.stringify(restartBookingId)+").querySelector('button[aria-expanded]').click()");
    await requireDom(cdp, "fresh client before lost cancellation response", "Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Отменить запись'&&!b.disabled)");
    let cancellationRequests = 0;
    cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (request.url.startsWith(origin) && request.method === "POST" && new URL(request.url).pathname.endsWith("/staging-customer-cancellation/"+restartBookingId)) cancellationRequests++;
    });
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);let lost=false;window.__kukiCancelKeys=[];window.fetch=async(input,init)=>{if(init?.method==='POST'&&String(input).endsWith("+JSON.stringify(deniedCancelUrl)+")){window.__kukiCancelKeys.push(new Headers(init.headers).get('idempotency-key'));if(lost){window.fetch=send;return Response.json({error:'forbidden'},{status:403});}const response=await send(input,init);if(response.status===200){lost=true;throw new Error('synthetic lost cancellation response');}return response;}return send(input,init);};})()");
    await button(cdp, "Отменить запись");
    await requireDom(cdp,"prepared cancellation blocks history refresh","[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Обновить записи')?.disabled && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Оставить запись'&&!b.disabled)");
    await button(cdp, "Подтвердить отмену");
    await requireDom(cdp, "uncertain cancellation remains retryable", "document.body.innerText.includes('Результат отмены не подтверждён') && Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Повторить запрос отмены'&&!b.disabled)");
    const cancelledProjection = await durableBooking();
    assert.equal(cancelledProjection.booking.status, "CancelledByClient");
    assert.equal(cancelledProjection.tenant_count, beforeBookingRestart.tenant_count);
    assert.equal(cancelledProjection.receipts.length, 2);
    assert.equal(cancelledProjection.receipts.filter(r=>r.operation==="booking.cancel").length, 1);
    assert.equal(cancelledProjection.events.length, 2);
    assert.equal(cancelledProjection.events.filter(e=>e.topic==="booking.cancelled").length, 1);
    assert.equal(cancellationRequests, 1);
    const cancellationDeniedMarker=responses.length;
    await button(cdp,"Повторить запрос отмены");
    await poll("authorized history revalidated after synthetic cancellation denial",()=>responses.slice(cancellationDeniedMarker).some(r=>r.status===200&&r.path.endsWith("/staging-customer-history")));
    await requireDom(cdp,"authorized denied retry retains uncertain original cancellation",
      "document.body.innerText.includes('Результат отмены не подтверждён')&&[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить запрос отмены'&&!b.disabled)");
    const cancelKeys=await evaluate(cdp,"window.__kukiCancelKeys");
    assert.equal(cancelKeys.length,2);
    assert.equal(typeof cancelKeys[0],"string");
    assert.ok(cancelKeys[0].length>=16);
    assert.equal(cancelKeys[1],cancelKeys[0]);
    assert.equal(cancellationRequests,1,"Synthetic denied retry must not send a second POST");
    assert.deepEqual(await durableBooking(),cancelledProjection);
    const cancellationHistoryStart = responses.length;
    await button(cdp, "Обновить записи");
    await poll("fresh history HTTP 200 for cancellation reconciliation", () => responses.slice(cancellationHistoryStart).some(r=>r.status===200&&r.path.endsWith("/staging-customer-history")));
    await requireDom(cdp, "same cancelled booking resolves UI uncertainty without claiming receipt",
      "(()=>{const rows=[...document.querySelectorAll('[aria-label=\\\"Мои записи\\\"] .customer-history li')];const row=rows.find(r=>r.querySelector('.history-id')?.textContent.includes("+JSON.stringify(restartBookingId)+"));return row?.querySelector('.history-heading span')?.textContent==='Отменена клиентом'&&document.body.innerText.includes('В списке сервера запись отменена клиентом.')&&!Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Повторить запрос отмены');})()");
    assert.deepEqual(await durableBooking(), cancelledProjection);
    assert.equal(cancellationRequests, 1, "History reconciliation must not repeat cancellation POST");
    assert.equal(customerCreateRequests, writesBeforeRestart);
    const beforeCancellationReconciledLogout = responses.length;
    await button(cdp, "Выйти");
    await poll("client logout after cancellation reconciliation: acknowledged", () => responses.slice(beforeCancellationReconciledLogout).some(r =>
      ["/v1/auth/identity/logout", "/v1/auth/logout"].includes(r.path) && r.status===204));
    await requireDom(cdp, "client logout after cancellation reconciliation: protected data closed",
      "document.body.innerText.includes('Вы вышли') && !document.querySelector('[aria-label=\"Мои записи\"]') && !document.querySelector('[aria-label=\"Клиентская витрина staging\"]') && !document.body.innerText.includes('Вход клиента подтверждён')");
    console.log("PASS lost real cancellation response reconciled by own history without a repeat mutation.");

    script = await loadAndEnterTelegram(cdp, origin + "services", signedProof(botToken, userId), script, "business");
    await requireDom(cdp, "owner services warmed before revocation",
      "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Edited Service')");
    await button(cdp, "Мастера");
    await requireDom(cdp, "owner staff warmed before revocation",
      "document.querySelector('.list-items')?.innerText.includes('Synthetic E2E Staff')");
    // An existing, synthetic Confirmed Booking is cancelled by the current
    // owner through the real compiled Calendar. Simulate a lost HTTP success:
    // the UI must never claim commit, and same-key retry has one side effect.
    await button(cdp,"Календарь");
    await requireDom(cdp,"owner edit calendar branch selector",
      "document.querySelector('.owner-calendar select')?.options.length===2");
    await evaluate(cdp,"(()=>{const s=document.querySelector('.owner-calendar select');s.value="+JSON.stringify(locationId)+";s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await fill(cdp,".owner-calendar input[type=date]",date,"change");
    const ownerEditScope=".owner-booking-detail[data-booking-id="+JSON.stringify(bookingId)+"]";
    const ownerEditRoot="document.querySelector("+JSON.stringify(ownerEditScope)+")";
    await requireDom(cdp,"owner edit target persisted record",
      ownerEditRoot+"?.querySelector('button[aria-expanded=false]')?.disabled===false");
    const directDetailStart = ownerDetailGets;
    await evaluate(cdp,ownerEditRoot+".querySelector('button[aria-expanded=false]').click()");
    await requireDom(cdp,"owner cancel capability is verified",
      "(()=>{const root="+ownerEditRoot+";return !!root?.querySelector('dl')&&[...root.querySelectorAll('button')].some(b=>b.textContent.trim()==='Отменить запись'&&!b.disabled)})()");
    assert.equal(ownerDetailGets,directDetailStart+1,"One row activation must issue one protected detail GET");
    await captureRealVisual(cdp,"B-05-confirmed-detail");
    // Exercise actual native close paths, not just a disabled outer toggle.
    const assertUnknownSheetLocked = async (retryLabel, attemptArray) => {
      const before = await evaluate(cdp,`window[${JSON.stringify(attemptArray)}].length`);
      const gets = ownerDetailGets;
      await evaluate(cdp,"window.__visitUnknownSheet=document.querySelector('dialog[open]')");
      const stillOpen = `(()=>{const d=window.__visitUnknownSheet;return d?.isConnected&&d.open&&document.querySelectorAll('dialog[open]').length===1&&[...d.querySelectorAll('button')].some(b=>b.textContent.trim()===${JSON.stringify(retryLabel)}&&!b.disabled)})()`;
      await requireDom(cdp,"unknown retains exactly one mounted sheet and retry",stillOpen);
      try {
        await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
        await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
        assert.equal(await evaluate(cdp,stillOpen),true,"Escape discarded an unknown operation");
        const closeFound = await evaluate(cdp,`(()=>{const d=window.__visitUnknownSheet;const b=[...d.querySelectorAll('button')].find(b=>/^(Закрыть|Скрыть детали)/i.test((b.getAttribute('aria-label')||b.textContent).trim()));if(!b)return false;b.click();return true})()`);
        assert.equal(closeFound,true,"Visit sheet must expose a named close control");
        assert.equal(await evaluate(cdp,stillOpen),true,"Close button discarded an unknown operation");
        await viewport(cdp,1280,800);
        const outside = await evaluate(cdp,`(()=>{const d=window.__visitUnknownSheet,r=d.getBoundingClientRect();return [[8,8],[8,innerHeight-8],[innerWidth-8,8],[innerWidth-8,innerHeight-8]].map(([x,y])=>({x,y})).find(({x,y})=>(x<r.left||x>=r.right||y<r.top||y>=r.bottom)&&document.elementFromPoint(x,y)===d)||null})()`);
        assert.ok(outside,"Desktop sheet must expose a hit-testable backdrop");
        await cdp.send("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,...outside});
        await cdp.send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,...outside});
        assert.equal(await evaluate(cdp,stillOpen),true,"Backdrop discarded an unknown operation");
        assert.equal(await evaluate(cdp,`window[${JSON.stringify(attemptArray)}].length`),before,"Dismissal must not repeat a mutation");
        assert.equal(ownerDetailGets,gets,"Dismissal must not reload protected details");
      } finally {
        await evaluate(cdp,"delete window.__visitUnknownSheet");
        await viewport(cdp,375,812);
      }
    };

    // #23: test the *real* owner Calendar time-only move before cancellation.
    // The same persisted Booking ID and immutable price are retained.
    await requireDom(cdp,"owner Calendar move capability verified",
      "(()=>{const root="+ownerEditRoot+";return [...root.querySelectorAll('button')].some(b=>b.textContent.trim()==='Перенести время'&&!b.disabled)})()");
    // Desktop shows the calendar; compact mobile collapses it by design.
    await viewport(cdp,1280,800);
    const ownerGrid=await verifyOwnerRescheduleGrid(cdp,{
      origin,tenantId:owner.tenantId,bookingId,locationId,date,ownerEditRoot,
      startMove:()=>evaluate(cdp,"(()=>{const root="+ownerEditRoot+";[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='Перенести время').click();})()"),
    });
    await viewport(cdp,375,812);
    await requireDom(cdp,"mobile presents date as a collapsed accessible control",
      ownerEditRoot+"?.querySelector('.compact-date')?.getAttribute('aria-expanded')==='false' && "+ownerEditRoot+"?.querySelector('.compact-date')?.getClientRects().length>0");
    const ownerMoveStart=date+"T07:00:00.000Z";
    await captureRealVisual(cdp,"B-05-reschedule-slots");
    const summary = ownerEditRoot + "?.querySelector('.owner-reschedule-presentation .summary')";
    const disclosure = summary + "?.querySelector('details')";
    const toggle = disclosure + "?.querySelector('summary')";
    const times = summary + "?.querySelectorAll('dl dd')";
    const timesVisible = `Array.from(${times}??[]).slice(0,2).filter(e=>e.checkVisibility({contentVisibilityAuto:true,visibilityProperty:true})).length===2`;
    await viewport(cdp,1366,900);
    await requireDom(cdp,"desktop retains full reschedule summary",
      `${summary}?.querySelector("h4")?.getClientRects().length>0 && !${toggle}?.classList.contains("compact-heading")`);
    for(const [w,h] of [[320,568],[375,812]]) {
      await viewport(cdp,w,h);
      await requireDom(cdp,`mobile one-card reschedule summary ${w}`,
        `${disclosure}?.open===false && !${summary}?.querySelector("h4") && ${toggle}?.querySelector(".summary-copy strong")?.textContent.trim().length>0 && ${toggle}?.querySelector(".summary-copy .context")?.textContent.includes("мин") && ${toggle}?.querySelector(".price")?.textContent.includes("₽") && ${toggle}?.getBoundingClientRect().height>=44`);
      const geom=await evaluate(cdp,`(()=>{const q=${summary};const slot=(${ownerEditRoot}).querySelector("button[data-slot-start]");return {w:${w},cardH:q?.getBoundingClientRect().height,firstSlotY:slot?.getBoundingClientRect().top,scrollY:window.scrollY};})()`);
      console.log("B05_COMPACT_GEOMETRY "+JSON.stringify(geom));
      await checkWidth(cdp,`B-05 compact disclosure ${w}`);
    }
    const pressKey = async (key, code, windowsVirtualKeyCode) => {
      await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key,code,windowsVirtualKeyCode,
        ...(key==="Enter"?{text:"\r",unmodifiedText:"\r"}:{})});
      await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode});
    };
    await requireDom(cdp,"mobile details initially collapsed",`${disclosure}?.open===false`);
    await evaluate(cdp,ownerEditRoot+"?.querySelector('.owner-reschedule-screen h3').focus()");
    await pressKey("Tab","Tab",9);
    await requireDom(cdp,"Tab reaches native disclosure",`document.activeElement===${toggle}`);
    await requireDom(cdp,"visible keyboard focus on compact disclosure",
      `getComputedStyle(${toggle}).outlineStyle!=="none" && parseFloat(getComputedStyle(${toggle}).outlineWidth)>=2`);
    await pressKey(" ","Space",32);
    await requireDom(cdp,"Space reveals both times",`${disclosure}?.open===true && (${timesVisible})`);
    await requireDom(cdp,"mobile disclosure reveals staff",
      `${disclosure}?.querySelector("p.context")?.textContent.includes("Мастер:")`);
    const previousTime=await evaluate(cdp,`${times}[0].textContent.trim()`);
    assert.ok(previousTime);
    assert.equal(await evaluate(cdp,`${times}[1].textContent.trim()`),"Не выбрано");
    await pressKey("Enter","Enter",13);
    await requireDom(cdp,"Enter collapses details",`${disclosure}?.open===false`);
    await ownerGrid.selectSlot(ownerMoveStart);
    const chosen=ownerEditRoot+"?.querySelector("+JSON.stringify(`button[data-slot-start="${ownerMoveStart}"]`)+")";
    const chosenLabel=await evaluate(cdp,`${chosen}.getAttribute('aria-label')`);
    await evaluate(cdp,`${chosen}.focus()`);
    for(const [w,h] of [[375,812],[1366,900],[320,568],[375,812]]) {
      await viewport(cdp,w,h);
      await requireDom(cdp,`selected details visible ${w}`,`${timesVisible}`);
      assert.equal(await evaluate(cdp,`${times}[0].textContent.trim()`),previousTime);
      assert.equal(await evaluate(cdp,`${times}[1].textContent.trim()`),chosenLabel);
      assert.equal(await evaluate(cdp,`${chosen}.getAttribute('aria-pressed')`),"true");
      assert.equal(await evaluate(cdp,`document.activeElement===${chosen}`),true);
      await checkWidth(cdp,`B-05 disclosure ${w}`);
    }
    await evaluate(cdp,"(()=>{const root="+ownerEditRoot+";[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='Проверить новое время').click();})()");
    await requireDom(cdp,"owner Calendar move requires explicit confirmation",
      ownerEditRoot+"?.innerText.includes('исходная стоимость сохранятся')&&[..."+ownerEditRoot+".querySelectorAll('button')].some(b=>b.textContent.trim()==='Подтвердить перенос'&&!b.disabled)");
    await requireDom(cdp,"review keeps both times visible",timesVisible);
    assert.equal(await evaluate(cdp,`${times}[1].textContent.trim()`),chosenLabel);
    await ownerGrid.assertNoPost();
    const ownerMoveUrl="/v1/organizations/"+owner.tenantId+"/owner-calendar/"+bookingId+"/reschedule";
    let ownerMoveRequests=0;
    cdp.onEvent("Network.requestWillBeSent",({request})=>{
      if(request.url.startsWith(origin)&&request.method==="POST"&&new URL(request.url).pathname===ownerMoveUrl)ownerMoveRequests++;
    });
    // Drop the first valid 200 *after the server committed*, capturing only
    // synthetic idempotency keys. The UI must not assume a successful write.
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);let lost=false;window.__kukiOwnerMoveKeys=[];window.__kukiOwnerMoveBodies=[];window.__kukiOwnerMoveSynthetic=[];window.__kukiOwnerMoveNextStatus=null;window.fetch=async(input,init)=>{if(init?.method==='POST'&&String(input).split('?')[0].endsWith("+JSON.stringify(ownerMoveUrl)+")){window.__kukiOwnerMoveKeys.push(new Headers(init.headers).get('idempotency-key'));window.__kukiOwnerMoveBodies.push(init.body);const status=window.__kukiOwnerMoveNextStatus;if(status!==null){window.__kukiOwnerMoveNextStatus=null;window.__kukiOwnerMoveSynthetic.push(status);return Response.json({error:'synthetic rejected retry'},{status});}const reply=await send(input,init);if(!lost&&reply.status===200){lost=true;throw new Error('synthetic lost owner time-move receipt');}return reply;}return send(input,init);};})()");
    await evaluate(cdp,"(()=>{const root="+ownerEditRoot+";[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='Подтвердить перенос').click();})()");
    await requireDom(cdp,"owner Calendar unknown move never shown as success",
      ownerEditRoot+"?.innerText.includes('Результат переноса неизвестен')&&[..."+ownerEditRoot+".querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить исходный перенос'&&!b.disabled)");
    assert.equal(ownerMoveRequests,1,"Unknown owner move must not auto-retry");
    await ownerGrid.assertUnknownGridLocked();
    console.log("PASS owner reschedule grid: no month/selection prefetch, exact selected-date GET, wrong-date response discarded, no implicit POST.");
    await requireDom(cdp,"unknown move locks calendar navigation","document.querySelector('.owner-calendar select')?.disabled && document.querySelector('.owner-calendar input[type=date]')?.disabled && [...document.querySelectorAll('.owner-calendar .calendar-move button,.owner-calendar .segmented button')].every(b=>b.disabled) && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Обновить'&&b.disabled)");
    await assertUnknownSheetLocked("Повторить исходный перенос","__kukiOwnerMoveKeys");

    // A committed operation with a lost response must survive workspace navigation.
    const assertOwnerNavigationLocked=async()=>{
      await requireDom(cdp,"owner shell locks other sections",
        "[...document.querySelectorAll('.real-owner-nav button[data-screen]')].filter(b=>b.dataset.screen!=='calendar').every(b=>b.disabled) && !!document.querySelector('.owner-operation-navigation-notice')");
      const lockedHref=await evaluate(cdp,"location.pathname+location.search+location.hash");
      await evaluate(cdp,"(()=>{const b=document.querySelector('.real-owner-nav button[data-screen=home]');b?.dispatchEvent(new MouseEvent('click',{bubbles:true}));})()");
      await requireDom(cdp,"direct navigation cannot discard unresolved operation",
        "!!"+ownerEditRoot+" && location.pathname==='/calendar'");
      // Simulate the history location transition without navigating away from
      // the test document; exercise the actual popstate handler.
      await evaluate(cdp,"history.pushState(null,'','/overview'+location.search+location.hash);window.dispatchEvent(new PopStateEvent('popstate'))");
      assert.equal(await evaluate(cdp,"location.pathname+location.search+location.hash"),lockedHref);
      await requireDom(cdp,"history transition preserves retry card","!!"+ownerEditRoot+" && !!document.querySelector('.owner-operation-navigation-notice')");
      assert.equal(await evaluate(cdp,"(()=>{const e=new Event('beforeunload',{cancelable:true});window.dispatchEvent(e);return e.defaultPrevented;})()"),true);
    };
    await assertOwnerNavigationLocked();
    const ownerMoved=await pool.query(
      "SELECT start_at,status,price_kopecks_snapshot::text AS price,staff_id::text AS staff,service_id::text AS service,location_id::text AS location FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [owner.tenantId,bookingId],
    );
    assert.equal(ownerMoved.rows[0].start_at.toISOString(),ownerMoveStart);
    assert.deepEqual(
      Object.fromEntries(["status","price","staff","service","location"].map(k=>[k,ownerMoved.rows[0][k]])),
      {status:"Confirmed",price:"125050",staff:beforeRestart.staffId,service:beforeRestart.serviceId,location:locationId},
    );
    const ownerMoveEffects=await pool.query(
      "SELECT (SELECT count(*)::int FROM cookie_booking.time_change_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits,(SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.reschedule') AS receipts,(SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.rescheduled' AND payload->>'bookingId'=$2::text) AS events",
      [owner.tenantId,bookingId],
    );
    assert.deepEqual(ownerMoveEffects.rows[0],{audits:1,receipts:1,events:1});
    // A rejection of a retry is not proof that an earlier ambiguous commit failed.
    // Intercept the two responses before any network request; do not claim these
    // synthetic HTTP responses cover an actual concurrent authorization change.
    const clickOwnerMoveRetry="(()=>{const root="+ownerEditRoot+";[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='Повторить исходный перенос').click();})()";
    for(const [index,status] of [409,404].entries()){
      await evaluate(cdp,"window.__kukiOwnerMoveNextStatus="+status);
      await evaluate(cdp,clickOwnerMoveRetry);
      await requireDom(cdp,"owner Calendar retains original uncertain move after synthetic "+status,
        "window.__kukiOwnerMoveSynthetic.length==="+(index+1)+"&&"+ownerEditRoot+"?.innerText.includes('Результат исходного переноса неизвестен')&&[..."+ownerEditRoot+".querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить исходный перенос'&&!b.disabled)&&!"+ownerEditRoot+".innerText.includes('Перенос не выполнен')");
      assert.equal(ownerMoveRequests,1,"Intercepted retry must not reach actual HTTP server");
      const attemptKeys=await evaluate(cdp,"window.__kukiOwnerMoveKeys");
      const attemptBodies=await evaluate(cdp,"window.__kukiOwnerMoveBodies");
      assert.equal(attemptKeys.length,index+2);
      assert.ok(attemptKeys.every(key=>key===attemptKeys[0]),"Every explicit retry must retain original key");
      assert.equal(attemptBodies.length,index+2);
      assert.ok(attemptBodies.every(body=>body===attemptBodies[0]),"Every retry must retain original time command");
      assert.deepEqual((await pool.query(
        "SELECT start_at,status,price_kopecks_snapshot::text AS price,staff_id::text AS staff,service_id::text AS service,location_id::text AS location FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [owner.tenantId,bookingId],
      )).rows,ownerMoved.rows,"Rejected retry must not alter committed booking");
      assert.deepEqual((await pool.query(
        "SELECT (SELECT count(*)::int FROM cookie_booking.time_change_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits,(SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.reschedule') AS receipts,(SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.rescheduled' AND payload->>'bookingId'=$2::text) AS events",
        [owner.tenantId,bookingId],
      )).rows[0],ownerMoveEffects.rows[0],"Rejected retry must not duplicate business side effects");
    }
    assert.deepEqual(await evaluate(cdp,"window.__kukiOwnerMoveSynthetic"),[409,404]);
    await evaluate(cdp,clickOwnerMoveRetry);
    await requireDom(cdp,"owner Calendar refreshed only after acknowledged same-key move",
      "(()=>{const root="+ownerEditRoot+";return root?.querySelector('button[aria-expanded=false]')&&!root?.querySelector('.owner-calendar-move')})()");
    assert.equal(ownerMoveRequests,2,"Owner move must retry exactly once after explicit confirmation");
    await requireDom(cdp,"confirmed move unlocks calendar navigation","document.querySelector('.owner-calendar select')?.disabled===false && document.querySelector('.owner-calendar input[type=date]')?.disabled===false");
    await requireDom(cdp,"resolved move unlocks workspace sections","!document.querySelector('.owner-operation-navigation-notice') && [...document.querySelectorAll('.real-owner-nav button[data-screen]')].every(b=>!b.disabled)");
    const keys=await evaluate(cdp,"window.__kukiOwnerMoveKeys");
    assert.equal(keys.length,4,"Capture initial, two rejected and final real replay attempts");
    assert.equal(typeof keys[0],"string");
    assert.ok(keys[0].length>=16,"Expected a valid opaque idempotency key");
    assert.ok(keys.every(key=>key===keys[0]),"All owner retries must use the original idempotency key");
    const moveBodies=await evaluate(cdp,"window.__kukiOwnerMoveBodies");
    assert.equal(moveBodies.length,4);
    assert.ok(moveBodies.every(body=>body===moveBodies[0]),"All owner retries must keep the original time command");
    assert.deepEqual((await pool.query(
      "SELECT start_at,status,price_kopecks_snapshot::text AS price,staff_id::text AS staff,service_id::text AS service,location_id::text AS location FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [owner.tenantId,bookingId],
    )).rows,ownerMoved.rows,"Real replay must not alter committed booking");
    assert.deepEqual((await pool.query(
      "SELECT (SELECT count(*)::int FROM cookie_booking.time_change_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits,(SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.reschedule') AS receipts,(SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.rescheduled' AND payload->>'bookingId'=$2::text) AS events",
      [owner.tenantId,bookingId],
    )).rows[0],ownerMoveEffects.rows[0],"Retry must not duplicate owner reschedule side effects");
    assert.equal(ownerDetailGets,directDetailStart+1,"Mutation refresh must not reopen/reload detail automatically");
    const cancelDetailStart = ownerDetailGets;
    await evaluate(cdp,ownerEditRoot+".querySelector('button[aria-expanded=false]').focus()");
    await evaluate(cdp,ownerEditRoot+".querySelector('button[aria-expanded=false]').click()");
    await requireDom(cdp,"owner Calendar cancellation still available after move",
      "(()=>{const root="+ownerEditRoot+";return [...root.querySelectorAll('button')].some(b=>b.textContent.trim()==='Отменить запись'&&!b.disabled)})()");
    assert.equal(ownerDetailGets,cancelDetailStart+1,"Explicit reopening must issue exactly one fresh GET");
    console.log("PASS owner Calendar owner-only time move: lost real response, synthetic 409/404 retained uncertainty, explicit same-key recovery, unchanged price and booking scope, one audit/receipt/outbox.");
    const ownerCancelUrl="/v1/organizations/"+owner.tenantId+"/owner-calendar/"+bookingId+"/cancel";
    let ownerCancellationRequests=0;
    cdp.onEvent("Network.requestWillBeSent",({request})=>{
      if(request.url.startsWith(origin)&&request.method==="POST"&&new URL(request.url).pathname===ownerCancelUrl)ownerCancellationRequests++;
    });
    await evaluate(cdp,"window.__cancelSheet=document.querySelector('dialog[open]')");
    await evaluate(cdp,"(()=>{const root="+ownerEditRoot+";[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='Отменить запись').click();})()");
    await requireDom(cdp,"owner cancellation needs explicit second click",
      "(()=>{const root="+ownerEditRoot+";return root?.innerText.includes('Отменить подтверждённую запись для клиента?')&&[...root.querySelectorAll('button')].some(b=>b.textContent.trim()==='Подтвердить отмену'&&!b.disabled)})()");
    await requireDom(cdp,"B-05 compact confirmation and heading focus",
      "document.querySelectorAll('dialog[open]').length===1 && window.__cancelSheet===document.querySelector('dialog.cancel-confirmation[open]') && !!window.__cancelSheet.querySelector('.owner-cancel-confirmation') && !window.__cancelSheet.querySelector('.owner-visit-fields') && document.activeElement===window.__cancelSheet.querySelector('[data-visit-shell-title]')");
    await button(cdp,"Оставить запись");
    await requireDom(cdp,"B-05 leave restores card and cancel focus",
      "window.__cancelSheet===document.querySelector('dialog[open]') && !!window.__cancelSheet.querySelector('.owner-visit-fields') && !window.__cancelSheet.classList.contains('cancel-confirmation') && document.activeElement===window.__cancelSheet.querySelector('[data-owner-visit-cancel-trigger]')");
    assert.equal(ownerDetailGets,cancelDetailStart+1,"Leave must not reload detail");
    await button(cdp,"Отменить запись");
    await requireDom(cdp,"B-05 same sheet reopened",
      "window.__cancelSheet===document.querySelector('dialog.cancel-confirmation[open]') && document.activeElement===window.__cancelSheet.querySelector('[data-visit-shell-title]')");
    assert.equal(ownerCancellationRequests,0,"Preview and leave must not cancel");
    await evaluate(cdp,"delete window.__cancelSheet");
    await captureRealVisual(cdp,"B-05-cancel-confirmation");
    await evaluate(cdp,"(()=>{const send=window.fetch.bind(window);let lost=false;window.__kukiOwnerCancelKeys=[];window.__kukiOwnerCancelBodies=[];window.__kukiOwnerCancelSynthetic=[];window.__kukiOwnerCancelNextStatus=null;window.fetch=async(input,init)=>{if(init?.method==='POST'&&String(input).split('?')[0].endsWith("+JSON.stringify(ownerCancelUrl)+")){window.__kukiOwnerCancelKeys.push(new Headers(init.headers).get('idempotency-key'));window.__kukiOwnerCancelBodies.push(init.body);const status=window.__kukiOwnerCancelNextStatus;if(status!==null){window.__kukiOwnerCancelNextStatus=null;window.__kukiOwnerCancelSynthetic.push(status);return Response.json({error:'synthetic rejected cancellation retry'},{status});}const reply=await send(input,init);if(!lost&&reply.status===200){lost=true;throw new Error('synthetic lost owner cancellation response');}return reply;}return send(input,init);};})()");
    await evaluate(cdp,"(()=>{const root="+ownerEditRoot+";[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='Подтвердить отмену').click();})()");
    await requireDom(cdp,"owner unknown commit is not shown as success",
      ownerEditRoot+"?.innerText.includes('Результат отмены неизвестен')&&[..."+ownerEditRoot+".querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить исходную отмену'&&!b.disabled)");
    const ownerCommitted=await pool.query(
      "SELECT status,price_kopecks_snapshot::text AS price FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [owner.tenantId,bookingId],
    );
    assert.deepEqual(ownerCommitted.rows,[{status:"CancelledByBusiness",price:"125050"}]);
    assert.equal(ownerCancellationRequests,1,"Unknown owner result may not spontaneously retry");
    await requireDom(cdp,"B-05 unknown retains compact recovery, no leave",
      "!!document.querySelector('dialog.cancel-confirmation[open] .owner-cancel-confirmation [role=alert]') && ![...document.querySelectorAll('dialog[open] button')].some(b=>b.textContent.trim()==='Оставить запись') && document.querySelector('dialog[open] [data-visit-shell-close]')?.disabled===true");
    await requireDom(cdp,"unknown cancellation retains calendar navigation lock","document.querySelector('.owner-calendar select')?.disabled && document.querySelector('.owner-calendar input[type=date]')?.disabled && [...document.querySelectorAll('.owner-calendar .calendar-move button,.owner-calendar .segmented button')].every(b=>b.disabled)");
    await assertUnknownSheetLocked("Повторить исходную отмену","__kukiOwnerCancelKeys");
    await assertOwnerNavigationLocked();
    const cancellationEffects=async()=> (await pool.query(
      "SELECT (SELECT count(*)::int FROM cookie_booking.booking_state_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits,(SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.cancel') AS receipts,(SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.cancelled' AND payload->>'bookingId'=$2::text) AS events",
      [owner.tenantId,bookingId],
    )).rows[0];
    assert.deepEqual(await cancellationEffects(),{audits:1,receipts:1,events:1});
    const clickCancellationRetry="(()=>{const root="+ownerEditRoot+";[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='Повторить исходную отмену').click();})()";
    // Rejections below are injected before the network. They test mounted
    // uncertainty handling, not a real authorization revocation. A 401/403
    // tears down the protected owner shell via createOwnerReads; never keep
    // that shell mounted for the sake of an ambiguous receipt.
    for(const [index,status] of [409,404,503].entries()){
      await evaluate(cdp,"window.__kukiOwnerCancelNextStatus="+status);
      await evaluate(cdp,clickCancellationRetry);
      await requireDom(cdp,"owner cancellation remains unknown after synthetic "+status,
        "window.__kukiOwnerCancelSynthetic.length==="+(index+1)+"&&"+ownerEditRoot+"?.innerText.includes('Результат исходной отмены неизвестен')&&[..."+ownerEditRoot+".querySelectorAll('button')].some(b=>b.textContent.trim()==='Повторить исходную отмену'&&!b.disabled)&&!"+ownerEditRoot+".innerText.includes('Отмена не выполнена')");
      assert.equal(ownerCancellationRequests,1,"Synthetic rejection must not reach the server");
      const attemptKeys=await evaluate(cdp,"window.__kukiOwnerCancelKeys");
      const attemptBodies=await evaluate(cdp,"window.__kukiOwnerCancelBodies");
      assert.equal(attemptKeys.length,index+2);
      assert.ok(attemptKeys.every(key=>key===attemptKeys[0]),"Rejected retry must keep original key");
      assert.equal(attemptBodies.length,index+2);
      assert.ok(attemptBodies.every(body=>body===attemptBodies[0]),"Rejected retry must keep original command");
      assert.deepEqual((await pool.query(
        "SELECT status,price_kopecks_snapshot::text AS price FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [owner.tenantId,bookingId],
      )).rows,ownerCommitted.rows);
      assert.deepEqual(await cancellationEffects(),{audits:1,receipts:1,events:1});
    }
    assert.deepEqual(await evaluate(cdp,"window.__kukiOwnerCancelSynthetic"),[409,404,503]);
    // Browser fault injection: keep the real POST/receipt and real calendar GET,
    // but remove the target row from exactly one successful refreshed projection.
    // This tests focus after disappearance, not a server-side filtering policy.
    await evaluate(cdp,`(()=>{const send=window.fetch;const target=${JSON.stringify(bookingId)};const path=${JSON.stringify("/v1/organizations/"+owner.tenantId+"/owner-calendar")};const marker={filtered:0,opener:(${ownerEditRoot}).querySelector('button[aria-expanded]'),restore:()=>{window.fetch=send}};window.__visitRowGone=marker;window.fetch=async function(input,init){const reply=await send.call(window,input,init);if(marker.filtered||init?.method!=='GET'||new URL(String(input),location.href).pathname!==path||reply.status!==200)return reply;const data=await reply.clone().json();if(!Array.isArray(data.entries)||!data.entries.some(e=>e.id===target))return reply;marker.filtered++;return Response.json({...data,entries:data.entries.filter(e=>e.id!==target)},{status:200})}})()`);
    try {
      await evaluate(cdp,`(()=>{const d=document.querySelector('dialog[open]');const b=[...d.querySelectorAll('button')].find(b=>b.textContent.trim()==='Повторить исходную отмену');b.focus()})()`);
      await evaluate(cdp,clickCancellationRetry);
      await requireDom(cdp,"acknowledged mutation removes originating row in injected projection",`window.__visitRowGone?.filtered===1&&!window.__visitRowGone.opener?.isConnected&&!(${ownerEditRoot})&&!document.querySelector('dialog[open]')&&document.querySelector('.owner-calendar')?.innerText.includes('Записей:')&&document.querySelector('.owner-calendar select')?.disabled===false`);
      await requireDom(cdp,"focus falls back to an operable calendar control",`(()=>{const a=document.activeElement;return a&&a!==document.body&&a.isConnected&&!a.disabled&&a.getClientRects().length>0&&(a.closest('.owner-calendar')||a.closest('[data-component=PageHeader]'))&&(a.matches('button,input,select,[tabindex]'))})()`);
      assert.equal(ownerDetailGets,cancelDetailStart+1,"Disappearing row must not trigger a second detail GET");
    } finally {
      await evaluate(cdp,"window.__visitRowGone?.restore();delete window.__visitRowGone");
    }
    // Re-read the unmodified server projection for the existing DB/receipt assertions.
    await evaluate(cdp,`[...document.querySelectorAll('[data-component=PageHeader] button')].find(b=>b.textContent.trim()==='Обновить').click()`);
    await requireDom(cdp,"owner calendar refreshed after acknowledged same-key receipt",
      "(()=>{const rows=[...document.querySelectorAll('[aria-label=\"Записи за выбранный период\"] .schedule-summary')];return rows.some(r=>r.querySelector('.owner-booking-detail[data-booking-id="+JSON.stringify(bookingId)+"]')&&r.querySelector('.status-pill')?.textContent==='Отменена салоном')})()");
    await requireDom(cdp,"confirmed cancellation unlocks calendar navigation","document.querySelector('.owner-calendar select')?.disabled===false && document.querySelector('.owner-calendar input[type=date]')?.disabled===false");
    await requireDom(cdp,"resolved cancellation unlocks workspace sections","!document.querySelector('.owner-operation-navigation-notice') && [...document.querySelectorAll('.real-owner-nav button[data-screen]')].every(b=>!b.disabled)");
    const ownerEffects=await pool.query(
      "SELECT (SELECT count(*)::int FROM cookie_booking.booking_state_audit WHERE tenant_id=$1::uuid AND booking_id=$2::uuid) AS audits,(SELECT count(*)::int FROM cookie_booking.command_receipts WHERE tenant_id=$1::uuid AND booking_id=$2::uuid AND operation='booking.cancel') AS receipts,(SELECT count(*)::int FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid AND topic='booking.cancelled' AND payload->>'bookingId'=$2::text) AS events",
      [owner.tenantId,bookingId],
    );
    assert.deepEqual(ownerEffects.rows[0],{audits:1,receipts:1,events:1});
    assert.equal(ownerCancellationRequests,2,"Only the original and final replay may reach the server");
    const cancellationKeys=await evaluate(cdp,"window.__kukiOwnerCancelKeys");
    const cancellationBodies=await evaluate(cdp,"window.__kukiOwnerCancelBodies");
    assert.equal(cancellationKeys.length,5);
    assert.equal(typeof cancellationKeys[0],"string");
    assert.ok(cancellationKeys[0].length>=16);
    assert.ok(cancellationKeys.every(key=>key===cancellationKeys[0]),"All cancellation attempts must keep the original key");
    assert.equal(cancellationBodies.length,5);
    assert.ok(cancellationBodies.every(body=>body===cancellationBodies[0]),"All cancellation attempts must keep the original payload");
    assert.deepEqual((await pool.query(
      "SELECT status,price_kopecks_snapshot::text AS price FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [owner.tenantId,bookingId],
    )).rows,ownerCommitted.rows);
    for(const [width,height] of [[320,568],[375,812],[1280,800]]) {
      await viewport(cdp,width,height);
      await checkWidth(cdp,"owner calendar after cancel "+width+"px");
      await checkLabeledControls(cdp,"owner calendar after cancel "+width+"px");
    }
    console.log("PASS owner Calendar real browser cancellation: lost 200, synthetic 409/404/503 remain unknown, real same-key replay, immutable price and one audit/receipt/outbox.");

    const revokedOwner = await pool.query(
      "UPDATE cookie_identity.opaque_sessions SET revoked_at=clock_timestamp() WHERE tenant_id=$1::uuid AND revoked_at IS NULL",
      [owner.tenantId],
    );
    assert.ok(revokedOwner.rowCount > 0, "Expected an active synthetic owner session");
    const denialMarker = responses.length;
    await button(cdp, "Услуги");
    await poll("fresh owner request denied after revocation", () =>
      responses.slice(denialMarker).some(r => r.path.endsWith("/services") && (r.status === 401 || r.status === 403)),
    );
    await requireDom(cdp, "owner denial clears the exact protected workspace",
      "document.body.innerText.includes('Доступ к кабинету не подтверждён сервером') && !document.querySelector('.real-owner-nav') && !document.body.innerText.includes('Synthetic E2E Edited Service') && !document.body.innerText.includes('Synthetic E2E Staff')");
    assert.deepEqual(errors, [], "Unexpected browser runtime errors after owner revocation");
    assert.deepEqual(external, [], "Unexpected external requests after owner revocation");

    assert.deepEqual(errors, [], "Unexpected browser runtime errors during booking");
    assert.deepEqual(external, [], "Unexpected external requests during booking");
    // Migrate the same synthetic customer only after actual UI booking,
    // cancellation and receipt recovery. No runtime migration route exists.
    const legacyCustomer = await pool.query(
      `SELECT c.customer_id::text,c.identity_id::text,c.telegram_link_id::text
       FROM cookie_customers.staging_customer_identities c WHERE c.tenant_id=$1::uuid`,
      [owner.tenantId],
    );
    assert.equal(legacyCustomer.rowCount,1);
    const original = legacyCustomer.rows[0];
    const ownedBookings = () => pool.query(
      "SELECT id::text,customer_id::text,status FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND customer_id=$2::uuid ORDER BY id",
      [owner.tenantId,original.customer_id],
    );
    const beforeMigration = await ownedBookings();
    assert.equal(beforeMigration.rowCount,2);
    const migrationVerifier = createTelegramMiniAppProofVerifier({botToken,maxAgeSeconds:300});
    const migrationTransaction = (work) => runSqlTransaction(pool,work);
    const migrationRequest = randomUUID();
    assert.equal(await prepareLegacyTelegramMigration(migrationTransaction,migrationVerifier,userHashSecret,{
      requestId:migrationRequest,tenantId:owner.tenantId,
      identityId:original.identity_id,legacyLinkId:original.telegram_link_id,
      rawInitData:signedProof(botToken,customerUserId),consentConfirmed:true,
    }),"prepared");
    assert.equal(await activateLegacyTelegramMigration(migrationTransaction,migrationVerifier,userHashSecret,{
      requestId:migrationRequest,rawInitData:signedProof(botToken,customerUserId),consentConfirmed:true,
    }),"activated");
    // Re-enter with a new signed proof after activation revoked the old bearer.
    const beforeMigratedLogin = responses.length;
    script=await loadAndEnterTelegram(cdp,origin+"?surface=customer-staging",signedProof(botToken,customerUserId),script,"customer");
    await requireDom(cdp,"migrated client has existing organization",
      "document.querySelector('[aria-label=\"Клиентские организации\"] button') && !document.querySelector('[aria-label=\"Клиентская витрина staging\"]')");
    await evaluate(cdp,"document.querySelector('[aria-label=\"Клиентские организации\"] button').click()");
    await requireDom(cdp,"migrated client sees both original bookings",
      "document.querySelector("+JSON.stringify(historyPanel)+")?.innerText.includes("+JSON.stringify(beforeRecovery.rows[0].id)+") && document.querySelector("+JSON.stringify(historyPanel)+")?.innerText.includes("+JSON.stringify(realBooking.rows[0].id)+")");
    assert.ok(responses.slice(beforeMigratedLogin).some(r=>r.path==="/v1/auth/browser-session"&&r.status===204));
    const migrationReload = responses.length;
    await cdp.send("Page.reload",{ignoreCache:true});
    await poll("migrated browser cookie restored",()=>responses.slice(migrationReload).some(r=>r.path==="/v1/auth/browser-session"&&r.status===200));
    await requireDom(cdp,"migrated booking history restored without proof replay",historyContains+" && document.querySelector("+JSON.stringify(historyPanel)+")?.innerText.includes("+JSON.stringify(beforeRecovery.rows[0].id)+")");
    assert.equal(responses.slice(migrationReload).filter(r=>r.path==="/v1/auth/telegram/identity").length,0);
    assert.equal(responses.slice(beforeMigratedLogin).filter(r=>r.path.endsWith("/staging-customer/enroll")).length,0);
    assert.deepEqual((await pool.query(
      "SELECT customer_id::text,identity_id::text,telegram_link_id::text FROM cookie_customers.staging_customer_identities WHERE tenant_id=$1::uuid",
      [owner.tenantId],
    )).rows,legacyCustomer.rows);
    assert.deepEqual((await ownedBookings()).rows,beforeMigration.rows);
    assert.deepEqual((await recoveryProjection()).rows,beforeProjection.rows);
    assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
    // Original trusted-link revocation must invalidate the migrated cookie,
    // close the private UI and leave booking data intact.
    assert.equal((await pool.query(
      "UPDATE cookie_identity.telegram_identity_links SET revoked_at=clock_timestamp() WHERE tenant_id=$1::uuid AND id=$2::uuid AND revoked_at IS NULL",
      [owner.tenantId,original.telegram_link_id],
    )).rowCount,1);
    const beforeMigrationRevoke=responses.length;
    await cdp.send("Page.reload",{ignoreCache:true});
    await poll("revoked migration cookie rejected",()=>responses.slice(beforeMigrationRevoke).some(r=>r.path==="/v1/auth/browser-session"&&r.status===401));
    await requireDom(cdp,"revoked migrated session hides history",
      "!document.querySelector("+JSON.stringify(historyPanel)+") && !document.querySelector("+JSON.stringify(panel)+") && [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Войти через Telegram')");
    assert.deepEqual((await ownedBookings()).rows,beforeMigration.rows);
    assert.deepEqual(errors, [], "Unexpected browser runtime errors after migration");
    assert.deepEqual(external, [], "Unexpected external requests after migration");
    console.log("PASS synthetic migrated customer retains original Identity, booking history, cookie restoration and source revocation");
    const demoApiRequests = [];
    cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (request.url.startsWith(origin + "v1/")) demoApiRequests.push(new URL(request.url).pathname);
    });
    for (const path of ["demo", "demo/", "demo?browser-smoke=1", "demo/example"]) {
      const result = await getLocal(origin + path);
      assert.equal(result.status, 404, "Legacy fixture exposed by compiled API: " + path);
      assert.doesNotMatch(result.text, /<html/i);
    }
    script = await load(cdp, origin + "demo", signedProof(botToken, userId), script);
    await requireDom(cdp, "legacy route no longer serves an application",
      "location.pathname==='/demo' && document.readyState==='complete' && !document.querySelector('[data-cookie-mode]')");
    assert.deepEqual(demoApiRequests, [], "Retired demo route called real API");
    assert.deepEqual(external, [], "Retired demo route made external requests");
    // #222: an unpublished salon URL must be a separate, unprivileged shell.
    // A valid or stale browser session must not turn it into an owner login.
    const unavailableApiRequests = [];
    cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (request.url.startsWith(origin + "v1/")) {
        unavailableApiRequests.push(new URL(request.url).pathname);
      }
    });
    for (const path of ["book", "book/unknown-synthetic-salon"]) {
      const response = await getLocal(origin + path);
      assert.equal(response.status, 404, "Unpublished booking path must return HTTP 404: " + path);
      await cdp.send("Page.navigate", { url: origin + path });
      await requireDom(cdp, "unpublished booking path " + path,
        "document.querySelector('[data-kuki-public-booking=unavailable]') && " +
        "document.body.innerText.includes('Публичная запись ещё не подключена') && " +
        "!document.querySelector('.real-owner-nav, form')");
      await cdp.send("Page.reload", { ignoreCache: true });
      await requireDom(cdp, "unpublished booking reload " + path,
        "document.querySelector('[data-kuki-public-booking=unavailable]') && " +
        "!document.querySelector('.real-owner-nav, form')");
    }
    assert.deepEqual(unavailableApiRequests, [], "Unpublished salon URL triggered authenticated API");
    // #304 narrow baseline: confirmed writes only, ordinary F5, no uncertain
    // response injection, recovery route, stored request key or new permission.
    // Use the existing separately registered synthetic owner, not a new fixture.
    await viewport(cdp,1280,800);
    script = await loadAndEnterTelegram(cdp, origin, signedProof(botToken,onboardingUserId), script, "business");
    await requireDom(cdp,"#304 synthetic owner account",
      "document.querySelector('.real-owner-nav') || document.querySelector('.identity-organization-list')?.innerText.includes("+JSON.stringify(onboardingOrganization)+")");
    if (!await evaluate(cdp,"Boolean(document.querySelector('.real-owner-nav'))")) {
      const chooseSalon = "[...document.querySelectorAll('.identity-organization-list button')].find(b=>b.textContent.includes("+JSON.stringify(onboardingOrganization)+")&&!b.disabled&&b.getClientRects().length)";
      await requireDom(cdp,"#304 enabled synthetic salon choice","Boolean("+chooseSalon+")");
      await evaluate(cdp,"("+chooseSalon+").click()");
    }
    // Selecting an organization is asynchronous. Wait for the actual
    // authorized workspace and its reachable navigation, not the chooser.
    await requireDom(cdp,"#304 owner workspace navigation ready",
      "document.querySelector('.real-owner-nav') && [...document.querySelectorAll('.real-owner-nav button[data-screen=home]')].some(b=>!b.disabled&&b.getClientRects().length)");
    await button(cdp,"Обзор");
    // requireOverview() is specific to the other seeded salon, not this one.
    await requireDom(cdp,"#304 same synthetic salon",
      "document.querySelector('[data-component=PageHeader] h1')?.textContent.trim()==='Обзор' && document.querySelector('[data-component=PageHeader]')?.innerText.includes("+JSON.stringify(onboardingOrganization)+") && document.querySelector('.list-items')?.innerText.includes("+JSON.stringify(onboardingLocation)+")");
    console.log("PASS #304 authenticated synthetic owner workspace and original branch loaded");
    // Reload must use the real browser session, not replay a synthetic SDK proof.
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument",{identifier:script});
    script = undefined;
    const setupTenant = onboardingRows.rows[0].tenant_id;
    const setupRoot = "/v1/organizations/"+setupTenant;
    const setupRequests = new Map();
    const setupReplies = [];
    let setupWrites = 0;
    cdp.onEvent("Network.requestWillBeSent", ({requestId,request})=>{
      if(!request.url.startsWith(origin)) return;
      const path = new URL(request.url).pathname;
      if(!["/locations","/services","/staff"].some(suffix=>path===setupRoot+suffix)) return;
      setupRequests.set(requestId,{path,method:request.method});
      if(request.method==="POST") setupWrites++;
    });
    cdp.onEvent("Network.responseReceived",({requestId,response})=>{
      const request=setupRequests.get(requestId);
      if(request) setupReplies.push({...request,requestId,status:response.status});
    });
    const readSetupReply = async (since, suffix, method, status) => {
      const reply=await poll("#304 "+method+" "+suffix+" "+status,()=>
        setupReplies.slice(since).find(r=>r.path===setupRoot+suffix && r.method===method && r.status===status));
      const value=await cdp.send("Network.getResponseBody",{requestId:reply.requestId});
      assert.equal(value.base64Encoded,false);
      return JSON.parse(value.body);
    };
    const setupState = async () => (await pool.query(
      "SELECT " +
      "(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM cookie_tenancy.locations l WHERE l.tenant_id=$1::uuid) AS locations," +
      "(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM cookie_catalog.services s WHERE s.tenant_id=$1::uuid) AS services," +
      "(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM cookie_staff.staff_profiles p WHERE p.tenant_id=$1::uuid) AS staff," +
      "(SELECT count(*)::int FROM cookie_tenancy.location_create_receipts WHERE tenant_id=$1::uuid) AS location_receipts," +
      "(SELECT count(*)::int FROM cookie_catalog.service_create_receipts WHERE tenant_id=$1::uuid) AS service_receipts," +
      "(SELECT count(*)::int FROM cookie_staff.staff_create_receipts WHERE tenant_id=$1::uuid) AS staff_receipts",
      [setupTenant])).rows[0];
    const restoreConfirmed = async ({suffix,key,collection,name,id}) => {
      const saved=await setupState();
      const before=setupReplies.length, writes=setupWrites, auth=responses.length;
      await cdp.send("Page.reload");
      await poll("#304 browser session restored",()=>responses.slice(auth).some(r=>r.path==="/v1/auth/browser-session"&&r.status===200));
      await requireDom(cdp,"#304 restored route and exact visible catalog record",
        "location.pathname==="+JSON.stringify(suffix)+" && document.querySelector('.real-owner-nav') && [...document.querySelectorAll('.list-items [data-component=RecordRow]')].filter(r=>r.querySelector('strong')?.textContent.trim()==="+JSON.stringify(name)+").length===1");
      const result=await readSetupReply(before,suffix,"GET",200);
      const matches=result[collection].filter(record=>record.id===id);
      assert.equal(matches.length,1);
      assert.equal(matches[0].displayName,name);
      assert.ok(saved[key].some(record=>record.id===id),"Confirmed HTTP ID must exist in PostgreSQL");
      assert.ok(JSON.stringify(await setupState())===JSON.stringify(saved),"Setup rows or receipt counts changed on ordinary reload");
      assert.equal(setupWrites,writes,"Reload must not repeat a setup POST");
      assert.equal(responses.slice(auth).filter(r=>r.path==="/v1/auth/telegram/identity").length,0);
      assert.equal(await evaluate(cdp,"localStorage.length + sessionStorage.length"),0);
      console.log("PASS #304 confirmed "+collection+": F5 restored same server record ID, fresh GET, unchanged SQL/receipt counts, no new POST");
    };
    const setupBaseline=await setupState();
    assert.equal(setupBaseline.locations.length,1);
    assert.equal(setupBaseline.services,null);
    assert.equal(setupBaseline.staff,null);
    await button(cdp,"Филиалы");
    await requireDom(cdp,"#304 location form ready","document.querySelector('.owner-form input') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    await fill(cdp,".owner-form input[placeholder='Студия на Невском']","Synthetic 304 Branch");
    await fill(cdp,".owner-form input[placeholder='Europe/Moscow']","Europe/Moscow");
    let checkpoint=setupReplies.length;
    await submitValidForm(cdp,".owner-form");
    await requireDom(cdp,"#304 confirmed location UI","document.querySelector('.list-items')?.innerText.includes('Synthetic 304 Branch') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const setupLocation=(await readSetupReply(checkpoint,"/locations","POST",201)).location;
    await restoreConfirmed({suffix:"/locations",key:"locations",collection:"locations",name:setupLocation.displayName,id:setupLocation.id});
    await button(cdp,"Услуги");
    await waitForm(cdp,"#304 service form");
    await fill(cdp,".owner-form input:not([type=number])","Synthetic 304 Service");
    await evaluate(cdp,"(()=>{const n=document.querySelectorAll('.owner-form input[type=number]');n[0].value='45';n[0].dispatchEvent(new Event('input',{bubbles:true}));n[1].value='1200';n[1].dispatchEvent(new Event('input',{bubbles:true}));})()");
    await fill(cdp,".owner-form input[name=post-service-buffer-minutes]","15");
    checkpoint=setupReplies.length;
    await submitValidForm(cdp,".owner-form");
    await requireDom(cdp,"#304 confirmed service UI","document.querySelector('.list-items')?.innerText.includes('Synthetic 304 Service') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const setupService=(await readSetupReply(checkpoint,"/services","POST",201)).service;
    await restoreConfirmed({suffix:"/services",key:"services",collection:"services",name:setupService.displayName,id:setupService.id});
    await button(cdp,"Мастера");
    await requireDom(cdp,"#304 staff form ready","document.querySelectorAll('.owner-form select').length===2");
    await fill(cdp,".owner-form select",setupLocation.id,"change");
    await requireDom(cdp,"#304 staff service selected","[...document.querySelectorAll('.owner-form select')].some(s=>s.value==="+JSON.stringify(setupService.id)+")");
    await evaluate(cdp,"(()=>{const n=document.querySelectorAll('.owner-form input');n[0].value='Synthetic 304 Staff';n[0].dispatchEvent(new Event('input',{bubbles:true}));n[1].value='Stylist';n[1].dispatchEvent(new Event('input',{bubbles:true}));})()");
    checkpoint=setupReplies.length;
    await submitValidForm(cdp,".owner-form");
    await requireDom(cdp,"#304 confirmed staff UI","document.querySelector('.list-items')?.innerText.includes('Synthetic 304 Staff') && !document.querySelector('.owner-form button[type=submit]')?.disabled");
    const setupStaff=(await readSetupReply(checkpoint,"/staff","POST",201)).staff;
    assert.ok(setupStaff.assignments.some(a=>a.locationId===setupLocation.id && a.serviceIds.includes(setupService.id)));
    await fill(cdp,".staff-directory input[type=search]","Synthetic 304");
    await fill(cdp,".owner-form input:nth-of-type(1)","Unsaved synthetic draft");
    await requireDom(cdp,"#304 transient form and filter before F5","document.querySelector('.staff-directory input').value==='Synthetic 304' && document.querySelector('.owner-form input').value==='Unsaved synthetic draft'");
    await restoreConfirmed({suffix:"/staff",key:"staff",collection:"staff",name:setupStaff.displayName,id:setupStaff.id});
    const transient = await evaluate(cdp,"({filter:document.querySelector('.staff-directory input')?.value,form:document.querySelector('.owner-form input')?.value})");
    assert.deepEqual(transient,{filter:"",form:""});
    console.log("CHECK #304 ordinary F5 resets unsaved Staff draft and search filter; confirmed record restored from API");
    const finalSetup=await setupState();
    assert.equal(finalSetup.locations.length,2);
    assert.equal(finalSetup.services.length,1);
    assert.equal(finalSetup.staff.length,1);
    assert.equal(finalSetup.location_receipts,setupBaseline.location_receipts+1);
    assert.equal(finalSetup.service_receipts,setupBaseline.service_receipts+1);
    assert.equal(finalSetup.staff_receipts,setupBaseline.staff_receipts+1);
    assert.equal(setupWrites,3);
    console.log("PASS #304 confirmed setup baseline: one new Location, Service and Staff receipt each; no replay after F5");
    await writeRealVisualManifest(cdp);
    console.log("PASS integrated real owner/customer browser: direct owner routes and history navigation, fresh protected reads and fail-closed revocation, Overview + Location + Service create/edit + Staff + ShiftPlan, staging activation/publication, real client catalog and opt-in Booking, PostgreSQL restart persistence, logout and 4 viewports.");
  } finally {
    if (moveOwnerCdp) moveOwnerCdp.close();
    if (moveOwnerBrowser) moveOwnerBrowser.close();
    if (cdp) cdp.close();
    try {
      await stopBrowser(chrome);
      if (browserData) rmSync(browserData, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } finally {
      try { await stopServer(api); } finally { await pool.end(); }
    }
  }
}

// Avoid printing network bodies, env, tokens or browser DOM after failures.
main().catch((error) => {
  console.error("Real owner browser smoke failed: " + (error.stack ?? error.message));
  process.exitCode = 1;
});
