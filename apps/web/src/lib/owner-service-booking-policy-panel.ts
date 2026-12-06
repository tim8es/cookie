import type { VerifiedOwnerSession } from "./owner-auth";
import {
  BookingPolicyApiFailure,
  readOwnerBookingPolicy,
  saveOwnerBookingPolicy,
  type BookingPolicyConfig,
  type SaveBookingPolicyInput,
  type TenantBookingPolicyState,
} from "./booking-policy-api";
import {
  ServiceBookingPolicyApiFailure,
  readOwnerServiceBookingOverride,
  saveOwnerServiceBookingOverride,
  type ServiceBookingOverrideState,
} from "./service-booking-policy-api";

export interface PolicySnapshot {
  readonly base: TenantBookingPolicyState;
  readonly service: ServiceBookingOverrideState;
}
export interface PolicyPanelState {
  readonly phase:
    | "idle"
    | "loading"
    | "ready"
    | "saving"
    | "blocked"
    | "denied";
  readonly snapshot: PolicySnapshot | null;
  readonly message: string;
}
export const initialPolicyPanelState: PolicyPanelState = {
  phase: "idle",
  snapshot: null,
  message: "",
};

/** One controller per verified session and service. No automatic reads or writes. */
export function createServicePolicyPanel(
  session: VerifiedOwnerSession,
  serviceId: string,
  fetcher: typeof fetch,
  isCurrent: () => boolean,
  onState: (state: PolicyPanelState) => void,
) {
  let state = initialPolicyPanelState;
  let closed = false;
  const current = () => !closed && isCurrent();
  function set(next: PolicyPanelState): void {
    if (!current()) return;
    state = next;
    onState(next);
  }
  function available(): boolean {
    if (!current() || state.phase === "denied") return false;
    if (Date.now() / 1000 >= session.expiresAtUnixSeconds) {
      set({
        phase: "denied",
        snapshot: null,
        message: "Сеанс завершён. Войдите снова.",
      });
      return false;
    }
    return true;
  }
  function fail(error: unknown, write: boolean): void {
    if (!available()) return;
    const reason =
      error instanceof BookingPolicyApiFailure ||
      error instanceof ServiceBookingPolicyApiFailure
        ? error.reason
        : null;
    set({
      phase: reason === "unauthorized" ? "denied" : "blocked",
      snapshot: null,
      message:
        reason === "unauthorized"
          ? "Нет доступа к настройкам. Войдите снова."
          : reason === "stale-revision"
            ? "Настройки изменились. Загрузите актуальные значения перед новой правкой."
            : write
              ? "Сохранение не подтверждено. Загрузите актуальные значения."
              : "Не удалось загрузить настройки.",
    });
  }
  async function reload(): Promise<void> {
    if (!available() || state.phase === "loading" || state.phase === "saving")
      return;
    set({ phase: "loading", snapshot: null, message: "" });
    try {
      const base = await readOwnerBookingPolicy(session, fetcher);
      if (!available()) return;
      const service = await readOwnerServiceBookingOverride(
        session,
        serviceId,
        fetcher,
      );
      if (available())
        set({ phase: "ready", snapshot: { base, service }, message: "" });
    } catch (error) {
      fail(error, false);
    }
  }
  function begin(observed: PolicySnapshot): boolean {
    if (!available() || state.phase !== "ready" || state.snapshot !== observed)
      return false;
    set({ phase: "saving", snapshot: observed, message: "" });
    return true;
  }
  async function saveBase(
    observed: PolicySnapshot,
    input: SaveBookingPolicyInput,
  ): Promise<void> {
    const revision =
      observed.base.kind === "stored" ? observed.base.policy.revision : 0;
    if (input.expectedRevision !== revision || !begin(observed)) return;
    try {
      const policy = await saveOwnerBookingPolicy(session, input, fetcher);
      if (available())
        set({
          phase: "ready",
          snapshot: {
            base: { kind: "stored", policy },
            service: observed.service,
          },
          message: "Общие настройки сохранены.",
        });
    } catch (error) {
      fail(error, true);
    }
  }
  async function saveService(
    observed: PolicySnapshot,
    config: BookingPolicyConfig,
  ): Promise<void> {
    if (observed.base.kind !== "stored" || !begin(observed)) return;
    try {
      const override = await saveOwnerServiceBookingOverride(
        session,
        serviceId,
        {
          expectedTenantRevision: observed.base.policy.revision,
          expectedRevision:
            observed.service.kind === "stored"
              ? observed.service.override.revision
              : 0,
          config,
        },
        fetcher,
      );
      if (available())
        set({
          phase: "ready",
          snapshot: {
            base: observed.base,
            service: { kind: "stored", override },
          },
          message: "Правила услуги сохранены.",
        });
    } catch (error) {
      fail(error, true);
    }
  }
  return {
    reload,
    saveBase,
    saveService,
    close: () => {
      closed = true;
    },
  };
}
