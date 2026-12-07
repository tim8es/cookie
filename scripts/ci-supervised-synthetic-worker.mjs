// CI-only #203 evidence. Existing compiled noop worker, no provider or
// production configuration changes. Docker is the process supervisor.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";
import { enqueueOutbox } from "../packages/platform-db/src/outbox.ts";

const url = "postgresql://cookie_ci:cookie_ci@127.0.0.1:5432/cookie_ci";
const image = process.env.KUKI_CI_WORKER_IMAGE;
assert.equal(process.env.CI, "true");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.TEST_DATABASE_URL, url);
assert.match(image ?? "", /^cookie-ci-worker:\d+-\d+$/);
const prefix = "cookie-ci-worker-" + randomUUID().replaceAll("-", "");
const pgName = prefix + "-pg";
const workerName = prefix + "-worker";
const volume = prefix + "-data";
const tenantId = randomUUID();
const identityId = randomUUID();
const ownerLabel = "kuki.ci.owner=" + prefix;
let pgId, workerId, pool;
let volumeCreated = false;
let stage = "preflight";

function docker(...args) {
  return execFileSync("docker", args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000,
  }).trim();
}
function inspectWorker() {
  const [running, pid, start, count, exit, policy] = docker(
    "inspect", "--format",
    "{{.State.Running}} {{.State.Pid}} {{.State.StartedAt}} {{.RestartCount}} {{.State.ExitCode}} {{.HostConfig.RestartPolicy.Name}}",
    workerId,
  ).split(" ");
  return { running: running === "true", pid: Number(pid), start, count: Number(count), exit: Number(exit), policy };
}
function stoppedCount() {
  return docker("logs", workerId).split("\n").filter(line => {
    try { return JSON.parse(line).state === "stopped"; } catch { return false; }
  }).length;
}
async function poll(label, check, ms = 25_000) {
  const deadline = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error(label + " deadline");
}
async function enqueue(topic = "test.synthetic") {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const event = await enqueueOutbox(client, {
      tenantId, dedupeKey: randomUUID(), topic, payload: { synthetic: true },
    });
    await client.query("COMMIT");
    return event.id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
async function snapshot(id) {
  const q = await pool.query(
    "SELECT to_jsonb(e) AS row FROM cookie_jobs.outbox_events e WHERE tenant_id=$1::uuid AND id=$2::uuid",
    [tenantId, id],
  );
  assert.equal(q.rowCount, 1);
  return q.rows[0].row;
}
async function delivered(id) {
  const row = await poll("durable delivery", async () => {
    const value = await snapshot(id);
    return value.status === "delivered" ? value : null;
  });
  assert.equal(row.attempts, 1);
  assert.ok(row.delivered_at);
  assert.equal(row.lease_token, null);
  return row;
}
async function verifyPending(id) {
  const row = await snapshot(id);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 0);
  assert.equal(row.delivered_at, null);
  assert.equal(row.lease_token, null);
}
function ownedContainer(name, id) {
  // A failed run may have created a container before returning its ID.
  try {
    const label = docker("inspect", "--format", "{{index .Config.Labels \"kuki.ci.owner\"}}", id || name);
    return label === prefix;
  } catch { return false; }
}

try {
  stage = "create dedicated PostgreSQL";
  docker("volume", "create", "--label", ownerLabel, volume);
  volumeCreated = true;
  pgId = docker("run", "-d", "--name", pgName, "--label", ownerLabel,
    "-p", "127.0.0.1:5432:5432", "-v", volume + ":/var/lib/postgresql/data",
    "-e", "POSTGRES_USER=cookie_ci", "-e", "POSTGRES_PASSWORD=cookie_ci",
    "-e", "POSTGRES_DB=cookie_ci", "postgres:16-alpine");
  pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000, max: 2 });
  await poll("PostgreSQL readiness", async () => {
    try {
      const q = await pool.query("SELECT current_database() AS db");
      return q.rows[0]?.db === "cookie_ci";
    } catch { return false; }
  }, 60_000);
  stage = "compiled image migration";
  // Share only the owned PG container's network namespace: the worker's
  // unchanged strict loopback URL works without host networking or a new port.
  docker("run", "--rm", "--network", "container:" + pgId,
    "-e", "DATABASE_URL=" + url, image,
    "node", "dist/packages/platform-db/src/cli.js");
  await pool.query("INSERT INTO cookie_identity.identities(id) VALUES($1::uuid)", [identityId]);
  await pool.query(
    "INSERT INTO cookie_tenancy.organizations(id,owner_identity_id,display_name) VALUES($1::uuid,$2::uuid,'Synthetic worker lifecycle CI')",
    [tenantId, identityId],
  );
  const a = await enqueue();
  const unrelated = await enqueue("test.unrelated");
  stage = "start existing compiled worker";
  workerId = docker("run", "-d", "--name", workerName, "--label", ownerLabel,
    "--network", "container:" + pgId, "--restart", "unless-stopped", "--stop-timeout", "25",
    "-e", "CI=true", "-e", "TEST_DATABASE_URL=" + url, "-e", "DATABASE_URL=" + url,
    "-e", "COOKIE_SYNTHETIC_WORKER=enabled", image,
    "node", "dist/apps/api/src/synthetic-worker-main.js");
  const first = inspectWorker();
  assert.equal(first.policy, "unless-stopped");
  assert.ok(first.running && first.pid > 0);
  const original = await delivered(a);
  await verifyPending(unrelated);
  console.log("PASS #203 compiled image worker startup and durable synthetic ACK, attempts=1");

  stage = "ordinary supervised restart";
  const stoppedBefore = stoppedCount();
  docker("restart", "--time", "25", workerId);
  const second = await poll("new worker process", () => {
    const current = inspectWorker();
    return current.running && current.start !== first.start && current.pid !== first.pid ? current : null;
  });
  assert.ok(stoppedCount() > stoppedBefore, "Graceful worker stopped observation missing");
  assert.deepEqual(await snapshot(a), original);
  const b = await enqueue();
  const secondAck = await delivered(b);
  await verifyPending(unrelated);
  console.log("PASS #203 ordinary Docker restart: graceful stop, new process, next durable ACK, prior row unchanged");

  stage = "automatic supervised restart";
  // Allow the engine's successful-start window to elapse. Request ordinary
  // SIGTERM of the same container's PID 1 (not docker stop/restart), so the
  // restart policy, not the test harness, must launch the replacement.
  await poll("restart policy startup window", () =>
    Date.now() - Date.parse(second.start) >= 11_000, 20_000);
  const beforeAuto = inspectWorker();
  assert.equal(beforeAuto.start, second.start);
  assert.equal(beforeAuto.running, true);
  const autoStopped = stoppedCount();
  const signal = spawnSync("docker", ["exec", workerId, "node", "-e", 'process.kill(1, "SIGTERM")'],
    { stdio: "ignore", timeout: 10_000 });
  // exec can be interrupted by its own container exit; actual stop/restart
  // observations below, not the signaling command's exit code, are the oracle.
  assert.ifError(signal.error);
  const replacement = await poll("automatic Docker restart", () => {
    const current = inspectWorker();
    return current.running && current.start !== beforeAuto.start &&
      current.pid !== beforeAuto.pid && current.count > beforeAuto.count ? current : null;
  }, 45_000);
  assert.equal(replacement.count, beforeAuto.count + 1);
  assert.ok(stoppedCount() > autoStopped, "Automatic restart must follow graceful worker exit");
  const c = await enqueue();
  const thirdAck = await delivered(c);
  assert.deepEqual(await snapshot(a), original);
  assert.deepEqual(await snapshot(b), secondAck);
  await verifyPending(unrelated);
  assert.equal(inspectWorker().start, replacement.start);
  console.log("PASS #203 automatic Docker policy restart: new process without harness relaunch, next durable ACK, no duplicate delivery");

  stage = "final graceful stop";
  const finalStopped = stoppedCount();
  docker("stop", "--time", "25", workerId);
  const final = inspectWorker();
  assert.equal(final.running, false);
  assert.equal(final.exit, 0);
  assert.ok(stoppedCount() > finalStopped);
  assert.deepEqual(await snapshot(a), original);
  assert.deepEqual(await snapshot(b), secondAck);
  assert.deepEqual(await snapshot(c), thirdAck);
  await verifyPending(unrelated);
  const total = await pool.query("SELECT count(*)::int AS n FROM cookie_jobs.outbox_events WHERE tenant_id=$1::uuid", [tenantId]);
  assert.equal(total.rows[0].n, 4);
  console.log("PASS #203 clean SIGTERM exit 0; three durable synthetic ACKs, unrelated topic pending, four exact rows");
} catch {
  console.error("FAIL #203 supervised worker stage=" + stage);
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
  let cleanup = true;
  for (const [name, id] of [[workerName, workerId], [pgName, pgId]]) {
    if (ownedContainer(name, id)) {
      try { docker("rm", "-f", id || name); } catch { cleanup = false; }
    } else if (id) cleanup = false;
  }
  if (volumeCreated) {
    try {
      assert.equal(docker("volume", "inspect", "--format", "{{index .Labels \"kuki.ci.owner\"}}", volume), prefix);
      docker("volume", "rm", volume);
    } catch { cleanup = false; }
  }
  if (cleanup) console.log("PASS #203 cleanup: only owned synthetic worker, PostgreSQL and volume removed");
  else { console.error("FAIL #203 owned resource cleanup"); process.exitCode = 1; }
}
