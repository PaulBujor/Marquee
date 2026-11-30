/**
 * The one `cloudflare:workers` export the bridge imports: the Durable Object base class.
 *
 * workerd provides this module; node does not, and these tests run in node — but the worker's own
 * module graph reaches it through `handle-room.ts`. Nothing instantiates a room in a test, so a
 * stand-in class is all that is needed (see the alias in vitest.config.ts).
 */
export class DurableObject {}
