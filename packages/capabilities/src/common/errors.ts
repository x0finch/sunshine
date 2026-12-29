/** Said to the package, or by it, as it is. */
export class Refused extends Error {}
/** The place a key is for does not take it any more. */
export class KeyRefused extends Refused {}
/** Nothing usable came back; what became of the request is unknown. */
export class NoAnswer extends Error {}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
