import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { MACHINES, step, type MachineName } from "../src/machine.ts";
import { readPackage } from "../src/package.ts";
import { manifestSchema } from "../src/schemas.ts";
import { watcher } from "./samples.ts";

const root = new URL("../../../contracts/", import.meta.url);

describe("a state machine", () => {
  for (const [name, m] of Object.entries(MACHINES)) {
    it(`${name}: every event from every state moves as defined or changes nothing`, () => {
      const guards = Object.fromEntries(
        m.transitions.flatMap((t) => (t.when ? [[t.when, true]] : [])),
      );
      for (const state of Object.keys(m.states))
        for (const event of Object.keys(m.events))
          for (const g of [{}, guards]) {
            const first = m.transitions.find(
              (t) => t.from.includes(state) && t.on === event && (!t.when || t.when in g),
            );
            expect(step(name as MachineName, state, event, g)?.state).toBe(
              first && (first.to ?? state),
            );
          }
    });
  }
  it("refuses an event it does not know", () => {
    expect(() => step("order", "waiting", "HOPE")).toThrow("no event HOPE");
  });
});

describe("a package", () => {
  const change = (file: string, edit: (v: any) => void) => {
    const files = watcher();
    const v = JSON.parse(files[file]!);
    edit(v);
    return readPackage({ ...files, [file]: JSON.stringify(v) });
  };
  it("is taken when its three files agree", () => {
    expect(readPackage(watcher())).toMatchObject({ ok: true, manifest: { id: "vol-watch" } });
  });
  it.each([
    [
      "a component the platform does not have",
      "ui.json",
      (v: any) => (v.elements.now.type = "Script"),
      "no component Script",
    ],
    [
      "a command it did not declare",
      "ui.json",
      (v: any) => (v.elements.go.props.command = "drain"),
      "command drain is not declared",
    ],
    [
      "a colour of its own",
      "ui.json",
      (v: any) => (v.elements.iv.props.color = "#ff0000"),
      "Unrecognized key",
    ],
    [
      "a page that contains itself",
      "ui.json",
      (v: any) => (v.elements.now.children = ["page"]),
      "used twice",
    ],
    [
      "a state it did not declare",
      "manifest.json",
      (v: any) => (v.states.initial = "lost"),
      "no state lost",
    ],
    [
      "a monitor that trades",
      "manifest.json",
      (v: any) => (v.trades = true),
      "a monitor does not trade",
    ],
    [
      "a command named like the platform's",
      "manifest.json",
      (v: any) => (v.commands.start = v.commands.check),
      "command start is taken",
    ],
    [
      "a default out of range",
      "manifest.json",
      (v: any) => (v.params.alert_iv.default = 1),
      "default is out of range",
    ],
  ])("is refused with %s", (_, file, edit, why) => {
    const r = change(file, edit);
    expect(r.ok ? "" : r.problems.join("\n")).toContain(why);
  });
  it("is refused with a file that is not part of it", () => {
    expect(readPackage({ ...watcher(), "extra.py": "x" })).toMatchObject({ ok: false });
  });
});

it("the engine's manifest schema is the one written from this code", () => {
  expect(
    JSON.parse(readFileSync(new URL("schemas/package_manifest.schema.json", root), "utf8")),
  ).toEqual(JSON.parse(JSON.stringify(manifestSchema())));
});
