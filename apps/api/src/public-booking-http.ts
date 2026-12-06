import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  createStagingCustomerBooking,
  CreateBookingFailure,
} from "../../../packages/domain-booking/src/index.js";
import {
  lockLiveStagingGrant,
  StagingPublicationDenied,
} from "../../../packages/domain-entitlement/src/index.js";
import { runSqlTransaction } from "../../../packages/platform-db/src/index.js";
import {
  AuthorizationDeniedError,
  requireTenantPermission,
  type TrustedActor,
} from "../../../packages/platform-identity/src/index.js";
import {
  lockPublishedBookingScope,
  readPublishedBookingCatalog,
  readPublishedBookingScope,
  readPublishedBookingSlots,
} from "../../../packages/booking-read-adapter/src/index.js";
import { runProtectedTransaction } from "./protected-tenant-transaction.js";
import type { BearerSessionVerifier } from "./session-context.js";
import { verifyTenantActor } from "./session-context.js";

export interface PublicBookingDependencies {
  readonly pool: Pool;
  readonly verifier: BearerSessionVerifier;
  readonly enabled: boolean;
}
type Params = { tenantId: string; publicationId: string };
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9._:-]{16,128}$/;
class PublicationUnavailable extends Error {}
function privateReply(reply: { header(name: string, value: string): unknown }) {
  reply.header("Cache-Control", "no-store");
  reply.header("Vary", "Authorization");
}
function publicReply(reply: { header(name: string, value: string): unknown }) {
  reply.header("Cache-Control", "public, max-age=0, must-revalidate");
  reply.header("X-Robots-Tag", "noindex, nofollow");
  reply.header("Referrer-Policy", "no-referrer");
}
async function ownerTransaction<T>(
  pool: Pool,
  actor: TrustedActor,
  work: (client: PoolClient) => Promise<T>,
) {
  return runProtectedTransaction(
    pool,
    (client) =>
      requireTenantPermission(
        client,
        actor,
        { kind: "organization", tenantId: actor.tenantId },
        "staging.shift.publish",
      ),
    work,
  );
}
export async function resolvePublicBookingCatalog(
  enabled: boolean,
  transaction: <T>(work: (client: PoolClient) => Promise<T>) => Promise<T>,
  publicationId: string,
): Promise<{
  tenantId: string;
  catalog: NonNullable<Awaited<ReturnType<typeof readPublishedBookingCatalog>>>;
} | null> {
  if (!enabled || !UUID.test(publicationId)) return null;
  return transaction(async (client) => {
    const scope = await readPublishedBookingScope(client, publicationId);
    if (!scope) return null;
    const catalog = await readPublishedBookingCatalog(client, publicationId);
    return catalog && catalog.offers.length
      ? { tenantId: scope.tenantId, catalog }
      : null;
  });
}

export function registerPublicBookingRoutes(
  app: FastifyInstance,
  deps: PublicBookingDependencies,
): void {
  const { pool, verifier, enabled } = deps;
  app.get<{ Params: { tenantId: string } }>(
    "/v1/organizations/:tenantId/booking-link",
    async (request, reply) => {
      privateReply(reply);
      const verified = await verifyTenantActor(
        request.headers.authorization,
        request.params.tenantId,
        verifier,
      );
      if (!verified.actor)
        return reply.code(verified.status).send({ error: verified.error });
      try {
        const state = await ownerTransaction(
          pool,
          verified.actor,
          async (client) => {
            const locations = await client.query(
              "SELECT id::text FROM cookie_tenancy.locations WHERE tenant_id=$1::uuid",
              [verified.actor!.tenantId],
            );
            if (locations.rowCount !== 1)
              return { enabled: false, publication: null };
            const active = enabled
              ? await client.query<{ id: string }>(
                  "SELECT p.id::text AS id FROM cookie_tenancy.booking_scope_publications p JOIN cookie_entitlement.booking_scope_read_grants g ON (g.tenant_id,g.id)=(p.tenant_id,p.grant_id) WHERE p.tenant_id=$1::uuid AND p.location_id=$2::uuid AND p.published_at IS NOT NULL AND p.published_at<=statement_timestamp() AND p.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at>statement_timestamp() LIMIT 1",
                  [verified.actor!.tenantId, locations.rows[0]!.id],
                )
              : { rows: [] };
            return {
              enabled,
              publication: active.rows[0]
                ? { id: active.rows[0].id, path: "/book/" + active.rows[0].id }
                : null,
            };
          },
        );
        return reply.send(state);
      } catch (error) {
        return reply
          .code(error instanceof AuthorizationDeniedError ? 403 : 503)
          .send({
            error:
              error instanceof AuthorizationDeniedError
                ? "forbidden"
                : "unavailable",
          });
      }
    },
  );
  app.post<{ Params: { tenantId: string } }>(
    "/v1/organizations/:tenantId/booking-link",
    async (request, reply) => {
      privateReply(reply);
      if (!enabled) return reply.code(404).send({ error: "unavailable" });
      const verified = await verifyTenantActor(
        request.headers.authorization,
        request.params.tenantId,
        verifier,
      );
      if (!verified.actor)
        return reply.code(verified.status).send({ error: verified.error });
      const key = request.headers["idempotency-key"];
      if (
        typeof key !== "string" ||
        !KEY.test(key) ||
        !request.body ||
        typeof request.body !== "object" ||
        Object.keys(request.body).length !== 0
      )
        return reply.code(400).send({ error: "invalid-request" });
      try {
        const id = await ownerTransaction(
          pool,
          verified.actor,
          async (client) => {
            // Authorization holds a policy FOR SHARE lock on Organization. Use a
            // transaction advisory lock to serialize link commands without
            // upgrading that shared lock, which would deadlock concurrent owners.
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('cookie.public-booking:' || $1::text, 0))",
              [verified.actor!.tenantId],
            );
            const replay = await client.query<{ id: string }>(
              "SELECT publication_id::text AS id FROM cookie_tenancy.booking_scope_publication_commands WHERE tenant_id=$1::uuid AND idempotency_key=$2 AND operation='publish'",
              [verified.actor!.tenantId, key],
            );
            if (replay.rowCount) return replay.rows[0]!.id;
            const locations = await client.query<{ id: string }>(
              "SELECT id::text FROM cookie_tenancy.locations WHERE tenant_id=$1::uuid",
              [verified.actor!.tenantId],
            );
            if (locations.rowCount !== 1) throw new PublicationUnavailable();
            const locationId = locations.rows[0]!.id;
            await lockLiveStagingGrant(client, verified.actor!.tenantId);
            const current = await client.query<{ id: string }>(
              "SELECT p.id::text AS id FROM cookie_tenancy.booking_scope_publications p JOIN cookie_entitlement.booking_scope_read_grants g ON (g.tenant_id,g.id)=(p.tenant_id,p.grant_id) WHERE p.tenant_id=$1::uuid AND p.location_id=$2::uuid AND p.published_at IS NOT NULL AND p.published_at<=statement_timestamp() AND p.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at>statement_timestamp() LIMIT 1 FOR UPDATE OF p",
              [verified.actor!.tenantId, locationId],
            );
            let publicationId = current.rows[0]?.id;
            if (!publicationId) {
              await client.query(
                "UPDATE cookie_tenancy.booking_scope_publications SET revoked_at=clock_timestamp() WHERE tenant_id=$1::uuid AND location_id=$2::uuid AND revoked_at IS NULL",
                [verified.actor!.tenantId, locationId],
              );
              const entitlement = await client.query<{ expires_at: Date }>(
                "SELECT expires_at FROM cookie_entitlement.staging_publication_grants WHERE tenant_id=$1::uuid AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE",
                [verified.actor!.tenantId],
              );
              if (!entitlement.rowCount) throw new PublicationUnavailable();
              const grantId = randomUUID();
              await client.query(
                "INSERT INTO cookie_entitlement.booking_scope_read_grants(tenant_id,id,expires_at) VALUES($1::uuid,$2::uuid,$3)",
                [
                  verified.actor!.tenantId,
                  grantId,
                  entitlement.rows[0]!.expires_at,
                ],
              );
              publicationId = randomUUID();
              await client.query(
                "INSERT INTO cookie_tenancy.booking_scope_publications(id,tenant_id,location_id,grant_id,published_at) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,clock_timestamp())",
                [publicationId, verified.actor!.tenantId, locationId, grantId],
              );
            }
            await client.query(
              "INSERT INTO cookie_tenancy.booking_scope_publication_commands(tenant_id,idempotency_key,operation,publication_id) VALUES($1::uuid,$2,'publish',$3::uuid)",
              [verified.actor!.tenantId, key, publicationId],
            );
            return publicationId;
          },
        );
        return reply
          .code(201)
          .send({ publication: { id, path: "/book/" + id } });
      } catch (error) {
        if (error instanceof AuthorizationDeniedError)
          return reply.code(403).send({ error: "forbidden" });
        if (
          error instanceof PublicationUnavailable ||
          error instanceof StagingPublicationDenied
        )
          return reply.code(409).send({ error: "publication-unavailable" });
        return reply.code(503).send({ error: "unavailable" });
      }
    },
  );
  app.delete<{ Params: Params }>(
    "/v1/organizations/:tenantId/booking-link/:publicationId",
    async (request, reply) => {
      privateReply(reply);
      if (!enabled) return reply.code(404).send({ error: "unavailable" });
      const verified = await verifyTenantActor(
        request.headers.authorization,
        request.params.tenantId,
        verifier,
      );
      if (!verified.actor)
        return reply.code(verified.status).send({ error: verified.error });
      const key = request.headers["idempotency-key"];
      if (
        !UUID.test(request.params.publicationId) ||
        typeof key !== "string" ||
        !KEY.test(key)
      )
        return reply.code(400).send({ error: "invalid-request" });
      try {
        const revoked = await ownerTransaction(
          pool,
          verified.actor,
          async (client) => {
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('cookie.public-booking:' || $1::text, 0))",
              [verified.actor!.tenantId],
            );
            const replay = await client.query<{ id: string }>(
              "SELECT publication_id::text AS id FROM cookie_tenancy.booking_scope_publication_commands WHERE tenant_id=$1::uuid AND idempotency_key=$2 AND operation='revoke'",
              [verified.actor!.tenantId, key],
            );
            if (replay.rowCount) {
              if (replay.rows[0]!.id !== request.params.publicationId)
                throw new PublicationUnavailable();
              return false;
            }
            const changed = await client.query(
              "UPDATE cookie_tenancy.booking_scope_publications SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE id=$1::uuid AND tenant_id=$2::uuid AND revoked_at IS NULL",
              [request.params.publicationId, verified.actor!.tenantId],
            );
            if (!changed.rowCount) return false;
            await client.query(
              "INSERT INTO cookie_tenancy.booking_scope_publication_commands(tenant_id,idempotency_key,operation,publication_id) VALUES($1::uuid,$2,'revoke',$3::uuid)",
              [verified.actor!.tenantId, key, request.params.publicationId],
            );
            return true;
          },
        );
        return reply.send({ revoked });
      } catch (error) {
        if (error instanceof AuthorizationDeniedError)
          return reply.code(403).send({ error: "forbidden" });
        if (error instanceof PublicationUnavailable)
          return reply.code(409).send({ error: "idempotency-conflict" });
        return reply.code(503).send({ error: "unavailable" });
      }
    },
  );
  app.get<{ Params: { publicationId: string } }>(
    "/v1/public/booking/:publicationId",
    async (request, reply) => {
      publicReply(reply);
      try {
        const result = await resolvePublicBookingCatalog(
          enabled,
          (work) => runSqlTransaction(pool, work),
          request.params.publicationId,
        );
        return result
          ? reply.send(result)
          : reply.code(404).send({ error: "unavailable" });
      } catch {
        return reply.code(503).send({ error: "unavailable" });
      }
    },
  );
  app.get<{
    Params: { publicationId: string };
    Querystring: { staffId?: string; serviceId?: string; date?: string };
  }>("/v1/public/booking/:publicationId/slots", async (request, reply) => {
    publicReply(reply);
    if (
      !enabled ||
      !UUID.test(request.params.publicationId) ||
      !UUID.test(request.query.staffId ?? "") ||
      !UUID.test(request.query.serviceId ?? "") ||
      !/^\d{4}-\d{2}-\d{2}$/.test(request.query.date ?? "")
    )
      return reply.code(404).send({ error: "unavailable" });
    try {
      const slots = await readPublishedBookingSlots(
        (work) => runSqlTransaction(pool, work),
        request.params.publicationId,
        {
          staffId: request.query.staffId!,
          serviceId: request.query.serviceId!,
          localDate: request.query.date!,
        },
      );
      return slots
        ? reply.send(slots)
        : reply.code(404).send({ error: "unavailable" });
    } catch {
      return reply.code(503).send({ error: "unavailable" });
    }
  });
  app.post<{ Params: { publicationId: string } }>(
    "/v1/public/booking/:publicationId/book",
    async (request, reply) => {
      publicReply(reply);
      if (!enabled || !UUID.test(request.params.publicationId))
        return reply.code(404).send({ error: "unavailable" });
      const scope = await runSqlTransaction(pool, (client) =>
        readPublishedBookingScope(client, request.params.publicationId),
      );
      if (!scope) return reply.code(404).send({ error: "unavailable" });
      const verified = await verifyTenantActor(
        request.headers.authorization,
        scope.tenantId,
        verifier,
      );
      if (!verified.actor)
        return reply.code(verified.status).send({ error: verified.error });
      const body = request.body;
      const key = request.headers["idempotency-key"];
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).length !== 3 ||
        !UUID.test(String((body as Record<string, unknown>).serviceId ?? "")) ||
        !UUID.test(String((body as Record<string, unknown>).staffId ?? "")) ||
        typeof (body as Record<string, unknown>).startAt !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(
          String((body as Record<string, unknown>).startAt),
        ) ||
        typeof key !== "string" ||
        !KEY.test(key)
      )
        return reply.code(400).send({ error: "invalid-request" });
      const row = body as Record<string, string>;
      try {
        const catalog = await runSqlTransaction(pool, (client) =>
          readPublishedBookingCatalog(client, request.params.publicationId),
        );
        if (
          !catalog?.offers.some(
            (offer) =>
              offer.serviceId === row.serviceId &&
              offer.staffId === row.staffId,
          )
        )
          return reply.code(409).send({ error: "booking-unavailable" });
        const receipt = await createStagingCustomerBooking(
          pool,
          {
            actor: verified.actor,
            locationId: scope.locationId,
            serviceId: row.serviceId!,
            staffId: row.staffId!,
            startAt: row.startAt!.replace(".000Z", "Z"),
            idempotencyKey: key,
          },
          async (client) => {
            if (
              !(await lockPublishedBookingScope(
                client,
                request.params.publicationId,
                scope,
              ))
            )
              throw new PublicationUnavailable();
          },
        );
        return reply.code(201).send(receipt);
      } catch (error) {
        if (error instanceof AuthorizationDeniedError)
          return reply.code(403).send({ error: "forbidden" });
        if (error instanceof CreateBookingFailure)
          return reply.code(409).send({ error: error.code });
        if (error instanceof PublicationUnavailable)
          return reply.code(404).send({ error: "unavailable" });
        return reply.code(503).send({ error: "unavailable" });
      }
    },
  );
}
