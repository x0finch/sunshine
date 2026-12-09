// The console's calls for agent identities. Each needs the human's session; none needs a
// passkey, because an identity by itself moves nothing: whatever an agent proposes or asks
// for still waits for a passkey approval.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { createIdentity, listIdentities, renewToken, revokeIdentity } from "./agents.ts";
import { auth } from "./auth.ts";

async function human(): Promise<string> {
  const session = await auth().api.getSession({ headers: getRequestHeaders() });
  if (!session) throw new Error("登录已失效，请重新登录");
  return session.user.id;
}

const idOf = (id: string) => {
  if (!/^agt_[0-9a-f]{24}$/.test(id)) throw new Error("Agent ID 格式不对");
  return id;
};

export const listAgents = createServerFn({ method: "GET" }).handler(async () => {
  await human();
  return listIdentities();
});

export const createAgent = createServerFn({ method: "POST" })
  .validator((input: { name: string; scopes: string[]; days: number }) => input)
  .handler(async ({ data }) => createIdentity(await human(), data));

export const renewAgent = createServerFn({ method: "POST" })
  .validator(idOf)
  .handler(async ({ data }) => renewToken(await human(), data));

export const revokeAgent = createServerFn({ method: "POST" })
  .validator(idOf)
  .handler(async ({ data }) => revokeIdentity(await human(), data));
