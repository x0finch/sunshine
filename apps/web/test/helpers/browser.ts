// A person's browser at the console's auth routes: it keeps the cookies the console sets and
// holds a software passkey authenticator in place of their phone.
import { SoftAuthenticator } from "./soft-authenticator.ts";

/** A browser on the console's origin: it keeps the cookies the console sets. */
export class Browser {
  readonly #cookies = new Map<string, string>();
  readonly #url: string;
  readonly #origin: string;
  readonly phone: SoftAuthenticator;

  constructor(url: string, origin: string) {
    this.#url = url;
    this.#origin = origin;
    this.phone = new SoftAuthenticator(origin);
  }

  async ask(path: string, init: { method?: string; body?: unknown } = {}) {
    const response = await fetch(`${this.#url}/api/auth${path}`, {
      method: init.method ?? "GET",
      headers: {
        origin: this.#origin,
        "content-type": "application/json",
        cookie: [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    for (const c of response.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const [name, value] = pair.split("=");
      if (value === "" || /max-age=0/i.test(c)) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
    const text = await response.text();
    return { status: response.status, json: text ? (JSON.parse(text) as unknown) : null };
  }

  /** The cookies as a `cookie` header, for requests made without this browser. */
  cookieHeader(): string {
    return [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async session(): Promise<string | null> {
    const r = await this.ask("/get-session");
    return (r.json as { user?: { email: string } } | null)?.user?.email ?? null;
  }

  /** Opens `/enroll#<token>` and creates a passkey, as the enroll page does. */
  async enroll(token: string) {
    const options = await this.ask(
      `/passkey/generate-register-options?context=${encodeURIComponent(token)}`,
    );
    if (options.status !== 200) return options;
    const response = this.phone.register(options.json as never);
    return this.ask("/passkey/verify-registration", {
      method: "POST",
      body: { response, createSession: true },
    });
  }

  async signIn() {
    const options = await this.ask("/passkey/generate-authenticate-options");
    if (options.status !== 200) return options;
    const response = this.phone.authenticate(options.json as never);
    return this.ask("/passkey/verify-authentication", { method: "POST", body: { response } });
  }

  signOut() {
    return this.ask("/sign-out", { method: "POST", body: {} });
  }
}
