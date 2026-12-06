import { parseStagingPublicationMode } from "../../../packages/domain-entitlement/src/index.js";
import type { registerOwnerBookingPolicyRoutes } from "./booking-policy-http.js";

/** Closed, synthetic staging opt-in; not a business policy. */
export function parseControlledBookingPolicyMode(
  raw: string | undefined,
  stagingPublicationEnabled: boolean,
  publicBookingEnabled: boolean,
  host: string,
): boolean {
  const enabled = parseStagingPublicationMode(raw);
  if (!enabled) return false;
  if (!stagingPublicationEnabled)
    throw new Error("Booking policy requires staging publication mode");
  if (publicBookingEnabled)
    throw new Error("Booking policy staging requires public booking disabled");
  if (host !== "127.0.0.1" && host !== "::1")
    throw new Error("Booking policy staging requires a loopback listener");
  return true;
}

type Dependencies = Parameters<typeof registerOwnerBookingPolicyRoutes>[1];

export function ownerBookingPolicyRuntimeOptions(
  enabled: boolean,
  dependencies: Dependencies | null,
): { ownerBookingPolicyRoutes?: Dependencies } {
  if (!enabled) return {};
  if (!dependencies)
    throw new Error(
      "Booking policy staging requires a tenant session verifier",
    );
  return { ownerBookingPolicyRoutes: dependencies };
}
