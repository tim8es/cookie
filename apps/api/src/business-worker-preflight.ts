import type { OutboxLease } from "../../../packages/platform-db/src/index.js";

const businessTopics = [
  "booking.confirmed",
  "booking.cancelled",
  "booking.rescheduled",
] as const;

export type BusinessOutboxTopic = (typeof businessTopics)[number];
export type BusinessOutboxHandler = (
  event: OutboxLease,
  signal: AbortSignal,
) => Promise<void>;
export type BusinessOutboxHandlers = Readonly<
  Partial<Record<BusinessOutboxTopic, BusinessOutboxHandler>>
>;

/** Select one explicitly configured and registered handler without I/O. */
export function preflightBusinessWorker(
  env: NodeJS.ProcessEnv,
  registered: BusinessOutboxHandlers,
): Readonly<{ topic: BusinessOutboxTopic; handler: BusinessOutboxHandler }> {
  const topic = businessTopics.find(
    (key) => key === env.COOKIE_BUSINESS_OUTBOX_TOPIC,
  );
  if (topic === undefined) {
    throw new Error("Missing or invalid COOKIE_BUSINESS_OUTBOX_TOPIC");
  }
  const handler = Object.hasOwn(registered, topic)
    ? registered[topic]
    : undefined;
  if (typeof handler !== "function") {
    throw new Error("Business Outbox handler is not registered");
  }
  return { topic, handler };
}
