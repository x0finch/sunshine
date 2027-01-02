import type {
  Board,
  KeysPage,
  OrderPage,
  Funds,
  People,
  Metrics,
  Phones,
  StrategyPage,
  VersionPage,
} from "@sunshine/shared/views";
import type { RequestState } from "@sunshine/shared/views";
import type {
  LogLine,
  NoticeRecord,
  OrderRecord,
  RunRecord,
  RunsPage,
} from "@sunshine/shared/records";
import { startAuthentication } from "@simplewebauthn/browser";
import {
  challengeText,
  needsPasskey,
  secondsFor,
  type Assertion,
  type Envelope,
  type Locked,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { LOOKS } from "@sunshine/shared/link";
import { infiniteQueryOptions, queryOptions, useQuery } from "@tanstack/react-query";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new ApiError(0, "连不上服务，请检查网络");
  });
  const value = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new ApiError(r.status, value.error ?? `服务出错了（${r.status}）`);
  return value;
}
export const post = <T>(path: string, body: unknown = {}): Promise<T> => call<T>(path, body);

export interface Me {
  role: "owner" | "viewer" | "anyone";
  name: string;
  setup: boolean;
  rpId: string;
  origin: string;
  now: string;
}
/** When an open page last had the engine asked how its strategies stand. */
let engineAsked = 0;
function engineIsDue(): boolean {
  if (Date.now() - engineAsked < LOOKS.askAfterMs) return false;
  engineAsked = Date.now();
  return true;
}
const get = <T>(...path: string[]) =>
  queryOptions({ queryKey: path, queryFn: () => call<T>(`/api/${path.join("/")}`) });

export const queries = {
  me: queryOptions({
    queryKey: ["me"],
    queryFn: () => call<Me>("/api/me"),
    refetchInterval: 60_000,
    staleTime: 30_000,
  }),
  // Once a minute the engine is asked too, which says figures seldom while nobody looks.
  board: queryOptions({
    queryKey: ["board"],
    queryFn: () => call<Board>(engineIsDue() ? "/api/board?fresh=1" : "/api/board"),
  }),
  // A day ends by the clock of who reads it.
  funds: queryOptions({
    queryKey: ["funds"],
    queryFn: () => call<Funds>(`/api/funds?offset=${-new Date().getTimezoneOffset()}`),
    refetchInterval: 60_000,
    staleTime: 30_000,
  }),
  orders: (strategy?: string) =>
    get<OrderRecord[]>(strategy ? `orders?strategy=${encodeURIComponent(strategy)}` : "orders"),
  order: (id: string) => get<OrderPage>("orders", id),
  strategy: (id: string) => get<StrategyPage>("strategies", id),
  // One point an hour, looked for among all of them: nothing to ask for every three seconds.
  metrics: (id: string, days: number) =>
    queryOptions({
      ...get<Metrics>("strategies", id, `metrics?days=${days}`),
      refetchInterval: 300_000,
      staleTime: 30_000,
    }),
  // Every value of a figure that holds no number, of the last days.
  points: (id: string, field: string, days: number) =>
    queryOptions({
      ...get<{ at: string; value: unknown }[]>(
        "strategies",
        id,
        `points?field=${encodeURIComponent(field)}&days=${days}`,
      ),
      staleTime: 30_000,
    }),
  reviewed: get<Board["versions"]>("versions"),
  /** A version's page.html. A version never changes. */
  html: (id: string) =>
    queryOptions({
      ...get<{ html: string | null }>("versions", encodeURIComponent(id), "page"),
      refetchInterval: false,
      staleTime: Infinity,
    }),
  version: (id: string) => get<VersionPage>("versions", encodeURIComponent(id)),
  notices: get<NoticeRecord[]>("notices"),
  logs: (id: string) => get<LogLine[]>("logs", id),
  /** A strategy's runs, a page at a time as one scrolls down. */
  runs: (id: string) =>
    infiniteQueryOptions({
      queryKey: ["runs", id],
      queryFn: ({ pageParam }) =>
        call<RunsPage>(
          `/api/strategies/${encodeURIComponent(id)}/runs${pageParam ? `?before=${pageParam}` : ""}`,
        ),
      initialPageParam: 0,
      getNextPageParam: (page) => page.next ?? undefined,
      // A run is written at every call; every page read is read again, so seldom.
      refetchInterval: 30_000,
    }),
  /** When a strategy last ran: the first of its runs, on a key of its own. */
  latestRun: (id: string) =>
    queryOptions({
      ...get<RunsPage>("strategies", id, "runs"),
      select: (page) => page.runs[0]?.at,
      refetchInterval: 15_000,
    }),
  /** One run with its steps, which never change. */
  run: (id: number) =>
    queryOptions({
      ...get<RunRecord>("runs", String(id)),
      refetchInterval: false,
      staleTime: Infinity,
    }),
  people: get<People>("people"),
  keys: get<KeysPage>("keys"),
  phones: get<Phones>("phones"),
};
export const useMe = (): Me | undefined => useQuery(queries.me).data;
export const useOwner = (): boolean => useMe()?.role === "owner";

export const lockedKey = (id: string) => call<Locked>(`/api/keys/${encodeURIComponent(id)}/locked`);
/** How far the server's clock is ahead of this device's; an exchange allows 30 seconds. */
export async function clockAhead(): Promise<number> {
  const before = Date.now();
  const { now } = await call<Me>("/api/me");
  return Date.parse(now) - (before + Date.now()) / 2;
}
export const readOrder = (id: string) => call<OrderPage>(`/api/orders/${encodeURIComponent(id)}`);

/** What the owner asks for, before it has an id and a deadline. */
export type Wish = OwnerRequest extends infer R
  ? R extends OwnerRequest
    ? Omit<R, "id" | "expiresAt">
    : never
  : never;

export async function assertion(challenge: string, rpId: string): Promise<Assertion> {
  const r = await startAuthentication({
    optionsJSON: { challenge, rpId, userVerification: "required", timeout: 60_000 },
  });
  return {
    credentialId: r.id,
    authenticatorData: r.response.authenticatorData,
    clientDataJson: r.response.clientDataJSON,
    signature: r.response.signature,
  };
}

/** The request with the owner's passkey over exactly it, when its kind needs one. */
export async function sign(wish: Wish, me: Me) {
  const request = {
    ...wish,
    id: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + secondsFor(wish.kind) * 1000).toISOString(),
  } as OwnerRequest;
  return {
    request,
    assertion: needsPasskey(request.kind)
      ? await assertion(await challengeText(request), me.rpId)
      : null,
    sealed: null,
    locked: null,
  };
}

export async function send(signed: Envelope): Promise<RequestState> {
  let r = await post<RequestState>("/api/requests", signed);
  while (r.state === "waiting") {
    await new Promise((done) => setTimeout(done, 700));
    r = { ...r, ...(await call<RequestState>(`/api/requests/${r.id}`).catch(() => ({}))) };
  }
  return r;
}
