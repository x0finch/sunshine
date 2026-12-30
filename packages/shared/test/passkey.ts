// A passkey in software, for tests of what a passkey signs. Never used outside tests.
import { sha256, toBase64Url, utf8, type Bytes } from "../src/bytes.ts";
import { challengeText, type Assertion, type OwnerRequest } from "../src/requests.ts";

const join = (...parts: Uint8Array[]): Bytes => new Uint8Array(parts.flatMap((p) => [...p]));
const int = (b: Uint8Array): Bytes => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const v = b.slice(i);
  return join(
    [2, v.length + (v[0]! > 127 ? 1 : 0)] as unknown as Bytes,
    v[0]! > 127 ? new Uint8Array([0]) : new Uint8Array(),
    v,
  );
};
const u8 = (...n: number[]) => new Uint8Array(n);

export class SoftPasskey {
  readonly id = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  private keys!: CryptoKeyPair;
  private readonly rpId: string;
  private readonly origin: string;
  constructor(rpId: string, origin: string) {
    this.rpId = rpId;
    this.origin = origin;
  }
  static async create(rpId: string, origin: string): Promise<SoftPasskey> {
    const p = new SoftPasskey(rpId, origin);
    p.keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    return p;
  }
  private client(type: string, challenge: string, origin = this.origin): Bytes {
    return utf8(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }
  async spki(): Promise<string> {
    return toBase64Url(
      new Uint8Array((await crypto.subtle.exportKey("spki", this.keys.publicKey)) as ArrayBuffer),
    );
  }
  /** Its public key as an authenticator hands it over at registration. */
  async cose(): Promise<Bytes> {
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", this.keys.publicKey)) as ArrayBuffer,
    );
    return join(
      u8(0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32),
      raw.slice(1, 33),
      u8(0x22, 0x58, 32),
      raw.slice(33),
    );
  }
  async register(challenge: string) {
    const cose = await this.cose();
    const id = Uint8Array.from(atob(this.id.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
      c.charCodeAt(0),
    );
    const auth = join(
      await sha256(utf8(this.rpId)),
      u8(0x45, 0, 0, 0, 0),
      new Uint8Array(16),
      u8(0, id.length),
      id,
      cose,
    );
    const attestation = join(
      u8(0xa3),
      u8(0x63),
      utf8("fmt"),
      u8(0x64),
      utf8("none"),
      u8(0x67),
      utf8("attStmt"),
      u8(0xa0),
      u8(0x68),
      utf8("authData"),
      u8(0x58, auth.length),
      auth,
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: toBase64Url(this.client("webauthn.create", challenge)),
        attestationObject: toBase64Url(attestation),
      },
    };
  }
  async assert(challenge: string, origin?: string): Promise<Assertion> {
    const auth = join(await sha256(utf8(this.rpId)), u8(0x05, 0, 0, 0, 0));
    const client = this.client("webauthn.get", challenge, origin);
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        this.keys.privateKey,
        join(auth, await sha256(client)),
      ),
    );
    const body = join(int(raw.slice(0, 32)), int(raw.slice(32)));
    return {
      credentialId: this.id,
      authenticatorData: toBase64Url(auth),
      clientDataJson: toBase64Url(client),
      signature: toBase64Url(join(u8(0x30, body.length), body)),
    };
  }
  sign = async (request: OwnerRequest, origin?: string): Promise<Assertion> =>
    this.assert(await challengeText(request), origin);
}
