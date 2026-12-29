/**
 * How the servers of this folder keep the call of a page that card-host loaded again out of
 * `server.calls`. When the host loses a card's opening call, `card.open` loads the page again
 * (card-host.ts), and the server gets the opening call twice: the second one must not count in a
 * test that counts the calls of its own steps. Before it loads the page again, card-host posts this
 * message to the server's address with the tool and arguments it will call, and the server then
 * puts the next call that matches in `reopened` instead of `calls`.
 */

/** The method of the message that card-host posts before it loads a page again. */
export const REOPENING = "x-card-host/reopening";

/** JSON with the keys of every object in order, so that the same arguments compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

export class Reopenings {
  private readonly pending: string[] = [];

  /** Remember a message of `REOPENING`. */
  expect(rpc: { method?: string; params?: { tool?: unknown; args?: unknown } }): boolean {
    if (rpc.method !== REOPENING) {
      return false;
    }
    this.pending.push(canonical([rpc.params?.tool, rpc.params?.args ?? {}]));
    return true;
  }

  /** Whether a call is the one that was announced (and so is not counted); each message covers one call. */
  take(tool: string, args: Record<string, unknown>): boolean {
    const at = this.pending.indexOf(canonical([tool, args]));
    if (at < 0) {
      return false;
    }
    this.pending.splice(at, 1);
    return true;
  }
}
