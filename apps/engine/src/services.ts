// Every service there is, and how a strategy's call reaches a tool of one. The engine calls them all
// alike and names none: what each may reach, sign and order it is lent here, and only for a tool that
// says it takes that secret.
import { MOMENT, SECONDS_IN } from "@sunshine/shared/fields";
import {
  granted,
  type Granted,
  type ServiceId,
  type ServiceSpec,
  type Specs,
  type Use,
} from "@sunshine/shared/services";
import type { Query, SignedOrderRequest } from "@sunshine/exchanges/request";
import type { Keys as Chosen } from "@sunshine/shared/requests";
import type { Door } from "./door.ts";
import type { Keys } from "./keys.ts";
import type { OrderTools, Wanted } from "./orders.ts";
import { okx } from "./services/okx.ts";
import type { Net, OnOrder, Service, Signs } from "./services/service.ts";
import { web } from "./services/web.ts";
import { Refused } from "./util.ts";

export const SERVICES: { readonly [K in ServiceId]: Service<Specs[K]> } = { okx, web };
/** One of them, whichever: its own types are let go of. */
export type AnyService = Pick<Service<ServiceSpec>, "title" | "reach"> & { signs: Signs | null };
export const serviceOf = (id: string): AnyService | null =>
  Object.hasOwn(SERVICES, id) ? SERVICES[id as ServiceId] : null;

/** Who calls: the keys it was given and its orders. */
export interface Caller {
  keys: Chosen;
  orders: OrderTools;
}
const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class Services {
  readonly #door: Door;
  readonly #keys: Keys;
  constructor(door: Door, keys: Keys) {
    this.#door = door;
    this.#keys = keys;
  }

  /** Runs the tool a strategy asks for. Raises Refused unless the owner approved it. */
  async use(use: Use, asked: unknown, given: unknown, caller: Caller): Promise<unknown> {
    const said = JSON.stringify(asked);
    const found = granted(use).find((g) => JSON.stringify(g.path) === said);
    if (found === undefined) throw new Refused(`它的 manifest 没有写要用 ${said}`);
    const { service, tool, spec, path } = found;
    const net = this.#door.for(service, SERVICES[service].reach);
    const read = spec.input.safeParse(whole(found, given, net.now()));
    if (!read.success)
      throw new Refused(
        `ctx.${path.join(".")}: ${read.error.issues.map((i) => i.message).join("; ")}`,
      );
    // Which one it is shows only now, so its types are let go of here and nowhere else: what it takes
    // was just held to its own schema.
    const tools = SERVICES[service].tools as unknown as Record<
      string,
      (input: unknown, on: unknown) => unknown
    >;
    const on = { ...net, ...this.#lent(found, net, caller) };
    const answer = await tools[tool]!(read.data, on);
    return spec.output.parse(answer);
  }

  /** What a tool may do with the secrets it names, which is all it gets of them: those the engine signs
   * with it signs with, and with those the owner signs with it may only ask for an order. */
  #lent({ service, auto, manual }: Granted, net: Net, { keys, orders }: Caller): object {
    const signer = (keyOf: (secret: string) => string | null) => ({
      sign: (secret: string, query: Query) => {
        if (!auto.includes(secret)) throw new Refused(`the engine does not sign with ${secret}`);
        return this.#keys.sign(keyOf(secret), query);
      },
    });
    const lent: Record<string, unknown> = {};
    if (auto.length)
      Object.assign(
        lent,
        signer((secret) => keys[secret] ?? null),
      );
    if (manual.length)
      lent.orders = {
        create: (wanted: Wanted) => {
          if (!manual.includes(wanted.secret))
            throw new Refused(`the owner signs no order with ${wanted.secret}`);
          return orders.create({ ...wanted, content: { ...wanted.content, service } });
        },
        on: (id: string, onOrder: OnOrder<ServiceSpec["secrets"]>) =>
          orders.on(id, (message, step, had) => {
            const send = (signed: unknown): Promise<unknown> => {
              if (message.type !== "signed") throw new Error("only what was just signed is sent");
              const { format } = serviceOf(service)!.signs!;
              const key = format.readSigner(step.request, signed, message.at);
              if (key === null) throw new Refused("签名的格式不对，没有发送");
              // readSigner held it to exactly this request and its signature.
              const { url, ...how } = signed as SignedOrderRequest;
              return step.send(key, () => net.fetch(url, how));
            };
            // Another key of the same account will do once the one it had is gone.
            const on = { ...net, ...signer((secret) => this.#keys.usable(had[secret] ?? null)) };
            return onOrder(message, { ...step, send }, on);
          }),
      };
    return lent;
  }
}

/** What the manifest fixed with what the code gave. One moment for all of it, or "{now-30d}" to "{now}"
 * would not be 30 days. */
function whole({ line, path }: Granted, given: unknown, now: Date): unknown {
  if (!("fixed" in line)) return given;
  const own = given ?? {};
  if (!object(own)) throw new Refused(`ctx.${path.join(".")}: parameters are an object`);
  for (const word of Object.keys(own))
    if (!line.free.includes(word))
      throw new Refused(`manifest 的 ${line.as} 没有写 ${word} 可以由代码填`);
  const fixed = Object.entries(line.fixed).map(([k, v]) => [k, filled(v, now)]);
  return { ...Object.fromEntries(fixed), ...own };
}
function filled(value: string | number, now: Date): string {
  const [moment, n, unit] = MOMENT.exec(String(value)) ?? [];
  if (moment === undefined) return String(value);
  const back = n === undefined ? 0 : Number(n) * SECONDS_IN[unit as keyof typeof SECONDS_IN];
  return String(now.getTime() - back * 1000);
}
