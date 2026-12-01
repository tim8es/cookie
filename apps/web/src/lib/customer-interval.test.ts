import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCustomerInterval } from "./customer-interval";

test("ordinary interval keeps one branch-local date", () => {
  const label = formatCustomerInterval(
    "2026-12-01T05:00:00.000Z",
    "2026-12-01T05:50:00.000Z",
    "Asia/Yekaterinburg",
  );
  assert.match(label, /^2026-12-01 · 10:00.* – 10:50/);
  assert.equal(label.match(/2026-12-01/g)?.length, 1);
});

test("local midnight and year rollover show both dates", () => {
  const label = formatCustomerInterval(
    "2026-12-31T18:30:00.000Z",
    "2026-12-31T19:20:00.000Z",
    "Asia/Yekaterinburg",
  );
  assert.match(label, /^2026-12-31 · 23:30.* – 2027-01-01 · 00:20/);
});

test("UTC midnight alone does not add a second branch date", () => {
  const label = formatCustomerInterval(
    "2026-12-01T23:30:00.000Z",
    "2026-12-02T00:20:00.000Z",
    "Asia/Yekaterinburg",
  );
  assert.match(label, /^2026-12-02 · 04:30.* – 05:20/);
  assert.equal(label.match(/2026-12-02/g)?.length, 1);
});

test("repeated local clock time keeps both distinct offsets", () => {
  const label = formatCustomerInterval(
    "2026-10-25T00:30:00.000Z",
    "2026-10-25T01:30:00.000Z",
    "Europe/Berlin",
  );
  const [start, end] = label.split(" – ");
  assert.match(start!, /^2026-10-25 · 02:30.*\+2/);
  assert.match(end!, /^02:30.*\+1/);
});
