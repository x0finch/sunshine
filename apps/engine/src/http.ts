// The one way the engine asks an exchange, or another source of figures, for anything.
import { nameOf, NoAnswer } from "./util.ts";

export type Http = (url: string, init?: BunFetchRequestInit) => Promise<Response>;

// OKX answers a client it does not know with 403.
const AGENT = { "user-agent": "Mozilla/5.0 (compatible; sunshine)" };

export interface Asking {
  /** Whom it asks, as an error says it. */
  of: string;
  seconds: number;
  stop: AbortSignal;
  how?: BunFetchRequestInit;
}
/** Asks once. Raises NoAnswer when nothing readable came back, whatever became of the request. */
export async function ask(
  http: Http,
  url: string,
  { of, seconds, stop, how = {} }: Asking,
): Promise<unknown> {
  try {
    const r = await http(url, {
      ...how,
      headers: { ...AGENT, ...(how.headers as Record<string, string>) },
      redirect: "manual",
      signal: AbortSignal.any([stop, AbortSignal.timeout(seconds * 1000)]),
    });
    if (r.status >= 500) throw new NoAnswer(`${r.status} from ${of}`);
    return await r.json();
  } catch (e) {
    if (e instanceof NoAnswer) throw e;
    throw new NoAnswer(`${nameOf(e)} from ${of}`);
  }
}
