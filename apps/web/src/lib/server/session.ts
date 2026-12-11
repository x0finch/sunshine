// The one session check behind every human server function. A missing session answers with a
// redirect to the sign-in page: during server rendering the router sends it as the response,
// in the browser `start.ts` and the pages follow it.
import { redirect } from "@tanstack/react-router";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { auth } from "./auth.ts";

/** The signed-in human's user id. */
export async function requireHuman(): Promise<string> {
  const session = await auth().api.getSession({ headers: getRequestHeaders() });
  if (!session) throw redirect({ to: "/login" });
  return session.user.id;
}
