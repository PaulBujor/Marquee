/**
 * A short vibration each time the time-travel tape crosses an event. There is no preference to set:
 * the platform either exposes `navigator.vibrate` (Android) or it doesn't (iOS), and the tick is
 * floored so a fast scrub can't buzz continuously.
 */
const PULSE_MS = 10;
const MIN_GAP_MS = 40;

const supported = typeof navigator !== 'undefined' && 'vibrate' in navigator;
let lastAt = 0;

export const haptics = {
	/** Pulse once, at most every `MIN_GAP_MS`, and only where the platform supports it. */
	tick(): void {
		if (!supported) return;
		const now = Date.now();
		if (now - lastAt < MIN_GAP_MS) return;
		lastAt = now;
		navigator.vibrate(PULSE_MS);
	}
};
