import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { drizzle } from "drizzle-orm/node-postgres";
import { mainPool } from "./db.ts";
import { LINK_INVALID, linkEmail, redeemLink } from "./enrollment.ts";
import * as schema from "./schema.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Only these addresses may create an account; signing in grants reading, not approving. */
export function allowedEmails(): Set<string> {
  return new Set(
    (process.env.ALLOWED_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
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
 * Passkey routes no page uses. A stolen session must not be able to take away the passkeys a
 * person signs in with, or rename them.
 */
export const PASSKEY_SHUT_PATHS = ["/passkey/delete-passkey", "/passkey/update-passkey"] as const;

const invalidLink = () => new APIError("FORBIDDEN", { message: LINK_INVALID });

let instance: ReturnType<typeof create> | undefined;

function create() {
  const baseURL = required("BETTER_AUTH_URL");
  return betterAuth({
    baseURL,
    secret: required("BETTER_AUTH_SECRET"),
    database: drizzleAdapter(db(), { provider: "pg", schema }),
    // A password's hash costs more CPU than a Worker request on the free plan may use; people
    // sign in with a passkey only.
    emailAndPassword: { enabled: false },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (!allowedEmails().has(user.email.toLowerCase())) {
              throw new APIError("FORBIDDEN", { message: "该邮箱不在允许名单中。" });
            }
            return { data: user };
          },
        },
      },
    },
    disabledPaths: [...API_KEY_PATHS, ...PASSKEY_SHUT_PATHS],
    plugins: [
      // Every passkey is registered with a one-time link (`enrollment.ts`), signed in or not:
      // the pinned plugin has no way to confirm a new passkey with an existing one, so a
      // session alone must not be enough to add one.
      passkey({
        rpID: new URL(baseURL).hostname,
        rpName: "Sunshine",
        registration: {
          requireSession: false,
          resolveUser: async ({ context }) => {
            const email = await linkEmail(context);
            if (email === null || !allowedEmails().has(email.toLowerCase())) throw invalidLink();
            return { id: crypto.randomUUID(), name: email, displayName: email };
          },
          // Runs only once the ceremony has succeeded, before the passkey is stored and before
          // any session: the link is used up here, and the person is found or created.
          afterVerification: async ({ ctx, context }) => {
            const email = await redeemLink(context);
            if (email === null || !allowedEmails().has(email.toLowerCase())) throw invalidLink();
            const signedIn = ctx.context.session?.user;
            if (signedIn && signedIn.email.toLowerCase() !== email.toLowerCase()) {
              throw invalidLink();
            }
            const found = await ctx.context.internalAdapter.findUserByEmail(email);
            const user =
              found?.user ??
              (await ctx.context.internalAdapter.createUser(
                { email, name: email, emailVerified: true },
                { method: "enrollment-link" },
              ));
            if (!user) throw invalidLink();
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
