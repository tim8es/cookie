#!/usr/bin/env bash
# The F1 gate definitions are independent of the execution provider.
# Callers supply Node 26/pnpm 10.24.0, Docker, the appropriate disposable
# PostgreSQL service, Chromium, CI=true and TEST_DATABASE_URL as applicable.
# This file never publishes logs or artifacts; the caller owns evidence handling.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

install() { pnpm install --frozen-lockfile; }
lint() { pnpm lint; }
format_check() { pnpm format:check; }
boundaries() { pnpm check:boundaries; }
ui() { pnpm check:ui; }
types() { pnpm typecheck; }
unit() {
  pnpm test
  node --test scripts/rc94-visual-compare.test.mjs
}
integration() { pnpm test:integration; }
restore() { bash scripts/ci-restore-smoke.sh 16; }
pg17_restore() { bash scripts/ci-restore-smoke.sh 17; }
build() { pnpm build; }
worker() { bash scripts/ci-compiled-synthetic-worker-smoke.sh; }
web() {
  pnpm --filter @cookie/web check
  pnpm --filter @cookie/web build
}
browser() {
  pnpm --filter @cookie/web build:fixture
  node apps/web/scripts/browser-smoke.mjs
}
ui_kit() {
  pnpm --filter @cookie/web exec vite build --config vite.ui-kit.config.mts
  test -f apps/web/.tmp/rhythm-ui-kit-dist/ui-kit/index.html
  node apps/web/scripts/rhythm-catalog-smoke.mjs
}
browser_evidence() { node scripts/ci-visual-evidence-check.mjs; }
real_owner() {
  pnpm build:runtime
  node apps/web/scripts/real-owner-browser-smoke.mjs
  node apps/web/scripts/refresh-browser-smoke.mjs
  # Explicit test cases, not product defaults. Separate isolated Docker projects.
  # Run the same real catalog scenario in QA and actual demo mode.
  env -u COOKIE_MANUAL_CANCEL_CUTOFF_MINUTES node scripts/local-staging.mjs verify
  COOKIE_MANUAL_CANCEL_CUTOFF_MINUTES=90 node --import tsx scripts/local-staging.mjs verify-demo
  # #285: isolated policy-mode build and disposable loopback PostgreSQL.
  # Preserve the ordinary production build and all existing gates.
  pnpm --filter @cookie/web exec vite build --mode booking-policy-staging
  (
    local container binding port
    container=$(docker run --rm -d --pull=never \
      -e POSTGRES_USER=cookie_ci -e POSTGRES_PASSWORD=cookie_ci \
      -e POSTGRES_DB=cookie_ci -p 127.0.0.1::5432 postgres:16-alpine)
    trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
    timeout 60 bash -c 'until docker exec "$1" pg_isready -h 127.0.0.1 -U cookie_ci -d cookie_ci >/dev/null 2>&1; do sleep 1; done' _ "$container"
    binding=$(docker port "$container" 5432/tcp)
    port=${binding##*:}
    [[ "$binding" == 127.0.0.1:* && "$port" =~ ^[0-9]+$ ]]
    CI=true TEST_DATABASE_URL="postgresql://cookie_ci:cookie_ci@127.0.0.1:${port}/cookie_ci" \
      node apps/web/scripts/booking-policy-browser-smoke.mjs
  )
}
staging_readiness() { bash scripts/ci-staging-readiness.test.sh; }
staging_runtime() { bash scripts/ci-staging-compose-smoke.sh; }
pg17_verify() {
  local version
  version=$(docker run --rm --network host -e PGPASSWORD=cookie_ci postgres:17-alpine psql -h 127.0.0.1 -U cookie_ci -d cookie_ci -Atqc 'SHOW server_version_num')
  [[ "$version" == 17* ]] || { echo "Expected PostgreSQL 17, got $version"; exit 1; }
}

if [[ $# != 1 ]]; then
  echo "Expected exactly one F1 gate" >&2
  exit 2
fi
case "$1" in
  install|lint|format_check|boundaries|ui|types|unit|integration|restore|build|worker|web|ui_kit|browser|browser_evidence|real_owner|staging_readiness|staging_runtime|pg17_verify|pg17_restore)
    "$1"
    ;;
  quality)
    install
    lint
    format_check
    boundaries
    ui
    ui_kit
    types
    unit
    integration
    restore
    build
    worker
    web
    browser
    browser_evidence
    real_owner
    ;;
  staging)
    staging_readiness
    staging_runtime
    ;;
  postgres17)
    install
    pg17_verify
    integration
    pg17_restore
    ;;
  *)
    echo "Unknown F1 gate" >&2
    exit 2
    ;;
esac
