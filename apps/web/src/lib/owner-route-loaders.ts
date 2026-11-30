import type { Screen } from "./navigation";

// Import only the selected owner route. These modules do not mount a
// workspace, initiate API reads or store a verified session by themselves.
export const ownerRouteLoaders = {
  home: () => import("./ui/RealOwnerOverviewPage.svelte"),
  services: () => import("./ui/RealOwnerServicesPage.svelte"),
  staff: () => import("./ui/RealOwnerStaffPage.svelte"),
  locations: () => import("./ui/RealOwnerLocationsPage.svelte"),
  calendar: () => import("./ui/RealOwnerCalendarPage.svelte"),
  schedule: () => import("./ui/RealOwnerSchedulePage.svelte"),
  appearance: () => import("./ui/RealOwnerAppearancePage.svelte"),
};

export function prepareOwnerRoute(screen: Screen): void {
  if (screen === "booking") return;
  // The mounted route owns the error state; speculative code loading must
  // neither authorize a request nor cause an unhandled rejection.
  void ownerRouteLoaders[screen]().catch(() => undefined);
}
