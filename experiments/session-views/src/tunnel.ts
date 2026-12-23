/**
 * A cloudflared quick tunnel to the local server.
 *
 * Quick tunnels do not work when ~/.cloudflared has a config.yaml
 * (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/).
 * That file is the person's, so it is neither read, changed nor moved: cloudflared runs with HOME
 * set to an empty directory made for this run, where it finds no configuration, and the directory
 * is removed when the tunnel stops.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const BREW_HINT =
  "cloudflared is not installed. Install it with Homebrew: brew install cloudflared";

const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/** The address a cloudflared log line announces, if it does. */
export function parseTunnelUrl(line: string): string | undefined {
  return TUNNEL_URL.exec(line)?.[0];
}

export function hasCloudflared(): boolean {
  const result = spawnSync("cloudflared", ["--version"], { stdio: "ignore" });
  return result.error === undefined && result.status === 0;
}

export interface Tunnel {
  /** The public address, once cloudflared has announced it. */
  url: Promise<string>;
  /** Stops cloudflared and removes its scratch directory. */
  stop(): Promise<void>;
  /** Resolves when cloudflared ends by itself or is stopped. */
  exited: Promise<void>;
}

export function startTunnel(port: number): Tunnel {
  const home = mkdtempSync(join(tmpdir(), "probe-cloudflared-"));
  const child: ChildProcess = spawn(
    "cloudflared",
    ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`],
    { env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
  );

  let announce: (url: string) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const url = new Promise<string>((resolve, reject) => {
    announce = resolve;
    fail = reject;
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      rmSync(home, { recursive: true, force: true });
      fail(new Error("cloudflared ended before it announced an address"));
      resolve();
    });
  });
  child.once("error", (error) => fail(error));

  let buffer = "";
  const onData = (chunk: Buffer) => {
    buffer += chunk.toString();
    const found = parseTunnelUrl(buffer);
    if (found) {
      announce(found);
      buffer = "";
    } else if (buffer.length > 20_000) {
      buffer = buffer.slice(-2_000);
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);

  return {
    url,
    exited,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await exited;
    },
  };
}

/** Polls until the address answers from outside: our server says so in a header of its own. */
export async function waitUntilAnswers(address: string, timeoutMs = 90_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(address, { method: "GET", signal: AbortSignal.timeout(5_000) });
      if (response.headers.get("x-probe") === "ready") {
        return true;
      }
    } catch {
      // The name does not resolve yet, or the edge has no route yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  return false;
}
