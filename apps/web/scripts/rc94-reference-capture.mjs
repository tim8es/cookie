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
const widths = [[320,568],[375,812],[768,900],[1366,900],[1440,900]];
const scenes = [
  { key: "B-03-sample-day", screen: "B-03", route: "overview", title: "Обзор",
    state: "prototype-sample-day", actualCandidate: "B-03-empty-day" },
  { key: "B-03-empty-day", screen: "B-03", route: "overview", title: "Обзор",
    state: "prototype-empty-day", actualCandidate: "B-03-empty-day", emptyDay: true },
  { key: "B-04-sample-month", screen: "B-04", route: "calendar", title: "Календарь",
    state: "prototype-sample-month", actualCandidate: "B-04-month", month: true },
];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  const html = await readFile(source);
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
      for (const [width, height] of widths) {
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
        const metadata = await evaluate(cdp, `(async()=>{
          window.scrollTo(0,0);
          await document.fonts.ready;
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,
            locale:navigator.language,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
            colorScheme:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light",
            fontFamily:getComputedStyle(document.body).fontFamily,
            scrollWidth:document.documentElement.scrollWidth};
        })()`);
        assert.equal(metadata.width, width);
        assert.equal(metadata.height, height);
        assert.equal(metadata.dpr, 1);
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
          comparison: "NOT RUN" });
      }
    }
    assert.equal(records.length, scenes.length * widths.length);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    assert.deepEqual(interceptionFailures, []);
    const browser = await cdp.send("Browser.getVersion");
    await writeFile(join(output, "manifest.json"), JSON.stringify({
      referenceRevision: "RC9.4", sourceSha256: digest(html), browser: browser.product,
      testedSha: process.env.GITHUB_SHA ?? null, mode: "immutable-prototype-reference-candidate",
      visualAcceptance: "NOT RUN", records,
    }, null, 2) + "\n", { flag: "wx" });
    console.log("Captured " + records.length + " RC9.4 reference candidates; data match and visual acceptance NOT RUN");
  } finally {
    if (cdp) cdp.close();
    if (chrome && chrome.exitCode === null && !chrome.killed) chrome.kill("SIGTERM");
    if (server.listening) server.close();
    await pause(300);
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}
main().catch(error => { console.error("RC9.4 reference capture failed:", error.message); process.exitCode = 1; });
