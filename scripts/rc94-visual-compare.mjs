// RC9.4 screenshot comparison primitive. No capture or baseline approval here.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";

const MAX_PIXELS = 4_000_000;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function validateCases(cases) {
  requireCondition(Array.isArray(cases) && cases.length > 0, "No required comparisons");
  const ids = new Set();
  for (const c of cases) {
    requireCondition(c && typeof c.id === "string" && SAFE_ID.test(c.id) && !ids.has(c.id),
      "Invalid or duplicate comparison ID");
    ids.add(c.id);
    requireCondition(Number.isInteger(c.width) && c.width > 0 &&
      Number.isInteger(c.height) && c.height > 0 && c.width * c.height <= MAX_PIXELS,
      c.id + ": invalid viewport dimensions");
    requireCondition(typeof c.referenceSha256 === "string" && SHA256.test(c.referenceSha256),
      c.id + ": missing pinned reference digest");
    requireCondition(Number.isInteger(c.channelTolerance) && c.channelTolerance >= 0 &&
      c.channelTolerance < 255, c.id + ": explicit channel tolerance required");
    requireCondition(Number.isFinite(c.maxChangedRatio) && c.maxChangedRatio >= 0 &&
      c.maxChangedRatio < 1, c.id + ": explicit changed-pixel limit required");
  }
}

async function decodePng(bytes, c, kind) {
  const image = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: "warning" });
  const metadata = await image.metadata();
  requireCondition(metadata.format === "png" && metadata.width === c.width &&
    metadata.height === c.height && (metadata.pages ?? 1) === 1,
    c.id + ": " + kind + " must be a single PNG matching the expected viewport");
  const { data, info } = await image.flatten({ background: "#ffffff" })
    .toColourspace("srgb").removeAlpha().raw().toBuffer({ resolveWithObject: true });
  requireCondition(info.channels === 3 && data.length === c.width * c.height * 3,
    c.id + ": unexpected decoded image layout");
  return data;
}

// Required cases are an explicit reviewed input, not inferred from files present.
// Each reference is pinned by SHA256; this tool never changes a baseline.
export async function compareVisualCases({ cases, referenceDir, actualDir, outputDir }) {
  validateCases(cases);
  // Fresh output only: stale diff/report artifacts must not be mistaken for this run.
  await mkdir(outputDir);
  const results = [];
  for (const c of cases) {
    try {
      const filename = c.id + ".png";
      const reference = await readFile(join(referenceDir, filename));
      requireCondition(createHash("sha256").update(reference).digest("hex") === c.referenceSha256,
        c.id + ": reference digest mismatch");
      const actual = await readFile(join(actualDir, filename));
      const a = await decodePng(reference, c, "reference");
      const b = await decodePng(actual, c, "actual");
      let changed = 0;
      const diff = Buffer.alloc(a.length);
      for (let i = 0; i < a.length; i += 3) {
        const delta = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]),
          Math.abs(a[i + 2] - b[i + 2]));
        if (delta > c.channelTolerance) {
          changed++;
          diff[i] = 255;
        } else {
          const gray = Math.round((a[i] + a[i + 1] + a[i + 2]) / 3 * 0.4 + 153);
          diff[i] = diff[i + 1] = diff[i + 2] = gray;
        }
      }
      const changedRatio = changed / (c.width * c.height);
      await sharp(diff, { raw: { width: c.width, height: c.height, channels: 3 } })
        .png().toFile(join(outputDir, c.id + "-diff.png"));
      results.push({ id: c.id, status: changedRatio <= c.maxChangedRatio ? "PASS" : "FAIL",
        changedPixels: changed, changedRatio, maxChangedRatio: c.maxChangedRatio,
        channelTolerance: c.channelTolerance, referenceSha256: c.referenceSha256,
        actualSha256: createHash("sha256").update(actual).digest("hex") });
    } catch (error) {
      results.push({ id: c.id, status: "ERROR", error: String(error.message) });
    }
  }
  const report = { passed: results.every((r) => r.status === "PASS"), results };
  await writeFile(join(outputDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}

async function main() {
  const [manifestPath, referenceDir, actualDir, outputDir, ...extra] = process.argv.slice(2);
  requireCondition(manifestPath && referenceDir && actualDir && outputDir && !extra.length,
    "Usage: node scripts/rc94-visual-compare.mjs cases.json reference-dir actual-dir new-output-dir");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const report = await compareVisualCases({ cases: manifest.cases, referenceDir, actualDir, outputDir });
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
