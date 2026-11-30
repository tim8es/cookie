# RC9.4 visual regression — comparison primitive

Refs #338, #203, #493. This is the first executable infrastructure slice, **not a claim of RC9.4 parity**. Existing legacy fixture screenshot checks remain unchanged; the comparator does not capture or certify real runtime pages.

## Execute

Run from repository root after `pnpm install --frozen-lockfile`:

```sh
node --test scripts/rc94-visual-compare.test.mjs
node scripts/rc94-visual-compare.mjs cases.json reference/ actual/ new-output/
```

The first command runs in the existing F1 unit gate. The second expects a reviewed JSON manifest with a nonempty `cases` array. Every case has a unique safe ID (e.g. B-03-owner-375-default), integer width and height in pixels, referenceSha256 (SHA-256 of the approved reference PNG), integer channelTolerance (0–254), and maxChangedRatio (0 inclusive, 1 exclusive). There are no implicit thresholds. Both directories must contain the corresponding ID.png files. Use a fresh output directory. The CLI returns nonzero for missing/invalid PNGs, reference digest mismatches, invalid manifests or excessive changed pixels. report.json records results; red pixels in the diff indicate a maximum RGB-channel difference greater than channelTolerance. Images are flattened against white; input must be a single PNG of exactly the specified dimensions, at most four million pixels. This is a deliberately simple RGB pixel metric, not a perceptual score or accessibility/functional test.

The comparator never updates baselines. A digest alone is not approval: the manifest and baseline must be independently reviewed against RC9.4, with explicit owner approval of deviations. Do not create a manifest from whichever screenshots happen to exist or loosen thresholds to hide differences.

## Remaining integration (NOT RUN)

1. Coordinate with current #338 integration PRs and capture actual API/PostgreSQL-backed B-03 and B-04 first; never use the legacy fixture as the actual screen. Use matching synthetic records, route/actor/state, browser version, viewport/DPR, fonts, locale/timezone and color scheme for reference and actual. Include desktop and mobile.
2. Obtain independently reviewed RC9.4 reference PNGs and pin the required cases and thresholds; do not derive a reference from current runtime.
3. Connect capture and comparison to the existing real-runtime CI, upload reference/actual/diff and report even on failure, bind the tested SHA and environment to evidence. Make missing mandatory scenes fail closed; prove real regression and missing capture cause RED. Extend coverage per screen registry as migration progresses. Until this is implemented, comparator self-tests are not a screen acceptance gate.
4. Complete functional, accessibility and device/channel acceptance separately. No production deployment, real personal data, payment or new phase authorization.
