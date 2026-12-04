type ThemeMode = 'auto' | 'light' | 'dark';

const STORAGE_KEY = 'marquee:theme-mode';

function getSystemDark(): boolean {
	if (typeof window === 'undefined') return true;
	return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function getStoredMode(): ThemeMode {
	if (typeof window === 'undefined') return 'auto';
	try {
		const stored = localStorage.getItem(STORAGE_KEY);
		if (stored === 'light' || stored === 'dark' || stored === 'auto') return stored;
	} catch {
		// Private browsing or disabled storage — fall back to auto.
	}
	return 'auto';
}

class ThemeState {
	mode = $state<ThemeMode>(getStoredMode());
	#systemDark = $state(getSystemDark());
	isDark = $derived(this.mode === 'auto' ? this.#systemDark : this.mode === 'dark');

	constructor() {
		if (typeof window === 'undefined') return;
		const mq = window.matchMedia('(prefers-color-scheme: dark)');
		mq.addEventListener('change', (e) => {
			this.#systemDark = e.matches;
		});
	}

	set(mode: ThemeMode) {
		this.mode = mode;
		if (typeof window !== 'undefined') {
			try {
				localStorage.setItem(STORAGE_KEY, mode);
			} catch {
				// Ignore storage errors when quota/privacy blocks persistence.
			}
		}
	}
}

export const theme = new ThemeState();
