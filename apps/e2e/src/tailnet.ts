// Tailscale on a machine nothing can reach from outside, such as a cloud session: it connects out, so
// the owner's phone, on the same tailnet, opens what runs here. No key is handled: the owner signs in
// by a link.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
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

/** Where a stack that runs for a phone says how to reach it, for whoever fills or looks at it. */
export const POINTER = join(tmpdir(), "sunshine-phone.json");
export interface Running {
  dir: string;
  host: string;
  console: string;
  setupCode: string;
}

export interface Tailnet {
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
export async function tailnet(name: string, ask: (link: string) => void): Promise<Tailnet> {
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
