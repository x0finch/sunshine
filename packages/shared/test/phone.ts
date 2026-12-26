// A phone that takes a push, in software: it reads what comes as the real one does, with code of its
// own. Never used outside tests.
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";

export interface Pushed {
  authorization: string;
  /** Base64. */
  body: string;
}
export interface Shown {
  web_push: number;
  notification: { title: string; body: string; navigate: string; silent: boolean };
}
const hkdf = (key: Buffer, salt: Buffer, info: Buffer | string, n: number) =>
  Buffer.from(hkdfSync("sha256", key, salt, info, n));

export class SoftPhone {
  readonly endpoint = `https://web.push.apple.com/push/${randomBytes(8).toString("hex")}`;
  private readonly ecdh = createECDH("prime256v1");
  private readonly secret = randomBytes(16);
  readonly keys = {
    p256dh: this.ecdh.generateKeys("base64url"),
    auth: this.secret.toString("base64url"),
  };

  /** Only when it is signed by the key it was asked to take and by nobody else. */
  read({ authorization, body }: Pushed, publicKey: string, subject: string): Shown {
    // https://www.rfc-editor.org/rfc/rfc8292
    const [, head, claims, mark, k] = /^vapid t=(.+)\.(.+)\.(.+), k=(.+)$/.exec(authorization)!;
    if (k !== publicKey) throw new Error("another key");
    const point = Buffer.from(k, "base64url");
    const [x, y] = [point.subarray(1, 33), point.subarray(33)].map((b) => b.toString("base64url"));
    const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: x!, y: y! } });
    const by = { key, dsaEncoding: "ieee-p1363" } as const;
    if (!verify("sha256", Buffer.from(`${head}.${claims}`), by, Buffer.from(mark!, "base64url")))
      throw new Error("not signed");
    const said = JSON.parse(Buffer.from(claims!, "base64url").toString());
    if (said.aud !== new URL(this.endpoint).origin || said.sub !== subject)
      throw new Error(`signed for ${said.aud} by ${said.sub}`);

    // https://www.rfc-editor.org/rfc/rfc8291
    const bytes = Buffer.from(body, "base64");
    const [salt, theirs, sealed] = [
      bytes.subarray(0, 16),
      bytes.subarray(21, 86),
      bytes.subarray(86),
    ];
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), this.ecdh.getPublicKey(), theirs]);
    const secret = hkdf(this.ecdh.computeSecret(theirs), this.secret, info, 32);
    const open = createDecipheriv(
      "aes-128-gcm",
      hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16),
      hkdf(secret, salt, "Content-Encoding: nonce\0", 12),
    );
    open.setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]).toString();
    return JSON.parse(text.slice(0, text.indexOf("\u0002"))) as Shown;
  }
}
