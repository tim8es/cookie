import type { VerifiedOwnerSession } from "./owner-auth";

export interface BookingPolicyConfig {
  readonly customerCancelCutoffMinutes: number | null;
  readonly customerRescheduleCutoffMinutes: number | null;
}
export interface TenantBookingPolicy extends BookingPolicyConfig {
  readonly tenantId: string;
  readonly revision: number;
}
export type TenantBookingPolicyState =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "stored"; readonly policy: TenantBookingPolicy };
export interface SaveBookingPolicyInput {
  readonly expectedRevision: number;
  readonly config: BookingPolicyConfig;
}
export class BookingPolicyApiFailure extends Error {
  constructor(
    readonly reason:
      | "unauthorized"
      | "stale-revision"
      | "invalid-request"
      | "unavailable"
      | "invalid-response",
  ) {
    super("Booking policy failed: " + reason);
    this.name = "BookingPolicyApiFailure";
  }
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
function decodePolicy(value: unknown, tenantId: string): TenantBookingPolicy {
  if (
    !object(value) ||
    value.tenantId !== tenantId ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !cutoff(value.customerCancelCutoffMinutes) ||
    !cutoff(value.customerRescheduleCutoffMinutes)
  )
    throw new BookingPolicyApiFailure("invalid-response");
  return {
    tenantId,
    revision: value.revision,
    customerCancelCutoffMinutes: value.customerCancelCutoffMinutes,
    customerRescheduleCutoffMinutes: value.customerRescheduleCutoffMinutes,
  };
}
function assertSession(session: VerifiedOwnerSession): void {
  if (
    !UUID.test(session.tenantId) ||
    !Number.isFinite(session.expiresAtUnixSeconds) ||
    Date.now() / 1000 >= session.expiresAtUnixSeconds
  )
    throw new BookingPolicyApiFailure("unauthorized");
}
async function request(
  session: VerifiedOwnerSession,
  fetcher: typeof fetch,
  input?: SaveBookingPolicyInput,
): Promise<unknown> {
  assertSession(session);
  let response: Response;
  try {
    response = await fetcher(
      "/v1/organizations/" + session.tenantId + "/booking-policy",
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
    throw new BookingPolicyApiFailure("unavailable");
  }
  if (response.status === 401 || response.status === 403)
    throw new BookingPolicyApiFailure("unauthorized");
  if (response.status === 409)
    throw new BookingPolicyApiFailure("stale-revision");
  if (response.status === 400)
    throw new BookingPolicyApiFailure("invalid-request");
  if (response.status !== 200) throw new BookingPolicyApiFailure("unavailable");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new BookingPolicyApiFailure("invalid-response");
  }
  assertSession(session);
  return body;
}
export async function readOwnerBookingPolicy(
  session: VerifiedOwnerSession,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<TenantBookingPolicyState> {
  const body = await request(session, fetcher);
  if (
    object(body) &&
    body.kind === "unconfigured" &&
    Object.keys(body).length === 1
  )
    return { kind: "unconfigured" };
  if (object(body) && body.kind === "stored")
    return {
      kind: "stored",
      policy: decodePolicy(body.policy, session.tenantId),
    };
  throw new BookingPolicyApiFailure("invalid-response");
}
export async function saveOwnerBookingPolicy(
  session: VerifiedOwnerSession,
  input: SaveBookingPolicyInput,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<TenantBookingPolicy> {
  const { expectedRevision, config } = input;
  if (
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    !cutoff(config.customerCancelCutoffMinutes) ||
    !cutoff(config.customerRescheduleCutoffMinutes)
  )
    throw new BookingPolicyApiFailure("invalid-request");
  const command = {
    expectedRevision,
    config: {
      customerCancelCutoffMinutes: config.customerCancelCutoffMinutes,
      customerRescheduleCutoffMinutes: config.customerRescheduleCutoffMinutes,
    },
  };
  const saved = decodePolicy(
    await request(session, fetcher, command),
    session.tenantId,
  );
  if (
    saved.revision !== expectedRevision + 1 ||
    saved.customerCancelCutoffMinutes !==
      command.config.customerCancelCutoffMinutes ||
    saved.customerRescheduleCutoffMinutes !==
      command.config.customerRescheduleCutoffMinutes
  )
    throw new BookingPolicyApiFailure("invalid-response");
  return saved;
}
