/**
 * The one `cloudflare:workers` export the bridge imports: the Durable Object base class.
 *
 * workerd provides this module; node does not, and these tests run in node — but the worker's own
 * module graph reaches it through `handle-room.ts` (see the alias in vitest.config.ts). Its only job
 * is the one the real class does: carry `ctx` and `env` onto the instance before the subclass runs.
 */
export class DurableObject<Env> {
	constructor(
		readonly ctx: DurableObjectState,
		readonly env: Env
	) {}
}
