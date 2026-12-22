import type { Board, KeysPage, People, StrategyPage, VersionPage } from "@sunshine/shared/views";
import type { RequestState } from "@sunshine/shared/views";
import type { LogLine, NoticeRecord, OrderRecord, Transition } from "@sunshine/shared/records";
import { startAuthentication } from "@simplewebauthn/browser";
import {
  challengeText,
  needsPasskey,
  REQUEST_SECONDS,
  type Assertion,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { queryOptions, useQuery } from "@tanstack/react-query";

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
  rp_id: string;
  sign_origin: string;
  now: string;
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
  board: get<Board>("board"),
  orders: (strategy?: string) =>
    get<OrderRecord[]>(strategy ? `orders?strategy=${encodeURIComponent(strategy)}` : "orders"),
  order: (id: string) => get<{ order: OrderRecord; steps: Transition[] }>("orders", id),
  strategy: (id: string, days: number) => get<StrategyPage>("strategies", `${id}?days=${days}`),
  version: (id: string) => get<VersionPage>("versions", encodeURIComponent(id)),
  notices: get<NoticeRecord[]>("notices"),
  logs: (id: string) => get<LogLine[]>("logs", id),
  people: get<People>("people"),
  keys: get<KeysPage>("keys"),
};
export const useMe = (): Me | undefined => useQuery(queries.me).data;
export const useOwner = (): boolean => useMe()?.role === "owner";

/** What the owner asks for, before it has an id and a deadline. */
export type Wish = OwnerRequest extends infer R
  ? R extends OwnerRequest
    ? Omit<R, "id" | "expires_at">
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
    expires_at: new Date(Date.now() + REQUEST_SECONDS * 1000).toISOString(),
  } as OwnerRequest;
  return {
    request,
    assertion: needsPasskey(request.kind)
      ? await assertion(await challengeText(request), me.rp_id)
      : null,
    sealed: null,
    locked: null,
  };
}

export async function send(
  signed: Awaited<ReturnType<typeof sign>>,
  waiting: (r: RequestState) => void,
): Promise<RequestState> {
  let r = await post<RequestState>("/api/requests", signed);
  while (r.state === "waiting") {
    waiting(r);
    await new Promise((done) => setTimeout(done, 700));
    r = { ...r, ...(await call<RequestState>(`/api/requests/${r.id}`).catch(() => ({}))) };
  }
  return r;
}
