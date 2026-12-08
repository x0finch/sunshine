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

let instance: ReturnType<typeof create> | undefined;

function create() {
  const db = drizzle(new pg.Pool({ connectionString: required("WEB_DATABASE_URL"), max: 5 }), {
    schema,
  });
  return betterAuth({
    baseURL: required("BETTER_AUTH_URL"),
    secret: required("BETTER_AUTH_SECRET"),
    database: drizzleAdapter(db, { provider: "pg", schema }),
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
    plugins: [tanstackStartCookies()],
  });
}

export function auth() {
  instance ??= create();
  return instance;
}
