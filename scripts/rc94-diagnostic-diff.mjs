// Diagnostic differences only. Candidate hashes are not approved baselines.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareVisualCases } from "./rc94-visual-compare.mjs";

const root = resolve("apps/web/artifacts");
const referenceDir = join(root, "rc94-reference-candidate");
const actualDir = join(root, "real-runtime-visual");
const outputDir = join(root, "rc94-diagnostic-diff");
const sizes = [[320,568],[375,812],[768,900],[1366,900],[1440,900]];
const scenes = [
  { screen: "B-03", reference: "B-03-empty-day", actual: "B-03-empty-day",
    referenceState: "prototype-empty-day", actualState: "authorized-empty-day",
    limitation: "Both empty day states; branch, date, setup and other records not matched." },
  { screen: "B-04", reference: "B-04-sample-month", actual: "B-04-month",
    referenceState: "prototype-sample-month", actualState: "authorized-month-summary",
    limitation: "Both month calendar states; date, branch and booking counts not matched." },
];
const json = async path => JSON.parse(await readFile(path, "utf8"));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function findRecord(manifest, key, width, height, screen, state) {
  const matches = manifest.records.filter(r => r.key === key && r.width === width);
  assert.equal(matches.length, 1, "Missing or duplicate capture: " + key + "-" + width);
  const r = matches[0];
  assert.equal(r.file, key + "-" + width + ".png");
  assert.equal(r.height, height);
  assert.equal(r.dpr, 1);
  assert.equal(r.screen, screen);
  assert.equal(r.actor, "owner");
  assert.equal(r.state, state);
  return r;
}

async function main() {
  await rm(outputDir, { recursive: true, force: true });
  const reference = await json(join(referenceDir, "manifest.json"));
  const actual = await json(join(actualDir, "manifest.json"));
  assert.equal(reference.mode, "immutable-prototype-reference-candidate");
  assert.equal(actual.mode, "real-compiled-synthetic-postgresql");
  assert.equal(reference.referenceRevision, "RC9.4");
  assert.equal(actual.referenceRevision, "RC9.4");
  assert.equal(reference.visualAcceptance, "NOT RUN");
  assert.equal(actual.visualAcceptance, "NOT RUN");
  const testedSha = process.env.GITHUB_SHA;
  assert.match(testedSha ?? "", /^[a-f0-9]{40}$/);
  assert.equal(reference.testedSha, testedSha);
  assert.equal(actual.testedSha, testedSha);
  assert.equal(reference.sourceSha256, sha256(await readFile("docs/design/rc9.4/kuki-concept-rc9.4.html")));
  assert.ok(reference.browser && actual.browser);
  const scratch = await mkdtemp(join(tmpdir(), "rc94-diagnostic-"));
  try {
    const refInput = join(scratch, "reference");
    const actInput = join(scratch, "actual");
    await mkdir(refInput);
    await mkdir(actInput);
    const cases = [], metadata = [];
    for (const scene of scenes) {
      for (const [width, height] of sizes) {
        const ref = findRecord(reference, scene.reference, width, height, scene.screen, scene.referenceState);
        const act = findRecord(actual, scene.actual, width, height, scene.screen, scene.actualState);
        assert.equal(ref.approval, "NOT REVIEWED");
        assert.equal(ref.dataMatch, "NOT VERIFIED");
        assert.equal(act.actual, "CAPTURED");
        const id = scene.screen + "-" + width;
        const bytes = await readFile(join(referenceDir, ref.file));
        assert.equal(sha256(bytes), ref.referenceSha256);
        await writeFile(join(refInput, id + ".png"), bytes);
        await copyFile(join(actualDir, act.file), join(actInput, id + ".png"));
        // Zero threshold measures every changed RGB pixel. It is deliberately
        // NOT a tolerance for design acceptance and cannot approve a screen.
        cases.push({ id, width, height, referenceSha256: ref.referenceSha256,
          channelTolerance: 0, maxChangedRatio: 0 });
        const environmentDifferences = [];
        if (reference.browser !== actual.browser) environmentDifferences.push("browser");
        for (const field of ["locale", "timeZone", "colorScheme", "fontFamily"]) {
          if (ref[field] !== act[field]) environmentDifferences.push(field);
        }
        metadata.push({ id, reference: ref.file, actual: act.file, limitation: scene.limitation,
          environmentDifferences, dataMatch: "NOT VERIFIED", visualAcceptance: "NOT RUN" });
      }
    }
    const result = await compareVisualCases({ cases, referenceDir: refInput, actualDir: actInput,
      outputDir: join(scratch, "measurement") });
    assert.equal(result.results.length, scenes.length * sizes.length);
    await mkdir(outputDir);
    const records = [];
    for (const measurement of result.results) {
      assert.notEqual(measurement.status, "ERROR", measurement.id + ": " + measurement.error);
      const info = metadata.find(m => m.id === measurement.id);
      assert.ok(info);
      const file = measurement.id + "-diff.png";
      await copyFile(join(scratch, "measurement", file), join(outputDir, file));
      records.push({ ...info, diff: file, changedPixels: measurement.changedPixels,
        changedRatio: measurement.changedRatio, referenceSha256: measurement.referenceSha256,
        actualSha256: measurement.actualSha256 });
    }
    // Do not publish the comparator's PASS/FAIL threshold results: those are
    // not approval decisions for these unmatched candidate images.
    await writeFile(join(outputDir, "report.json"), JSON.stringify({
      mode: "DIAGNOSTIC_ONLY", testedSha, visualAcceptance: "NOT RUN",
      thresholdApproval: "NOT REQUESTED", records,
    }, null, 2) + "\n");
    console.log("RC9.4 diagnostic differences: " + records.length + " pairs; visual acceptance NOT RUN");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
main().catch(error => { console.error("RC9.4 diagnostic capture error:", error.message); process.exitCode = 1; });
