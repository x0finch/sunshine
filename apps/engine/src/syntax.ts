// Says in which line a package's code cannot be read. Reading runs none of it; in a process of its
// own it cannot take the engine down either.
try {
  new Bun.Transpiler({ loader: "ts" }).transformSync(await Bun.stdin.text());
} catch (e) {
  const first = (e as AggregateError).errors?.[0] ?? e;
  console.log((first as { position?: { line: number } }).position?.line ?? 1);
}
export {};
