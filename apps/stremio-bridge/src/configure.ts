/**
 * Pairing: the one-time exchange that turns a handle into a working bridge.
 *
 * Two credentials are pasted in — a Marquee API token and the user's Stremio `authKey` — and
 * each is checked against the service that issued it before anything is stored. No Stremio
 * password ever reaches this Worker: the `authKey` is what Stremio itself authorises with.
 */
import type { BridgeRecord } from './bridges';
import { MARQUEE_INTERNAL } from './marquee';
import { StremioError, datastoreMeta } from './stremio';

/** The services a pairing is checked against. Passed in, so this module never reads `env`. */
export interface PairingContext {
	/** The binding every call to Marquee goes through — the same transport a pass uses. */
	marquee: Fetcher;
	/** Provenance only: the Marquee this token was minted against, recorded with the pairing. */
	marqueeUrl: string;
	stremioApi: string;
}

export interface PairingInput {
	marqueeToken: string;
	stremioAuthKey: string;
}

type PairingInputKey = keyof PairingInput;

export type PairingResult =
	| { ok: true; record: BridgeRecord }
	/** `field` says which box to put the message under; the message is safe to show verbatim. */
	| { ok: false; field: PairingInputKey; message: string };

export async function pair(context: PairingContext, input: PairingInput): Promise<PairingResult> {
	const marqueeError = await checkMarquee(context.marquee, input.marqueeToken);
	if (marqueeError) return { ok: false, field: 'marqueeToken', message: marqueeError };

	const stremioError = await checkStremio(context.stremioApi, input.stremioAuthKey);
	if (stremioError) return { ok: false, field: 'stremioAuthKey', message: stremioError };

	return {
		ok: true,
		record: {
			marqueeToken: input.marqueeToken,
			stremioAuthKey: input.stremioAuthKey,
			marqueeUrl: context.marqueeUrl,
			createdAt: new Date().toISOString()
		}
	};
}

/**
 * One paged read proves the token, and doubles as a contract check: a 200 from something that is
 * not Marquee's read model — the wrong Worker behind the binding, a proxy — must not read as valid.
 * It goes through the binding so a pass can never fail where this succeeded.
 */
async function checkMarquee(marquee: Fetcher, token: string): Promise<string | null> {
	let response: Response;
	try {
		response = await marquee.fetch(`${MARQUEE_INTERNAL}/api/v1/library?limit=1`, {
			redirect: 'manual',
			signal: AbortSignal.timeout(10_000),
			headers: { authorization: `Bearer ${token}` }
		});
	} catch {
		return 'Could not reach Marquee. Try again in a moment.';
	}

	if (response.status === 401) return 'Marquee did not accept that token.';
	if (!response.ok) return `Marquee answered ${response.status}. Try again in a moment.`;

	const body = (await response.json().catch(() => null)) as { entries?: unknown } | null;
	if (!body || !Array.isArray(body.entries))
		return 'Marquee answered in a shape we do not recognise.';

	return null;
}

/**
 * `datastoreMeta` is the cheapest account call that proves the key: it reads the collection's change
 * index without returning the library. Every failure is a message for the user, not a throw.
 */
async function checkStremio(api: string, authKey: string): Promise<string | null> {
	try {
		await datastoreMeta({ stremioApi: api, authKey });
		return null;
	} catch (error) {
		if (!(error instanceof StremioError)) throw error;
		// No answer at all.
		if (error.code === 0) return 'Could not reach Stremio. Try again in a moment.';
		// 5992 is "Sync disabled", which Stremio also returns for a key it does not know.
		if (error.code === 5992) return 'Stremio did not accept that auth key (sync disabled).';
		// A 200 whose envelope is not the shape the client reads.
		if (error.code === -1) return 'Stremio answered in a shape we do not recognise.';
		return `Stremio answered: ${error.message}.`;
	}
}

// --- pages -----------------------------------------------------------------

const CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#000;color:#e6e8ea;
font:16px/1.5 ui-sans-serif,system-ui,sans-serif;padding:24px}
main{width:100%;max-width:33rem;background:#111417;border:1px solid #1f262b;border-radius:14px;padding:28px}
h1{font-size:1.25rem;margin:0 0 4px}
p{color:#8b949e;margin:0 0 16px}
label{display:block;font-size:.875rem;font-weight:600;margin:18px 0 6px}
input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid #2b333a;background:#1a1e22;
color:#e6e8ea;font:inherit}
input:focus{outline:2px solid #2dd4bf;outline-offset:1px}
button,a.button{display:block;width:100%;margin-top:20px;padding:11px;border:0;border-radius:8px;
background:#2dd4bf;color:#00201d;font:inherit;font-weight:700;text-align:center;text-decoration:none;
cursor:pointer}
button.secondary{background:#1a1e22;color:#e6e8ea;border:1px solid #2b333a}
code{display:block;overflow-wrap:anywhere;background:#1a1e22;border:1px solid #2b333a;
border-radius:8px;padding:10px 12px;font-size:.8125rem;margin:8px 0}
code.inline{display:inline;padding:0;border:0;background:none;font-size:inherit}
.error{color:#f0b429}
.hint{font-size:.8125rem;color:#8b949e;margin:6px 0 0}
details{margin:8px 0 0;font-size:.8125rem;color:#8b949e}
summary{cursor:pointer}
`.trim();

const HEADERS: Record<string, string> = {
	'content-type': 'text/html; charset=utf-8',
	// The handle in the URL is a credential, so neither page belongs in a cache or a cross-site
	// Referer; `same-origin` suppresses cross-origin Referer without causing browsers to send `Origin: null`
	// on same-origin form POSTs.
	'cache-control': 'no-store',
	'referrer-policy': 'same-origin',
	'x-content-type-options': 'nosniff',
	'x-frame-options': 'DENY',
	'strict-transport-security': 'max-age=63072000; includeSubDomains',
	// Every value on these pages is either ours or escaped, so the CSP is the second fence.
	'content-security-policy':
		"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
};

const ENTITIES: Record<string, string> = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'"': '&quot;',
	"'": '&#39;'
};

/** `host` comes from the request and Stremio's error text is third-party: neither is markup. */
const escapeHtml = (value: string): string =>
	value.replace(/[&<>"']/g, (character) => ENTITIES[character]);

function page(title: string, main: string, status = 200): Response {
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Marquee bridge</title>
<style>${CSS}</style></head><body><main><h1>${title}</h1>${main}</main></body></html>`;

	return new Response(html, { status, headers: HEADERS });
}

export interface FormOptions {
	/** The error to show, and the field it belongs under. */
	error?: { field: PairingInputKey; message: string };
	/** The handle already holds a record: the form can only re-key it, or disconnect it. */
	paired?: boolean;
	/** Marquee rejected the stored token on this date; nothing from Stremio is being saved. */
	authFailedAt?: string;
	/** Active `link.stremio.com` approval session generated via `action=start-link`. */
	linkSession?: { code: string; link: string };
	status?: number;
}

/** `authFailedAt` is machine state; the sentence it lands in is read by a person. */
const DATE_FORMAT = new Intl.DateTimeFormat('en-GB', {
	dateStyle: 'medium',
	timeStyle: 'short',
	timeZone: 'UTC'
});

function humanTime(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.valueOf()) ? 'an unknown date' : `${DATE_FORMAT.format(date)} UTC`;
}

export function renderForm(handle: string, options: FormOptions = {}): Response {
	const { error, paired = false, authFailedAt, linkSession, status = error ? 400 : 200 } = options;

	// The rejected-token state leads: every event is discarded until someone acts on it. Re-pairing
	// needs the token the bridge was paired with, so a revoked one cannot be repaired here.
	const rejected = authFailedAt
		? `<p class="error">Marquee rejected this bridge's token on ${humanTime(authFailedAt)}, so
 nothing from Stremio is being saved. This bridge cannot be repaired with a different token.</p>
<a class="button" href="/configure">Start a new bridge</a>
<p class="hint">A new bridge gets a new addon URL — add it in Stremio, then remove this one.</p>`
		: '';

	// One state per paragraph: the banner above has already said what the rejected case is.
	const intro = error
		? `<p class="error" data-field="${error.field}">${escapeHtml(error.message)}</p>`
		: rejected
			? ''
			: paired
				? `<p>Paste this bridge's Marquee API token to change its Stremio key, or to disconnect it.</p>`
				: '<p>Connect this bridge to your Marquee account and your Stremio account.</p>';

	const token = `
<label for="marqueeToken">Marquee API token</label>
<input id="marqueeToken" name="marqueeToken" type="password" required autocomplete="off"
 spellcheck="false" placeholder="mqr_…">
<p class="hint">${paired ? 'The token this bridge is paired with — it is how you prove the bridge is yours.' : 'Marquee → Settings → Integrations (or Security → API tokens) → new token, labelled “Stremio”.'}</p>`;

	const manualKeyInput = `
<label for="stremioAuthKey">Stremio auth key</label>
<input id="stremioAuthKey" name="stremioAuthKey" type="password" autocomplete="off" spellcheck="false">
${paired ? '<p class="hint">Leave it blank to keep the key this bridge already uses.</p>' : ''}
<p class="hint">In Stremio Web (<code class="inline">web.stremio.com</code>), run <code class="inline">JSON.parse(localStorage.getItem("profile")).auth.key</code> in the browser console.</p>`;

	const linkSection = linkSession
		? `<p><strong>Step 1:</strong> Approve this connection in Stremio (opens in a new tab):</p>
<a class="button" href="${escapeHtml(linkSession.link)}" target="_blank" rel="noopener noreferrer">Approve on Stremio (code ${escapeHtml(linkSession.code)})</a>
<p class="hint">After approving in Stremio, enter your Marquee API token below and click ${paired ? 'Save' : 'Connect'}.</p>`
		: '';

	const linkHidden = linkSession
		? `<input type="hidden" name="linkCode" value="${escapeHtml(linkSession.code)}">`
		: '';

	// Two “start a new bridge” sentences on one screen read as a stutter, and the rejected banner
	// has already given that advice.
	const bridge = `<p class="hint">${
		authFailedAt
			? ''
			: 'Pairing a different Marquee account needs a new bridge — a handle can only be changed by whoever holds its token. '
	}Bridge <code class="inline">${escapeHtml(handle)}</code></p>`;

	// One form, one token on paired handles: the submitting button names the action, and the token
	// field is the proof for all actions.
	const body = paired
		? `${rejected}${intro}${linkSection}
<form method="post">
${linkHidden}${token}
<details>
<summary>${linkSession ? 'Or paste a Stremio auth key manually' : 'Stremio auth key (optional)'}</summary>
${manualKeyInput}
</details>
<button type="submit">Save</button>
<button type="submit" class="secondary" formnovalidate name="action" value="start-link">${linkSession ? 'Generate a new Stremio code' : 'Authorize a new Stremio key'}</button>
<button type="submit" class="secondary" name="action" value="unpair">Disconnect this bridge</button>
</form>
${bridge}`
		: linkSession
			? `${intro}${linkSection}
<form method="post">
${linkHidden}${token}
<button type="submit">Connect</button>
<button type="submit" class="secondary" formnovalidate name="action" value="start-link">Generate a new Stremio code</button>
</form>
${bridge}`
			: `${intro}
<form method="post">
<input type="hidden" name="action" value="start-link">
<button type="submit">Authorize with Stremio</button>
</form>
<p class="hint">Creates a link to approve access in your Stremio account.</p>
<form method="post">
${token}
<details>
<summary>Or paste a Stremio auth key manually</summary>
${manualKeyInput}
</details>
<button type="submit" class="secondary">Connect</button>
</form>
${bridge}`;

	const title = paired ? (authFailedAt ? 'Bridge not saving' : 'Bridge paired') : 'Connect Stremio';

	return page(title, body, status);
}

export function renderResult(host: string, handle: string, options: { unpaired?: boolean } = {}) {
	const safeHandle = escapeHtml(handle);

	if (options.unpaired) {
		return page(
			'Disconnected',
			`<p>This bridge no longer holds your Marquee token or your Stremio auth key. Remove the
 addon from Stremio to stop it being called.</p>
<a class="button" href="/configure/${safeHandle}">Pair it again</a>`
		);
	}

	const safeHost = escapeHtml(host);

	return page(
		'Connected',
		`<p>Add the addon to Stremio. Actions you take there sync to your Marquee library
 automatically.</p>
<a class="button" href="stremio://${safeHost}/${safeHandle}/manifest.json">Install in Stremio</a>
<p class="hint">Or paste this manifest URL into Stremio's addon search:</p>
<code>https://${safeHost}/${safeHandle}/manifest.json</code>
<p class="hint">Keep this URL private — it is the only credential on the addon surface, and it is
 what proves the bridge is yours.</p>`
	);
}
