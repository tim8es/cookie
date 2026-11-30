# RC9.4 — reference capture candidates

Refs #338 #203 #493 #496 #497. This step captures the original immutable HTML in product view with real browser navigation; it does not claim visual acceptance or create an approved baseline. No prototype data, DOM or CSS is changed.

Run from repository root with Node 26 and Chromium:

```sh
node apps/web/scripts/rc94-reference-capture.mjs
```

The existing F1 CI captures and uploads ten candidate PNGs (B-03 overview and B-04 month at 320×568, 375×812, 768×900, 1366×900, 1440×900). It verifies the correct rendered screen, successful month navigation, viewport/DPR, PNG dimensions, no external HTTP requests or uncaught runtime exceptions. The manifest records source SHA-256, image SHA-256, browser and viewport/environment metadata. No screenshot is copied from the actual application.

| Candidate | Actual evidence in #496 | Pair readiness |
|---|---|---|
| B-03-sample-day | B-03-empty-day | Not matched: populated prototype vs empty actual. |
| B-04-sample-month | B-04-month | Not verified: month/date, records and branch context may differ. |

Do not pass these candidates to the acceptance comparator as approved reference pairs. Before comparison: align semantic scenario and deterministic data using authorized synthetic runtime setup and documented prototype interactions; align environment, route/state and viewport; review both images and pin approved reference digests and explicit thresholds in a required manifest. If reference state cannot be reproduced without changing the original HTML, document the limitation and agree on a separate reviewed scenario. Do not alter the reference to make the current product pass. #497 provides the comparator; #496 provides actual runtime captures. Both must be integrated and reviewed before enforcing a full visual gate.

No product UI change, no new deployment/phase/PII authorization. Existing CI smoke and real-runtime tests remain independent.
