import type { VerifiedOwnerSession } from "./owner-auth";
import type {
  BookingPolicyConfig,
  SaveBookingPolicyInput,
} from "./booking-policy-api";

export interface ServiceBookingOverride extends BookingPolicyConfig {
  readonly tenantId: string;
  readonly serviceId: string;
  readonly revision: number;
  readonly tenantPolicyRevision: number;
}
export type ServiceBookingOverrideState =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "stored"; readonly override: ServiceBookingOverride };
export interface SaveServiceBookingOverrideInput
  extends SaveBookingPolicyInput {
  readonly expectedTenantRevision: number;
}
export class ServiceBookingPolicyApiFailure extends Error {
  constructor(
    readonly reason:
      | "unauthorized"
      | "stale-revision"
      | "not-found"
      | "invalid-request"
      | "unavailable"
      | "invalid-response",
  ) {
    super("Service booking policy failed: " + reason);
    this.name = "ServiceBookingPolicyApiFailure";
  }
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function revision(value: unknown, min: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= min
  );
}
function cutoff(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 2147483647)
  );
}
function assertSession(session: VerifiedOwnerSession): void {
  if (
    !UUID.test(session.tenantId) ||
    !Number.isFinite(session.expiresAtUnixSeconds) ||
    Date.now() / 1000 >= session.expiresAtUnixSeconds
  )
    throw new ServiceBookingPolicyApiFailure("unauthorized");
}
function decodeOverride(
  value: unknown,
  tenantId: string,
  serviceId: string,
): ServiceBookingOverride {
  if (
    !object(value) ||
    value.tenantId !== tenantId ||
    value.serviceId !== serviceId.toLowerCase() ||
    !revision(value.revision, 1) ||
    !revision(value.tenantPolicyRevision, 1) ||
    !cutoff(value.customerCancelCutoffMinutes) ||
    !cutoff(value.customerRescheduleCutoffMinutes)
  )
    throw new ServiceBookingPolicyApiFailure("invalid-response");
  return {
    tenantId,
    serviceId: serviceId.toLowerCase(),
    revision: value.revision,
    tenantPolicyRevision: value.tenantPolicyRevision,
    customerCancelCutoffMinutes: value.customerCancelCutoffMinutes,
    customerRescheduleCutoffMinutes: value.customerRescheduleCutoffMinutes,
  };
}
async function request(
  session: VerifiedOwnerSession,
  serviceId: string,
  fetcher: typeof fetch,
  input?: SaveServiceBookingOverrideInput,
): Promise<unknown> {
  assertSession(session);
  if (!UUID.test(serviceId))
    throw new ServiceBookingPolicyApiFailure("invalid-request");
  let response: Response;
  try {
    response = await fetcher(
      `/v1/organizations/${session.tenantId}/services/${serviceId}/booking-policy`,
      {
        method: input ? "PUT" : "GET",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: {
          authorization: "Bearer " + session.accessToken,
          ...(input ? { "content-type": "application/json" } : {}),
        },
        ...(input ? { body: JSON.stringify(input) } : {}),
      },
    );
  } catch {
    throw new ServiceBookingPolicyApiFailure("unavailable");
  }
  if (response.status === 401 || response.status === 403)
    throw new ServiceBookingPolicyApiFailure("unauthorized");
  if (response.status === 409)
    throw new ServiceBookingPolicyApiFailure("stale-revision");
  if (response.status === 400)
    throw new ServiceBookingPolicyApiFailure("invalid-request");
  if (response.status === 404) {
    const body: unknown = await response.json().catch(() => null);
    // An unregistered route is not proof that the service is missing.
    throw new ServiceBookingPolicyApiFailure(
      object(body) && body.error === "not-found" ? "not-found" : "unavailable",
    );
  }
  if (response.status !== 200)
    throw new ServiceBookingPolicyApiFailure("unavailable");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ServiceBookingPolicyApiFailure("invalid-response");
  }
  assertSession(session);
  return body;
}
export async function readOwnerServiceBookingOverride(
  session: VerifiedOwnerSession,
  serviceId: string,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<ServiceBookingOverrideState> {
  const body = await request(session, serviceId, fetcher);
  if (
    object(body) &&
    body.kind === "unconfigured" &&
    Object.keys(body).length === 1
  )
    return { kind: "unconfigured" };
  if (object(body) && body.kind === "stored")
    return {
      kind: "stored",
      override: decodeOverride(body.override, session.tenantId, serviceId),
    };
  throw new ServiceBookingPolicyApiFailure("invalid-response");
}
export async function saveOwnerServiceBookingOverride(
  session: VerifiedOwnerSession,
  serviceId: string,
  input: SaveServiceBookingOverrideInput,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<ServiceBookingOverride> {
  const { expectedTenantRevision, expectedRevision, config } = input;
  if (
    !revision(expectedTenantRevision, 1) ||
    !revision(expectedRevision, 0) ||
    !config ||
    !cutoff(config.customerCancelCutoffMinutes) ||
    !cutoff(config.customerRescheduleCutoffMinutes)
  )
    throw new ServiceBookingPolicyApiFailure("invalid-request");
  const command = {
    expectedTenantRevision,
    expectedRevision,
    config: {
      customerCancelCutoffMinutes: config.customerCancelCutoffMinutes,
      customerRescheduleCutoffMinutes: config.customerRescheduleCutoffMinutes,
    },
  };
  const saved = decodeOverride(
    await request(session, serviceId, fetcher, command),
    session.tenantId,
    serviceId,
  );
  if (
    saved.revision !== expectedRevision + 1 ||
    saved.tenantPolicyRevision !== expectedTenantRevision ||
    saved.customerCancelCutoffMinutes !==
      command.config.customerCancelCutoffMinutes ||
    saved.customerRescheduleCutoffMinutes !==
      command.config.customerRescheduleCutoffMinutes
  )
    throw new ServiceBookingPolicyApiFailure("invalid-response");
  return saved;
}
