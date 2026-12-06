import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Structural regression checks, not a substitute for a mounted browser test.
const source = readFileSync(
  new URL("./ui/OwnerCalendarFreeWindows.svelte", import.meta.url),
  "utf8",
);

test("free windows is a day-only, controlled disclosure", () => {
  assert.match(source, /\{#if data\.days === 1\}\s*<section/);
  assert.match(source, /\$derived\(open && !disabled && data\.days === 1\)/);
  assert.match(source, /\{disabled\} aria-expanded=\{expanded\}/);
  assert.match(source, /onclick=\{onToggle\}/);
});

test("existing availability mounts only inside the expanded keyed scope", () => {
  assert.match(
    source,
    /\{#if expanded\}\s*\{#key session\}\s*\{#key data\}\s*\{#await import\("\.\/OwnerCalendarAvailability\.svelte"\)\}/,
  );
  assert.match(
    source,
    /<module\.default \{session\} \{reads\} \{data\} \{locations\} \/>/,
  );
  assert.equal(source.match(/OwnerCalendarAvailability\.svelte/g)?.length, 1);
});

test("free windows shell does not calculate slots or add reads or writes", () => {
  assert.doesNotMatch(
    source,
    /\b(?:fetch|previewStagingSlots|readRealServices|onMount)\s*\(|\$effect\s*\(|data\.entries|reads\.\w+\s*\(/,
  );
  assert.doesNotMatch(source, /manualAt|manualPick|createBooking|\/v1\//);
  assert.match(source, /Выберите мастера и услугу/);
  assert.match(source, /role="alert"/);
});
