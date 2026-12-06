# #285-C: raw Service exceptions

Depends on the exact 285-B patch on #513. Migration 0061 is unchanged.
Service identity is the existing `(tenant_id, id)` Catalog primary key.
Both override fields are required; null explicitly inherits only that field,
zero is an explicit numeric value. Both null clears overrides without deleting
revision history. A missing row remains distinguishable from a saved pair.

Each Service has an independent optimistic revision. A save must also specify
an existing current 285-B tenant policy revision, locked in the same transaction.
An explicitly stored pair of nulls is a valid base; no base is auto-created.
The recorded base revision is the version observed at write, not a frozen
resolution rule or a Booking snapshot. Service writes do not bump base revision.
A stale base or service revision is rejected; a base change does not rewrite
Service settings. Audit stores both revisions and the explicit field values.
Draft and published Services use the same catalog identity; no catalog state
transition or change to Service receipts is performed.

Owner-only permission from 285-B; no new routes, UI, booking snapshots, fallback,
customer/owner booking handlers, or staging changes. Effective resolution and
snapshot/reference design (including existing bookings), exact deadline boundary,
zero semantics, target-time check and enforcement remain deferred. This patch
is not full REQ-032 / #285 / #203 acceptance.
