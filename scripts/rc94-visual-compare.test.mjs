import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import sharp from "sharp";
import { compareVisualCases } from "./rc94-visual-compare.mjs";

async function png(width = 4, height = 4, changed = false) {
  const pixels = Buffer.alloc(width * height * 3, 200);
  if (changed) pixels[0] = 0;
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "rc94-compare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const referenceDir = join(root, "reference");
  const actualDir = join(root, "actual");
  const outputDir = join(root, "output");
  await mkdir(referenceDir);
  await mkdir(actualDir);
  const reference = await png();
  const c = { id: "B-03-mobile", width: 4, height: 4,
    referenceSha256: createHash("sha256").update(reference).digest("hex"),
    channelTolerance: 0, maxChangedRatio: 0 };
  await writeFile(join(referenceDir, c.id + ".png"), reference);
  const actualPath = join(actualDir, c.id + ".png");
  await writeFile(actualPath, reference);
  return { root, c, referenceDir, actualDir, outputDir, actualPath,
    run: (cases = [c]) => compareVisualCases({ cases, referenceDir, actualDir, outputDir }) };
}

test("identical PNG passes and produces a diff and report", async (t) => {
  const f = await fixture(t);
  const result = await f.run();
  assert.equal(result.passed, true);
  assert.equal(result.results[0].changedPixels, 0);
  assert.deepEqual(JSON.parse(await readFile(join(f.outputDir, "report.json"))), result);
  assert.equal((await sharp(join(f.outputDir, f.c.id + "-diff.png")).metadata()).width, 4);
  await assert.rejects(f.run(), /EEXIST/);
});

test("single changed pixel exceeds zero threshold and produces a red diff", async (t) => {
  const f = await fixture(t);
  await writeFile(f.actualPath, await png(4, 4, true));
  const result = await f.run();
  assert.equal(result.passed, false);
  assert.equal(result.results[0].status, "FAIL");
  assert.equal(result.results[0].changedRatio, 1 / 16);
  const diff = await sharp(join(f.outputDir, f.c.id + "-diff.png")).raw().toBuffer();
  assert.deepEqual([...diff.subarray(0, 3)], [255, 0, 0]);
});

test("explicit inclusive threshold is respected", async (t) => {
  const f = await fixture(t);
  await writeFile(f.actualPath, await png(4, 4, true));
  assert.equal((await f.run([{ ...f.c, maxChangedRatio: 1 / 16 }])).passed, true);
});

test("missing screenshot fails closed", async (t) => {
  const f = await fixture(t);
  await rm(f.actualPath);
  const result = await f.run();
  assert.equal(result.passed, false);
  assert.equal(result.results[0].status, "ERROR");
});

test("wrong viewport fails closed", async (t) => {
  const f = await fixture(t);
  await writeFile(f.actualPath, await png(3, 4));
  assert.match((await f.run()).results[0].error, /expected viewport/);
});

test("corrupt screenshot fails closed", async (t) => {
  const f = await fixture(t);
  await writeFile(f.actualPath, "not a PNG");
  assert.equal((await f.run()).passed, false);
});

test("modified baseline cannot pass even with a matching actual", async (t) => {
  const f = await fixture(t);
  const changed = await png(4, 4, true);
  await writeFile(join(f.referenceDir, f.c.id + ".png"), changed);
  await writeFile(f.actualPath, changed);
  assert.match((await f.run()).results[0].error, /reference digest mismatch/);
});

test("empty, duplicate, traversal and missing threshold manifests are rejected", async (t) => {
  const f = await fixture(t);
  for (const cases of [[], [f.c, f.c], [{ ...f.c, id: "../escape" }],
    [{ ...f.c, maxChangedRatio: undefined }], [{ ...f.c, channelTolerance: 255 }]]) {
    await assert.rejects(f.run(cases));
  }
});

test("CLI exits nonzero on regression; no fake successful report", async (t) => {
  const f = await fixture(t);
  await writeFile(f.actualPath, await png(4, 4, true));
  const manifest = join(f.root, "cases.json");
  await writeFile(manifest, JSON.stringify({ cases: [f.c] }));
  const result = spawnSync(process.execPath, [
    "scripts/rc94-visual-compare.mjs", manifest, f.referenceDir, f.actualDir, f.outputDir,
  ], { encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(await readFile(join(f.outputDir, "report.json"))).passed, false);
});
