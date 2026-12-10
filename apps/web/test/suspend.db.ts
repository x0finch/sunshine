// The console's machine is suspended when idle and resumes with its memory as it was. A
// connection its pools kept may be gone by then, closed by the database or forgotten by a
// network hop, and the process only finds out when it next uses it. That must cost a retry on
// a fresh connection, never an error the human sees, and never the process.
import net from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { initialized } from "@/lib/server/auth";
import { consoleService } from "@/lib/server/console";
import { closeDatabases, mainPool } from "@/lib/server/db";
import { asAdmin, freshDatabases } from "./helpers/console.ts";

/** A network hop between the console and PostgreSQL that can lose every connection it carries. */
function hop(target: URL) {
  const pairs = new Set<{ inner: net.Socket; outer: net.Socket }>();
  let opened = 0;
  const server = net.createServer((inner) => {
    opened += 1;
    const outer = net.connect(Number(target.port || 5432), target.hostname);
    const pair = { inner, outer };
    pairs.add(pair);
    inner.pipe(outer).pipe(inner);
    inner.on("error", () => {});
    outer.on("error", () => {});
    inner.on("close", () => pairs.delete(pair));
  });
  return {
    listen: () =>
      new Promise<number>((r) =>
        server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port)),
      ),
    opened: () => opened,
    /**
     * The database side of every connection ends; the console's side hears nothing until it
     * next sends, and is then reset, as after a resume.
     */
    forget() {
      for (const { inner, outer } of pairs) {
        inner.unpipe(outer);
        outer.unpipe(inner);
        outer.destroy();
        inner.removeAllListeners("data");
        inner.once("data", () => inner.resetAndDestroy());
        inner.resume();
      }
      pairs.clear();
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

let store: Awaited<ReturnType<typeof freshDatabases>>;
let main: ReturnType<typeof hop>;
let items: ReturnType<typeof hop>;

/** The same connection URL, through a hop on `port`. */
const through = (url: string, port: number) => {
  const u = new URL(url);
  u.hostname = "127.0.0.1";
  u.port = String(port);
  return u.toString();
};

beforeAll(async () => {
  store = await freshDatabases();
  main = hop(new URL(store.main));
  items = hop(new URL(store.items));
  process.env.MAIN_DATABASE_URL = through(store.main, await main.listen());
  process.env.ITEM_STORE_URL = through(store.items, await items.listen());
});

afterAll(async () => {
  await closeDatabases();
  await main.close();
  await items.close();
  await store.drop();
});

describe("after the machine resumes", () => {
  test("sign-in and the approvals list answer although their pooled connections are gone", async () => {
    expect(await initialized()).toBe(false);
    expect(await consoleService().pending()).toEqual([]);
    const before = main.opened() + items.opened();

    main.forget();
    items.forget();

    expect(await initialized()).toBe(false);
    expect(await consoleService().pending()).toEqual([]);
    // Each answered over one new connection: the dead one cost one retry, nothing more.
    expect(main.opened() + items.opened()).toBe(before + 2);
  });

  test("a statement that is not a read is not sent a second time", async () => {
    await mainPool().query("SELECT 1");
    const before = main.opened();
    main.forget();
    // It may have reached the database before the connection died: sending it again could
    // apply it twice.
    await expect(mainPool().query("DO $$ BEGIN END $$")).rejects.toThrow();
    expect(main.opened()).toBe(before);
    expect((await mainPool().query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  });

  test("a connection the database ends while idle does not end the process", async () => {
    expect(await initialized()).toBe(false);
    await asAdmin(
      store.mainAdmin,
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
        "WHERE datname = current_database() AND pid <> pg_backend_pid()",
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(await initialized()).toBe(false);
  });
});
