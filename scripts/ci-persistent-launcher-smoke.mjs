import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Pool } from "pg";

const root = resolve(process.cwd());
const statePath = join(root, ".tmp", "manual-staging", "state.json");
const composeFile = join(root, "docker-compose.manual.yml");
const wrapperDir = join(process.env.RUNNER_TEMP || tmpdir(), "kuki-persistent-launcher");
const wrapperPath = join(wrapperDir, "chrome-headless");
const startupTimeoutMs = 12 * 60 * 1000;
let stage = "preflight";
let state;
let wrapperCreated = false;

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function quiet(command, args, env = process.env, timeout = 120_000) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "ignore", timeout });
  if (result.error || result.status !== 0) {
    throw new Error(command + " " + (args[0] || "") + " exit=" + (result.status ?? "spawn"));
  }
}

function quietOutput(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error(command + " query failed");
  return result.stdout.trim();
}

function readPersistentState() {
  ensure(existsSync(statePath), "persistent state file missing");
  const stat = statSync(statePath);
  ensure((stat.mode & 0o777) === 0o600, "persistent state permissions are not 0600");
  const raw = readFileSync(statePath);
  const value = JSON.parse(raw.toString("utf8"));
  ensure(/^cookie-manual-[0-9a-f]{12}$/.test(value.project), "unexpected Compose project scope");
  ensure(Number.isInteger(value.dbPort) && value.dbPort >= 1024 && value.dbPort <= 65535, "invalid database port");
  ensure(/^[0-9a-f]{64}$/.test(value.password), "invalid synthetic database password");
  ensure(/^[0-9a-f-]{36}$/.test(value.identityId), "invalid synthetic owner identity");
  ensure(/^[0-9a-f-]{36}$/.test(value.setupKey), "invalid synthetic setup key");
  return { value, fingerprint: createHash("sha256").update(raw).digest("hex") };
}

function dockerEnv(value) {
  return {
    ...process.env,
    COOKIE_MANUAL_DB_PORT: String(value.dbPort),
    COOKIE_MANUAL_DB_PASSWORD: value.password,
  };
}

function composeArgs(value, ...args) {
  return ["compose", "-p", value.project, "-f", composeFile, ...args];
}

function persistentContainerId(value) {
  const ids = quietOutput("docker", composeArgs(value, "ps", "-a", "-q", "postgres"), dockerEnv(value))
    .split(/\s+/).filter(Boolean);
  ensure(ids.length === 1 && /^[a-f0-9]{12,64}$/.test(ids[0]), "expected one persistent PostgreSQL container");
  return ids[0];
}

function containerStatus(id) {
  return quietOutput("docker", ["inspect", "--format", "{{.State.Status}}", id]);
}

function persistentVolumeName(value) {
  const names = quietOutput("docker", [
    "volume", "ls", "--filter", "label=com.docker.compose.project=" + value.project,
    "--format", "{{.Name}}",
  ]).split(/\s+/).filter(Boolean);
  ensure(names.length === 1, "expected one project-owned PostgreSQL volume");
  return names[0];
}

async function persistedOrganization(value) {
  const pool = new Pool({
    host: "127.0.0.1", port: value.dbPort, database: "cookie_manual",
    user: "cookie", password: value.password, max: 1,
    connectionTimeoutMillis: 5_000, query_timeout: 5_000,
  });
  try {
    const sql = [
      "SELECT receipt.tenant_id::text AS tenant_id,",
      "       receipt.location_id::text AS location_id, receipt.request_sha256,",
      "       organization.display_name AS organization_name, location.display_name AS location_name",
      "  FROM cookie_tenancy.owner_setup_receipts receipt",
      "  JOIN cookie_tenancy.organizations organization",
      "    ON organization.id=receipt.tenant_id",
      "   AND organization.owner_identity_id=receipt.owner_identity_id",
      "  JOIN cookie_tenancy.locations location",
      "    ON location.id=receipt.location_id AND location.tenant_id=receipt.tenant_id",
      " WHERE receipt.owner_identity_id=$1::uuid AND receipt.idempotency_key=$2",
    ].join("\n");
    const result = await pool.query(sql, [value.identityId, value.setupKey]);
    ensure(result.rowCount === 1, "synthetic owner workspace receipt count is not one");
    const row = result.rows[0];
    ensure(row.organization_name === "Тестовый салон Cookie", "synthetic organization name mismatch");
    ensure(row.location_name === "Основной филиал", "synthetic location name mismatch");
    return {
      tenantId: row.tenant_id,
      locationId: row.location_id,
      requestHash: row.request_sha256,
      organizationName: row.organization_name,
      locationName: row.location_name,
    };
  } finally {
    await pool.end();
  }
}

function signalProcessGroup(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already exited */ }
  }
}

async function launchPersistent(label) {
  const child = spawn("pnpm", ["staging:local"], {
    cwd: root,
    env: { ...process.env, COOKIE_BROWSER_BINARY: wrapperPath },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  let origin;
  let resolveMarker;
  let rejectMarker;
  const marker = new Promise((resolvePromise, rejectPromise) => {
    resolveMarker = resolvePromise;
    rejectMarker = rejectPromise;
  });
  const closed = new Promise((resolvePromise) => {
    child.once("close", (code, signal) => resolvePromise({ code, signal }));
  });
  const collect = (chunk) => {
    output = (output + String(chunk)).slice(-128 * 1024);
    const match = output.match(/Real kuki:\s*(http:\/\/127\.0\.0\.1:\d+)/);
    if (match && !origin) {
      origin = match[1];
      resolveMarker(origin);
    }
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.once("error", () => rejectMarker(new Error(label + ": launcher spawn failed")));
  child.once("close", (code) => {
    if (!origin) rejectMarker(new Error(label + ": launcher exited before owner readiness (exit=" + code + ")"));
  });

  try {
    const readyOrigin = await withTimeout(marker, startupTimeoutMs, label + ": startup timeout");
    const response = await fetch(readyOrigin + "/health/ready", { signal: AbortSignal.timeout(8_000) });
    ensure(response.status === 200, label + ": readiness status=" + response.status);
    // EOF is the documented non-GUI shutdown path for this test harness.
    // The real Chromium process has already authenticated the synthetic owner.
    child.stdin.end();
    const result = await withTimeout(closed, 25_000, label + ": clean launcher exit timeout");
    ensure(result.code === 0, label + ": launcher exit=" + (result.code ?? result.signal));
  } catch (error) {
    signalProcessGroup(child, "SIGTERM");
    await withTimeout(closed, 5_000, "launcher shutdown timeout").catch(() => undefined);
    signalProcessGroup(child, "SIGKILL");
    throw error;
  }
}

function setupHeadlessChromium() {
  const chrome = process.env.KUKI_CHROME_BIN;
  ensure(typeof chrome === "string" && chrome.length > 0, "GitHub runner Chromium binary unavailable");
  mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    wrapperPath,
    '#!/bin/sh\nexec "$KUKI_CHROME_BIN" --headless=new --no-sandbox --disable-dev-shm-usage "$@"\n',
    { mode: 0o700, flag: "wx" },
  );
  chmodSync(wrapperPath, 0o700);
  wrapperCreated = true;
}

async function main() {
  setupHeadlessChromium();
  stage = "first pnpm staging:local";
  await launchPersistent("first start");
  const first = readPersistentState();
  state = first.value;
  const firstContainer = persistentContainerId(state);
  ensure(containerStatus(firstContainer) === "running", "PostgreSQL not running after first launcher exit");
  const firstVolume = persistentVolumeName(state);
  const firstOrganization = await persistedOrganization(state);
  console.log("PASS first persistent launcher: compiled API ready and synthetic owner authenticated");
  console.log("PASS synthetic Organization, Location and owner setup receipt persisted in PostgreSQL");

  stage = "pnpm staging:local:stop";
  quiet("pnpm", ["staging:local:stop"]);
  ensure(containerStatus(firstContainer) === "exited", "stop did not stop the persistent PostgreSQL container");
  ensure(persistentVolumeName(state) === firstVolume, "persistent PostgreSQL volume disappeared during stop");
  const stopped = readPersistentState();
  ensure(stopped.fingerprint === first.fingerprint, "persistent launcher state changed during stop");
  console.log("PASS staging:local:stop: same PostgreSQL container stopped; volume and state retained");

  stage = "second pnpm staging:local";
  await launchPersistent("second start");
  const second = readPersistentState();
  ensure(second.fingerprint === first.fingerprint, "second launch did not reuse the same persistent state");
  const secondContainer = persistentContainerId(state);
  ensure(secondContainer === firstContainer, "second launch recreated the PostgreSQL container");
  ensure(containerStatus(secondContainer) === "running", "PostgreSQL not running after second launcher start");
  ensure(persistentVolumeName(state) === firstVolume, "second launch did not reuse the same PostgreSQL volume");
  const secondOrganization = await persistedOrganization(state);
  ensure(JSON.stringify(secondOrganization) === JSON.stringify(firstOrganization), "synthetic Organization/Location/receipt changed after restart");
  console.log("PASS second persistent launcher: same project, container, volume and state reused");
  console.log("PASS same synthetic Organization and owner receipt survived stop/restart unchanged");
}

try {
  await main();
} catch (error) {
  console.error("FAIL persistent launcher stage=" + stage + ": " +
    (error instanceof Error ? error.message : "unknown failure"));
  process.exitCode = 1;
} finally {
  if (!state && existsSync(statePath)) {
    try {
      const candidate = JSON.parse(readFileSync(statePath, "utf8"));
      if (typeof candidate.project === "string" &&
          /^cookie-manual-[0-9a-f]{12}$/.test(candidate.project) &&
          Number.isInteger(candidate.dbPort) && candidate.dbPort >= 1024 && candidate.dbPort <= 65535 &&
          /^[0-9a-f]{64}$/.test(candidate.password)) state = candidate;
    } catch { /* invalid partial state is not used for Docker cleanup */ }
  }
  if (state) {
    try {
      quiet("docker", composeArgs(state, "down", "--volumes", "--remove-orphans"), dockerEnv(state), 90_000);
      console.log("PASS cleanup: only the synthetic CI Compose project and its volume removed");
    } catch {
      console.error("FAIL cleanup: disposable Compose project cleanup requires runner teardown");
      process.exitCode = 1;
    }
    rmSync(join(root, ".tmp", "manual-staging"), { recursive: true, force: true });
  }
  if (wrapperCreated) rmSync(wrapperDir, { recursive: true, force: true });
}
