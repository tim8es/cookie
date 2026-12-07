// Capture the immutable RC9.4 HTML reference, never the current application.
// Reference evidence is NOT an approved baseline or visual parity result.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  browserBinary, freePort, poll, getLocal, createClient, evaluate, requireDom, click,
} from "./browser-smoke.mjs";

const source = resolve("docs/design/rc9.4/kuki-concept-rc9.4.html");
const output = resolve("apps/web/artifacts/rc94-reference-candidate");
const referenceCommit = "d0db9e68077c91daebb3b050eda643dd7fc2a445";
const referenceSourceGitBlobSha = "66e68c8c45aa1f8bb08b3d861461270483d7b116";
const authWidths = [[320,568],[375,812],[1366,900]];
const authComparability = {
  status: "NON_EQUIVALENT",
  pixelAcceptance: "BLOCKED",
  dataMatch: "NOT VERIFIED",
  reason: "RC9.4 business login/register shows email and Telegram together; #548 compiled runtime captures provider-specific email-only and Telegram-only states. These are not equivalent states.",
};
const widths = [[320,568],[375,812],[768,900],[1366,900],[1440,900]];
const dayWidths = [[320,812],[375,812],[1366,900]];
const dayFixture = {date:"2026-11-23",branch:"Центр",timeZone:"Europe/Moscow",
  visits:[
    {time:"10:00",customer:"Клиент 01",staff:"Анна К.",service:"Женская стрижка",minutes:60,priceKopecks:280000},
    {time:"11:00",customer:"Клиент 02",staff:"Мария В.",service:"Окрашивание в один тон",minutes:120,priceKopecks:540000},
    {time:"13:00",customer:"Клиент 03",staff:"Анна К.",service:"Укладка",minutes:45,priceKopecks:180000},
  ]};
const scenes = [
  { key: "B-03-sample-day", screen: "B-03", route: "overview", title: "Обзор",
    state: "prototype-sample-day", actualCandidate: "B-03-empty-day" },
  { key: "B-03-empty-day", screen: "B-03", route: "overview", title: "Обзор",
    state: "prototype-empty-day", actualCandidate: "B-03-empty-day", emptyDay: true },
  { key: "B-04-sample-month", screen: "B-04", route: "calendar", title: "Календарь",
    state: "prototype-sample-month", actualCandidate: "B-04-month", month: true },
  { key:"B-04-day-visits",screen:"B-04",route:"calendar",title:"Календарь",
    state:"prototype-confirmed-day-visits",actualCandidate:"B-04-day-visits",dayVisits:true,widths:dayWidths },
];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  const html = await readFile(source);
  const sourceGitBlobSha = createHash("sha1")
    .update(Buffer.from("blob " + html.length + "\0"))
    .update(html)
    .digest("hex");
  assert.equal(sourceGitBlobSha, referenceSourceGitBlobSha,
    "RC9.4 source does not match the approved d0db9e6 HTML blob");
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    if (path !== "/kuki-concept-rc9.4.html") return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  });
  const profile = await mkdtemp(join(tmpdir(), "kuki-rc94-reference-"));
  let chrome, cdp;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const port = await freePort();
    chrome = spawn(browserBinary(), [
      "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
      "--disable-background-networking", "--no-first-run",
      "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + port,
      "--user-data-dir=" + profile, "about:blank",
    ], { stdio: "ignore" });
    let startupError;
    chrome.on("error", error => { startupError = error; });
    const target = await poll("RC9.4 Chromium target", async () => {
      if (startupError) throw startupError;
      const response = await getLocal("http://127.0.0.1:" + port + "/json/list");
      return JSON.parse(response.text).find(p => p.type === "page" && p.webSocketDebuggerUrl);
    }, 20000);
    cdp = createClient(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    const errors = [];
    const external = [];
    cdp.onEvent("Runtime.exceptionThrown", p => errors.push(p.exceptionDetails?.text ?? "uncaught exception"));
    cdp.onEvent("Network.requestWillBeSent", p => {
      const url = p.request?.url;
      if (url && /^https?:/.test(url) && new URL(url).origin !== origin) external.push(new URL(url).origin);
    });
    // Do not permit the prototype to reach any external network resource.
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "http*" }] });
    const interceptionFailures = [];
    cdp.onEvent("Fetch.requestPaused", p => {
      const allowed = new URL(p.request.url).origin === origin;
      const action = allowed ? cdp.send("Fetch.continueRequest", { requestId: p.requestId })
        : cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
      action.catch(e => interceptionFailures.push(e.message));
    });
    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const records = [];
    for (const scene of scenes) {
      for (const [width, height] of scene.widths ?? widths) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        const url = origin + "/kuki-concept-rc9.4.html?start=owner&screen=" + scene.route;
        const navigation = await cdp.send("Page.navigate", { url });
        assert.equal(navigation.errorText, undefined, "Reference navigation failed");
        await requireDom(cdp, scene.key + " reference route", 
          "location.href===" + JSON.stringify(url) +
          " && document.documentElement.dataset.kukiView==='product' && !document.querySelector('.k13-fallback')" +
          " && [...document.querySelectorAll('h1')].some(h=>h.textContent.trim()===" + JSON.stringify(scene.title) + ")");
        if (scene.emptyDay) {
          // Use actual prototype UI operations only. Do not mutate its source,
          // fixture arrays, rendered DOM or styling to obtain a match.
          for (const id of [1, 2, 3, 4]) {
            const visit = '[data-act="event:' + id + '"]';
            const cancel = 'dialog[open] [data-act="askCancel:' + id + '"]';
            const confirm = 'dialog[open] [data-act="cancel:' + id + '"]';
            await requireDom(cdp, "reference visit " + id, "document.querySelector(" + JSON.stringify(visit) + ")");
            await click(cdp, visit);
            await requireDom(cdp, "reference cancel action", "document.querySelector(" + JSON.stringify(cancel) + ")");
            await click(cdp, cancel);
            await requireDom(cdp, "reference confirm cancellation", "document.querySelector(" + JSON.stringify(confirm) + ")");
            await click(cdp, confirm);
            await requireDom(cdp, "reference visit no longer active", "!document.querySelector(" + JSON.stringify(visit) + ") && !document.querySelector('dialog[open]')");
          }
          await requireDom(cdp, "reference empty day", "document.body.innerText.includes('На сегодня пока нет визитов')");
          await requireDom(cdp, "reference transient toast dismissed", "document.querySelector('#toast')?.classList.contains('hidden')");
        }
        if (scene.month) {
          await requireDom(cdp, "reference month control", "document.querySelector('[data-act=\\\"view:month\\\"]')");
          await click(cdp, '[data-act="view:month"]');
          await requireDom(cdp, "reference month grid", "document.querySelector('.month-work [data-act^=monthPick]')");
        }
        if (scene.dayVisits) {
          // Original prototype controls only: select the Central branch, then the day.
          await requireDom(cdp,"B-04 branch menu","document.querySelector('summary[aria-label=\\\"Филиал: Все филиалы\\\"]')");
          await click(cdp,'summary[aria-label="Филиал: Все филиалы"]');
          await requireDom(cdp,"B-04 Central option","document.querySelector('[data-act=\\\"rc8branch:0\\\"]')?.getClientRects().length");
          await click(cdp,'[data-act="rc8branch:0"]');
          await requireDom(cdp,"B-04 Central day",`document.querySelector('summary[aria-label="Филиал: Центр"]') &&
            document.querySelector('[data-act="view:day"][aria-pressed=true]') &&
            document.querySelector('[data-act="calendarDate:10:23"][aria-pressed=true]') &&
            document.querySelectorAll('.day-inspector .inspector-row').length===3 &&
            !document.querySelector('dialog[open]')`);
        }
        const measure = anchor => evaluate(cdp, `(async()=>{
          window.scrollTo(0,0);
          await document.fonts.ready;
          const panel = ${scene.dayVisits} ? document.querySelector(".day-inspector .inspector-section") : null;
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          if(panel && ${JSON.stringify(anchor)}!==null){
            window.scrollTo({top:scrollY+panel.getBoundingClientRect().top-${JSON.stringify(anchor)},left:0,behavior:"instant"});
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          }
          const box=node=>{const {left,top,right,bottom,width,height}=node.getBoundingClientRect();return {left,top,right,bottom,width,height}};
          const toolbar=panel ? document.querySelector(".day-split .toolbar") : null;
          const dates=panel ? document.querySelector(".day-split .datebar") : null;
          const header=panel ? document.querySelector(".rc9-page-header") : null;
          const dayGeometry=panel ? {scrollX,scrollY,panel:box(panel),panelScroll:panel.scrollTop,
            composition:(()=>{
              const metrics=document.querySelector(".workspace > .metrics-widget");
              const grid=metrics?.querySelector(".metrics-grid");
              const eventList=document.querySelector(".day-split .mobile-list");
              const visible=node=>node?.getClientRects().length>0;
              const toggle=header?.querySelector(".rc9-metrics-action");
              return {metrics:metrics?box(metrics):null,metricGrid:grid?box(grid):null,
                metricToggle:toggle?{bounds:box(toggle),expanded:toggle.getAttribute("aria-expanded"),name:toggle.getAttribute("aria-label")}:null,
                calendarCard:document.querySelector(".day-split > .panel")?box(document.querySelector(".day-split > .panel")):null,
                eventList:visible(eventList)?box(eventList):null,
                events:[...eventList?.querySelectorAll(".ui-visit-compact")??[]].filter(visible).map(node=>({bounds:box(node)}))};
            })(),
            topControls:{header:header?box(header):null,toolbar:toolbar?box(toolbar):null,dateStrip:dates?box(dates):null,
              dateStripClient:dates?.clientWidth,dateStripScroll:dates?.scrollWidth},
            documentGeometry:{usable:document.documentElement.clientWidth,document:document.documentElement.scrollWidth,body:document.body.scrollWidth,
              bodyMinWidth:getComputedStyle(document.body).minWidth},
            rows:[...panel.querySelectorAll(".inspector-row")].map(row=>({
              time:row.querySelector(".mono")?.textContent.trim(),
              customer:row.querySelector("span b")?.textContent.trim(),
              service:row.querySelector("small")?.textContent.trim(),bounds:box(row),
              visible:row.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}),
            }))} : undefined;
          return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,dayGeometry,
            locale:navigator.language,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
            colorScheme:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light",
            fontFamily:getComputedStyle(document.body).fontFamily,
            scrollWidth:document.documentElement.scrollWidth};
        })()`);
        // The original mobile page ends before an 80px anchor is reachable.
        // Preserve its genuine top viewport, then align both implementations
        // at attainable panel-top coordinates measured in the previous CI.
        const anchor = width===320 ? 365 : width===375 ? 335 : 80;
        let topOfPage;
        if(scene.dayVisits){
          const top=await measure(null);
          assert.equal(top.dayGeometry.scrollY,0);
          assert.equal(top.dayGeometry.scrollX,0);
          const shot=await cdp.send("Page.captureScreenshot",{format:"png",fromSurface:true,captureBeyondViewport:false});
          const bytes=Buffer.from(shot.data,"base64");
          assert.ok(bytes.length>1500);
          assert.equal(bytes.readUInt32BE(16),width);
          assert.equal(bytes.readUInt32BE(20),height);
          const file=scene.key+"-"+width+"-top.png";
          await writeFile(join(output,file),bytes,{flag:"wx"});
          topOfPage={file,scrollAnchor:"page-start",dayGeometry:top.dayGeometry,referenceSha256:digest(bytes)};
        }
        const metadata=await measure(scene.dayVisits?anchor:null);
        assert.equal(metadata.width, width);
        assert.equal(metadata.height, height);
        assert.equal(metadata.dpr, 1);
        if(scene.dayVisits){
          const g=metadata.dayGeometry;
          assert.ok(g&&g.panel.width>0&&g.panel.height>0&&g.panelScroll===0&&Math.abs(g.scrollX)<=1);
          assert.ok(Math.abs(g.panel.top-anchor)<=2,"B-04 reference panel anchor not reached: "+JSON.stringify(g));
          assert.deepEqual(g.rows.map(({time,customer,service})=>({time,customer,service})),
            dayFixture.visits.map(({time,customer,service})=>({time,customer,service})));
          assert.ok(g.rows.every(r=>r.visible&&r.bounds.width>0&&r.bounds.height>0&&r.bounds.top>=-1&&r.bounds.bottom<=height+1),
            "B-04 reference visits must be in viewport");
        }
        const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
        const png = Buffer.from(shot.data, "base64");
        assert.ok(png.length > 1500);
        assert.equal(png.subarray(0,8).toString("hex"), "89504e470d0a1a0a");
        assert.equal(png.readUInt32BE(16), width);
        assert.equal(png.readUInt32BE(20), height);
        const file = scene.key + "-" + width + ".png";
        await writeFile(join(output, file), png, { flag: "wx" });
        records.push({ key: scene.key, screen: scene.screen, actor: "owner", state: scene.state,
          route: scene.route, file, ...metadata, referenceSha256: digest(png),
          actualCandidate: scene.actualCandidate, dataMatch: "NOT VERIFIED", approval: "NOT REVIEWED",
          comparison: "NOT RUN",
          ...(scene.dayVisits ? {dayFixture,scrollAnchor:"visit-panel-top",anchorTargetPx:anchor,anchorActualPx:metadata.dayGeometry.panel.top,topOfPage,
            comparability:"PANEL STRUCTURE ONLY",pixelAcceptance:"BLOCKED",
            comparisonReason:"Same confirmed visit times and services; original displays customer labels, runtime displays staff and status; other controls and fonts differ."} : {}) });
      }
    }
    // B-01 references are captured from the approved original concept at d0db9e6.
    // The source blob is pinned above; no application/runtime route or remote data is used.
    for (const [width, height] of authWidths) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      const url = origin + "/kuki-concept-rc9.4.html";
      const navigation = await cdp.send("Page.navigate", { url });
      assert.equal(navigation.errorText, undefined, "B-01 reference navigation failed");
      await requireDom(cdp, "B-01 original landing entry", "document.querySelector('.entrybar [data-act=\"auth:business\"]')");
      await click(cdp, '[data-act="auth:business"]');
      await requireDom(cdp, "B-01 original business login", 
        "document.querySelector('.auth-layout .auth-card h1')?.textContent.trim()==='Войдите в kuki' && " +
        "!!document.querySelector('form#auth-form input[name=\"email\"]') && " +
        "!!document.querySelector('form#auth-form input[name=\"password\"]') && " +
        "!!document.querySelector('[data-act=\"telegram\"]') && " +
        "!!document.querySelector('[data-act=\"authKind:register\"]')");

      const captureAuth = async (authKind) => {
        const metadata = await evaluate(cdp, "(async()=>{" +
          "window.scrollTo(0,0);" +
          "await document.fonts.ready;" +
          "await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));" +
          "return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio," +
          "locale:navigator.language,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone," +
          "colorScheme:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'," +
          "fontFamily:getComputedStyle(document.body).fontFamily," +
          "scrollWidth:document.documentElement.scrollWidth," +
          "emailEnabled:!!document.querySelector('form#auth-form input[name=\"email\"]')," +
          "passwordEnabled:!!document.querySelector('form#auth-form input[name=\"password\"]')," +
          "telegramEnabled:!!document.querySelector('[data-act=\"telegram\"]')};" +
          "})()");
        assert.equal(metadata.width, width);
        assert.equal(metadata.height, height);
        assert.equal(metadata.dpr, 1);
        assert.equal(metadata.emailEnabled, true, "Original RC9.4 email form is missing");
        assert.equal(metadata.passwordEnabled, true, "Original RC9.4 password form is missing");
        assert.equal(metadata.telegramEnabled, true, "Original RC9.4 Telegram action is missing");
        const shot = await cdp.send("Page.captureScreenshot", {
          format: "png", fromSurface: true, captureBeyondViewport: false,
        });
        const png = Buffer.from(shot.data, "base64");
        assert.ok(png.length > 1500);
        assert.equal(png.subarray(0,8).toString("hex"), "89504e470d0a1a0a");
        assert.equal(png.readUInt32BE(16), width);
        assert.equal(png.readUInt32BE(20), height);
        const file = "B-01-" + authKind + "-" + width + ".png";
        await writeFile(join(output, file), png, { flag: "wx" });
        records.push({
          key: "B-01-" + authKind,
          screen: "B-01",
          actor: "owner",
          state: "prototype-business-" + authKind,
          route: "auth",
          authPurpose: "business",
          authKind,
          providerConfiguration: { email: true, telegram: true },
          stateSignature: "business|" + authKind + "|email+telegram|RC9.4-original",
          file,
          ...metadata,
          referenceSha256: digest(png),
          actualCandidate: "B-01-" + authKind,
          dataMatch: "NOT VERIFIED",
          approval: "NOT REVIEWED",
          comparison: "BLOCKED_NON_EQUIVALENT",
          pixelAcceptance: "BLOCKED",
          comparisonReason: authComparability.reason,
        });
      };

      await captureAuth("login");
      await click(cdp, '[data-act="authKind:register"]');
      await requireDom(cdp, "B-01 original business registration",
        "document.querySelector('.auth-layout .auth-card h1')?.textContent.trim()==='Создайте аккаунт' && " +
        "!!document.querySelector('form#auth-form input[name=\"email\"]') && " +
        "!!document.querySelector('form#auth-form input[name=\"password\"]') && " +
        "!!document.querySelector('[data-act=\"telegram\"]') && " +
        "!!document.querySelector('[data-act=\"authKind:login\"]')");
      await captureAuth("register");
    }

    assert.equal(authWidths.length * 2, 6, "B-01 reference capture must produce exactly six PNGs");

    assert.equal(records.length, scenes.reduce((n,s)=>n+(s.widths??widths).length,0) + authWidths.length * 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    assert.deepEqual(interceptionFailures, []);
    const browser = await cdp.send("Browser.getVersion");
    await writeFile(join(output, "manifest.json"), JSON.stringify({
      referenceRevision: "RC9.4",
      referenceCommit,
      referenceSourceGitBlobSha: sourceGitBlobSha,
      sourceSha256: digest(html),
      authComparability: {
        ...authComparability,
        referenceProviderConfiguration: { email: true, telegram: true },
        runtimeCandidate: "#548 provider-specific email-only and Telegram-only captures",
      },
      browser: browser.product,
      testedSha: process.env.GITHUB_SHA ?? null,
      mode: "immutable-prototype-reference-candidate",
      visualAcceptance: "NOT RUN",
      records,
    }, null, 2) + "\n", { flag: "wx" });
    console.log("Captured " + records.length + " RC9.4 reference candidates including six original B-01 PNGs; B-01 pixel acceptance BLOCKED for non-equivalent provider states");
  } finally {
    if (cdp) cdp.close();
    if (chrome && chrome.exitCode === null && !chrome.killed) chrome.kill("SIGTERM");
    if (server.listening) server.close();
    await pause(300);
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}
main().catch(error => { console.error("RC9.4 reference capture failed:", error.message); process.exitCode = 1; });
