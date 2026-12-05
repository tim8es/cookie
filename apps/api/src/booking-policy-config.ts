import type { Pool } from "pg";

import {
  readTenantBookingPolicy,
  readServiceBookingOverride,
  saveServiceBookingOverride,
  type ServiceBookingOverride,
  type ServiceBookingOverrideState,
  saveTenantBookingPolicy,
  type TenantBookingPolicy,
  type TenantBookingPolicyState,
} from "../../../packages/domain-tenancy/src/index.js";
import type { TrustedActor } from "../../../packages/platform-identity/src/index.js";
import { withTenantPermission } from "./protected-tenant-transaction.js";

const PERMISSION = "organization.booking-policy.manage";

/** Internal command only: actor comes from trusted AuthN, not request JSON. */
export function readOwnerBookingPolicy(
  pool: Pool,
  actor: TrustedActor,
): Promise<TenantBookingPolicyState> {
  return withTenantPermission(pool, actor, PERMISSION, (client) =>
    readTenantBookingPolicy(client, actor.tenantId),
  );
}

/** No tenant override, fallback, Booking mutation, or HTTP registration. */
export function saveOwnerBookingPolicy(
  pool: Pool,
  actor: TrustedActor,
  input: unknown,
): Promise<TenantBookingPolicy> {
  return withTenantPermission(pool, actor, PERMISSION, (client) =>
    saveTenantBookingPolicy(client, actor, input),
  );
}

/** Same owner-only permission and transaction as 285-B; no HTTP route. */
export function readOwnerServiceBookingOverride(
  pool: Pool,
  actor: TrustedActor,
  serviceId: string,
): Promise<ServiceBookingOverrideState> {
  return withTenantPermission(pool, actor, PERMISSION, (client) =>
    readServiceBookingOverride(client, actor.tenantId, serviceId),
  );
}

export function saveOwnerServiceBookingOverride(
  pool: Pool,
  actor: TrustedActor,
  serviceId: string,
  input: unknown,
): Promise<ServiceBookingOverride> {
  return withTenantPermission(pool, actor, PERMISSION, (client) =>
    saveServiceBookingOverride(client, actor, serviceId, input),
  );
}
