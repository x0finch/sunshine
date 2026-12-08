// The web never reaches the item store: pending items and approvals pass through the engine's
// control interface, and the signing machine verifies the approval itself.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { auth } from "./auth.ts";

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface PendingItem {
  id: string;
  body: { [key: string]: Json };
  submittedAt: string;
}

export interface Assertion {
  credentialId: string;
  authenticatorData: string;
  clientDataJson: string;
  signature: string;
}

async function signedIn(): Promise<void> {
  const session = await auth().api.getSession({ headers: getRequestHeaders() });
  if (!session) throw new Error("signed out");
}

async function engine(path: string, init: RequestInit = {}): Promise<Response> {
  const base = process.env.ENGINE_URL;
  const token = process.env.ENGINE_CONTROL_TOKEN;
  if (!base || !token) throw new Error("ENGINE_URL and ENGINE_CONTROL_TOKEN must be set");
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return fetch(new URL(path, base), {
    ...init,
    headers,
    signal: AbortSignal.timeout(5000),
  });
}

export const listPending = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  const r = await engine("/v1/items/pending");
  if (!r.ok) throw new Error(`engine answered ${r.status}`);
  return (await r.json()) as PendingItem[];
});

export const getPending = createServerFn({ method: "GET" })
  .validator((id: string) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("bad item id");
    return id;
  })
  .handler(async ({ data }) => {
    await signedIn();
    const r = await engine(`/v1/items/pending/${data}`);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`engine answered ${r.status}`);
    return (await r.json()) as PendingItem;
  });

export const submitApproval = createServerFn({ method: "POST" })
  .validator((input: { item: string; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    const r = await engine("/v1/approvals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!r.ok) throw new Error(`engine answered ${r.status}`);
  });

export const currentUser = createServerFn({ method: "GET" }).handler(async () => {
  const session = await auth().api.getSession({ headers: getRequestHeaders() });
  return session ? { email: session.user.email } : null;
});
