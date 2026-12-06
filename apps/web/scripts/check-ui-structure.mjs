// Protect a small, predictable UI file structure for future agents.
// Does not test visual quality: browser smoke plus human screenshots still do.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../src");
const read = (path) => readFileSync(join(root, path), "utf8");
const paths = [
  "styles/tokens.css",
  "styles/foundation.css",
  "styles/booking.css",
  "styles/onboarding.css",
  "styles/responsive.css",
  "styles/first-run.css",
  "styles/ledger.css",
  "styles/owner-forms.css",
  "styles/appearance.css",
  "styles/calendar.css",
  "styles/feedback.css",
  "styles/identity-auth.css",
];

for (const path of paths) {
  assert.ok(existsSync(join(root, path)), `Missing UI module: ${path}`);
}

const index = read("visual-system.css");
const actual = [...index.matchAll(/@import "\.\/([^"]+)";/g)].map((match) => match[1]);
assert.deepEqual(actual, paths, "Visual CSS import order must stay explicit and token-first");
assert.ok(index.length < 1200, "Visual entrypoint must stay import-only, not become another giant stylesheet");

const compatibilityEntrypoint = read("styles.css");
const compatPaths = [
  "styles/compat/base.css",
  "styles/compat/workspace.css",
  "styles/compat/public.css",
];
const compatImports = [...compatibilityEntrypoint.matchAll(/@import "\.\/([^"]+)";/g)]
  .map((match) => match[1]);
assert.deepEqual(compatImports, compatPaths, "Preserve the historical CSS cascade in compatibility imports");
assert.ok(compatibilityEntrypoint.length < 800, "Legacy entrypoint must not contain new CSS selectors");
assert.ok(!/[{}]/.test(compatibilityEntrypoint), "Legacy entrypoint must be imports and comments only");
for (const path of compatPaths) {
  assert.ok(existsSync(join(root, path)), `Missing compatibility CSS: ${path}`);
}
const compatibility = compatPaths.map(read).join("");
assert.ok(
  // Count canonical LF so a Windows checkout does not inflate the CSS budget.
  compatibility.replace(/\r\n/g, "\n").length <= 35591,
  "Compatibility CSS must shrink from its 2026-11-16 baseline. Add new styles to src/styles/<screen>.css",
);
assert.ok(!compatibility.includes("--green: #"), "Obsolete green palettes must not be reintroduced");
assert.ok(!compatibility.includes(".welcome-metrics"), "Retired onboarding rules must not return");
assert.ok(!compatibility.includes(".summary-visual"), "Retired booking-summary rules must not return");

const tokens = read("styles/tokens.css");
for (const name of [
  "--cookie-paper", "--cookie-surface", "--cookie-ink",
  "--cookie-brand", "--cookie-hero", "--cookie-owner-rail",
  "--cookie-ticket", "--cookie-onboarding", "--cookie-lime",
  "--cookie-border", "--cookie-radius-surface",
  "--cookie-radius-control", "--cookie-font-ui", "--cookie-font-editorial",
]) {
  assert.ok(tokens.includes(name + ":"), `Missing design token ${name}`);
}

for (const path of ["OnboardingScreen.svelte", "OwnerOverview.svelte", "BookingForm.svelte", "BookingSummary.svelte", "ServiceForm.svelte", "StaffForm.svelte", "ScheduleForm.svelte", "LocationForm.svelte", "OwnerFormHeader.svelte", "CalendarView.svelte", "BookingDetail.svelte", "OwnerServicesPage.svelte", "OwnerStaffPage.svelte", "OwnerSchedulePage.svelte", "OwnerLocationsPage.svelte", "BookingConfirmation.svelte", "DemoState.svelte", "PublicBookingHero.svelte", "DemoFooter.svelte", "DemoNotices.svelte", "BookingSetupHint.svelte", "IdentityAuthGate.svelte"]) {
  assert.ok(existsSync(join(root, "lib/ui", path)), `Missing presentational screen: ${path}`);
}
const runtime = read("App.svelte");
// The owner workspace is now deferred until a verified session exists.
// Require the actual composition, not just a reference to its filename.
const ownerComposition = runtime.match(/\{:else if verifiedOwner && ownerSession\}\s*\{#key ownerSession\}\s*\{#await import\("\.\/lib\/ui\/RealOwnerWorkspace\.svelte"\)\}[\s\S]*?\{:then module\}\s*(<svelte:component\b[^>]*\/>)[\s\S]*?\{\/await\}\s*\{\/key\}/);
assert.ok(ownerComposition, "Runtime must lazily compose the real owner workspace inside the verified session guard");
for (const binding of [
  "this={module.default}", "session={ownerSession}", "{screen}",
  "onNavigate={navigateOwner}", "onAccessDenied={denyOwnerSession}",
  "onOperationLock={setOwnerOperationLock}",
]) {
  assert.ok(ownerComposition[1].includes(binding), "Real owner workspace must preserve binding: " + binding);
}
assert.doesNotMatch(runtime, /<RealOwnerWorkspace\b/, "Runtime must not eagerly mount the owner workspace");
assert.match(runtime, /\{#await import\("\.\/lib\/ui\/StagingCustomerGate\.svelte"\)\}/, "Runtime must lazily compose the real customer workspace");
assert.match(runtime, /<IdentityAuthGate\b/, "Runtime must compose the self-service identity gate");
assert.doesNotMatch(runtime, /createCookieUiApi|LegacyFixture|MockCookieApi|<DemoFooter\b/, "Runtime must not orchestrate the old mock");
const app = read("LegacyFixture.svelte");
assert.match(app, /<OnboardingScreen\b/, "App must compose the onboarding screen");
assert.match(app, /<OwnerOverview\b/, "App must compose the owner overview");
assert.match(app, /<BookingForm\b/, "App must compose the booking form");
assert.match(app, /<CalendarView\b/, "App must compose the calendar");
for (const name of ["OwnerServicesPage", "OwnerStaffPage", "OwnerSchedulePage", "OwnerLocationsPage", "BookingConfirmation", "DemoState", "PublicBookingHero", "DemoFooter", "DemoNotices", "BookingSetupHint"]) {
  assert.match(app, new RegExp("<" + name + "\\b"), "App must compose " + name + " instead of inline screen markup");
}
assert.ok(!app.includes('<div class="workspace-grid">'), "Owner screen markup belongs in separate Page components");
assert.ok(!app.includes('<section class="booking-head booking-hero"'), "Public booking hero belongs in a presentation component");
assert.ok(!app.includes('<footer class="footer"'), "Footer belongs in a presentation component");
assert.ok(!app.includes('<div class="alert alert-error"'), "Alert markup belongs in a presentation component");
assert.ok(existsSync(join(root, "../AGENTS.md")), "Web agent instructions must be present");

// #305: guard literal platform display branding without renaming technical
// cookies, storage keys, CSS tokens or tenant-provided salon names.
const platformBrandSurfaces = [
  ["../index.html", "<title>kuki — инженерный стенд F1</title>"],
  ["lib/ui/OnboardingHeader.svelte", '<span>kuki<span class="onboarding-brand-dot">.</span></span>'],
  ["lib/ui/PublicAttribution.svelte", "Работает на <strong>kuki</strong>"],
  ["lib/ui/DemoFooter.svelte", "<span>kuki · frontend preview · запись не отправляется на сервер</span>"],
];
for (const [path, expected] of platformBrandSurfaces) {
  assert.ok(read(path).includes(expected), "Canonical lowercase kuki platform text must remain in " + path);
}
assert.doesNotMatch(
  read("lib/ui/DemoFooter.svelte"),
  /<span>\s*Cookie\b/,
  "The visible demo footer cannot reintroduce the former Cookie product name",
);

// RC9.4 B-01 header must be scoped to anonymous business identity entry only.
const identityGate = read("lib/ui/IdentityAuthGate.svelte");
assert.match(
  identityGate,
  /class:identity-auth-owner-entry=\{!customerSurface && !identitySession && !signingOut && role !== "customer" && \(/,
  "The RC9.4 header scope must exclude customer surfaces/roles and authenticated B-02 flows",
);
const firstRunStyles = read("styles/first-run.css");
assert.ok(
  firstRunStyles.includes(".main-area:has(> .content > .identity-auth-page.identity-auth-owner-entry) > .onboarding-header"),
  "The RC9.4 header styles must require the anonymous owner B-01 marker",
);
assert.ok(
  firstRunStyles.includes("max-width: 1280px") &&
  firstRunStyles.includes("padding: 20px 32px") &&
  firstRunStyles.includes("padding: 15px 16px") &&
  firstRunStyles.includes("padding: 12px"),
  "The RC9.4 header must preserve the approved desktop and mobile geometry",
);

console.log("PASS kuki UI file structure and platform brand: semantic tokens, ordered styles and presentational screens");
