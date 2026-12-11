// The version 2 contract vectors, read by the signer: every valid case is accepted and its hash
// reproduced, every invalid case refused.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { bodyHash, clientOrderId, privateKeyFromSeedHex, seal } from "../src/codec.ts";
import {
  bindingManifestProblem,
  bundleHash,
  bundleProblems,
  closeRequestProblems,
  pauseRequestProblems,
  limitChangeProblems,
  keyBindingProblems,
  keyId,
  libraryKeyProblems,
  libraryStatusProblems,
  manifestHash,
  openedKeyProblem,
  manifestProblems,
  orderRequestProblems,
  registrationV2Problems,
  resumeProblems,
  schemaAccepts,
  subaccountUidProblem,
  type CodeBundle,
  type KeyBindingBody,
  type LibraryKeyAdd,
  type Manifest,
} from "../src/contracts.ts";
import { envelopeHash, intakeKeyFromBase64, openEnvelope, type Envelope } from "../src/intake.ts";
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
const registrations = read("registration.v2.json");
const items = read("item.v2.json");
const orders = read("order_request.json");
const intake = read("key_intake.v2.json");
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
  it("names the bundle and settings of the vectors", () => {
    const hosted = manifests.valid[0].manifest as Manifest;
    expect(hosted.code?.hash).toBe(bundles.valid[0].hash);
    expect(hosted.settings_hash).toBe(bodyHash(manifests.settings));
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

describe("close request", () => {
  const requests = read("close_request.json");
  it.each(requests.valid as { name: string; close_request: unknown }[])("accepts $name", (c) => {
    expect(closeRequestProblems(c.close_request)).toEqual([]);
  });
  it.each(requests.invalid as Invalid[])("refuses $name", (c) => {
    expect(closeRequestProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.close_request(c.record)).toBe(c.by === "code");
  });
});

describe("pause request", () => {
  const requests = read("pause_request.json");
  it.each(requests.valid as { name: string; pause_request: unknown }[])("accepts $name", (c) => {
    expect(pauseRequestProblems(c.pause_request)).toEqual([]);
  });
  it.each(requests.invalid as Invalid[])("refuses $name", (c) => {
    expect(pauseRequestProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.pause_request(c.record)).toBe(c.by === "code");
  });
});

describe("limit change", () => {
  const changes = read("limit_change.json");
  it.each(changes.valid as { name: string; limit_change: unknown }[])("accepts $name", (c) => {
    expect(limitChangeProblems(c.limit_change)).toEqual([]);
  });
  it.each(changes.invalid as Invalid[])("refuses $name", (c) => {
    expect(limitChangeProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.limit_change(c.record)).toBe(c.by === "code");
  });
});

describe("registration, version 2", () => {
  it.each(registrations.valid as { name: string; registration: any; manifest_hash: string }[])(
    "accepts $name",
    (c) => {
      expect(registrationV2Problems(c.registration)).toEqual([]);
      const body = c.registration.body;
      const named = body.action === "enable" ? manifestHash(body.manifest) : body.manifest_hash;
      expect(named).toBe(c.manifest_hash);
    },
  );
  it.each(registrations.invalid as Invalid[])("refuses $name", (c) => {
    expect(registrationV2Problems(c.record)).not.toEqual([]);
    expect(schemaAccepts["registration.v2"](c.record)).toBe(c.by === "code");
  });
  it.each(
    registrations.held as {
      name: string;
      held: Record<string, Manifest>;
      registration: any;
      problem: string | null;
    }[],
  )("by what a reader holds: $name", (c) => {
    expect(registrationV2Problems(c.registration)).toEqual([]);
    expect(subaccountUidProblem(c.registration.body.manifest, c.held)).toBe(c.problem);
  });
  it("refuses a version 1 registration: version 1 is retired", () => {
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
    expect(registrationV2Problems({ id: bodyHash(body), body })).not.toEqual([]);
  });
});

describe("item, version 2", () => {
  const isItemV2 = validator("item.v2");
  it.each(items.valid as any[])("reproduces $name", (c) => {
    const sealed = seal(c.body, KEY);
    expect([sealed.id, sealed.signature]).toEqual([c.id, c.signature]);
    expect(clientOrderId(c.id)).toBe(c.client_order_id);
    expect(isItemV2(sealed)).toBe(true);
  });
  it.each(items.invalid as Invalid[])("refuses $name", (c) => {
    expect(isItemV2(c.record)).toBe(false);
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

describe("key request, version 2", () => {
  it("names the manifest, keys envelopes by its slots, and each opens for its recipient", () => {
    const { id, body, envelopes } = intake.request;
    expect(validator("key_request.v2")(intake.request)).toBe(true);
    expect(bodyHash(body)).toBe(id);
    const hosted = manifests.valid[0];
    expect(body.manifest).toBe(hosted.hash);
    for (const k of (hosted.manifest as Manifest).keys) {
      const e = envelopes[k.slot] as Envelope;
      expect(envelopeHash(e)).toBe(body.envelopes[k.slot]);
      const recipient = k.permission === "trade" ? "signer" : "supervisor";
      expect(e.recipient).toBe(recipient);
      const own = intakeKeyFromBase64(intake.private_keys_pkcs8[recipient]);
      expect(openEnvelope(e, own, recipient)).toEqual(intake.plaintext);
    }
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

describe("key binding", () => {
  const bindings = read("key_binding.json");
  const library = new Set(
    (read("library_key.json").key_ids as { key_id: string }[]).map((k) => k.key_id),
  );
  type Binding = { id: string; body: KeyBindingBody };
  it.each(bindings.valid as { name: string; binding: Binding }[])(
    "accepts $name for the approved manifest",
    (c) => {
      expect(keyBindingProblems(c.binding)).toEqual([]);
      expect(bindingManifestProblem(c.binding.body, manifests.valid[0].manifest)).toBeNull();
      for (const k of Object.values(c.binding.body.keys)) expect(library.has(k)).toBe(true);
    },
  );
  it.each(bindings.invalid as Invalid[])("refuses $name", (c) => {
    expect(keyBindingProblems(c.record)).not.toEqual([]);
    expect(schemaAccepts.key_binding(c.record)).toBe(c.by === "code");
  });
  it.each(
    bindings.held as {
      name: string;
      manifest: Manifest;
      binding: Binding;
      problem: string | null;
    }[],
  )("by the manifest a reader approved: $name", (c) => {
    expect(keyBindingProblems(c.binding)).toEqual([]);
    expect(bindingManifestProblem(c.binding.body, c.manifest)).toBe(c.problem);
  });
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
