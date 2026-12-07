// #285: real compiled booking-policy staging, signed synthetic sessions,
// Chromium controls and PostgreSQL. No mocked fetch or booking state.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Pool } from "pg";
import {
  browserBinary, freePort, poll, getLocal, createClient, evaluate,
  requireDom, fill,
} from "./browser-smoke.mjs";
import { startChromiumWithRetry } from "../../../scripts/f1-chromium-startup.mjs";
import { issueStagingGrant } from "../../../dist/packages/domain-entitlement/src/staging.js";
import { provisionStagingCustomer } from "../../../dist/packages/domain-customers/src/staging-customer.js";
import { runMigrations } from "../../../dist/packages/platform-db/src/migrations.js";
import { provisionOwnerWorkspace } from "../../../dist/packages/platform-identity/src/provision-owner-workspace.js";
import { createTelegramMiniAppProofVerifier } from "../../../dist/packages/platform-identity/src/telegram-init-data.js";
import { linkVerifiedTelegramOwner } from "../../../dist/packages/platform-identity/src/link-telegram-owner.js";

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const closed = new Promise(done => child.once("close", done));
  child.kill("SIGTERM");
  if (!await Promise.race([closed.then(() => true), pause(3000).then(() => false)])) {
    child.kill("SIGKILL");
    await closed;
  }
}

async function main() {
  assert.equal(process.env.CI, "true");
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl);
  const db = new URL(databaseUrl);
  assert.ok(["postgres:", "postgresql:"].includes(db.protocol));
  assert.ok(["127.0.0.1", "localhost"].includes(db.hostname));
  assert.equal(db.pathname, "/cookie_ci");
  const pool = new Pool({ connectionString: databaseUrl });
  const botToken = "123456789:" + randomBytes(24).toString("base64url");
  const secret = randomBytes(32);
  const userId = randomInt(100000000, 900000000);
  const proof = id => {
    const fields = new URLSearchParams({
      auth_date: String(Math.floor(Date.now() / 1000)),
      query_id: randomUUID(),
      user: JSON.stringify({ id, first_name: "Synthetic" }),
    });
    fields.sort();
    const check = [...fields].map(([k, v]) => k + "=" + v).join("\n");
    const key = createHmac("sha256", "WebAppData").update(botToken).digest();
    fields.set("hash", createHmac("sha256", key).update(check).digest("hex"));
    return fields.toString();
  };
  let api, chrome, dir, cdp, script;
  let tenant;
  const runtimeErrors = [], external = [], responses = [];
  try {
    await runMigrations(pool, resolve("db/migrations"));
    const identityId = randomUUID();
    await pool.query("INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)", [identityId]);
    const owner = await provisionOwnerWorkspace(pool, {
      ownerIdentityId: identityId, organizationName: "Synthetic policy browser",
      locationName: "Synthetic UTC", timeZone: "UTC", idempotencyKey: randomUUID(),
    });
    tenant = owner.tenantId;
    const verifier = createTelegramMiniAppProofVerifier({ botToken, maxAgeSeconds: 300 });
    await linkVerifiedTelegramOwner(pool, verifier, secret, {
      tenantId: tenant, ownerIdentityId: identityId, rawInitData: proof(userId), consentConfirmed: true,
    });
    await provisionStagingCustomer(pool, verifier, secret, {
      tenantId: tenant, rawInitData: proof(userId + 1000000000), consentConfirmed: true,
    });
    const port = await freePort();
    const origin = "http://127.0.0.1:" + port + "/";
    api = spawn(process.execPath, ["dist/apps/api/src/main.js"], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production",
        DATABASE_URL: databaseUrl, HOST: "127.0.0.1", PORT: String(port),
        COOKIE_WEB_DIST: resolve("apps/web/.tmp/booking-policy-staging-dist"),
        COOKIE_TELEGRAM_AUTH_MODE: "enabled",
        COOKIE_TELEGRAM_SELF_REGISTRATION_MODE: "enabled",
        COOKIE_TELEGRAM_OIDC_MODE: "enabled",
        COOKIE_TELEGRAM_OIDC_CLIENT_ID: "123456789",
        COOKIE_TELEGRAM_OIDC_CLIENT_SECRET: randomBytes(32).toString("base64url"),
        COOKIE_TELEGRAM_OIDC_REDIRECT_URI: "https://cookie-e2e.invalid/auth/telegram/callback",
        COOKIE_TELEGRAM_OIDC_COOKIE_KEY: randomBytes(32).toString("hex"),
        COOKIE_TELEGRAM_BOT_TOKEN: botToken,
        COOKIE_TELEGRAM_USER_HMAC_SECRET: secret.toString("hex"),
        COOKIE_PUBLIC_ORIGIN: "https://cookie-e2e.invalid",
        COOKIE_STAGING_PUBLICATION_MODE: "enabled",
        COOKIE_STAGING_CUSTOMER_BOOKING_MODE: "enabled",
        COOKIE_STAGING_BOOKING_POLICY_MODE: "enabled",
        COOKIE_STAGING_OWNER_RESCHEDULE_CUTOFF_MINUTES: "0",
      },
    });
    await poll("compiled booking-policy API ready", async () => {
      if (api.exitCode !== null) throw new Error("API exited");
      return (await getLocal(origin + "health/ready")).status === 200;
    }, 18000);
    const exchange = await fetch(origin + "v1/auth/telegram/exchange", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ initData: proof(userId) }),
    });
    assert.equal(exchange.status, 201, "synthetic owner fixture login");
    const token = (await exchange.json()).accessToken;
    assert.equal(typeof token, "string");
    // Real authenticated HTTP for catalog/schedule fixtures and readback only.
    // Policy forms and both customer and owner booking mutations use UI.
    const request = async (method, path, body, status = 200) => {
      const result = await fetch(origin + "v1/organizations/" + tenant + path, {
        method,
        headers: {
          authorization: "Bearer " + token, "idempotency-key": randomUUID(),
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(result.status, status, method + " " + path);
      return result.json();
    };
    const post = (path, body, status = 201) => request("POST", path, body, status);
    const serviceInput = name => ({ displayName: name, durationMinutes: 60, basePriceKopecks: 100000 });
    const service = (await post("/services", serviceInput("Synthetic policy service"))).service;
    const staff = [];
    for (const label of ["A", "B"]) {
      staff.push((await post("/staff", {
        displayName: "Synthetic staff " + label, positionTitle: "Stylist",
        locationId: owner.locationId, serviceId: service.id,
      })).staff);
    }
    await issueStagingGrant(pool, tenant, 2, new Date(Date.now() + 3600000).toISOString());
    const started = await startChromiumWithRetry({
      startAttempt: async () => {
        const dir = mkdtempSync(join(tmpdir(), "cookie-policy-browser-"));
        const port = await freePort();
        const chrome = spawn(browserBinary(), [
          "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
          "--disable-background-networking", "--no-first-run",
          "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + port,
          "--user-data-dir=" + dir, "about:blank",
        ], { stdio: "ignore" });
        const handle = { dir, port, chrome };
        chrome.once("error", () => { handle.startupError = "spawn failed"; });
        return handle;
      },
      probe: async ({ port }) => {
        const result = await getLocal("http://127.0.0.1:" + port + "/json/list");
        return JSON.parse(result.text).find(p => p.type === "page" && p.webSocketDebuggerUrl);
      },
      disposeAttempt: async ({ chrome, dir }) => {
        await stop(chrome);
        rmSync(dir, { recursive: true, force: true });
      },
    });
    ({ chrome, dir } = started.handle);
    cdp = createClient(started.ready.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    cdp.onEvent("Runtime.exceptionThrown", () => runtimeErrors.push("uncaught browser exception"));
    cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (/^https?:/.test(request.url) && !request.url.startsWith(origin)) external.push("external request");
    });
    cdp.onEvent("Network.responseReceived", ({ response }) => {
      if (response.url.startsWith(origin)) responses.push({ path: new URL(response.url).pathname, status: response.status });
    });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const q = selector => "document.querySelector(" + JSON.stringify(selector) + ")";
    const click = async selector => {
      await requireDom(cdp, "enabled control " + selector, q(selector) + "?.getClientRects().length && !" + q(selector) + ".disabled");
      await evaluate(cdp, q(selector) + ".click()");
    };
    const buttons = (label, scope = "body") =>
      "[...document.querySelectorAll(" + JSON.stringify(scope + " button") + ")].find(b=>b.getClientRects().length&&!b.disabled&&b.textContent.trim()===" + JSON.stringify(label) + ")";
    const button = async (label, scope) => {
      const target = buttons(label, scope);
      await requireDom(cdp, "button " + label, target);
      await evaluate(cdp, target + ".click()");
    };
    const login = async customer => {
      if (script) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: script });
      const result = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: "window.Telegram={WebApp:{initData:" + JSON.stringify(proof(userId + (customer ? 1000000000 : 0))) + "}};",
      });
      script = result.identifier;
      await cdp.send("Page.navigate", { url: origin + (customer ? "?surface=customer-staging" : "") });
      if (!customer) await button("Я представляю бизнес");
      await button("Войти через Telegram");
      await requireDom(cdp, "verified session", customer
        ? q('[aria-label="Клиентский вход staging"] h1') + "?.innerText==='Вход клиента подтверждён'"
        : q(".real-owner-nav"));
    };
    const logout = async customer => {
      if (!customer) await click(".workspace-account button.rhythm-popover-trigger");
      await button("Выйти");
      await requireDom(cdp, "logout confirmed", "document.body.innerText.includes('Вы вышли')");
    };
    const panel = '[aria-label="Настройки записи: проверочный режим"]';
    const serviceEdit = name => 'button[aria-label="Изменить услугу: ' + name + '"]';
    const activePolicyEdit = name => 'button[aria-label="Правила записи: ' + name + '"]';
    const openServices = async () => {
      await click('.real-owner-nav button[data-screen="services"]');
      await requireDom(cdp, "service catalog", q(".list-items") + "?.innerText.includes('Synthetic policy service')");
    };
    const openPolicy = async (name, active = false) => {
      await click(active ? activePolicyEdit(name) : serviceEdit(name));
      await button("Загрузить актуальные настройки", panel);
      await requireDom(cdp, "policy form loaded", q(panel + ' input[name="customerCancelCutoffMinutes"]'));
    };
    const saveBase = async (cancel, move) => {
      await fill(cdp, panel + ' input[name="customerCancelCutoffMinutes"]', String(cancel));
      await fill(cdp, panel + ' input[name="customerRescheduleCutoffMinutes"]', String(move));
      await button("Сохранить настройки", panel);
      await requireDom(cdp, "salon save acknowledged", q(panel) + "?.innerText.includes('Общие настройки сохранены.')");
    };
    const saveOverride = async move => {
      const select = panel + " fieldset:nth-of-type(2) select";
      await requireDom(cdp, "service override form", q(select));
      await fill(cdp, select, move === null ? "inherit" : "override", "change");
      if (move !== null) await fill(cdp, panel + " fieldset:nth-of-type(2) input", String(move));
      await button("Сохранить правила услуги", panel);
      await requireDom(cdp, "service save acknowledged", q(panel) + "?.innerText.includes('Правила услуги сохранены.')");
    };
    await login(false);
    await openServices();
    await openPolicy("Synthetic policy service");
    await saveBase(60, 120);
    await saveOverride(180);
    assert.deepEqual((await request("GET", "/services/" + service.id + "/booking-policy")).override.customerRescheduleCutoffMinutes, 180);
    console.log("#285 browser: first salon and override settings saved through UI");
    await logout(false);

    // Same clock/slot arrangement as #559, with independent 15-minute grids.
    // A/B use distinct staff to preserve the same absolute start. No clock
    // spoof, direct booking writes, sleeps or mocked capability response.
    const now = (await pool.query("SELECT clock_timestamp() AS now")).rows[0].now;
    const anchor = Math.ceil(now.getTime() / 60000) * 60000;
    const at = minutes => new Date(anchor + minutes * 60000).toISOString();
    const initial = at(200), early = at(75);
    const publishShift = async (staffId, start, end) => {
      const { plan } = await post("/shift-plans", {
        staffId, locationId: owner.locationId, startLocal: start.slice(0, 16), endLocal: end.slice(0, 16),
      });
      await post("/staging-shift-publication", { shiftId: plan.shiftId, expectedRevision: plan.revision }, 200);
    };
    for (const [index, member] of staff.entries()) {
      await post("/staging-publication", {
        staffId: member.id, locationId: owner.locationId, serviceId: service.id,
        expectedServiceRevision: index,
      });
      await publishShift(member.id, initial, at(270));
    }
    const catalog = '[aria-label="Клиентская витрина staging"]';
    const choice = label => catalog + ' [data-component="ChoiceList"][aria-label="' + label + '"] button[data-component="ChoiceRow"]';
    const chooseText = async (selector, label) => {
      const target = "[...document.querySelectorAll(" + JSON.stringify(selector) + ")].find(b=>!b.disabled&&b.textContent.includes(" + JSON.stringify(label) + "))";
      await requireDom(cdp, "choice " + label, target);
      await evaluate(cdp, target + ".click()");
    };
    const create = async (label, staffId) => {
      await chooseText(catalog + " [data-component=ChoiceList] button", "Synthetic policy service");
      await button("Продолжить", catalog);
      await chooseText(choice("Филиал"), "Synthetic UTC");
      await chooseText(choice("Мастер"), "Synthetic staff " + label);
      await button("Продолжить", catalog);
      await requireDom(cdp, "booking date", q(catalog + " input[type=date]"));
      await fill(cdp, catalog + " input[type=date]", initial.slice(0, 10), "change");
      await button("Найти свободное время", catalog);
      await click(catalog + " .customer-slot-choice");
      await button("Продолжить", catalog);
      await button("Записаться", catalog);
      await requireDom(cdp, "server confirmed booking " + label, q(catalog) + "?.innerText.includes('Создание записи подтверждено')");
      const rows = (await pool.query(
        "SELECT id::text,status,start_at FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND staff_id=$2::uuid",
        [tenant, staffId],
      )).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, "Confirmed");
      assert.equal(rows[0].start_at.toISOString(), initial);
      return rows[0].id;
    };
    await login(true);
    const a = await create("A", staff[0].id);
    await logout(true);

    await login(false);
    await openServices();
    const catalogBeforePolicy = (await pool.query(
      "SELECT id::text,display_name,duration_minutes,base_price_kopecks::text,post_service_buffer_minutes,active,draft_revision FROM cookie_catalog.services WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenant, service.id],
    )).rows;
    assert.equal(catalogBeforePolicy.length, 1);
    assert.equal(catalogBeforePolicy[0].active, true);
    assert.equal(await evaluate(cdp, "Boolean(" + q(serviceEdit("Synthetic policy service")) + ")"), false,
      "Published service must not expose the draft catalog editor");
    await openPolicy("Synthetic policy service", true);
    const assertPolicyOnly = async () => {
      await requireDom(cdp, "published policy-only editor", q('[aria-label="Правила опубликованной услуги"]') + " && !" + q(".owner-form-panel"));
      assert.equal(await evaluate(cdp, "Boolean(" + buttons("Сохранить изменения") + ")"), false);
      assert.equal(await evaluate(cdp, "Boolean(" + buttons("Сохранить черновик") + ")"), false);
    };
    await assertPolicyOnly();
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    await assertPolicyOnly();
    await saveBase(90, 240);
    await saveOverride(null);
    await button("Закрыть правила записи");
    await requireDom(cdp, "policy editor closed", "!" + q(panel) + " && " + q(".owner-form-panel"));
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await openPolicy("Synthetic policy service", true);
    await assertPolicyOnly();
    assert.equal(await evaluate(cdp, q(panel + " fieldset:nth-of-type(2) select") + "?.value"), "inherit");
    const restored = await request("GET", "/services/" + service.id + "/booking-policy");
    assert.equal(restored.override.customerCancelCutoffMinutes, null);
    assert.equal(restored.override.customerRescheduleCutoffMinutes, null);
    assert.deepEqual((await pool.query(
      "SELECT id::text,display_name,duration_minutes,base_price_kopecks::text,post_service_buffer_minutes,active,draft_revision FROM cookie_catalog.services WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenant, service.id],
    )).rows, catalogBeforePolicy, "Policy changes must not mutate published catalog fields or revision");
    console.log("#285 browser: published service inheritance restored through UI; catalog fields unchanged");
    await logout(false);
    await login(true);
    const b = await create("B", staff[1].id);
    assert.notEqual(a, b);
    const snapshots = async () => (await pool.query(
      "SELECT booking_id::text,cancel_cutoff_minutes,reschedule_cutoff_minutes FROM cookie_booking.booking_policy_snapshots WHERE tenant_id=$1::uuid AND booking_id=ANY($2::uuid[])",
      [tenant, [a, b]],
    )).rows.sort((x, y) => x.booking_id === a ? -1 : y.booking_id === a ? 1 : 0);
    const expected = [
      { booking_id: a, cancel_cutoff_minutes: 60, reschedule_cutoff_minutes: 180 },
      { booking_id: b, cancel_cutoff_minutes: 90, reschedule_cutoff_minutes: 240 },
    ];
    assert.deepEqual(await snapshots(), expected);
    for (const member of staff) await publishShift(member.id, early, at(150));
    const row = id => '.customer-history li[data-booking-id="' + id + '"]';
    const detail = id => row(id) + " .history-detail";
    const open = async id => {
      await click(row(id) + ' button[aria-expanded="false"]');
      await requireDom(cdp, "server capability " + id, q(detail(id)) + "?.innerText.includes('Отмена:') && " + q(detail(id)) + "?.innerText.includes('Перенос:')");
      assert.ok(responses.some(r => r.path.endsWith("/staging-customer-bookings/" + id + "/capability") && r.status === 200));
    };
    const checkAction = async (id, action, prefix, allowed) => {
      await requireDom(cdp, prefix + " label", q(detail(id)) + "?.innerText.includes(" + JSON.stringify(prefix + ": " + (allowed ? "Действие доступно к подготовке." : "Срок самостоятельного действия истёк. Обратитесь в салон.")) + ")");
      assert.equal(Boolean(await evaluate(cdp, buttons(action, detail(id)))), allowed);
    };
    await open(b);
    await checkAction(b, "Перенести запись", "Перенос", false);
    await open(a);
    await checkAction(a, "Перенести запись", "Перенос", true);
    await button("Перенести запись", detail(a));
    const select = detail(a) + " select";
    await requireDom(cdp, "real move slot", "[...(" + q(select) + "?.options??[])].some(o=>o.value===" + JSON.stringify(early) + ")");
    await fill(cdp, select, early, "change");
    await button("Проверить новое время", detail(a));
    await button("Подтвердить перенос", detail(a));
    await requireDom(cdp, "committed A move", q(row(a) + " time") + "?.dateTime===" + JSON.stringify(early));
    // Prove that the same customer-denied booking is still manageable by the
    // authorized owner, using the compiled calendar, not a fixture mutation.
    const beforeBTime = await evaluate(cdp, q(row(b) + " time") + "?.dateTime");
    assert.equal(beforeBTime, initial);
    const readB = async () => (await pool.query(
      "SELECT id::text,status,start_at,staff_id::text,service_id::text,location_id::text,price_kopecks_snapshot::text FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenant, b],
    )).rows;
    const beforeB = await readB();
    assert.equal(beforeB.length, 1);
    assert.equal(beforeB[0].start_at.toISOString(), initial);
    assert.equal(beforeB[0].status, "Confirmed");
    const movePath = "/v1/organizations/" + tenant + "/owner-calendar/" + b + "/reschedule";
    const ownerPosts = [];
    cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (request.url.startsWith(origin) && request.method === "POST" &&
          new URL(request.url).pathname === movePath) ownerPosts.push(JSON.parse(request.postData ?? "{}"));
    });
    const ownerScope = '.owner-booking-detail[data-booking-id="' + b + '"]';
    const ownerDialog = ownerScope + " dialog[open]";
    const calendarDate = ".owner-calendar input[type=date]";
    const grid = ownerDialog + " .owner-reschedule-presentation";
    const uiClick = async selector => {
      await requireDom(cdp, "operable owner control " + selector,
        q(selector) + "?.getClientRects().length && !" + q(selector) + ".disabled && " +
        q(selector) + ".getAttribute('aria-disabled')!=='true'");
      await evaluate(cdp, q(selector) + ".click()");
    };
    let ownerStep = "owner login";
    try {
      await logout(true);
      await login(false);
      ownerStep = "Календарь / филиал / дата исходного визита B";
      await click('.real-owner-nav button[data-screen="calendar"]');
      await requireDom(cdp, "calendar branch and date ready",
        q(".owner-calendar select") + "?.value===" + JSON.stringify(owner.locationId) +
        " && " + q(calendarDate) + "?.disabled===false");
      await fill(cdp, calendarDate, initial.slice(0, 10), "change");
      ownerStep = "Подробнее: визит B";
      await uiClick(ownerScope + ' button[aria-expanded="false"]');
      await requireDom(cdp, "owner detail identifies B",
        q(ownerDialog + " .owner-visit-fields") + "?.innerText.includes(" + JSON.stringify(b) + ")" +
        " && " + q(ownerDialog + " .owner-visit-time time") + "?.dateTime===" + JSON.stringify(initial));
      ownerStep = "Перенести время";
      await button("Перенести время", ownerDialog);
      await requireDom(cdp, "owner reschedule form", q(grid));
      // The relative UTC dates can cross midnight or a month boundary.
      // Wait for the initial slot query before using any date navigation.
      const initialDay = initial.slice(0, 10), targetDay = early.slice(0, 10);
      const dateControl = day => grid + ' button[data-date="' + day + '"]';
      if (initialDay !== targetDay) {
        ownerStep = "Выбор даты нового интервала";
        const initialDateButton = dateControl(initialDay);
        await requireDom(cdp, "initial date grid unlocked",
          q(initialDateButton) + "?.getAttribute('aria-disabled')==='false'");
        if (initialDay.slice(0, 7) !== targetDay.slice(0, 7)) {
          await uiClick(grid + ' button[aria-label="Предыдущий месяц"]');
        }
        await uiClick(dateControl(targetDay));
      }
      ownerStep = "Выбор свободного времени " + early;
      const slot = grid + ' button[data-slot-start="' + early + '"]';
      await uiClick(slot);
      await requireDom(cdp, "exact server slot selected", q(slot) + "?.getAttribute('aria-pressed')==='true'");
      ownerStep = "Проверить новое время";
      await button("Проверить новое время", ownerDialog);
      await requireDom(cdp, "owner review before mutation",
        q(ownerDialog) + "?.innerText.includes('исходная стоимость сохранятся')");
      assert.equal(ownerPosts.length, 0, "Preparation must not send a move command");
      assert.deepEqual(await readB(), beforeB);
      ownerStep = "Подтвердить перенос";
      const responseMarker = responses.length;
      await button("Подтвердить перенос", ownerDialog);
      await poll("owner calendar POST acknowledged", () =>
        responses.slice(responseMarker).some(r => r.path === movePath && r.status === 200));
      assert.deepEqual(ownerPosts, [{ newStartAt: early }], "Exactly one browser move command for B");
      await requireDom(cdp, "owner calendar released after confirmed move",
        "!" + q(ownerDialog) + " && " + q(calendarDate) + "?.disabled===false");
      assert.deepEqual(await readB(), [{ ...beforeB[0], start_at: new Date(early) }],
        "Only the time changes for the same confirmed booking");
      console.log("#285 browser: B moved after customer cutoff through the owner calendar UI");
    } catch (error) {
      const diagnostic = await evaluate(cdp, "(" + q(ownerDialog) + " || " +
        q(".owner-calendar") + ")?.innerText?.slice(0,1500) || ''").catch(() => "");
      console.error("#285 owner calendar blocked at:", ownerStep, diagnostic);
      throw error;
    }
    await logout(false);
    await login(true);
    await button("Обновить записи");
    await requireDom(cdp, "customer history retains B ID and new time",
      q(row(b) + " time") + "?.dateTime===" + JSON.stringify(early) +
      " && " + q(row(b) + " .history-id") + "?.innerText.includes(" + JSON.stringify(b) + ")" +
      " && document.querySelectorAll(" + JSON.stringify(row(b)) + ").length===1");
    assert.notEqual(await evaluate(cdp, q(row(b) + " time") + "?.dateTime"), beforeBTime);
    console.log("#285 browser: customer history shows the same B ID and the new server-confirmed time");
    // Refresh may preserve the selected row. Close it before reopening.
    if (await evaluate(cdp, "Boolean(" + q(row(a) + ' button[aria-expanded="true"]') + ")")) {
      await click(row(a) + ' button[aria-expanded="true"]');
    }
    await open(b);
    await checkAction(b, "Отменить запись", "Отмена", false);
    await open(a);
    await checkAction(a, "Отменить запись", "Отмена", true);
    await button("Отменить запись", detail(a));
    await button("Подтвердить отмену", detail(a));
    await requireDom(cdp, "A cancelled through UI", q(row(a)) + "?.innerText.includes('Отменена клиентом')");
    assert.deepEqual((await pool.query(
      "SELECT id::text,status FROM cookie_booking.bookings WHERE tenant_id=$1::uuid AND id=ANY($2::uuid[])",
      [tenant, [a, b]],
    )).rows.sort((x, y) => x.id === a ? -1 : y.id === a ? 1 : 0), [
      { id: a, status: "CancelledByClient" }, { id: b, status: "Confirmed" },
    ]);
    assert.deepEqual(await snapshots(), expected);
    assert.deepEqual(runtimeErrors, []);
    assert.deepEqual(external, []);
    console.log("PASS #285 browser: owner policy edits and inheritance, A/B create and history, A move/cancel, B salon handoff; B owner-assisted move through calendar UI and fresh customer history");
  } finally {
    try {
      cdp?.close();
      await stop(chrome);
      await stop(api);
      if (dir) rmSync(dir, { recursive: true, force: true });
      if (tenant) await pool.query("DELETE FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid", [tenant]);
    } finally {
      await pool.end();
    }
  }
}
main().catch(error => {
  console.error("#285 booking policy browser failed:", error);
  process.exitCode = 1;
});
