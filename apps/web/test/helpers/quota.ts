// Hyperdrive on a day its query quota is spent: every query fails. The quota's own error is not
// documented, so this one is a real Postgres error (SQLSTATE 53400, configuration limit
// exceeded) with words to that effect, raised once by a real database and then given to every
// connection and query, the way pg hands a server's refusal to its caller.
import pg from "pg";

async function refusal(url: string): Promise<Error> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(
      "DO $$ BEGIN RAISE EXCEPTION 'Hyperdrive: daily query limit exceeded' USING ERRCODE = '53400'; END $$",
    );
    throw new Error("the database did not refuse");
  } catch (e) {
    return e as Error;
  } finally {
    await client.end();
  }
}

class Spent extends pg.Pool {
  readonly #error: Promise<Error>;
  constructor(url: string) {
    super({ max: 0 });
    this.#error = refusal(url);
  }
  override connect(): never {
    return this.#error.then((e) => Promise.reject(e)) as never;
  }
  override query(): never {
    return this.#error.then((e) => Promise.reject(e)) as never;
  }
}

/** A pool that fails as a spent Hyperdrive would; `url` is a database to take the error from. */
export function quotaSpent(url: string): pg.Pool {
  return new Spent(url);
}
