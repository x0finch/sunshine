// The console's one service over its two databases.
import { itemStore, mainPool } from "./db.ts";
import { ConsoleService } from "./service.ts";
import { PgConsoleTables } from "./tables.ts";

let instance: ConsoleService | undefined;

export function consoleService(): ConsoleService {
  instance ??= new ConsoleService(new PgConsoleTables(mainPool(), itemStore()));
  return instance;
}
