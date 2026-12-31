// Sunshine's DEV stack for the owner's signer, from a Claude cloud session:
// `bun .claude/skills/dev/dev.ts`.
//
// A cloud session can be reached by nobody. Tailscale connects out, so once this machine is on the
// owner's tailnet his signer, the device he signs on, opens what runs here. What runs is the repository's own stack under the
// machine's name on the tailnet (`apps/e2e/src/away.ts`); this file only brings people to it, and
// hands it what the owner set up before (`signer.json`, beside this file).
//
// No key is handled: the owner signs the machine in by a link.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = join(tmpdir(), "sunshine-tailscale");
const SOCKET = join(HOME, "tailscaled.sock");
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Where the two programs are: installed already, or fetched here as Tailscale hands them out. */
async function programs(): Promise<{ tailscale: string; tailscaled: string }> {
  const found = join(HOME, "bin");
  const here = { tailscale: join(found, "tailscale"), tailscaled: join(found, "tailscaled") };
  if (existsSync(here.tailscaled)) return here;
  mkdirSync(found, { recursive: true });
  const listed = await fetch("https://pkgs.tailscale.com/stable/?mode=json");
  const { Tarballs } = (await listed.json()) as { Tarballs: Record<string, string> };
  const name = Tarballs[process.arch === "arm64" ? "arm64" : "amd64"]!;
  const packed = await fetch(`https://pkgs.tailscale.com/stable/${name}`);
  const file = join(HOME, name);
  writeFileSync(file, new Uint8Array(await packed.arrayBuffer()));
  execFileSync("tar", ["xzf", file, "-C", found, "--strip-components=1"]);
  return here;
}

interface Tailnet {
  /** This machine's name on the tailnet, which has a certificate. */
  host: string;
  /** Hands what is asked of `https://host:port` to `to` on this machine. */
  serve(port: 443 | 8443, to: string): void;
  /** Whether it is still on the tailnet: its program may have ended, or the machine been signed out. */
  on(): boolean;
  /** Signs this machine out: its key is good for nothing from then on, whatever the tailnet's
   * own time for a key is. */
  leave(): void;
}

/**
 * Joins the owner's tailnet and says under which name this machine is reached there. A machine that
 * is not signed in yet gets a link to sign in by, which `ask` shows the owner; this waits until he has.
 */
async function tailnet(name: string, ask: (link: string) => void): Promise<Tailnet> {
  const { tailscale, tailscaled } = await programs();
  const run = (...args: string[]): string =>
    execFileSync(tailscale, [`--socket=${SOCKET}`, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const status = (): { BackendState: string; AuthURL: string; Self: { DNSName: string } } =>
    JSON.parse(run("status", "--json"));
  const up = (): boolean => {
    try {
      return status().BackendState !== "";
    } catch {
      return false;
    }
  };
  if (!up()) {
    // A cloud machine gives no network device of its own to anyone: Tailscale carries it itself.
    const log = openSync(join(HOME, "tailscaled.log"), "a");
    const args = [`--state=${join(HOME, "state")}`, `--socket=${SOCKET}`, `--statedir=${HOME}`];
    const daemon = spawn(tailscaled, [...args, "--tun=userspace-networking"], {
      detached: true,
      stdio: ["ignore", log, log],
    });
    daemon.unref();
    for (let i = 0; i < 50 && !up(); i++) await wait(200);
  }
  if (status().BackendState !== "Running") {
    const joining = spawn(
      tailscale,
      [
        `--socket=${SOCKET}`,
        "up",
        `--hostname=${name}`,
        "--accept-routes=false",
        "--accept-dns=false",
      ],
      { detached: true, stdio: "ignore" },
    );
    joining.unref();
    let asked = "";
    for (let i = 0; i < 1800 && status().BackendState !== "Running"; i++) {
      const link = status().AuthURL;
      if (link && link !== asked) ask((asked = link));
      await wait(1000);
    }
  }
  const now = status();
  if (now.BackendState !== "Running") throw new Error("nobody signed this machine in to a tailnet");
  return {
    host: now.Self.DNSName.replace(/\.$/, ""),
    serve: (port, to) => void run("serve", "--bg", `--https=${port}`, to),
    on: () => up() && status().BackendState === "Running",
    leave: () => void run("logout"),
  };
}

const repository = join(import.meta.dirname, "../../..");
const kept = join(import.meta.dirname, "signer.json");
const joined = () =>
  tailnet("sunshine-dev", (link) =>
    console.log(`Sign this machine in to your tailnet:\n  ${link}\n`),
  );
let net = await joined();
console.log(`On the signer, with Tailscale on: https://${net.host}\n`);

// The stack itself, which says where it answers on this machine once it is up.
const POINTER = join(tmpdir(), "sunshine-away.json");
const stack = spawn("bun", ["src/away.ts", net.host, kept], {
  cwd: join(repository, "apps/e2e"),
  stdio: ["ignore", "inherit", "inherit"],
});
const door = (): string | null => {
  try {
    const said = JSON.parse(readFileSync(POINTER, "utf8")) as { host: string; door: string };
    return said.host === net.host ? said.door.replace("https://", "https+insecure://") : null;
  } catch {
    return null;
  }
};
// One door for both names: the stack tells the console from the strategies' pages by the name asked
// for. Its certificate is its own; Tailscale's is what the signer sees.
let served = "";
function serve(): void {
  const to = door();
  if (to === null || to === served) return;
  net.serve(443, to);
  net.serve(8443, to);
  served = to;
  console.log("the signer is brought to it");
}

// Stopped by hand the machine stays signed in, so that the next one has the same name. When the
// stack ends by itself, because nobody opened it for hours, the machine is signed out of the tailnet:
// how long a key is good for there is the tailnet's own setting, and this is how long it is used.
let stopping = false;
stack.on("exit", () => {
  if (!stopping)
    try {
      net.leave();
      console.log("signed out of the tailnet");
    } catch (e) {
      console.log(`not signed out of the tailnet: ${String(e)}`);
    }
  process.exit();
});
const stop = (): void => {
  stopping = true;
  stack.kill("SIGTERM");
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// Tailscale is kept up as the stack keeps itself up.
let looking = false;
setInterval(() => {
  if (looking || stopping) return;
  looking = true;
  void (async () => {
    try {
      if (!net.on()) {
        console.log("Tailscale is not there: joining again");
        net = await joined();
        served = "";
      }
      serve();
    } catch (e) {
      console.log(`not kept up this time: ${String(e)}`);
    } finally {
      looking = false;
    }
  })();
}, 5_000);
