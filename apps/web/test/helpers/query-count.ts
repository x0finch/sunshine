// Counts the statements the console sends to its databases, as Hyperdrive would count them
// toward the free plan's daily quota: every query a client of the console's two roles sends.
import pg from "pg";

// The tests' console logs in as itself or, on a test database, switches to its role.
const CONSOLE_ROLE = /(?:^|\s|=)(?:arb_console|item_console)(?:\s|$)/;
const isConsole = (c: pg.Client) => {
  const params = (c as unknown as { connectionParameters?: { options?: string } })
    .connectionParameters;
  return CONSOLE_ROLE.test(c.user ?? "") || CONSOLE_ROLE.test(params?.options ?? "");
};
let sent = 0;
let installed = false;

export function countConsoleQueries(): () => number {
  if (!installed) {
    installed = true;
    const proto = pg.Client.prototype as unknown as {
      query: (this: pg.Client, ...args: unknown[]) => unknown;
    };
    const query = proto.query;
    proto.query = function (this: pg.Client, ...args: unknown[]) {
      if (isConsole(this)) sent++;
      return query.apply(this, args);
    };
  }
  return () => sent;
}
