import type { OrderRecord } from "@sunshine/shared/records";
import type { Envelope, Locked } from "@sunshine/shared/requests";
import type { KeysPage, RequestState } from "@sunshine/shared/views";

// Fixed when the page is built: nothing it loads can send it elsewhere.
export const CONSOLE = import.meta.env.VITE_CONSOLE_ORIGIN as string;
export const RP_ID = import.meta.env.VITE_RP_ID as string;

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(CONSOLE + path, {
    credentials: "include",
    signal: AbortSignal.timeout(10_000),
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  }).catch(() => {
    throw new ApiError(0, "连不上服务，请检查网络");
  });
  const v = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new ApiError(r.status, v.error ?? `服务出错了（${r.status}）`);
  return v;
}
export const me = async (): Promise<{ role: string; ahead: number }> => {
  const before = Date.now();
  const r = await call<{ role: string; now: string }>("/api/me");
  // How far the server's clock is ahead of this phone's; the exchange allows 30 seconds.
  return { role: r.role, ahead: Date.parse(r.now) - (before + Date.now()) / 2 };
};
export const order = (id: string) =>
  call<{ order: OrderRecord; seal_key: string }>(`/api/orders/${encodeURIComponent(id)}`);
export const library = () => call<KeysPage>("/api/keys");
export const lockedKey = (id: string) => call<Locked>(`/api/keys/${encodeURIComponent(id)}/locked`);
/** Hands it in and waits for what the engine says to it. */
export async function settle(e: Envelope): Promise<RequestState> {
  let r = await call<RequestState>("/api/requests", e);
  while (r.state === "waiting") {
    await new Promise((done) => setTimeout(done, 500));
    r = await call<RequestState>(`/api/requests/${e.request.id}`).catch(() => r);
  }
  return r;
}
