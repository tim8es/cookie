# RC9.4 — reference capture candidates

Refs #338 #203 #493 #496 #497. This step captures the original immutable HTML in product view with real browser navigation; it does not claim visual acceptance or create an approved baseline. No prototype data, DOM or CSS is changed.

Run from repository root with Node 26 and Chromium:

```sh
node apps/web/scripts/rc94-reference-capture.mjs
```

The existing F1 CI captures and uploads 30 candidate PNGs (B-03 overview, B-04 month, B-06 services, B-07 team, B-08 schedule and B-09 locations at 320×568, 375×812, 768×900, 1366×900, 1440×900). It verifies the correct rendered screen, successful month navigation, viewport/DPR, PNG dimensions, no external HTTP requests or uncaught runtime exceptions. The manifest records source SHA-256, image SHA-256, browser and viewport/environment metadata. No screenshot is copied from the actual application.

| Candidate | Actual evidence in #496 | Pair readiness |
|---|---|---|
| B-03-sample-day | B-03-empty-day | Not matched: populated prototype vs empty actual. |
| B-04-sample-month | B-04-month | Not verified: month/date, records and branch context may differ. |
| B-06-sample-services | B-06-service-directory | Not verified: prototype catalog and actual synthetic service data differ; reconcile filter/editor state and row contents. |
| B-07-sample-team | B-07-staff-directory | Not verified: prototype team, actual staff, publication state and assignments differ. |
| B-08-sample-schedule | B-08-published-schedule | Not verified: align branch, date, shifts, publication and capability. |
| B-09-sample-locations | B-09-location-directory | Not verified: branch names, addresses and time zones differ. |

Do not pass these candidates to the acceptance comparator as approved reference pairs. Before comparison: align semantic scenario and deterministic data using authorized synthetic runtime setup and documented prototype interactions; align environment, route/state and viewport; review both images and pin approved reference digests and explicit thresholds in a required manifest. If reference state cannot be reproduced without changing the original HTML, document the limitation and agree on a separate reviewed scenario. Do not alter the reference to make the current product pass. #497 provides the comparator; #496 provides actual runtime captures. Both must be integrated and reviewed before enforcing a full visual gate.

No product UI change, no new deployment/phase/PII authorization. Existing CI smoke and real-runtime tests remain independent.
