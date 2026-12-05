# #285-B: raw tenant booking policy configuration

Owner decision for this slice (2026-12-05): independent customer cancellation and
rescheduling deadlines at Organization level; Service exceptions can override
one operation independently; confirmed bookings retain their original terms;
without a configured rule or after its deadline the customer contacts an
administrator, who retains the right to assist within their permissions.
Checking the new target time was not approved.

This slice stores only Organization configuration. Both keys are required;
explicit null records an unconfigured setting, and zero is stored unchanged.
No tenant is initialized automatically. A revision and its author/time audit
are committed atomically. Optimistic revision 0 is the initial-create token.
The internal owner-only command uses the existing transactional authorization
port. No new HTTP route is registered.

Deferred: service exception persistence and independent override resolution;
policy snapshot/reference for existing and new confirmed bookings (including
legacy bookings without a policy snapshot); semantics of zero, exact boundary
and proposed target-time check; customer-facing missing-rule/deadline behavior;
owner/admin management behavior; settings UI/HTTP; common effective resolver;
transactional deadline enforcement and replacement of staging adapters.
No booking snapshots, staging env values, entitlements, or handlers change here.
This is not full #285 or #203 acceptance.
