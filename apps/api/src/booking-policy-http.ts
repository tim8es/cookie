import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import {
  BookingPolicyInputError,
  BookingPolicyRevisionConflict,
} from "../../../packages/domain-tenancy/src/index.js";
import { AuthorizationDeniedError } from "../../../packages/platform-identity/src/index.js";
import {
  readOwnerBookingPolicy,
  saveOwnerBookingPolicy,
} from "./booking-policy-config.js";
import {
  verifyTenantActor,
  type BearerSessionVerifier,
} from "./session-context.js";

/** Explicit registration only; no runtime or customer mutation wiring. */
export function registerOwnerBookingPolicyRoutes(
  app: FastifyInstance,
  dependencies: {
    readonly pool: Pool;
    readonly verifier: BearerSessionVerifier;
  },
): void {
  const { pool, verifier } = dependencies;
  app.route<{ Params: { tenantId: string }; Body: unknown }>({
    method: ["GET", "PUT"],
    exposeHeadRoute: false,
    url: "/v1/organizations/:tenantId/booking-policy",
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
      if (request.method === "GET")
        return reply.send(await readOwnerBookingPolicy(pool, verified.actor));
      return reply.send(
        await saveOwnerBookingPolicy(pool, verified.actor, request.body),
      );
    },
  });
}
