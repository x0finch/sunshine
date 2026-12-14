// The human's pages' server functions. Each needs the signed-in session; what a page writes
// (an approval, a registration, a key request) is a passkey's assertion the signing machine or
// the supervisor verifies itself, so the session alone moves nothing. A rejection is the one
// write the session alone makes: it only takes something off the list, and no holder reads it.
// An undo of a request in its hold (#72) is the other: it only keeps things as they were.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { identityNames } from "./agents.ts";
import type { Json } from "../json.ts";
import type { StoredManifest, StrategyDetail } from "../review.ts";
import { auth, initialized } from "./auth.ts";
import { consoleService } from "./console.ts";
import {
  gatherAgentStrategies,
  gatherAgentStrategy,
  gatherEnableRequests,
  gatherReview,
  type Reads,
} from "./manifests.ts";
import { Refusal } from "./service.ts";
import { requireHuman } from "./session.ts";
import type { Assertion, PendingItem } from "./tables.ts";

export type { Json } from "../json.ts";
export type { Assertion, PendingItem } from "./tables.ts";

async function signedIn(): Promise<void> {
  await requireHuman();
}

/** A refusal's reason goes to the page; anything else stays in the server's log. */
async function shown<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof Refusal) throw new Error(e.message);
    console.error("console:", e instanceof Error ? e.message : e);
    throw new Error("数据库暂时无法访问，请稍后再试");
  }
}

/** What the human's pages read, from the databases. */
function humanReads(): Reads {
  const s = consoleService();
  return {
    strategies: () => s.listStrategies() as ReturnType<Reads["strategies"]>,
    strategy: async (id) => (await s.humanStrategy(id)) as StrategyDetail | null,
    manifest: (hash) => s.humanManifest(hash) as Promise<StoredManifest | null>,
    content: (kind, hash) => s.humanContent(kind, hash),
    enableRequests: () => s.enableRequests(),
    names: () => s.names(),
  };
}

export const listPending = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown<PendingItem[]>(() => consoleService().pending());
});

export const getPending = createServerFn({ method: "GET" })
  .validator((id: string) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("订单 ID 格式不对");
    return id;
  })
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().getPending(data));
  });

/** One order for its page, whatever became of it. */
export const getOrder = createServerFn({ method: "GET" })
  .validator((id: string) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("订单 ID 格式不对");
    return id;
  })
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().order(data));
  });

/** The position a pending order moves and its strategy's opens today, beside the order. */
export const getPendingContext = createServerFn({ method: "GET" })
  .validator((id: string) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("订单 ID 格式不对");
    return id;
  })
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().pendingContext(data));
  });

export const submitApproval = createServerFn({ method: "POST" })
  .validator((input: { item: string; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await shown(() => consoleService().approve(data));
  });

/** The human refuses an order waiting for approval, with an optional reason for its agent. */
export const rejectPending = createServerFn({ method: "POST" })
  .validator((input: { item: string; reason?: string }) => input)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().rejectItem(user, data));
  });

/** The human refuses a version an agent asked to have enabled. */
export const rejectManifest = createServerFn({ method: "POST" })
  .validator((input: { manifest: string; reason?: string }) => input)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().rejectManifest(user, data));
  });

/** For the sign-in page, before anyone is signed in: whether a passkey is registered yet. */
export const consoleInitialized = createServerFn({ method: "GET" }).handler(() => initialized());

export const currentUser = createServerFn({ method: "GET" }).handler(async () => {
  const session = await auth().api.getSession({ headers: getRequestHeaders() });
  return session ? { email: session.user.email } : null;
});

/** The recipients' public keys; only ciphertext made with them ever reaches this server. */
export const intakeKeys = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  const signer = process.env.SIGNER_INTAKE_PUBLIC_KEY;
  const supervisor = process.env.SUPERVISOR_INTAKE_PUBLIC_KEY;
  if (!signer || !supervisor) throw new Error("接收密钥的公钥尚未配置");
  return { signer, supervisor };
});

export const listStrategies = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().listStrategies());
});

export const submitRegistration = createServerFn({ method: "POST" })
  .validator((input: { registration: { [key: string]: Json }; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await shown(() => consoleService().register(data));
  });

/** Versions agents asked to have enabled. The list alone does nothing; a passkey does. */
export const listEnableRequests = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(async () => gatherEnableRequests(humanReads(), await identityNames()));
});

/** One manifest version with all it names, for the browser to check and show. */
export const getReview = createServerFn({ method: "GET" })
  .validator((hash: string) => {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("策略描述哈希格式不对");
    return hash;
  })
  .handler(async ({ data }) => {
    await signedIn();
    return shown(async () => {
      const reads = humanReads();
      const input = await gatherReview(reads, data);
      if (input === null) return null;
      const by = input.manifest.submittedBy;
      // Whether an agent's request for this version is on the approvals list: only then may
      // the human reject it.
      const waiting = (await reads.enableRequests()).some(
        (r) => r.manifest === data && !r.live && r.latest && !r.rejected,
      );
      return { input, agentName: (await identityNames())[by] ?? null, waiting };
    });
  });

/** What a person calls each agent strategy: its newest version's title. */
export const listStrategyNames = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().names());
});

export const listAgentStrategies = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(async () => gatherAgentStrategies(humanReads(), await identityNames()));
});

export const getAgentStrategy = createServerFn({ method: "GET" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(async () => gatherAgentStrategy(humanReads(), await identityNames(), data));
  });

/** The engine's halted or reducing strategies and the signer's state, for a resume. */
export const getApprovalPasskeys = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().approvalPasskeys());
});

export const listResumable = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().resumable());
});

export const submitResume = createServerFn({ method: "POST" })
  .validator((input: { resume: { [key: string]: Json }; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await shown(() => consoleService().resume(data));
  });

/** Whether a live strategy is paused, and its close, pause and resume requests in the hold. */
export const getControls = createServerFn({ method: "GET" })
  .validator((strategy: string) => strategy)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().controls(data));
  });

export const submitPauseRequest = createServerFn({ method: "POST" })
  .validator((input: { request: { [key: string]: Json }; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await shown(() => consoleService().pauseRequest(data));
  });

/** One strategy's tunable limits: cap, value in force and who set it, and the latest changes. */
export const getTunables = createServerFn({ method: "GET" })
  .validator((strategy: string) => strategy)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().tunables(data));
  });

/** A change to one tunable limit: unsigned to lower it, with the passkey's assertion to raise it. */
export const submitLimitChange = createServerFn({ method: "POST" })
  .validator((input: { request: { [key: string]: Json }; assertion: Assertion | null }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await shown(() => consoleService().limitChange(data));
  });

/** No passkey: an undo in the hold only keeps things as they were. Recorded with who did it. */
export const undoRequest = createServerFn({ method: "POST" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().undoRequest(data, `console:${user}`));
  });

/** Orders the human approved that the signer still holds, to count down and undo (#72). */
export const listHeld = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().held());
});

/** No passkey: undoing an order's approval in its hold keeps it off the venue (#72). */
export const undoApproval = createServerFn({ method: "POST" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().undoApproval(data, `console:${user}`));
  });

/** The run board's facts; the page puts them together (lib/run-board.ts). */
export const getRunBoard = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().runBoard());
});

/** The latest orders, of every strategy or of the one named. */
export const listRecentOrders = createServerFn({ method: "GET" })
  .validator((strategy: string | undefined) => strategy)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().recentOrders(data));
  });

/** How one strategy's equity and trading state changed over a range (`1d`, `7d`, `30d`). */
export const getRunHistory = createServerFn({ method: "GET" })
  .validator((input: { id: string; range?: string }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().runHistory(data.id, data.range));
  });

/** Every order of one strategy with each step it went through, newest first. */
export const listOrderTimeline = createServerFn({ method: "GET" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().humanOrders(data));
  });

/** The key library: what each key's holder reported, by key, with the names given here. */
export const getLibrary = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().library());
});

/** One key added to the library: only its envelope, sealed in the browser, reaches here. */
export const submitLibraryKey = createServerFn({ method: "POST" })
  .validator(
    (input: { request: { [key: string]: Json }; assertion: Assertion; name: string }) => input,
  )
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().addLibraryKey(user, data));
  });

/** A key renamed from its row on the key library page: a label on this console only. */
export const renameLibraryKey = createServerFn({ method: "POST" })
  .validator((input: { keyId: string; holder: "signer" | "supervisor"; name: string }) => input)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().renameLibraryKey(user, data));
  });

/** The names given to OKX sub-accounts on this console, by uid. */
export const listSubaccountNames = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().subaccountNames());
});

/** A sub-account named on the key library page: a label on this console only. */
export const nameSubaccount = createServerFn({ method: "POST" })
  .validator((input: { uid: string; name: string }) => input)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().nameSubaccount(user, data));
  });
