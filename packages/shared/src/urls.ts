import type { Query } from "./exchange.ts";

/** Where a query goes, by the exchange's own list of hosts. */
export function urlOf(hosts: Record<string, string>, { path, query }: Query): string {
  const host = Object.entries(hosts).find(([start]) => path.startsWith(start))?.[1];
  if (host === undefined) throw new Error(`no host for ${path}`);
  const words = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
  return host + path + (words.size ? `?${words.toString()}` : "");
}
