// The contract vectors, read by the signer: every valid case is accepted and its hash
// reproduced, every invalid case refused.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { bodyHash, clientOrderId, privateKeyFromSeedHex, seal } from "../src/codec.ts";
import {
  bundleHash,
  bundleProblems,
  cardProblems,
  isSource,
  sourceEnableProblems,
  sourceManifestProblems,
  commandRequestProblems,
  panelProblems,
  reportProblems,
  signerState,
  keyId,
  libraryKeyProblems,
  libraryStatusProblems,
  manifestHash,
  openedKeyProblem,
  manifestProblems,
  orderRequestProblems,
  registrationProblems,
  resumeProblems,
  schemaAccepts,
  subaccountUidProblem,
  type CodeBundle,
  type LibraryKeyAdd,
  type Manifest,
  type SourceManifest,
} from "../src/contracts.ts";
import { intakeKeyFromBase64, openEnvelope, type Envelope } from "../src/intake.ts";
import { validator } from "../src/schema.ts";

const read = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../contracts/vectors/${name}`, import.meta.url), "utf8"),
  ) as Record<string, any>;

interface Invalid {
  name: string;
  by: "schema" | "code";
  record?: unknown;
  generate?: { count: number; size: number; char: string };
}

const manifests = read("manifest.json");
const bundles = read("code_bundle.json");
const registrations = read("registration.v3.json");
const items = read("item.v3.json");
const orders = read("order_request.json");
const KEY = privateKeyFromSeedHex(read("vectors.json").test_private_key_seed);

describe("manifest", () => {
  it.each(manifests.valid as { name: string; manifest: Manifest; hash: string }[])(
    "accepts $name and reproduces its hash",
    (c) => {
      expect(manifestProblems(c.manifest)).toEqual([]);
      expect(manifestHash(c.manifest)).toBe(c.hash);
    },
  );
  it.each(manifests.invalid as Invalid[])("refuses $name", (c) => {
    expect(manifestProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.manifest(c.record)).toBe(c.by === "code");
  });
  it("names the bundle of the vectors", () => {
    const hosted = manifests.valid[0].manifest as Manifest;
    expect(hosted.code?.hash).toBe(bundles.valid[0].hash);
  });
});

describe("source manifest", () => {
  const sources = read("source_manifest.json");
  const valid = sources.valid as { name: string; manifest: SourceManifest; hash: string }[];
  it.each(valid)("accepts $name and reproduces its hash", (c) => {
    expect(sourceManifestProblems(c.manifest)).toEqual([]);
    expect(bodyHash({ ...c.manifest })).toBe(c.hash);
    expect(isSource(c.manifest)).toBe(true);
  });
  it.each(sources.invalid as Invalid[])("refuses $name", (c) => {
    expect(sourceManifestProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.source_manifest(c.record)).toBe(c.by === "code");
  });
  it("and a strategy manifest never pass as each other", () => {
    for (const c of manifests.valid as { manifest: Manifest }[]) {
      expect(isSource(c.manifest)).toBe(false);
      expect(sourceManifestProblems(c.manifest)).not.toEqual([]);
    }
    for (const c of valid) expect(manifestProblems(c.manifest)).not.toEqual([]);
  });
  it.each(valid)("is refused by a registration: $name", (c) => {
    const enable = registrations.valid[0].registration.body;
    const body = { ...enable, strategy: c.manifest.id, manifest: c.manifest };
    expect(registrationProblems({ id: bodyHash(body), body })).not.toEqual([]);
  });
});

describe("source enable", () => {
  const enables = read("source_enable.json");
  const valid = enables.valid as { name: string; source_enable: any }[];
  it.each(valid)("accepts $name, naming the vector manifest", (c) => {
    expect(sourceEnableProblems(c.source_enable)).toEqual([]);
    expect(c.source_enable.body.manifest_hash).toBe(read("source_manifest.json").valid[0].hash);
  });
  it.each(enables.invalid as Invalid[])("refuses $name", (c) => {
    expect(sourceEnableProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.source_enable(c.record)).toBe(c.by === "code");
  });
  it("and a registration never pass as each other", () => {
    for (const c of registrations.valid as { registration: unknown }[]) {
      expect(sourceEnableProblems(c.registration)).not.toEqual([]);
    }
    for (const c of valid) expect(registrationProblems(c.source_enable)).not.toEqual([]);
  });
});

describe("code bundle", () => {
  it.each(bundles.valid as { name: string; bundle: CodeBundle; hash: string }[])(
    "accepts $name and reproduces its hash",
    (c) => {
      expect(bundleProblems(c.bundle)).toEqual([]);
      expect(bundleHash(c.bundle)).toBe(c.hash);
    },
  );
  it.each(bundles.invalid as Invalid[])("refuses $name", (c) => {
    const g = c.generate;
    const bundle = g
      ? {
          version: 1,
          type: "code_bundle",
          files: Object.fromEntries(
            Array.from({ length: g.count }, (_, i) => [`f${i}.py`, g.char.repeat(g.size)]),
          ),
        }
      : c.record;
    expect(bundleProblems(bundle)).not.toEqual([]);
    expect(schemaAccepts.code_bundle(bundle)).toBe(c.by === "code");
  });
});

describe("resume", () => {
  const resumes = read("resume.json");
  it.each(resumes.valid as { name: string; resume: unknown }[])("accepts $name", (c) => {
    expect(resumeProblems(c.resume)).toEqual([]);
  });
  it.each(resumes.invalid as Invalid[])("refuses $name", (c) => {
    expect(resumeProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.resume(c.record)).toBe(c.by === "code");
  });
});

describe("command request", () => {
  const requests = read("command_request.json");
  it.each(requests.valid as { name: string; command_request: unknown }[])("accepts $name", (c) => {
    expect(commandRequestProblems(c.command_request)).toEqual([]);
  });
  it.each(requests.invalid as Invalid[])("refuses $name", (c) => {
    expect(commandRequestProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.command_request(c.record)).toBe(c.by === "code");
  });
});

describe("report", () => {
  const reports = read("report.json");
  it.each(reports.valid as { name: string; report: unknown }[])("accepts $name", (c) => {
    expect(reportProblems(c.report)).toEqual([]);
  });
  it.each(reports.invalid as Invalid[])("refuses $name", (c) => {
    expect(reportProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.report(c.record)).toBe(c.by === "code");
  });
});

describe("dashboard card", () => {
  const cards = read("card.json");
  it.each(cards.valid as { name: string; card: unknown }[])("accepts $name", (c) => {
    expect(cardProblems(c.card)).toEqual([]);
  });
  it.each(cards.invalid as Invalid[])("refuses $name", (c) => {
    expect(cardProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.card(c.record)).toBe(c.by === "code");
  });
});

describe("panel", () => {
  const panels = read("panel.json");
  it.each(panels.valid as { name: string; panel: unknown }[])("accepts $name", (c) => {
    expect(panelProblems(c.panel)).toEqual([]);
  });
  it.each(panels.invalid as Invalid[])("refuses $name", (c) => {
    expect(panelProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.panel(c.record)).toBe(c.by === "code");
  });
});

describe("registration, version 3", () => {
  it.each(registrations.valid as { name: string; registration: any; manifest_hash: string }[])(
    "accepts $name",
    (c) => {
      expect(registrationProblems(c.registration)).toEqual([]);
      const body = c.registration.body;
      const named = body.action === "enable" ? manifestHash(body.manifest) : body.manifest_hash;
      expect(named).toBe(c.manifest_hash);
    },
  );
  it.each(registrations.invalid as Invalid[])("refuses $name", (c) => {
    expect(registrationProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts["registration.v3"](c.record)).toBe(c.by === "code");
  });
  it.each(
    registrations.held as {
      name: string;
      held: Record<string, string>;
      registration: any;
      problem: string | null;
    }[],
  )("by what a reader holds: $name", (c) => {
    expect(registrationProblems(c.registration)).toEqual([]);
    expect(subaccountUidProblem(c.registration.body, c.held)).toBe(c.problem);
  });
  it("refuses a version 1 registration: versions 1 and 2 are retired", () => {
    const body = {
      version: 1,
      type: "strategy_registration",
      action: "enable",
      strategy: "SmaStrike-001",
      subaccount: "sma-strike",
      item_public_key: "ab".repeat(32),
      config_hash: "cd".repeat(32),
      nonce: "0123456789abcdef0123456789abcdef",
      expires_at: "2026-12-08T09:10:00Z",
    };
    expect(registrationProblems({ id: bodyHash(body), body })).not.toEqual([]);
  });
});

describe("item, version 3", () => {
  const isItemV3 = validator("item.v3");
  it.each(items.valid as any[])("reproduces $name", (c) => {
    const sealed = seal(c.body, KEY);
    expect([sealed.id, sealed.signature]).toEqual([c.id, c.signature]);
    expect(clientOrderId(c.id)).toBe(c.client_order_id);
    expect(isItemV3(sealed)).toBe(true);
  });
  it.each(items.invalid as Invalid[])("refuses $name", (c) => {
    expect(isItemV3(c.record)).toBe(false);
  });
});

describe("order request", () => {
  it.each(orders.valid as { name: string; request: unknown }[])("accepts $name", (c) => {
    expect(orderRequestProblems(c.request)).toEqual([]);
  });
  it.each(orders.invalid as Invalid[])("refuses $name", (c) => {
    expect(orderRequestProblems(c.record)).not.toEqual([]);
  });
});

describe("library key", () => {
  const library = read("library_key.json");
  type Request = { id: string; body: any; envelope?: Envelope };
  const open = (r: Request, recipient = r.envelope!.recipient) =>
    openEnvelope(
      r.envelope!,
      intakeKeyFromBase64(library.private_keys_pkcs8[recipient]),
      recipient,
    );

  it("reproduces each key id from its API key", () => {
    for (const c of library.key_ids as { api_key: string; key_id: string }[]) {
      expect(keyId(c.api_key)).toBe(c.key_id);
    }
  });
  it.each(library.valid as { name: string; request: Request; opened?: unknown }[])(
    "accepts $name",
    (c) => {
      expect(libraryKeyProblems(c.request)).toEqual([]);
      if (c.request.body.action !== "add") return;
      const key = open(c.request);
      expect(key).toEqual(c.opened);
      expect(openedKeyProblem(c.request.body as LibraryKeyAdd, key.apiKey)).toBeNull();
      const other = c.request.body.recipient === "signer" ? "supervisor" : "signer";
      expect(() =>
        openEnvelope(
          { ...c.request.envelope!, recipient: other },
          intakeKeyFromBase64(library.private_keys_pkcs8[other]),
          other,
        ),
      ).toThrow("unable to authenticate data");
    },
  );
  it.each(library.invalid as Invalid[])("refuses $name", (c) => {
    expect(libraryKeyProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.library_key(c.record)).toBe(c.by === "code");
  });
  it.each(library.opened as { name: string; request: Request; opened: unknown; problem: string }[])(
    "refuses once open: $name",
    (c) => {
      expect(libraryKeyProblems(c.request)).toEqual([]);
      const key = open(c.request);
      expect(key).toEqual(c.opened);
      expect(openedKeyProblem(c.request.body as LibraryKeyAdd, key.apiKey)).toBe(c.problem);
    },
  );
});

describe("library status", () => {
  const statuses = read("library_status.json");
  it.each(statuses.valid as { name: string; status: unknown }[])("accepts $name", (c) => {
    expect(libraryStatusProblems(c.status)).toEqual([]);
  });
  it.each(statuses.invalid as Invalid[])("refuses $name", (c) => {
    expect(libraryStatusProblems(c.record)).not.toEqual([]);
  });
});

describe("the signer's state (contracts/signer_states.json)", () => {
  const definition = JSON.parse(
    readFileSync(new URL("../../../contracts/signer_states.json", import.meta.url), "utf8"),
  ) as { states: { id: string }[] };

  it("is derived from its two facts as the contract's rules say, halted first", () => {
    const cases = [
      [{ halted: "head mismatch", tightenOnly: "receipt chain broken" }, "halted", "head mismatch"],
      [
        { halted: null, tightenOnly: "local storage was lost" },
        "tighten_only",
        "local storage was lost",
      ],
      [{ halted: null, tightenOnly: null }, "normal", ""],
    ] as const;
    for (const [facts, state, reason] of cases)
      expect(signerState(facts)).toEqual({ state, reason });
    expect(new Set(cases.map((c) => c[1]))).toEqual(new Set(definition.states.map((s) => s.id)));
  });

  it("is the only thing the item store lets the signer write as its state", () => {
    const sql = readFileSync(
      new URL("../drizzle/0024_signer_status_state.sql", import.meta.url),
      "utf8",
    );
    const allowed = [...(sql.match(/IN \(([^)]*)\)/)?.[1] ?? "").matchAll(/'([a-z_]+)'/g)];
    expect(new Set(allowed.map((m) => m[1]))).toEqual(new Set(definition.states.map((s) => s.id)));
  });
});
