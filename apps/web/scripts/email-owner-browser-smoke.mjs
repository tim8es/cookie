// Browser acceptance for email-only owner signup against disposable CI state.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Pool } from "pg";
import { browserBinary, createClient, evaluate, fill, freePort, getLocal, poll, requireDom
} from "./browser-smoke.mjs";
import { startChromiumWithRetry } from "../../../scripts/f1-chromium-startup.mjs";
import { runMigrations } from "../../../dist/packages/platform-db/src/migrations.js";

function isolatedDatabase() {
  if (process.env.CI !== "true" || !process.env.TEST_DATABASE_URL) {
    throw new Error("Requires CI=true and dedicated TEST_DATABASE_URL");
  }
  const url = new URL(process.env.TEST_DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.pathname !== "/cookie_ci") {
    throw new Error("Refusing email-owner smoke outside loopback cookie_ci");
  }
  return process.env.TEST_DATABASE_URL;
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(done => child.once("close", done));
  child.kill("SIGTERM");
  if (!await Promise.race([closed.then(() => true), pause(4000).then(() => false)])) {
    child.kill("SIGKILL");
    assert.ok(await Promise.race([closed.then(() => true), pause(2000).then(() => false)]));
  }
}

async function button(cdp, label) {
  const target = `[...document.querySelectorAll('button')].find(b=>b.getClientRects().length&&!b.disabled&&b.textContent.trim()===${JSON.stringify(label)})`;
  await requireDom(cdp, "enabled button: " + label, target);
  assert.equal(await evaluate(cdp, `(()=>{const b=${target};if(!b)return false;b.click();return true;})()`), true);
}

let phase = "CI guard";
async function main() {
  const databaseUrl = isolatedDatabase();
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const dir = mkdtempSync(join(tmpdir(), "cookie-email-owner-"));
  const sink = join(dir, "sendmail");
  const message = join(dir, "message.eml");
  const publicOrigin = "https://cookie-e2e.invalid";
  const email = randomUUID() + "@example.invalid";
  const password = randomBytes(24).toString("base64url");
  const organization = "Synthetic email salon " + randomUUID();
  const location = "Synthetic first branch";
  const fingerprintSecret = randomBytes(32);
  const fingerprint = createHmac("sha256", fingerprintSecret)
    .update("cookie-email-address-v1\0", "utf8").update(email, "utf8").digest();
  let api, chrome, cdp;
  try {
    phase = "fresh disposable database";
    await runMigrations(pool, resolve("db/migrations"));
    const { rows: [empty] } = await pool.query(`SELECT
      (SELECT count(*)::int FROM cookie_identity.identities) AS identities,
      (SELECT count(*)::int FROM cookie_tenancy.organizations) AS organizations,
      (SELECT count(*)::int FROM cookie_identity.auth_mail_jobs) AS mail`);
    assert.deepEqual(empty, { identities: 0, organizations: 0, mail: 0 });

    phase = "compiled API and local mail sink";
    // sendmail adapter strips the child environment. Locate the sink relative
    // to its own executable, not via an inherited variable; publish atomically.
    writeFileSync(sink, '#!/bin/sh\nset -eu\numask 077\ndir=${0%/*}\n/bin/cat > "$dir/message.tmp"\n/bin/mv "$dir/message.tmp" "$dir/message.eml"\n', { mode: 0o700 });
    const port = await freePort();
    const origin = "http://127.0.0.1:" + port + "/";
    api = spawn(process.execPath, ["dist/apps/api/src/main.js"], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production",
        DATABASE_URL: databaseUrl, HOST: "127.0.0.1", PORT: String(port),
        COOKIE_WEB_DIST: resolve("apps/web/dist"), COOKIE_PUBLIC_ORIGIN: publicOrigin,
        COOKIE_EMAIL_AUTH_MODE: "enabled",
        COOKIE_AUTH_EMAIL_FINGERPRINT_SECRET: fingerprintSecret.toString("hex"),
        COOKIE_AUTH_MAIL_ADMISSION_SECRET: randomBytes(32).toString("hex"),
        COOKIE_AUTH_MAIL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
        COOKIE_AUTH_SECURITY_AUDIT_RETENTION_SECONDS: "3600",
        COOKIE_AUTH_MAIL_TRANSPORT: "sendmail",
        COOKIE_AUTH_MAIL_SENDMAIL_PATH: sink,
        COOKIE_AUTH_MAIL_FROM: "no-reply@example.invalid",
      },
    });
    let apiSpawnFailed = false;
    api.on("error", () => { apiSpawnFailed = true; });
    await poll("compiled API ready", async () => {
      if (apiSpawnFailed || api.exitCode !== null) throw new Error("API exited");
      const response = await getLocal(origin + "health/ready");
      return response.status === 200 && JSON.parse(response.text).status === "ready";
    }, 18000);
    const methods = await getLocal(origin + "v1/auth/methods");
    assert.equal(methods.status, 200);
    assert.deepEqual(JSON.parse(methods.text).methods, ["email"]);
    assert.deepEqual(JSON.parse(methods.text).telegram, { miniApp: false, webOidc: false });

    phase = "Chromium startup";
    const started = await startChromiumWithRetry({
      startAttempt: async () => {
        const debugPort = await freePort();
        const profile = mkdtempSync(join(dir, "chromium-"));
        const chrome = spawn(browserBinary(), [
          "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
          "--disable-background-networking", "--no-first-run",
          "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + debugPort,
          "--user-data-dir=" + profile, "about:blank",
        ], { stdio: "ignore" });
        const handle = { chrome, profile, debugPort };
        chrome.on("error", () => { handle.startupError = "spawn failed"; });
        return handle;
      },
      probe: async ({ debugPort }) => JSON.parse((await getLocal(
        "http://127.0.0.1:" + debugPort + "/json/list")).text)
        .find(page => page.type === "page" && page.webSocketDebuggerUrl),
      disposeAttempt: async ({ chrome, profile }) => {
        await stop(chrome);
        rmSync(profile, { recursive: true, force: true });
      },
    });
    chrome = started.handle.chrome;
    cdp = createClient(started.ready.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    const responses = [], external = [], errors = [];
    cdp.onEvent("Runtime.exceptionThrown", () => errors.push("uncaught page exception"));
    cdp.onEvent("Network.requestWillBeSent", ({ request }) => {
      if (/^https?:/.test(request.url) && !request.url.startsWith(origin)) external.push("external request");
    });
    cdp.onEvent("Network.responseReceived", ({ response }) => {
      if (response.url.startsWith(origin)) responses.push({ path: new URL(response.url).pathname, status: response.status });
    });
    const http = (offset, path, status) => poll("HTTP " + status + " " + path,
      () => responses.slice(offset).some(r => r.path === path && r.status === status));
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: origin });

    phase = "signup request and actual MIME delivery";
    await button(cdp, "Я представляю бизнес");
    await button(cdp, "Создать учётную запись");
    await requireDom(cdp, "email-only registration", "document.querySelector('#identity-email:not(:disabled)') && ![...document.querySelectorAll('button')].some(b=>b.textContent.includes('через Telegram'))");
    await fill(cdp, "#identity-email", email);
    let marker = responses.length;
    await button(cdp, "Отправить письмо для регистрации");
    await http(marker, "/v1/auth/email/registration/request", 202);
    await requireDom(cdp, "mail requested UI", "document.querySelector('#identity-auth-title')?.textContent==='Проверьте почту' && !document.querySelector('.real-owner-nav')");
    await poll("MIME submitted to private file", async () => {
      if (!existsSync(message)) return false;
      const result = await pool.query("SELECT purpose,status FROM cookie_identity.auth_mail_jobs");
      return result.rowCount === 1 && result.rows[0].purpose === "registration" && result.rows[0].status === "submitted";
    }, 20000);
    const mime = readFileSync(message, "utf8");
    const boundary = mime.indexOf("\r\n\r\n");
    assert.ok(boundary > 0);
    const headers = mime.slice(0, boundary).split("\r\n");
    assert.ok(headers.includes("To: <" + email + ">"));
    assert.ok(headers.includes("Content-Transfer-Encoding: base64"));
    const body = Buffer.from(mime.slice(boundary + 4), "base64").toString("utf8");
    const links = body.split(/\r?\n/).filter(line => line.startsWith("https://"));
    assert.equal(links.length, 1);
    const link = new URL(links[0]);
    assert.equal(link.origin, publicOrigin);
    assert.equal(link.pathname, "/register");
    assert.equal(link.search, "");
    assert.ok(/^#token=er_[A-Za-z0-9_-]{43}$/.test(link.hash));
    const tokenDigest = createHash("sha256").update(link.hash.slice(7)).digest();
    assert.equal((await pool.query("SELECT 1 FROM cookie_identity.email_registration_challenges WHERE email_hmac_sha256=$1 AND token_sha256=$2", [fingerprint, tokenDigest])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM cookie_identity.email_credentials WHERE email_hmac_sha256=$1", [fingerprint])).rowCount, 0);
    console.log("PASS #309 API signup request 202; DOM mail-request page; SQL submitted mail and matching unconsumed challenge.");

    phase = "email confirmation";
    // The application generates an HTTPS URL. Verify it above, then navigate
    // exclusively to the same path/fragment on the disposable local API.
    await cdp.send("Page.navigate", { url: new URL(link.pathname + link.hash, origin).href });
    await requireDom(cdp, "confirmation form", "document.querySelector('#registration-password:not(:disabled)') && !document.querySelector('.real-owner-nav')");
    await fill(cdp, "#registration-password", password);
    marker = responses.length;
    await button(cdp, "Создать учётную запись");
    await http(marker, "/v1/auth/email/registration/complete", 201);
    await requireDom(cdp, "confirmation returns to login and removes proof", "location.hash==='' && document.querySelector('#identity-email') && document.querySelector('#identity-password') && document.body.innerText.includes('Email подтверждён.') && !document.querySelector('.real-owner-nav')");
    assert.equal((await pool.query("SELECT 1 FROM cookie_identity.email_registration_challenges WHERE token_sha256=$1", [tokenDigest])).rowCount, 0);
    const credential = await pool.query("SELECT identity_id::text FROM cookie_identity.email_credentials WHERE email_hmac_sha256=$1 AND verified_at IS NOT NULL", [fingerprint]);
    assert.equal(credential.rowCount, 1);
    const identityId = credential.rows[0].identity_id;
    assert.deepEqual((await pool.query("SELECT id::text AS identity_id FROM cookie_identity.identities")).rows, [{ identity_id: identityId }]);
    assert.equal((await pool.query("SELECT 1 FROM cookie_tenancy.organizations WHERE owner_identity_id=$1::uuid", [identityId])).rowCount, 0);
    console.log("PASS #309 API confirmation 201; DOM login form and cleared fragment; SQL one verified Identity, consumed challenge, no Organization.");

    phase = "email login and first owner workspace";
    await fill(cdp, "#identity-email", email);
    await fill(cdp, "#identity-password", password);
    marker = responses.length;
    await button(cdp, "Войти по email");
    await http(marker, "/v1/auth/email/login", 200);
    await http(marker, "/v1/auth/identity/organizations", 200);
    await button(cdp, "Я представляю бизнес");
    await requireDom(cdp, "first workspace form", "document.querySelector('#organization-name:not(:disabled)') && document.querySelector('#location-name:not(:disabled)') && [...(document.querySelector('#identity-time-zone')?.options??[])].some(o=>o.value==='Europe/Moscow')");
    await fill(cdp, "#organization-name", organization);
    await fill(cdp, "#location-name", location);
    await fill(cdp, "#identity-time-zone", "Europe/Moscow", "change");
    marker = responses.length;
    await button(cdp, "Создать кабинет бизнеса");
    await http(marker, "/v1/auth/owner/workspace", 201);
    await requireDom(cdp, "owner navigation", "document.querySelector('.real-owner-nav')");
    await button(cdp, "Обзор");
    await requireDom(cdp, "created organization and first branch in overview", `document.querySelector('[data-component=PageHeader]')?.innerText.includes(${JSON.stringify(organization)}) && document.querySelector('.list-items')?.innerText.includes(${JSON.stringify(location)})`);
    const workspace = await pool.query(`SELECT o.id::text AS tenant_id, o.display_name AS organization,
      l.display_name AS location, l.time_zone, m.active AS membership_active,
      r.base_type, r.active AS role_active, a.active AS assignment_active
      FROM cookie_tenancy.organizations o
      JOIN cookie_tenancy.locations l ON l.tenant_id=o.id
      JOIN cookie_identity.memberships m ON m.tenant_id=o.id AND m.identity_id=o.owner_identity_id
      JOIN cookie_identity.role_assignments a ON a.tenant_id=o.id AND a.identity_id=o.owner_identity_id
      JOIN cookie_identity.roles r ON r.tenant_id=a.tenant_id AND r.id=a.role_id
      WHERE o.owner_identity_id=$1::uuid`, [identityId]);
    assert.equal(workspace.rowCount, 1);
    const { tenant_id: tenantId, ...projection } = workspace.rows[0];
    assert.deepEqual(projection, { organization, location, time_zone: "Europe/Moscow", membership_active: true, base_type: "owner", role_active: true, assignment_active: true });
    await http(marker, "/v1/organizations/" + tenantId + "/workspace-overview", 200);
    assert.equal((await pool.query("SELECT 1 FROM cookie_tenancy.organizations")).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM cookie_tenancy.locations WHERE tenant_id=$1::uuid", [tenantId])).rowCount, 1);
    assert.equal(await evaluate(cdp, "localStorage.length + sessionStorage.length"), 0);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    console.log("PASS #309 API email login 200, workspace 201, overview 200; DOM owner overview; SQL same Identity owns exactly one Organization and first Location with active owner role.");
  } finally {
    phase = phase + " / cleanup";
    try {
      if (cdp) cdp.close();
      await stop(chrome);
    } finally {
      try { await stop(api); }
      finally {
        try { await pool.end(); }
        finally { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); }
      }
    }
  }
  console.log("PASS #309 isolated email signup -> confirmation -> login -> first owner workspace (no operator or external mail).");
}

// Never print error objects, URLs, network bodies, MIME, passwords or proofs.
main().catch(() => {
  console.error("Email owner browser smoke failed at: " + phase);
  process.exitCode = 1;
});
