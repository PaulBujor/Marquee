import { beforeEach, describe, expect, it, vi } from 'vitest';

const { gotoMock, reportClientErrorMock } = vi.hoisted(() => ({
	gotoMock: vi.fn(),
	reportClientErrorMock: vi.fn()
}));

vi.mock('$app/navigation', () => ({ goto: gotoMock }));
vi.mock('./report-error.js', () => ({ reportClientError: reportClientErrorMock }));

import { navigate } from './navigate';

describe('navigate', () => {
	beforeEach(() => {
		gotoMock.mockReset();
		reportClientErrorMock.mockReset();
	});

	it('silently ignores AbortError rejections from superseded navigations', async () => {
		const err = new Error('navigation aborted');
		err.name = 'AbortError';
		gotoMock.mockRejectedValueOnce(err);

		await navigate('/search?q=secret');
		expect(reportClientErrorMock).not.toHaveBeenCalled();
	});

	it('strips query string and fragment when reporting unexpected navigation errors', async () => {
		gotoMock.mockRejectedValueOnce(new Error('network failure'));

		await navigate('/search?q=token#frag');

		expect(reportClientErrorMock).toHaveBeenCalledTimes(1);
		expect(reportClientErrorMock).toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'network failure',
				source: 'navigate',
				url: '/search'
			})
		);
	});
});
