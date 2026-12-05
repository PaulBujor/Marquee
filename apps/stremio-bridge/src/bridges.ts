/**
 * The handle record — the only thing the bridge stores. Everything else about a user lives in
 * their Stremio account, the per-handle Durable Object, or Marquee's D1: one owner per fact, so
 * no two copies can disagree.
 *
 * KV is the credential home permanently, not a staging area for the Durable Object that lands
 * with the reconcile — that owns the snapshot, the lock and the status, and only ever reads
 * these credentials.
 */

/** 32 random bytes as base64url: 256 bits. The handle is the only credential on the addon surface. */
const HANDLE_PATTERN = /^sbr_[A-Za-z0-9_-]{43}$/;

const key = (handle: string) => `handle:${handle}`;

export interface BridgeRecord {
	/** Bearer token for Marquee's `/api/v1`, minted by the user in Marquee's settings. */
	marqueeToken: string;
	/** Stremio's account `authKey` — the credential for `api.strem.io`. */
	stremioAuthKey: string;
	/**
	 * The Marquee this pairing was minted against, captured at pairing time rather than read from
	 * the Worker's env on every request: otherwise changing `MARQUEE_API_URL` would silently
	 * repoint every existing bridge at a host its token was never issued for.
	 *
	 * Provenance, not routing: every call goes through the `MARQUEE` service binding now, so this is
	 * the record of which instance the token belongs to — never the address a request is sent to.
	 */
	marqueeUrl: string;
	/** ISO timestamp of initial pairing. */
	createdAt: string;
	/** ISO timestamp of the latest pairing/key rotation on this handle. */
	updatedAt?: string;
	/**
	 * Set when Marquee rejected the stored token. The bridge keeps failing identically until someone
	 * pairs a new one, and this is the only place that state can live — so the configure page can say
	 * so instead of claiming the bridge is connected.
	 */
	authFailedAt?: string;
}

/** Enough to correlate log lines, too little to replay: the handle is a capability. */
export const shortHandle = (handle: string): string => `${handle.slice(0, 12)}…`;

export function newHandle(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);

	return `sbr_${btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
}

interface EncryptedBridgeEnvelope {
	v: 1;
	alg: 'A256GCM';
	iv: string;
	ct: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Any(value: string): Uint8Array {
	const normalized = value.trim().replaceAll('-', '+').replaceAll('_', '/');
	const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

async function importAesKey(rawKey: string): Promise<CryptoKey> {
	const keyBytes = fromBase64Any(rawKey);
	if (keyBytes.byteLength !== 32) {
		throw new Error(`BRIDGE_KV_KEY must decode to 32 bytes (got ${keyBytes.byteLength})`);
	}
	return crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function isEncryptedEnvelope(value: unknown): value is EncryptedBridgeEnvelope {
	const candidate = value as Partial<EncryptedBridgeEnvelope> | null;
	return (
		typeof candidate === 'object' &&
		candidate !== null &&
		candidate.v === 1 &&
		candidate.alg === 'A256GCM' &&
		typeof candidate.iv === 'string' &&
		typeof candidate.ct === 'string'
	);
}

async function encryptRecord(
	handle: string,
	record: BridgeRecord,
	encryptionKey: string
): Promise<string> {
	const key = await importAesKey(encryptionKey);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plaintext = textEncoder.encode(JSON.stringify(record));
	const additionalData = textEncoder.encode(handle);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData },
		key,
		plaintext
	);
	const envelope: EncryptedBridgeEnvelope = {
		v: 1,
		alg: 'A256GCM',
		iv: toBase64Url(iv),
		ct: toBase64Url(new Uint8Array(ciphertext))
	};
	return JSON.stringify(envelope);
}

/** Rejects anything that is not a handle we could have minted, before it reaches KV. */
export const isHandle = (value: string): boolean => HANDLE_PATTERN.test(value);

export async function readBridge(
	kv: KVNamespace,
	handle: string,
	encryptionKey?: string
): Promise<BridgeRecord | null> {
	const raw = await kv.get<unknown>(key(handle), 'json');
	if (raw === null || raw === undefined) return null;

	if (!isEncryptedEnvelope(raw)) {
		return raw as BridgeRecord;
	}

	if (!encryptionKey) {
		console.error(`[bridges] ${shortHandle(handle)} encrypted record requires BRIDGE_KV_KEY`);
		return null;
	}

	try {
		const keyObj = await importAesKey(encryptionKey);
		const iv = fromBase64Any(raw.iv);
		const ct = fromBase64Any(raw.ct);
		const plaintext = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv, additionalData: textEncoder.encode(handle) },
			keyObj,
			ct
		);
		return JSON.parse(textDecoder.decode(plaintext)) as BridgeRecord;
	} catch (error) {
		console.error(
			`[bridges] ${shortHandle(handle)} failed to decrypt record (${error instanceof Error ? error.name : 'unknown error'})`
		);
		return null;
	}
}

export async function writeBridge(
	kv: KVNamespace,
	handle: string,
	record: BridgeRecord,
	encryptionKey?: string
): Promise<void> {
	const payload = encryptionKey
		? await encryptRecord(handle, record, encryptionKey)
		: JSON.stringify(record);
	await kv.put(key(handle), payload);
}

export async function deleteBridge(kv: KVNamespace, handle: string): Promise<void> {
	await kv.delete(key(handle));
}

/**
 * Records that Marquee rejected the stored token, so the configure page can say so. Re-read first
 * and checked against the pairing that was read: a record written from a stale snapshot would
 * restore the credentials a concurrent re-pair has already replaced.
 */
export async function markAuthFailed(
	kv: KVNamespace,
	handle: string,
	bridge: BridgeRecord,
	encryptionKey?: string
): Promise<void> {
	if (bridge.authFailedAt) return;

	const fresh = await readBridge(kv, handle, encryptionKey);
	if (
		!fresh ||
		fresh.createdAt !== bridge.createdAt ||
		fresh.updatedAt !== bridge.updatedAt ||
		fresh.stremioAuthKey !== bridge.stremioAuthKey
	)
		return;

	await writeBridge(
		kv,
		handle,
		{ ...fresh, authFailedAt: new Date().toISOString() },
		encryptionKey
	);
}

/** Back in business: a bridge that is working must not keep advertising an old rejection. */
export async function clearAuthFailed(
	kv: KVNamespace,
	handle: string,
	bridge: BridgeRecord,
	encryptionKey?: string
): Promise<void> {
	const fresh = await readBridge(kv, handle, encryptionKey);
	if (
		!fresh ||
		fresh.createdAt !== bridge.createdAt ||
		fresh.updatedAt !== bridge.updatedAt ||
		fresh.stremioAuthKey !== bridge.stremioAuthKey
	)
		return;

	const cleared = { ...fresh };
	delete cleared.authFailedAt;
	await writeBridge(kv, handle, cleared, encryptionKey);
}
