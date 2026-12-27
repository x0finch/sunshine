// How the engine does what packages/shared/src/capabilities.ts says that a strategy may be permitted.
// Every capability has the same three: what may be granted, who does it, and the methods a strategy
// calls. Nothing here is reached that its manifest does not grant.
import type { ExchangeKey, SignedOrderRequest, SubmitResult } from "@sunshine/exchanges/request";
import { okx, type Trading } from "@sunshine/exchanges/trading";
import {
  EXCHANGE,
  methodsOf,
  WEB,
  type Capability as Said,
  type CapabilityId,
  type Exchange as Access,
  type Method,
  type Permissions,
  type Scopes,
  type Sites,
} from "@sunshine/shared/capabilities";
import { Exchange, type Web } from "./client.ts";
import { Refused } from "./util.ts";

interface Use<Scope> {
  scope: Scope;
  /** Where the method is under the capability. */
  path: string[];
  /** The strategy's own read-only key, opened only when a read needs it. */
  openKey: () => Promise<ExchangeKey | null>;
}
interface Direct {
  input: Method["input"];
  needsApproval: false;
  execute(input: any[], use: Use<any>): Promise<unknown>;
}
export interface Approved {
  input: Method["input"];
  needsApproval: true;
  /** Runs only once the owner has signed, with exactly what they signed. */
  execute(signed: SignedOrderRequest): Promise<SubmitResult>;
}
export interface Capability {
  scope: Said<any>["scope"];
  client: Exchange | Web;
  methods: Record<string, Direct | Approved>;
}
export type Capabilities = ReadonlyMap<string, Capability>;

/** Every exchange is one the same way. */
const exchange = (client: Exchange): Capability => ({
  scope: EXCHANGE.scope,
  client,
  methods: {
    get: {
      ...EXCHANGE.methods.get,
      async execute([path, query], { scope, openKey }: Use<Access>) {
        const own = client.isPrivate(path);
        const needs = own ? "account" : "market";
        // The platform's own key for it to look orders up with is not the strategy's to use.
        if (!scope.access.includes(needs))
          throw new Refused(
            `它没有声明要${own ? "看账户" : "读行情"}（permissions.${client.id}.access 里没有 ${needs}），不能读 ${path}`,
          );
        return client.read({ path, query }, own ? await openKey() : null);
      },
    },
    propose: {
      ...EXCHANGE.methods.propose,
      execute: (signed: SignedOrderRequest) => client.submit(signed),
    },
  },
});

const web = (client: Web): Capability => ({
  scope: WEB.scope,
  client,
  methods: {
    get: {
      ...WEB.methods.get,
      execute: ([query], { scope, path }: Use<Sites>) =>
        client.read(path[0]!, scope[path[0]!]!, query),
    },
  },
});

export function capabilitiesFor(
  connect: (id: string, trading: Trading) => Exchange,
  sites: Web,
): Capabilities {
  const all: Record<CapabilityId, Capability> = {
    okx: exchange(connect("okx", okx)),
    web: web(sites),
  };
  return new Map(Object.entries(all));
}

/** The client behind one that trades, for the steps before and after the owner's signature. */
export function exchangeOf(capabilities: Capabilities, id: string): Exchange | null {
  const client = capabilities.get(id)?.client;
  return client instanceof Exchange ? client : null;
}

/** The method a strategy asks for and what it gives to it. Raises Refused unless it was granted. */
export function asked(
  permissions: Permissions,
  path: unknown,
  given: unknown,
): { method: Method; input: unknown[] } {
  const said = JSON.stringify(path);
  const method = methodsOf(permissions).find((m) => JSON.stringify(m.path) === said);
  if (method === undefined) throw new Refused(`它的 manifest 没有写要用 ${said}`);
  const read = method.input.safeParse(given);
  if (!read.success)
    throw new Refused(
      `ctx.${method.path.join(".")}: ${read.error.issues.map((i) => i.message).join("; ")}`,
    );
  return { method, input: read.data };
}

/** Runs one that needs no approval. */
export async function runDirect(
  capabilities: Capabilities,
  permissions: Permissions,
  { path: [id, ...path] }: Method,
  input: unknown[],
  openKey: Use<unknown>["openKey"],
): Promise<unknown> {
  const method = capabilities.get(id!)!.methods[path.at(-1)!]!;
  if (method.needsApproval) throw new Error(`${id} ${path.join(".")} needs the owner's signature`);
  return method.execute(input, { scope: permissions[id as keyof Scopes], path, openKey });
}
/** Runs the one that needed it, with what the owner signed. */
export async function runSigned(
  capabilities: Capabilities,
  id: string,
  signed: SignedOrderRequest,
): Promise<SubmitResult> {
  const method = Object.values(capabilities.get(id)!.methods).find((m) => m.needsApproval);
  if (!method) throw new Error(`${id} takes no signature`);
  return method.execute(signed);
}
