import { vi } from 'vitest';

/**
 * The slice of a service binding the bridge uses — `fetch` — recording every request so a call can
 * be proved to have gone through the binding rather than the public network.
 */
export function fakeFetcher(): {
	fetcher: Fetcher;
	calls: { url: string; init?: RequestInit }[];
	fetch: ReturnType<typeof vi.fn>;
	/** What the binding answers from now on. A test that expects no call needs to set nothing. */
	answers(next: (url: URL, init?: RequestInit) => Response | Promise<Response>): void;
} {
	const calls: { url: string; init?: RequestInit }[] = [];
	let answer: (url: URL, init?: RequestInit) => Response | Promise<Response> = () =>
		Response.json({});

	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		calls.push({ url, init });
		return answer(new URL(url), init);
	});

	// SAFETY: nothing in src/ reaches any other member of a Fetcher.
	const fetcher = { fetch } as unknown as Fetcher;

	return {
		fetcher,
		calls,
		fetch,
		answers(next) {
			answer = next;
		}
	};
}
