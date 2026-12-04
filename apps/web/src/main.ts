import { mount } from "svelte";

import "./ui-theme.css";
import App from "./App.svelte";
import { isReservedPublicBookingPath } from "./lib/navigation";

const target = document.getElementById("app");
if (!target) throw new Error("Application mounting element is absent");

const publicBookingPath = /^\/book\/[0-9a-f-]{36}$/i.test(
  window.location.pathname,
);
const publicBookingDraft = sessionStorage.getItem("kuki.public.booking.draft");
if (
  publicBookingPath ||
  (window.location.pathname === "/register" && publicBookingDraft)
) {
  void import("./PublicBooking.svelte").then(({ default: Booking }) =>
    mount(Booking, { target }),
  );
} else if (isReservedPublicBookingPath(window.location.pathname)) {
  void import("./PublicBookingUnavailable.svelte").then(
    ({ default: Unavailable }) => mount(Unavailable, { target }),
  );
} else if (
  import.meta.env.MODE === "ui-fixture" &&
  ["/demo", "/demo/"].includes(window.location.pathname)
) {
  void import("./LegacyFixture.svelte").then(({ default: Fixture }) =>
    mount(Fixture, { target }),
  );
} else {
  mount(App, { target });
}
