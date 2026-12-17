// The human's pages' server functions. Each needs the signed-in session; what a page writes
// (an approval, a registration, a key request) is a passkey's assertion the signing machine or
// the supervisor verifies itself, so the session alone moves nothing. A rejection is the one
// write the session alone makes: it only takes something off the list, and no holder reads it.
// An undo of a request in its hold is the other: it only keeps things as they were.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { identityNames } from "./agents.ts";
import type { Placed } from "../dashboard-layout.ts";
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
    if (e instanceof Refusal) {
      // What an agent would be told, kept for whoever reads the log.
      console.error("console refused:", e.message);
      throw new Error(e.shown);
    }
    console.error("console:", e instanceof Error ? e.message : e);
    throw new Error("数据库暂时无法访问，请稍后再试");
  }
}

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

export const getOrder = createServerFn({ method: "GET" })
  .validator((id: string) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("订单 ID 格式不对");
    return id;
  })
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().order(data));
  });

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

/** A passkey-signed enable or disable of a data source, stored for the supervisor. */
export const submitSourceEnable = createServerFn({ method: "POST" })
  .validator((input: { request: { [key: string]: Json }; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await shown(() => consoleService().sourceEnable(data));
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

export const getApprovalPasskeys = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().approvalPasskeys());
});

/** The signer's state, for a resume from tighten-only. */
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

export const getCommands = createServerFn({ method: "GET" })
  .validator((strategy: string) => strategy)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().commands(data));
  });

/** A passkey-signed press of a strategy's command, stored for the supervisor. */
export const submitCommandRequest = createServerFn({ method: "POST" })
  .validator((input: { request: { [key: string]: Json }; assertion: Assertion }) => input)
  .handler(async ({ data }) => {
    await signedIn();
    await shown(() => consoleService().commandRequest(data));
  });

/** No passkey: an undo in the hold only keeps things as they were. Recorded with who did it. */
export const undoRequest = createServerFn({ method: "POST" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().undoRequest(data, `console:${user}`));
  });

/** Orders the human approved that the signer still holds, to count down and undo. */
export const listHeld = createServerFn({ method: "GET" }).handler(async () => {
  await signedIn();
  return shown(() => consoleService().held());
});

/** No passkey: undoing an order's approval in its hold keeps it off the venue. */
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

/** The dashboard's facts; the page puts them together (lib/dashboard.ts). */
export const getDashboard = createServerFn({ method: "GET" }).handler(async () => {
  const user = await requireHuman();
  return shown(async () => {
    const [d, agents, layout] = await Promise.all([
      consoleService().dashboard(),
      identityNames(),
      consoleService().dashboardLayout(user),
    ]);
    const named = <C extends { submittedBy: string }>(c: C) => ({
      ...c,
      agentName: agents[c.submittedBy] ?? null,
    });
    return {
      ...d,
      cards: { shown: d.cards.shown.map(named), proposed: d.cards.proposed.map(named) },
      layout,
    };
  });
});

/** 显示 on a proposed card: the dashboard draws it from now on. No passkey: it moves nothing. */
export const showDashboardCard = createServerFn({ method: "POST" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    await requireHuman();
    await shown(() => consoleService().showCard(data));
  });

/** 移除 on a card, proposed or shown. */
export const removeDashboardCard = createServerFn({ method: "POST" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    await requireHuman();
    await shown(() => consoleService().removeCard(data));
  });

/** Where the human left the dashboard's cards after a drag or a resize, for one breakpoint. */
export const saveDashboardLayout = createServerFn({ method: "POST" })
  .validator((layout: { breakpoint: string; items: Placed[] }) => layout)
  .handler(async ({ data }) => {
    const user = await requireHuman();
    await shown(() => consoleService().saveDashboardLayout(user, data));
  });

/** 恢复默认布局. */
export const resetDashboardLayout = createServerFn({ method: "POST" }).handler(async () => {
  const user = await requireHuman();
  await shown(() => consoleService().resetDashboardLayout(user));
});

/** The latest orders, of every strategy or of the one named. */
export const listRecentOrders = createServerFn({ method: "GET" })
  .validator((strategy: string | undefined) => strategy)
  .handler(async ({ data }) => {
    await signedIn();
    return shown(() => consoleService().recentOrders(data));
  });

/** 刷新 on the run page: asks the strategy for a new report; no passkey, it moves nothing. */
export const refreshReport = createServerFn({ method: "POST" })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    await requireHuman();
    await shown(() => consoleService().askReport(data));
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
