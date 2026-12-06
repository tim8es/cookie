import { svelte, vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { defineConfig, type Plugin } from "vite";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { gzipSync } from "node:zlib";

// Fail the actual build if its executable dependency graph contains a
// legacy fixture controller or adapter, even if the route is unreachable.
function runtimeWithoutMock(): Plugin {
  return {
    name: "runtime-without-legacy-mock",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") continue;
        for (const id of Object.keys(item.modules)) {
          const name = id.replaceAll("\\", "/").split("?")[0] ?? "";
          if (
            /\/src\/(?:LegacyFixture\.svelte|lib\/(?:mock|api)\.ts)$/.test(name)
          ) {
            this.error("Legacy fixture leaked into compiled runtime: " + name);
          }
        }
      }
      console.log(
        "PASS compiled runtime excludes the legacy mock controller and adapters",
      );
    },
  };
}

// Report the actual static JavaScript closure, not all lazy chunks.
// A route may be downloaded after auth but must not be part of the entry.
function ownerRouteBudget(): Plugin {
  return {
    name: "owner-route-budget",
    apply: "build",
    generateBundle(_options, bundle) {
      const closure = (roots: string[]) => {
        const seen = new Set<string>();
        const visit = (file: string) => {
          if (seen.has(file)) return;
          const item = bundle[file];
          if (item?.type !== "chunk") return;
          seen.add(file);
          for (const dependency of item.imports) visit(dependency);
        };
        for (const root of roots) visit(root);
        return [...seen];
      };
      const items = Object.values(bundle);
      const chunks = items.filter((item) => item.type === "chunk");
      const entries = chunks.filter((item) => item.isEntry);
      const entry = closure(entries.map((item) => item.fileName));
      const routes = [
        "RealOwnerWorkspace",
        "RealOwnerServicesPage",
        "RealOwnerCalendarPage",
        "RealOwnerOverviewPage",
        "RealOwnerStaffPage",
        "RealOwnerLocationsPage",
        "RealOwnerSchedulePage",
        "RealOwnerAppearancePage",
      ];
      const owners = new Map<string, string[]>();
      for (const route of routes) {
        const suffix = "/" + route + ".svelte";
        const matches = (id: string) => {
          const name = id.replaceAll("\\", "/").split("?")[0];
          return name?.endsWith(suffix);
        };
        const files = chunks
          .filter((item) => Object.keys(item.modules).some(matches))
          .map((item) => item.fileName);
        if (!files.length || files.some((file) => entry.includes(file))) {
          this.error("Owner route missing/eager: " + route);
        }
        owners.set(route, files);
      }
      const workspace = closure(owners.get("RealOwnerWorkspace") ?? []);
      for (const route of routes.slice(1)) {
        const files = owners.get(route) ?? [];
        if (files.some((file) => workspace.includes(file))) {
          this.error("Owner page eager in workspace: " + route);
        }
      }
      function size(files: string[]): number {
        let bytes = 0;
        for (const file of files) {
          const item = bundle[file];
          if (item?.type === "chunk") bytes += gzipSync(item.code).length;
        }
        return bytes;
      }
      const additional = workspace.filter((file) => !entry.includes(file));
      const metrics = {
        entryGzipBytes: size(entry),
        entryChunks: entry.length,
        workspaceAdditionalGzipBytes: size(additional),
        totalGzipBytes: size(chunks.map((item) => item.fileName)),
      };
      console.log("PERF_RUNTIME_BUNDLE " + JSON.stringify(metrics));
    },
  };
}

function policyBuildIsolation(mode: string): Plugin {
  return {
    name: "booking-policy-build-isolation",
    apply: "build",
    configResolved(config) {
      if (
        mode === "owner-policy-staging" ||
        mode === "booking-policy-staging"
      ) {
        const expected = path.resolve(config.root, `.tmp/${mode}-dist`);
        if (path.resolve(config.root, config.build.outDir) !== expected)
          throw new Error("Booking policy build requires isolated outDir");
      }
    },
    generateBundle(_options, bundle) {
      if (mode !== "production") return;
      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") continue;
        for (const id of Object.keys(item.modules)) {
          const name = id.replaceAll("\\", "/").split("?")[0] ?? "";
          if (
            /\/(?:OwnerBookingPolicy(?:Form|Panel)\.svelte|OwnerServiceBookingOverride(?:Form|Panel)\.svelte|(?:service-)?booking-policy-api\.ts|owner-service-booking-policy-panel\.ts)$/.test(
              name,
            )
          )
            this.error("Booking policy module leaked into production: " + name);
        }
        if (
          item.code.includes("/staging-customer-bookings/") &&
          item.code.includes("/capability")
        )
          this.error("Per-booking capability leaked into production");
      }
      console.log(
        "PASS production excludes booking policy panels and transport",
      );
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [
    tailwindcss(),
    svelte({ preprocess: vitePreprocess({ script: true }) }),
    policyBuildIsolation(mode),
    ...(mode === "ui-fixture" ? [] : [runtimeWithoutMock()]),
    ...(mode === "ui-fixture" ? [] : [ownerRouteBudget()]),
  ],
  resolve: {
    alias: { $lib: path.resolve(import.meta.dirname, "src/lib") },
  },
  server: {
    host: "127.0.0.1",
  },
  build: {
    // The server and image copy only dist. Fixture assets cannot share it.
    outDir:
      mode === "ui-fixture"
        ? ".tmp/ui-fixture-dist"
        : mode === "booking-policy-staging" || mode === "owner-policy-staging"
          ? `.tmp/${mode}-dist`
          : "dist",
    emptyOutDir: true,
  },
}));
