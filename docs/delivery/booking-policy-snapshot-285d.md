# Booking policy snapshot foundation (#285)

The owner confirmed separate customer cancellation and rescheduling limits, with independent service overrides. An already confirmed booking keeps its own terms. No usable rule or a passed deadline directs the customer to an authorized administrator.

This changes only storage and an explicit internal opt-in. The snapshot is inserted with the confirmed booking in the same transaction, before the receipt and outbox event. Replays do not resolve policy again. A missing snapshot denotes a legacy booking or an unconnected caller. In a saved snapshot, null means that no rule exists, and zero stays distinct. No migration writes existing bookings or fills in defaults.

The live entry point, HTTP adapters, screens and mutation policy are unchanged. A later slice must wire the transactional resolver and confirmed-record snapshot to customer cancel and reschedule while preserving existing permission and replay checks. It must not silently infer legacy terms from current configuration. This foundation is not acceptance of #285 or #203.

Local PostgreSQL regression covers policy revisions and audit, independent service overrides and inheritance, opt-in snapshots, immutable terms, and rollback of a rejected snapshot including booking, receipt and outbox.
