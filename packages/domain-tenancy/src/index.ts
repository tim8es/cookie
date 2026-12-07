/** Tenant-scoped Location capabilities; caller owns authorization and transaction. */
export {
  LocationCapacityExceeded,
  LocationInputError,
  LocationReplayConflict,
  createTenantLocation,
  listTenantLocations,
  lockLocationForPublication,
  validateCreateLocation,
} from "./locations.js";

/** Raw booking-policy settings; caller owns authorization and transaction. */
export {
  BookingPolicyInputError,
  BookingPolicyRevisionConflict,
  readTenantBookingPolicy,
  saveTenantBookingPolicy,
  validateSaveBookingPolicy,
} from "./booking-policy.js";
export type {
  BookingPolicyConfig,
  SaveBookingPolicyInput,
  TenantBookingPolicy,
  TenantBookingPolicyState,
} from "./booking-policy.js";

export {
  BookingPolicyServiceNotFound,
  readServiceBookingOverride,
  resolveBookingPolicySnapshot,
  saveServiceBookingOverride,
  validateSaveServiceBookingOverride,
} from "./service-booking-policy.js";
export type {
  ServiceBookingOverride,
  ServiceBookingOverrideConfig,
  ServiceBookingOverrideState,
  SaveServiceBookingOverrideInput,
} from "./service-booking-policy.js";
