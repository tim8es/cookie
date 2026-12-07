#!/usr/bin/env bash
set -eu
trap 'rc=$?; printf "STAGE_ERROR run.sh line=%s exit=%s\n" "$LINENO" "$rc" >&2; exit "$rc"' ERR
cd "$(dirname "$0")/../.."
tools="${KUKI_TEST_TOOLS_DIR:-$PWD/../kuki-tools}"
export PATH="$tools/node_modules/.bin:$PATH"
export PYTHONPATH="$tools/mail-test"
printf '%s\n' 'STAGE chromium-prepare'
export COOKIE_BROWSER_BINARY=$(cd "$tools" && node --input-type=module -e 'import chromium from "@sparticuz/chromium";console.log(await chromium.executablePath())')
port=$(python -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')
bin="${KUKI_TEST_PG_BIN:-$tools/node_modules/@embedded-postgres/linux-x64/native/bin}"
printf '%s\n' 'STAGE postgres-version'
"$bin/postgres" --version
work=$(mktemp -d "$tools/booking-fixture-XXXXXX")
pg_password=$(python -c 'import secrets;print(secrets.token_urlsafe(32))')
export PGUSER=cookie_ci PGPASSWORD="$pg_password"
export TEST_DATABASE_URL="postgresql://cookie_ci@127.0.0.1:$port/cookie_ci"
printf '%s\n' 'STAGE postgres-init'
"$bin/initdb" -D "$work/data" -U cookie_ci --auth=scram-sha-256 --pwfile=<(printf '%s\n' "$pg_password") >/dev/null
unset pg_password
printf '%s\n' 'STAGE postgres-start'
"$bin/pg_ctl" -D "$work/data" -o "-h 127.0.0.1 -p $port -c unix_socket_directories=''" -l "$work/postgres.log" -w start
trap '"$bin/pg_ctl" -D "$work/data" -m fast -w stop' EXIT
printf '%s\n' 'STAGE database-create'
node --input-type=module -e 'import pg from "pg";const c=new pg.Client({connectionString:process.env.TEST_DATABASE_URL.replace(/cookie_ci$/,"postgres")});await c.connect();await c.query("CREATE DATABASE cookie_ci");await c.end()'
printf '%s\n' 'STAGE migrations'
node --input-type=module -e 'import pg from "pg";import {runMigrations} from "./dist/packages/platform-db/src/migrations.js";const p=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});await runMigrations(p,"db/migrations");await p.end()'
printf '%s\n' 'STAGE published-scope-test'
node --import tsx --test --test-concurrency=1 apps/api/test/published-booking-scope.integration.test.ts
export BOOKING_RESULT="$work/booking-id"
printf '%s\n' 'STAGE browser-journey'
python tests/local-booking/journey.py
printf '%s\n' 'STAGE postgres-restart'
"$bin/pg_ctl" -D "$work/data" -m fast -w restart -l "$work/postgres.log"
printf '%s\n' 'STAGE restart-assertions'
node --input-type=module <<'JS'
import pg from "pg";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const c=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});
await c.connect();
const ids=readFileSync(process.env.BOOKING_RESULT,"utf8").trim().split("\n");
const result=await c.query("SELECT id,status,start_at FROM cookie_booking.bookings ORDER BY start_at");
assert.equal(result.rowCount,ids.length);
assert.deepEqual(result.rows.map(row=>row.id),ids);
assert.deepEqual(result.rows.map(row=>row.status),ids.map(()=>"Confirmed"));
assert.deepEqual(result.rows.map(row=>row.start_at.toISOString()),["2090-03-01T09:00:00.000Z",...(ids.length===2?["2090-03-01T09:30:00.000Z"]:[])]);
console.log("PASS PostgreSQL restart",result.rows.map(row=>({id:row.id,status:row.status,startAt:row.start_at.toISOString()})));
await c.end();
JS
# Cold physical backup of a disposable, fully stopped cluster. Restore separately.
"$bin/pg_ctl" -D "$work/data" -m fast -w stop
trap - EXIT
printf '%s\n' 'STAGE cold-backup'
tar -C "$work/data" -cf "$work/cold-backup.tar" .
mkdir -m 700 "$work/restored"
tar -C "$work/restored" -xf "$work/cold-backup.tar"
restore_port=$(python -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')
printf '%s\n' 'STAGE restore-start'
"$bin/pg_ctl" -D "$work/restored" -o "-h 127.0.0.1 -p $restore_port -c unix_socket_directories=''" -l "$work/restore.log" -w start
trap '"$bin/pg_ctl" -D "$work/restored" -m fast -w stop' EXIT
printf '%s\n' 'STAGE restore-assertions'
RESTORE_PORT="$restore_port" node --input-type=module <<'JS'
import pg from "pg";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const url=new URL(process.env.TEST_DATABASE_URL);
url.port=process.env.RESTORE_PORT;
url.pathname="/postgres";
const admin=new pg.Client({connectionString:url.href});
await admin.connect();
await admin.query("CREATE DATABASE cookie_recovery TEMPLATE cookie_ci");
await admin.end();
url.pathname="/cookie_recovery";
const db=new pg.Client({connectionString:url.href});
await db.connect();
const ids=readFileSync(process.env.BOOKING_RESULT,"utf8").trim().split("\n");
const {rows}=await db.query("SELECT current_database() AS db,id,status,start_at,price_kopecks_snapshot::text AS price FROM cookie_booking.bookings ORDER BY start_at");
assert.equal(rows.length,ids.length);
assert.deepEqual(rows.map(row=>row.id),ids);
assert.deepEqual(rows.map(row=>row.status),ids.map(()=>"Confirmed"));
assert.deepEqual(rows.map(row=>row.start_at.toISOString()),["2090-03-01T09:00:00.000Z",...(ids.length===2?["2090-03-01T09:30:00.000Z"]:[])]);
assert.deepEqual(rows.map(row=>row.price),ids.map(()=>"12000"));
assert.deepEqual(rows.map(row=>row.db),ids.map(()=>"cookie_recovery"));
console.log("PASS cold backup restored into separate cluster and new database",rows);
await db.end();
JS
