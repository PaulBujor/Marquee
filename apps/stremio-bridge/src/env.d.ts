// The generated `worker-configuration.d.ts` only types the vars `wrangler.jsonc` declares, and this
// one is deliberately not declared there: it is set at deploy time (`--var DRY_RUN:1`) or in the
// dashboard, so a pass can be observed before it writes anything.
interface Env {
	/** `'1'` computes every pass's plan and applies none of it. Unset or `'0'` applies. */
	DRY_RUN?: string;
	/** Optional 32-byte base64/base64url AES-256-GCM key for encrypting KV bridge records at rest. */
	BRIDGE_KV_KEY?: string;
}
