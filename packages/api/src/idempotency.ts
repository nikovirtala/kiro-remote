/**
 * Idempotency-Key handling for state-changing calls.
 *
 * A call takes its key before it runs (per authenticated sub): a conditional write puts a
 * reservation on the key, with a random owner token, the request's fingerprint, the time it runs
 * out and the ids the call mints. The handler runs only for the owner. Its status + body are then
 * stored for 24h, with the fingerprint (method, route or tool, canonical input), and the
 * reservation released, in one transaction that needs the owner's token. A replay of the same key
 * with the same fingerprint returns the STORED result verbatim without re-running the handler, so
 * a retried launch never enqueues a second command. A replay with a different fingerprint is
 * refused with {@link IdempotencyKeyReuseError}.
 *
 * A second call that finds the key reserved waits for the first for a few seconds and returns its
 * result, or is refused with {@link IdempotencyKeyInProgressError} (409). A reservation runs out
 * after {@link IDEMPOTENCY_RESERVATION_MS}, longer than the API Lambda lives, so a retry may take
 * over the key of a call that died, and the handler runs again under the ids of the first run
 * (`run.ids`, `run.recovered`) so it finishes what the first began. A write that keeps no ids on its
 * rows (link, unlink, wait, stop waiting) records the answer it gives on the reservation, in the
 * transaction of the write (`run.hold`), and a retry that takes the key over reads it back
 * (`run.effect`): it answers as the first call did without writing again. A call that throws or
 * answers outside 2xx releases the key at once.
 *
 * The reservation is its own item, beside the result: a version without reservations reads
 * only results, so a rollback never replays a reservation as a response.
 *
 * This is the ONE implementation: the REST routes call {@link withIdempotency}
 * with the Idempotency-Key header, and the in-process /mcp transport calls
 * {@link withIdempotentResult} (a thin JSON wrapper over it) with the tool's
 * `idempotencyKey`. The stdio MCP client sends its key as the header, so it is
 * served by the REST path.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_PATTERN,
  IDEMPOTENCY_POLL_MS,
  IDEMPOTENCY_WAIT_MS,
  IdempotencyKeyLostError,
  type IdempotentRun,
  mintCallIds,
  type Repository,
} from "@nikovirtala/kiro-remote-core";
import type { HttpRequest, HttpResponse } from "./http.ts";
import { BadRequestError, IdempotencyKeyInProgressError, UnprocessableError } from "./problem.ts";

export { IdempotencyKeyInProgressError };

/** 422 raised when an Idempotency-Key is replayed with a different request. */
export class IdempotencyKeyReuseError extends UnprocessableError {
  constructor() {
    super(
      "this idempotency key was already used for a different request; use a new key for a different request, or repeat the original request unchanged",
      "idempotency-key-reused",
    );
    this.name = "IdempotencyKeyReuseError";
  }
}

/** Extract the required Idempotency-Key header or throw a 400. */
export function requireIdempotencyKey(req: HttpRequest): string {
  const key = optionalIdempotencyKey(req);
  if (key === undefined) {
    throw new BadRequestError("Idempotency-Key header is required", "missing-idempotency-key");
  }
  return key;
}

/**
 * Extract the Idempotency-Key header when present (undefined when absent or
 * blank). Throws a 400 when it is longer than the limit or has characters
 * outside the allowed set.
 */
export function optionalIdempotencyKey(req: HttpRequest): string | undefined {
  const raw = req.headers["idempotency-key"]?.trim();
  if (!raw) {
    return undefined;
  }
  if (raw.length > IDEMPOTENCY_KEY_MAX_LENGTH || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw new BadRequestError(
      `Idempotency-Key must be 1-${IDEMPOTENCY_KEY_MAX_LENGTH} characters from A-Z a-z 0-9 . _ ~ : -`,
      "invalid-idempotency-key",
    );
  }
  return raw;
}

/** JSON with object keys sorted recursively and `undefined` members dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? "null";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => sortKeys(v ?? null));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) {
        out[k] = sortKeys(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * SHA-256 (hex) of a request: the method (or transport), the route or tool, and
 * the canonical input. The input must be the VALIDATED input (after zod
 * defaults), so `{}` and an explicit default fingerprint the same.
 */
export function fingerprintRequest(method: string, target: string, input: unknown): string {
  return createHash("sha256")
    .update(canonicalJson([method, target, input]))
    .digest("hex");
}

/** Fingerprint a REST request: its method, concrete path (ids included) and validated body. */
export function fingerprintRestRequest(req: HttpRequest, input: unknown = null): string {
  return fingerprintRequest(req.method, req.path, input);
}

/** The persisted shape of a prior idempotent response. */
interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** The stored response, or a refusal when it belongs to a different request. */
function replay(
  stored: { response: Record<string, unknown>; fingerprint?: string },
  fingerprint: string,
): HttpResponse {
  // Entries stored before fingerprints existed carry none and stay valid.
  if (stored.fingerprint !== undefined && stored.fingerprint !== fingerprint) {
    throw new IdempotencyKeyReuseError();
  }
  const r = stored.response as unknown as StoredResponse;
  return { status: r.status, headers: r.headers, body: r.body };
}

/** What a caller of {@link withIdempotency} can set. */
export interface IdempotencyOptions {
  /** How many ids the call mints and keeps on the key (see {@link IdempotentRun}). Default 0. */
  ids?: number;
  /** Mints those ids; the service's own generator in tests. */
  newId?: () => string;
  /** Waits between looks at a key another call holds. */
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the call that holds the key. */
  waitMs?: number;
}

/** How often the result is stored before the call gives up and leaves its reservation to run out. */
const COMPLETE_ATTEMPTS = 3;

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Run `fn` under idempotency protection for (sub, key). Returns the stored
 * response on replay, otherwise takes the key, runs `fn`, stores its result with
 * `fingerprint`, and returns it. Throws {@link IdempotencyKeyReuseError} when
 * the key belongs to a different request, and {@link IdempotencyKeyInProgressError}
 * when another call holds the key and does not finish within the wait.
 */
export async function withIdempotency(
  repo: Repository,
  sub: string,
  key: string,
  fingerprint: string,
  fn: (run: IdempotentRun) => Promise<HttpResponse>,
  opts: IdempotencyOptions = {},
): Promise<HttpResponse> {
  const sleep = opts.sleep ?? defaultSleep;
  const polls = Math.ceil((opts.waitMs ?? IDEMPOTENCY_WAIT_MS) / IDEMPOTENCY_POLL_MS);

  // A stored result needs no reservation (and a result stored before reservations existed is one).
  const stored = await repo.getIdempotency(sub, key);
  if (stored) {
    return replay(stored, fingerprint);
  }

  const owner = randomUUID();
  const mint = mintCallIds(opts.ids ?? 0, opts.newId);
  let run: IdempotentRun | undefined;
  for (let waited = 0; run === undefined; ) {
    const taken = await repo.reserveIdempotency(sub, key, { owner, fingerprint, ids: mint });
    if (taken.outcome === "reserved") {
      run = {
        ids: taken.ids,
        recovered: taken.recovered,
        hold: { sub, key, owner },
        ...(taken.effect ? { effect: taken.effect } : {}),
      };
    } else if (taken.outcome === "mismatch") {
      throw new IdempotencyKeyReuseError();
    } else if (taken.outcome === "held") {
      if (waited++ >= polls) {
        throw new IdempotencyKeyInProgressError();
      }
      await sleep(IDEMPOTENCY_POLL_MS);
      const done = await repo.getIdempotency(sub, key);
      if (done) {
        return replay(done, fingerprint);
      }
    }
    // "vanished": the holder let go between our write and read; take it now.
  }

  // The call that held the key may have finished between the read above and the reservation. Its
  // result and the release of its reservation are one transaction, so the result is visible now.
  const finished = await repo.getIdempotency(sub, key);
  if (finished) {
    await repo.releaseIdempotency(sub, key, owner).catch(() => undefined);
    return replay(finished, fingerprint);
  }

  let response: HttpResponse;
  try {
    response = await fn(run);
  } catch (err) {
    // An error is not stored: a retry with the same key runs again.
    await repo.releaseIdempotency(sub, key, owner).catch(() => undefined);
    if (err instanceof IdempotencyKeyLostError) {
      // A write found the key taken over by a retry, which went on from there. This caller has
      // no result to give; it sends the same key again, as for a call that is still running.
      throw new IdempotencyKeyInProgressError();
    }
    throw err;
  }

  // Only cache successful (2xx) results; errors may be transient and should be
  // retryable with the same key.
  if (response.status >= 200 && response.status < 300) {
    let stored: boolean | undefined;
    for (let attempt = 0; attempt < COMPLETE_ATTEMPTS && stored === undefined; attempt++) {
      try {
        stored = await repo.completeIdempotency(
          sub,
          key,
          owner,
          response as unknown as Record<string, unknown>,
          fingerprint,
        );
      } catch {
        // Not a lost key (throttling, a conflicting transaction): a moment, then again.
        if (attempt + 1 < COMPLETE_ATTEMPTS) {
          await sleep(IDEMPOTENCY_POLL_MS);
        }
      }
    }
    if (stored === undefined) {
      // The effect happened and the result could not be stored. The reservation stays, still this
      // call's own: it runs out, and a retry takes the key over under the same ids.
      return response;
    }
    if (!stored) {
      // This call lost the key (it ran past its reservation and a retry took it over, or a result
      // is stored already). It writes nothing; the result that stands is the one every caller sees.
      // The reservation is only let go once a result is there, so a reservation that is still this
      // call's own is never deleted without one.
      const winner = await repo.getIdempotency(sub, key).catch(() => null);
      if (winner) {
        await repo.releaseIdempotency(sub, key, owner).catch(() => undefined);
        return replay(winner, fingerprint);
      }
    }
  } else {
    await repo.releaseIdempotency(sub, key, owner).catch(() => undefined);
  }

  return response;
}

/**
 * {@link withIdempotency} for a JSON-serializable value instead of an HTTP
 * response (the in-process MCP transport). A thrown error is not stored.
 */
export async function withIdempotentResult<T>(
  repo: Repository,
  sub: string,
  key: string,
  fingerprint: string,
  fn: (run: IdempotentRun) => Promise<T>,
  opts: IdempotencyOptions = {},
): Promise<T> {
  const res = await withIdempotency(
    repo,
    sub,
    key,
    fingerprint,
    async (run) => ({
      status: 200,
      headers: {},
      body: JSON.stringify((await fn(run)) ?? null),
    }),
    opts,
  );
  return JSON.parse(res.body) as T;
}
