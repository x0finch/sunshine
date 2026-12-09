import { apiKey } from "@better-auth/api-key";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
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
  return drizzle(new pg.Pool({ connectionString: required("WEB_DATABASE_URL"), max: 5 }), {
    schema,
  });
}

/** The web schema, through the console's own account. */
export function db() {
  database ??= connect();
  return database;
}

export const TOKEN_PREFIX = "sun_";
export const MAX_TOKEN_DAYS = 365;

let instance: ReturnType<typeof create> | undefined;

function create() {
  return betterAuth({
    baseURL: required("BETTER_AUTH_URL"),
    secret: required("BETTER_AUTH_SECRET"),
    database: drizzleAdapter(db(), { provider: "pg", schema }),
    emailAndPassword: { enabled: true, autoSignIn: true, minPasswordLength: 12 },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (!allowedEmails().has(user.email.toLowerCase())) {
              throw new APIError("FORBIDDEN", { message: "This email is not on the list." });
            }
            return { data: user };
          },
        },
      },
    },
    // Agent tokens are issued, replaced and revoked only by the console's own server
    // functions (`agents.ts`), which record who did it; the plugin's HTTP routes stay shut.
    disabledPaths: [
      "/api-key/create",
      "/api-key/update",
      "/api-key/delete",
      "/api-key/list",
      "/api-key/get",
    ],
    plugins: [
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
