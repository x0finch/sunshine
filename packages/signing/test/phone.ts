// The owner's phone, in software: the browser that asks a passkey, and the page a key is opened on.
// Only `navigator.credentials` and `document` are stood in for. Never used outside tests.
import { createHmac, randomBytes } from "node:crypto";
import { toBase64Url } from "@sunshine/shared/bytes";
import { vi } from "vite-plus/test";
import { SoftPasskey } from "../../shared/test/passkey.ts";

export const RP = "sunshine.test";
export const ORIGIN = "https://console.sunshine.test";

/** How a browser hands the passkey's secret out: as bytes, as text where it writes JSON, or not at
 * all, as a phone before iOS 18.4 does. */
type Prf = "bytes" | "text" | "none";
interface Held {
  passkey: SoftPasskey;
  prf: Prf;
  /** What only this passkey knows. The secret it gives out follows from it and from the salt asked
   * with, so it is the same each time and another passkey's is another. */
  seed: Buffer;
}
interface Asked {
  publicKey: {
    challenge: ArrayBuffer;
    rpId: string;
    userVerification: string;
    allowCredentials?: { id: ArrayBuffer }[];
    extensions?: { prf?: { eval?: { first?: Uint8Array } } };
  };
}
const refused = () => new DOMException("The operation is not allowed.", "NotAllowedError");

export class Browser {
  private readonly held: Held[] = [];
  /** How often a fingerprint was asked for. */
  asked = 0;
  /** The person takes the finger away. */
  cancels = false;

  async passkey(prf: Prf = "bytes"): Promise<SoftPasskey> {
    const passkey = await SoftPasskey.create(RP, ORIGIN);
    this.held.push({ passkey, prf, seed: randomBytes(32) });
    return passkey;
  }
  /** As if the phone had only this one, such as another person's. */
  only(passkey: SoftPasskey): void {
    const mine = this.held.filter((h) => h.passkey === passkey);
    this.held.splice(0, this.held.length, ...mine);
  }

  readonly get = async ({ publicKey }: Asked) => {
    this.asked += 1;
    if (this.cancels || publicKey.userVerification !== "required" || publicKey.rpId !== RP)
      throw refused();
    const allowed = publicKey.allowCredentials?.map((c) => toBase64Url(new Uint8Array(c.id)));
    const found = this.held.find((h) => !allowed || allowed.includes(h.passkey.id));
    if (found === undefined) throw refused();
    const challenge = toBase64Url(new Uint8Array(publicKey.challenge));
    const assertion = await found.passkey.assert(challenge);
    const salt = publicKey.extensions?.prf?.eval?.first;
    const bytes = (text: string): ArrayBuffer => {
      const b = Buffer.from(text, "base64url");
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    };
    const results: { prf?: { results: { first: ArrayBuffer | string } } } = {};
    if (found.prf !== "none" && salt !== undefined) {
      const secret = createHmac("sha256", found.seed).update(salt).digest("base64url");
      results.prf = { results: { first: found.prf === "text" ? secret : bytes(secret) } };
    }
    return {
      id: found.passkey.id,
      rawId: bytes(found.passkey.id),
      type: "public-key",
      authenticatorAttachment: "platform",
      response: {
        authenticatorData: bytes(assertion.authenticatorData),
        clientDataJSON: bytes(assertion.clientDataJson),
        signature: bytes(assertion.signature),
      },
      getClientExtensionResults: () => results,
    };
  };
}

interface Node {
  tag: string;
  remove(): void;
}
/** A page with what stands on it, by the names of its elements. */
export class Page {
  private nodes: Node[] = [];
  constructor(...tags: string[]) {
    for (const tag of tags) this.add(tag);
  }
  add(tag: string): void {
    const node: Node = { tag, remove: () => (this.nodes = this.nodes.filter((n) => n !== node)) };
    this.nodes.push(node);
  }
  get tags(): string[] {
    return this.nodes.map((n) => n.tag);
  }
  querySelectorAll(tag: string): Node[] {
    return this.nodes.filter((n) => n.tag === tag);
  }
}

/** Puts a browser and a page where the phone's code looks for them. */
export function phone(...tags: string[]): { browser: Browser; page: Page } {
  const browser = new Browser();
  const page = new Page(...tags);
  vi.stubGlobal("navigator", { credentials: { get: browser.get } });
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal("document", page);
  return { browser, page };
}
