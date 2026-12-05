import type { StoredBookingPolicy } from "./policy-snapshot.js";

export type BookingPolicyState = "legacy" | "no-rule" | "configured";

export interface BookingSelfServicePolicy {
  readonly cancellation: BookingPolicyState;
  readonly reschedule: BookingPolicyState;
}

/** Project already-authorized, validated terms; never grant an action. */
export function projectBookingSelfServicePolicy(
  policy: StoredBookingPolicy,
): BookingSelfServicePolicy {
  if (policy.kind === "legacy") {
    return { cancellation: "legacy", reschedule: "legacy" };
  }
  return {
    cancellation:
      policy.snapshot.cancelCutoffMinutes === null ? "no-rule" : "configured",
    reschedule:
      policy.snapshot.rescheduleCutoffMinutes === null
        ? "no-rule"
        : "configured",
  };
}
