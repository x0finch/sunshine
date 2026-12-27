// How the engine does what packages/shared/src/capabilities.ts says that a strategy may be permitted.
// Nothing here is reached that its manifest does not grant. The rest of the engine knows a capability
// by its name alone: which exchange is behind one, and how it is talked to, is said here only.
import {
  methodsOf,
  type CapabilityId,
  type Exchange,
  type Method,
  type Permissions,
  type Scopes,
  type Sites,
} from "@sunshine/shared/capabilities";
import type {
  KeyInfo,
  OrderRequest,
  OrderStatus,
  OrderSummary,
  SignedOrderRequest,
  SignedQuery,
  SubmitResult,
  ExchangeKey,
} from "@sunshine/exchanges/request";
import { okx, plain, type Trading } from "@sunshine/exchanges/trading";
import { Refused } from "./util.ts";
import { Client, type Web } from "./client.ts";

/** The strategy's own read-only key, opened only when a read needs it. */
type OpenKey = () => Promise<ExchangeKey | null>;
interface Use<Scope> {
  scope: Scope;
  /** Where the method is under the capability. */
  path: string[];
  openKey: OpenKey;
}
type Direct = (input: any[], use: Use<any>) => Promise<unknown>;

export interface Written {
  request: OrderRequest;
  /** What it comes to, which the request does not say. */
  estimate: [label: string, words: string][];
  /** What the position becomes. */
  position: string;
}
/** What needs the owner's signature, step by step. orders.ts decides which step is next. */
export interface Approved {
  /** Seconds a signature stays valid. */
  seconds: number;
  /** Raises Refused when it cannot be done exactly as it is meant. */
  write(
    kind: "open" | "close",
    order: Record<string, unknown>,
    id: string,
    key: ExchangeKey | null,
  ): Promise<Written>;
  /** What the position becomes. Raises when the order would do more than close it. */
  closes(request: OrderRequest, key: ExchangeKey | null): Promise<string>;
  /** What the request says; null when any of it is not understood. */
  summary(request: OrderRequest): OrderSummary | null;
  /** The id of the key that signed; null unless it is exactly this request. */
  signer(request: OrderRequest, signed: unknown, at: string): string | null;
  /** Once, with exactly what the owner signed. Raises NoAnswer when it may have arrived. */
  send(signed: SignedOrderRequest): Promise<SubmitResult>;
  lookup(request: OrderRequest, key: ExchangeKey | null): Promise<OrderStatus>;
}
/** The owner's keys that open it. */
export interface Keyed {
  /** What the owner knows it by. */
  name: string;
  /** Days without use after which a key that is bound to no IP is stopped. */
  idleDays: number;
  /** The id of a key as it was typed; null when it is not of the right form. */
  idOf(key: unknown): string | null;
  /** Whose it is and what it may do, asked with the key itself. */
  about(key: ExchangeKey): Promise<KeyInfo>;
  /** The id of the key that signed that question on the phone; null unless it is exactly that one. */
  signer(signed: unknown, at: string): string | null;
  /** The same asked with what the phone signed. */
  answer(signed: SignedQuery): Promise<KeyInfo>;
}
export interface Capability {
  /** What runs at once, each by the last word of its path. */
  direct: Record<string, Direct>;
  approved: Approved | null;
  keyed: Keyed | null;
}
export type Capabilities = ReadonlyMap<string, Capability>;

/** Every exchange is one the same way. */
function exchange(id: string, client: Client, trading: Trading): Capability {
  const closes: Approved["closes"] = async (request, key) => {
    const change = trading.calculatePositionChange(request);
    const answer = await client.fetchQuery(trading.buildPositionQuery(request), key);
    const held = trading.parsePosition(request, answer);
    if (held === null) throw new Refused("读不到现在的持仓");
    if (
      held.isZero() ||
      change.isZero() ||
      held.gt(0) === change.gt(0) ||
      change.abs().gt(held.abs())
    )
      throw new Refused(`平仓数量超过了现在的持仓（${plain(held)}）`);
    return `${plain(held)} → ${plain(held.plus(change))}`;
  };
  const get = async ([path, query]: any[], { scope, openKey }: Use<Exchange>): Promise<unknown> => {
    const own = client.isPrivate(path);
    const needs = own ? "account" : "market";
    // The platform's own key for it to look orders up with is not the strategy's to use.
    if (!scope.access.includes(needs))
      throw new Refused(
        `它没有声明要${own ? "看账户" : "读行情"}（permissions.${id}.access 里没有 ${needs}），不能读 ${path}`,
      );
    return trading.parseRead(
      await client.fetchQuery({ path, query }, own ? await openKey() : null),
    );
  };
  return {
    direct: { get },
    approved: {
      seconds: trading.signatureSeconds,
      async write(kind, order, orderId, key) {
        const intent = { kind, order };
        const data: Record<string, unknown> = {};
        for (const [name, query] of Object.entries(trading.buildPreTradeQueries(intent)))
          data[name] = await client.fetchQuery(query, key);
        const request = trading.buildOrderRequest(intent, orderId, data);
        const estimate = trading.estimateOrder(request, data);
        const position = kind === "close" ? await closes(request, key) : "开仓";
        return { request, estimate, position };
      },
      closes,
      summary: (request) => trading.summarizeOrder(request),
      signer: (request, signed, at) => trading.readSigner(request, signed, at),
      send: async (signed) => trading.parseSubmitResult(await client.submitOrder(signed)),
      lookup: async (request, key) =>
        trading.parseOrderStatus(
          await client.fetchQuery(trading.buildOrderStatusQuery(request), key),
        ),
    },
    keyed: {
      name: trading.name,
      idleDays: trading.idleDays,
      idOf(key) {
        const given = Object.keys((key ?? {}) as ExchangeKey)
          .sort()
          .join();
        const wanted = trading.keyFields
          .map((f) => f.name)
          .sort()
          .join();
        return given === wanted ? (key as ExchangeKey).key! : null;
      },
      about: async (key) =>
        trading.parseKeyInfo(await client.fetchQuery(trading.buildKeyInfoQuery(), key)),
      signer: (signed, at) => trading.readSigner(trading.buildKeyInfoQuery(), signed, at),
      answer: async (signed) => trading.parseKeyInfo(await client.fetchSigned(signed)),
    },
  };
}

export function capabilitiesFor(
  connect: (id: string, trading: Trading) => Client,
  web: Web,
): Capabilities {
  const site: Direct = ([query], { scope, path }: Use<Sites>) =>
    web.read(path[0]!, scope[path[0]!]!, query);
  const all: Record<CapabilityId, Capability> = {
    okx: exchange("okx", connect("okx", okx), okx),
    web: { direct: { get: site }, approved: null, keyed: null },
  };
  return new Map(Object.entries(all));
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
export function direct(
  capabilities: Capabilities,
  permissions: Permissions,
  { path: [id, ...path] }: Method,
  input: unknown[],
  openKey: OpenKey,
): Promise<unknown> {
  const scope = permissions[id as keyof Scopes];
  return capabilities.get(id!)!.direct[path.at(-1)!]!(input, { scope, path, openKey });
}
