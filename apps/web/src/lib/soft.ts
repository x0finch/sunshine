/**
 * A block of a page that may fail on its own: null when it could not be read, so
 * only that block says so and the rest of the page stays.
 */
export const soft = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

/** Figures older than this turn to the secondary colour and show their age. */
export const STALE_SECS = 60;
