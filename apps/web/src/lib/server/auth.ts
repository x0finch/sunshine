import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { count } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { mainPool } from "./db.ts";
import * as schema from "./schema.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

let database: ReturnType<typeof connect> | undefined;

function connect() {
  return drizzle(mainPool(), { schema });
}

/** The console's schema of the main database, through the console's own account. */
export function db() {
  database ??= connect();
  return database;
}

export const TOKEN_PREFIX = "sun_";
export const MAX_TOKEN_DAYS = 365;

/**
 * Agent tokens are issued, replaced and revoked only by the console's own server functions
 * (`agents.ts`), which record who did it; every HTTP route of the API key plugin stays shut.
 * The last two have no HTTP path in the pinned version (they are server-only calls) and are
 * listed so that they stay shut if a later version gives them one.
 */
export const API_KEY_PATHS = [
  "/api-key/create",
  "/api-key/update",
  "/api-key/delete",
  "/api-key/list",
  "/api-key/get",
  "/api-key/verify",
  "/api-key/delete-all-expired-api-keys",
] as const;

/**
 * Passkey routes no page uses: a stolen session must not take away or rename the passkey the
 * human signs in with.
 */
export const PASSKEY_SHUT_PATHS = [
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
  "/passkey/list-user-passkeys",
] as const;

/** The human's account; there is one, made with the first passkey. */
const OWNER = { email: "owner@sunshine.invalid", name: "Sunshine" };

/** Whether the human has registered the passkey they sign in with. */
export async function initialized(): Promise<boolean> {
  const [row] = await db().select({ n: count() }).from(schema.passkey);
  return (row?.n ?? 0) > 0;
}

const already = () => new APIError("FORBIDDEN", { message: "控制台已初始化，请用通行密钥登录" });

let instance: ReturnType<typeof create> | undefined;

function create() {
  return betterAuth({
    baseURL: required("BETTER_AUTH_URL"),
    secret: required("BETTER_AUTH_SECRET"),
    database: drizzleAdapter(db(), { provider: "pg", schema }),
    emailAndPassword: { enabled: false },
    disabledPaths: [...API_KEY_PATHS, ...PASSKEY_SHUT_PATHS],
    plugins: [
      // The first visitor of a console nobody has set up registers its only passkey, with no
      // session; after that the routes refuse, and the database refuses a second row anyway.
      passkey({
        rpName: "Sunshine",
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        registration: {
          // P-256 only: the same passkey approves, and the engine and the signer verify ES256.
          // Left to choose, a browser may make an Ed25519 one.
          supportedAlgorithmIDs: [-7],
          requireSession: false,
          resolveUser: async () => {
            if (await initialized()) throw already();
            return { id: "owner", name: OWNER.name, displayName: OWNER.name };
          },
          afterVerification: async ({ ctx }) => {
            if (await initialized()) throw already();
            const found = await ctx.context.internalAdapter.findUserByEmail(OWNER.email);
            const user =
              found?.user ??
              (await ctx.context.internalAdapter.createUser(
                { ...OWNER, emailVerified: true },
                { method: "first-passkey" },
              ));
            return { userId: user.id };
          },
        },
      }),
      // A token is never a console session (`enableSessionForAPIKeys` stays off): it opens
      // the MCP endpoint and nothing else.
      apiKey({
        defaultPrefix: TOKEN_PREFIX,
        requireName: true,
        enableMetadata: true,
        keyExpiration: { minExpiresIn: 1, maxExpiresIn: MAX_TOKEN_DAYS },
        // The plugin's window restarts only after a pause as long as the window, so a steady
        // caller under the limit is refused in the end. `mcp/limits.ts` counts per minute.
        rateLimit: { enabled: false },
      }),
      tanstackStartCookies(),
    ],
  });
}

export function auth() {
  instance ??= create();
  return instance;
}
