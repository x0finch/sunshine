// How a strategy's call reaches a tool of a capability. The engine calls them all
// alike and names none: what each may reach, sign and order it is lent here, and only for a tool that
// says it takes that secret.
import { signerOf, type Query, type SignedOrderRequest } from "@sunshine/capabilities/sign";
import {
  fillOf,
  MOMENT,
  SECONDS_IN,
  capabilityOf,
  type AnyCapability,
  type Ended,
  type Net,
  type OnOrder,
  type Secrets,
} from "@sunshine/capabilities/tools";
import type { Keys as Chosen } from "@sunshine/shared/requests";
import { granted, type Granted, type Use } from "@sunshine/strategy/use";
import type { Door } from "./door.ts";
import type { Keys } from "../keys/keys.ts";
import type { OrderTools, Wanted } from "../orders/orders.ts";
import { Refused } from "../util.ts";

/** Who calls: the keys it was given and its orders. */
export interface Caller {
  keys: Chosen;
  orders: OrderTools;
}
const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class Capabilities {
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
    const { tool, path } = found;
    const capability: AnyCapability = capabilityOf(found.capability)!;
    const net = this.#door.for(found.capability, capability.origins);
    const read = tool.inputSchema.safeParse(whole(found, given, net.now()));
    if (!read.success)
      throw new Refused(
        `ctx.${path.join(".")}: ${read.error.issues.map((i) => i.message).join("; ")}`,
      );
    const on = this.#lend(found, net, caller);
    // Which one it is shows only now, so its types are let go of here and nowhere else: what it takes
    // was just held to its own schema.
    const answer = await tool.call(read.data as never, on as never);
    const gave = tool.outputSchema.safeParse(answer);
    // A fault of the capability, not of the strategy that called it.
    if (!gave.success) throw new Error(`${path.join(".")} gave what its own schema does not take`);
    return gave.data;
  }

  /** What a tool may do with the secrets it names, which is all it gets of them: those the engine signs
   * with it signs with, and with those the owner signs with it may only ask for an order. */
  #lend(found: Granted, net: Net, { keys, orders }: Caller): object {
    const { capability, auto, manual } = found;
    const signer = (keyOf: (secret: string) => string | null) => (secret: string, query: Query) => {
      if (!auto.includes(secret)) throw new Refused(`the engine does not sign with ${secret}`);
      return this.#keys.sign(keyOf(secret), query);
    };
    const create = (wanted: Wanted): Promise<string> => {
      if (!manual.includes(wanted.secret))
        throw new Refused(`the owner signs no order with ${wanted.secret}`);
      return orders.create({ ...wanted, content: { ...wanted.content, capability } });
    };
    const on = (id: string, onOrder: OnOrder<Secrets>): void => {
      if (!manual.length) throw new Refused("this tool follows no order");
      orders.on(id, (message, step, had) => {
        const format = signerOf(capability);
        if (format === null) throw new Refused(`${capability} has no signer`);
        const send = (signed: unknown): Promise<unknown> => {
          if (message.type !== "signed") throw new Error("only what was just signed is sent");
          const key = format.readSigner(step.request, signed, message.at);
          if (key === null) throw new Refused("签名的格式不对，没有发送");
          // readSigner held it to exactly this request and its signature.
          const { url, ...how } = signed as SignedOrderRequest;
          return step.send(key, () => net.fetch(url, how));
        };
        // How a fill reads is the same for every exchange, once its request is read.
        const end = (ended: Ended): void => {
          const summary = ended.result === "filled" ? format.summarizeOrder(step.request) : null;
          step.end(
            ended,
            summary === null ? "" : fillOf(summary, ended as { size: string; price: string }),
          );
        };
        // Another key of the same account will do once the one it had is gone.
        const sign = signer((secret) => this.#keys.usable(had[secret] ?? null));
        return onOrder(message, { ...step, send, end }, { ...net, sign });
      });
    };
    const sign = signer((secret) => keys[secret] ?? null);
    return { ...net, sign, orders: { create, on } };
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
