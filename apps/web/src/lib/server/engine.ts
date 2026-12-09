// The web never reaches the item store: pending items and approvals pass through the engine's
// control interface, and the signing machine verifies the approval itself.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { identityNames } from "./agents.ts";
import type { Json } from "../json.ts";
import { auth } from "./auth.ts";
import { engine } from "./engine-http.ts";
import {
  gatherAgentStrategies,
  gatherAgentStrategy,
  gatherEnableRequests,
  gatherReview,
} from "./manifests.ts";

export type { Json } from "../json.ts";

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

/** The recipients' public keys; only ciphertext made with them ever reaches this server. */
export const intakeKeys = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  const signer = process.env.SIGNER_INTAKE_PUBLIC_KEY;
  const supervisor = process.env.SUPERVISOR_INTAKE_PUBLIC_KEY;
  if (!signer || !supervisor) throw new Error("intake public keys are not configured");
  return { signer, supervisor };
});

export const submitKeys = createServerFn({ method: "POST" })
  .validator((input: { request: { [key: string]: Json }; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    const r = await engine("/v1/keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!r.ok) throw new Error(`engine answered ${r.status}`);
  });

export const listStrategies = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  const r = await engine("/v1/strategies");
  if (!r.ok) throw new Error(`engine answered ${r.status}`);
  return (await r.json()) as { [key: string]: Json }[];
});

async function post(path: string, data: unknown): Promise<void> {
  const r = await engine(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!r.ok) {
    const detail = ((await r.json().catch(() => null)) as { error?: string } | null)?.error;
    throw new Error(detail ?? `engine answered ${r.status}`);
  }
}

export const saveStrategy = createServerFn({ method: "POST" })
  .validator((input: { [key: string]: Json }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await post("/v1/strategies", data);
  });

export const submitRegistration = createServerFn({ method: "POST" })
  .validator((input: { registration: { [key: string]: Json }; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await post("/v1/registrations", data);
  });

const read = (path: string) => engine(path);

/** Versions agents asked to have enabled. The list alone does nothing; a passkey does. */
export const listEnableRequests = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return gatherEnableRequests(read, await identityNames());
});

/** One manifest version with all it names, for the browser to check and show. */
export const getReview = createServerFn({ method: "GET" })
  .validator((hash: string) => {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("bad manifest hash");
    return hash;
  })
  .handler(async ({ data }) => {
    await signedIn();
    const input = await gatherReview(read, data);
    if (input === null) return null;
    const by = input.manifest.submittedBy;
    return { input, agentName: (await identityNames())[by] ?? null };
  });

export const listAgentStrategies = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return gatherAgentStrategies(read, await identityNames());
});

export const getAgentStrategy = createServerFn({ method: "GET" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    await signedIn();
    return gatherAgentStrategy(read, await identityNames(), data);
  });
