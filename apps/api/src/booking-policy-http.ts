import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import {
  BookingPolicyInputError,
  BookingPolicyRevisionConflict,
  BookingPolicyServiceNotFound,
} from "../../../packages/domain-tenancy/src/index.js";
import { AuthorizationDeniedError } from "../../../packages/platform-identity/src/index.js";
import {
  readOwnerBookingPolicy,
  readOwnerServiceBookingOverride,
  saveOwnerBookingPolicy,
  saveOwnerServiceBookingOverride,
} from "./booking-policy-config.js";
import {
  verifyTenantActor,
  type BearerSessionVerifier,
} from "./session-context.js";

interface OwnerBookingPolicyDependencies {
  readonly pool: Pool;
  readonly verifier: BearerSessionVerifier;
}

/** Explicit registration only; no runtime or customer mutation wiring. */
export function registerOwnerBookingPolicyRoutes(
  app: FastifyInstance,
  dependencies: OwnerBookingPolicyDependencies,
): void {
  const root = "/v1/organizations/:tenantId";
  registerBookingPolicyRoute(app, dependencies, root + "/booking-policy");
  registerBookingPolicyRoute(
    app,
    dependencies,
    root + "/services/:serviceId/booking-policy",
  );
}

function registerBookingPolicyRoute(
  app: FastifyInstance,
  { pool, verifier }: OwnerBookingPolicyDependencies,
  url: string,
): void {
  app.route<{
    Params: { tenantId: string; serviceId?: string };
    Body: unknown;
  }>({
    method: ["GET", "PUT"],
    exposeHeadRoute: false,
    url,
    onRequest: async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      reply.header("Vary", "Authorization");
    },
    errorHandler(error, _request, reply) {
      if (error instanceof AuthorizationDeniedError)
        return reply.code(403).send({ error: "forbidden" });
      if (error instanceof BookingPolicyInputError || error.statusCode === 400)
        return reply.code(400).send({ error: "invalid-request" });
      if (error instanceof BookingPolicyRevisionConflict)
        return reply.code(409).send({ error: "stale-revision" });
      if (error instanceof BookingPolicyServiceNotFound)
        return reply.code(404).send({ error: "not-found" });
      if (error.statusCode === 413)
        return reply.code(413).send({ error: "payload-too-large" });
      if (error.statusCode === 415)
        return reply.code(415).send({ error: "unsupported-media-type" });
      return reply.code(503).send({ error: "unavailable" });
    },
    async handler(request, reply) {
      const verified = await verifyTenantActor(
        request.headers.authorization,
        request.params.tenantId,
        verifier,
      );
      if (!verified.actor)
        return reply.code(verified.status).send({ error: verified.error });
      if (Object.keys(request.query as object).length !== 0)
        return reply.code(400).send({ error: "invalid-request" });
      // These commands recheck owner permission in the storage transaction.
      // The body is only configuration; it cannot supply actor or tenant.
      const { serviceId } = request.params;
      if (serviceId !== undefined) {
        return reply.send(
          request.method === "GET"
            ? await readOwnerServiceBookingOverride(
                pool,
                verified.actor,
                serviceId,
              )
            : await saveOwnerServiceBookingOverride(
                pool,
                verified.actor,
                serviceId,
                request.body,
              ),
        );
      }
      if (request.method === "GET")
        return reply.send(await readOwnerBookingPolicy(pool, verified.actor));
      return reply.send(
        await saveOwnerBookingPolicy(pool, verified.actor, request.body),
      );
    },
  });
}
