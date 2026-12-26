/**
 * In-memory stand-ins for the DynamoDB document client and S3 client, for
 * tests. They interpret only the command shapes and expression dialect the
 * {@link Repository} uses (simple conditions, `SET` updates, key conditions on
 * PK plus `begins_with` / `BETWEEN` on SK, transactional put/delete), so the
 * real Repository code, expressions included, runs in unit tests.
 */

type Item = Record<string, unknown>;
type Names = Record<string, string>;
type Values = Record<string, unknown>;

function conditionalFailure(): Error {
  return Object.assign(new Error("conditional check failed"), {
    name: "ConditionalCheckFailedException",
  });
}

function resolveName(token: string, names: Names): string {
  return token.startsWith("#") ? (names[token] ?? token) : token;
}

/**
 * True when the condition holds for `item` (undefined = no item). `OR` binds weaker than `AND`, as
 * in DynamoDB; a clause may be a parenthesised group. Clauses: `attribute_not_exists(x)` and `attribute_exists(x)`
 * (`x` may be an alias), and `name = | < | <= | > | >= :value`.
 */
function holds(
  expr: string | undefined,
  item: Item | undefined,
  names: Names,
  values: Values,
): boolean {
  if (!expr) {
    return true;
  }
  return splitTop(expr, "OR").some((conj) =>
    splitTop(conj, "AND").every((clause) => {
      const c = clause.trim();
      // A clause in parentheses is an expression of its own: `a AND (b OR c)`.
      return isWrapped(c)
        ? holds(c.slice(1, -1), item, names, values)
        : clauseHolds(c, item, names, values);
    }),
  );
}

/** Split on a keyword that is outside every parenthesis (`attribute_exists(x)` and `IN (...)` stay whole). */
function splitTop(expr: string, keyword: "AND" | "OR"): string[] {
  const parts: string[] = [];
  const re = new RegExp(`^\\s+${keyword}\\s+`);
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (depth === 0 && /\s/.test(ch ?? "")) {
      const m = re.exec(expr.slice(i));
      if (m) {
        parts.push(expr.slice(start, i));
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

/** Whether the whole clause is one parenthesised group, `( ... )`. */
function isWrapped(c: string): boolean {
  if (!c.startsWith("(") || !c.endsWith(")")) {
    return false;
  }
  let depth = 0;
  for (let i = 0; i < c.length; i++) {
    depth += c[i] === "(" ? 1 : c[i] === ")" ? -1 : 0;
    if (depth === 0 && i < c.length - 1) {
      return false;
    }
  }
  return true;
}

function clauseHolds(c: string, item: Item | undefined, names: Names, values: Values): boolean {
  // The attribute may be an alias (`#name`), as DynamoDB allows. A missing attribute, and a missing
  // item, satisfy attribute_not_exists, as in DynamoDB.
  let m = /^attribute_not_exists\(([#\w]+)\)$/.exec(c);
  if (m) {
    return item === undefined || item[resolveName(m[1], names)] === undefined;
  }
  m = /^attribute_exists\(([#\w]+)\)$/.exec(c);
  if (m) {
    return item !== undefined && item[resolveName(m[1], names)] !== undefined;
  }
  m = /^([#\w]+)\s*(=|<=|>=|<|>)\s*(:\w+)$/.exec(c);
  if (m) {
    if (item === undefined) {
      return false;
    }
    const actual = item[resolveName(m[1], names)];
    const want = values[m[3]];
    if (m[2] === "=") {
      return JSON.stringify(actual ?? null) === JSON.stringify(want ?? null);
    }
    // An ordering against a missing attribute is false, as in DynamoDB.
    if (typeof actual !== typeof want || actual === undefined) {
      return false;
    }
    const a = actual as number | string;
    const w = want as number | string;
    return m[2] === "<=" ? a <= w : m[2] === ">=" ? a >= w : m[2] === "<" ? a < w : a > w;
  }
  throw new Error(`MemoryDdb: unsupported condition clause: ${c}`);
}

function applyUpdate(expr: string, item: Item, names: Names, values: Values): void {
  const [setPart, removePart] = expr.replace(/^\s*SET\s+/i, "").split(/\s+REMOVE\s+/i);
  // Every right-hand side is read from the item as it was before the update, as in DynamoDB.
  const before: Item = structuredClone(item);
  for (const assignment of setPart.split(/,\s*(?=[#\w]+\s*=)/)) {
    const m = /^\s*([#\w]+)\s*=\s*(.+?)\s*$/.exec(assignment);
    if (!m) {
      throw new Error(`MemoryDdb: unsupported update clause: ${assignment}`);
    }
    const target = resolveName(m[1], names);
    const rhs = m[2];
    const plus = /^([#\w]+)\s*\+\s*(:\w+)$/.exec(rhs);
    if (plus) {
      item[target] = (Number(before[resolveName(plus[1], names)]) || 0) + Number(values[plus[2]]);
    } else if (/^if_not_exists\(/.test(rhs)) {
      const inner = /^if_not_exists\(\s*([#\w]+)\s*,\s*(:\w+)\s*\)$/.exec(rhs);
      if (!inner) {
        throw new Error(`MemoryDdb: unsupported update value: ${rhs}`);
      }
      const attr = resolveName(inner[1], names);
      item[target] = structuredClone(before[attr] === undefined ? values[inner[2]] : before[attr]);
    } else if (rhs.startsWith(":")) {
      item[target] = structuredClone(values[rhs]);
    } else {
      throw new Error(`MemoryDdb: unsupported update value: ${rhs}`);
    }
  }
  for (const attr of (removePart ?? "").split(",")) {
    if (attr.trim()) {
      delete item[resolveName(attr.trim(), names)];
    }
  }
}

/** What one Query page holds at most, as in DynamoDB: 1 MB of items. */
export const QUERY_PAGE_BYTES = 1024 * 1024;

/**
 * The page a Query gives out of the `rows` it matched, sorted: at most `limit` items, and at most
 * 1 MB of them (the first item is always given), with LastEvaluatedKey when rows are left, as
 * DynamoDB does. The fakes of the other packages use it for their base-table Query.
 */
export function queryPage<T extends Record<string, unknown>>(
  rows: readonly T[],
  limit?: number,
): { Items: T[]; LastEvaluatedKey?: { PK: unknown; SK: unknown } } {
  let end = rows.length;
  if (typeof limit === "number") {
    end = Math.min(end, limit);
  }
  let bytes = 0;
  for (let i = 0; i < end; i++) {
    bytes += itemBytes(rows[i] as Item);
    if (bytes > QUERY_PAGE_BYTES && i > 0) {
      end = i;
      break;
    }
  }
  const page = rows.slice(0, end);
  const last = page[page.length - 1];
  return {
    Items: page.map((r) => structuredClone(r)),
    ...(end < rows.length && last ? { LastEvaluatedKey: { PK: last.PK, SK: last.SK } } : {}),
  };
}

/** An item's size as DynamoDB counts it, near enough: attribute names and values in UTF-8. */
function itemBytes(item: Item): number {
  return Buffer.byteLength(JSON.stringify(item));
}

export interface LoggedCommand {
  name: string;
  input: Record<string, unknown>;
}

const isLinkOrWaitKey = (key: Item | undefined): boolean =>
  key !== undefined &&
  (String(key.PK).startsWith("GHPR#") ||
    String(key.SK).startsWith("LINK#") ||
    String(key.SK).startsWith("WAIT#"));

const isFeedEvent = (item: Item | undefined): boolean =>
  item !== undefined && String(item.PK).startsWith("FEED#") && String(item.SK).startsWith("EVT#");

/**
 * The commands that changed a link or a wait without writing a change feed event in the same
 * transaction. A refresh of a link's head or base alone (an update that does not touch `prState`)
 * is not a change a reader follows. The ark ADR 9t6n5jc6 rule: no state change without its event.
 */
export function feedViolations(log: readonly LoggedCommand[]): LoggedCommand[] {
  const out: LoggedCommand[] = [];
  for (const cmd of log) {
    const input = cmd.input;
    if (cmd.name === "TransactWriteCommand") {
      const ops = input.TransactItems as Array<Record<string, Record<string, unknown>>>;
      const writesFeed = ops.some((op) => isFeedEvent(op.Put?.Item as Item | undefined));
      const touches = ops.some((op) =>
        isLinkOrWaitKey((op.Put?.Item ?? op.Delete?.Key ?? op.Update?.Key) as Item | undefined),
      );
      if (touches && !writesFeed) {
        out.push(cmd);
      }
    } else if (cmd.name === "PutCommand" && isLinkOrWaitKey(input.Item as Item)) {
      out.push(cmd);
    } else if (cmd.name === "DeleteCommand" && isLinkOrWaitKey(input.Key as Item)) {
      out.push(cmd);
    } else if (
      cmd.name === "UpdateCommand" &&
      isLinkOrWaitKey(input.Key as Item) &&
      String(input.UpdateExpression).includes("prState")
    ) {
      out.push(cmd);
    }
  }
  return out;
}

/**
 * The status clauses of a condition, `#status <> :v` and `#status IN (:a, :b)`, kept apart from
 * {@link holds}: they are read here, against the item the command is for, and taken out of the
 * expression that goes on. `<>` holds when the attribute (or the whole item) is absent, as in
 * DynamoDB, and `IN` does not.
 */
const STATUS_CLAUSE = /^#status\s*(?:<>\s*(:\w+)|IN\s*\(([^)]*)\))$/;

function takeStatusClauses(
  expr: string | undefined,
  item: Item | undefined,
  names: Names,
  values: Values,
): { rest: string | undefined; holds: boolean } {
  if (!expr) {
    return { rest: expr, holds: true };
  }
  const status = item?.[resolveName("#status", names)];
  const kept: string[] = [];
  let ok = true;
  for (const clause of expr.split(/\s+AND\s+/)) {
    const m = STATUS_CLAUSE.exec(clause.trim());
    if (!m) {
      kept.push(clause);
    } else if (m[1]) {
      ok &&= JSON.stringify(status ?? null) !== JSON.stringify(values[m[1]] ?? null);
    } else {
      ok &&=
        status !== undefined &&
        (m[2] ?? "")
          .split(",")
          .some((v) => JSON.stringify(values[v.trim()]) === JSON.stringify(status));
    }
  }
  return { rest: kept.length > 0 ? kept.join(" AND ") : undefined, holds: ok };
}

export class MemoryDdb {
  /** `PK\u0000SK` -> item. */
  readonly store = new Map<string, Item>();
  /** Every command sent, for assertions. */
  readonly sent: string[] = [];
  /** Every command with its input, for {@link feedViolations}. */
  readonly log: LoggedCommand[] = [];
  /** Optional fault injection: throw this for the next command with that name. */
  failNext = new Map<string, Error>();
  private readonly interleaved: Array<{
    when: (name: string, input: Record<string, unknown>) => boolean;
    run: () => void | Promise<void>;
  }> = [];

  /**
   * Run `run` once, just before the next command `when` accepts is applied: another worker's write
   * landing between this worker's read and its write. `run` may send commands of its own (it is
   * taken off the list first, so it does not trigger itself).
   */
  interleave(
    when: (name: string, input: Record<string, unknown>) => boolean,
    run: () => void | Promise<void>,
  ): void {
    this.interleaved.push({ when, run });
  }

  private k(pk: unknown, sk: unknown): string {
    return `${String(pk)}\u0000${String(sk)}`;
  }

  items(): Item[] {
    return [...this.store.values()];
  }

  get(pk: string, sk: string): Item | undefined {
    return this.store.get(this.k(pk, sk));
  }

  put(item: Item): void {
    this.store.set(this.k(item.PK, item.SK), structuredClone(item));
  }

  async send(cmd: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }): Promise<unknown> {
    const name = cmd.constructor.name;
    this.sent.push(name);
    this.log.push({ name, input: cmd.input });
    const hookAt = this.interleaved.findIndex((h) => h.when(name, cmd.input));
    if (hookAt >= 0) {
      const [hook] = this.interleaved.splice(hookAt, 1);
      await hook?.run();
    }
    const injected = this.failNext.get(name);
    if (injected) {
      this.failNext.delete(name);
      throw injected;
    }
    const target = (cmd.input.Key ?? cmd.input.Item) as Item | undefined;
    const status = takeStatusClauses(
      cmd.input.ConditionExpression as string | undefined,
      target ? this.store.get(this.k(target.PK, target.SK)) : undefined,
      (cmd.input.ExpressionAttributeNames ?? {}) as Names,
      (cmd.input.ExpressionAttributeValues ?? {}) as Values,
    );
    if (!status.holds) {
      throw conditionalFailure();
    }
    const input =
      status.rest === cmd.input.ConditionExpression
        ? cmd.input
        : { ...cmd.input, ConditionExpression: status.rest };
    const names = (input.ExpressionAttributeNames ?? {}) as Names;
    const values = (input.ExpressionAttributeValues ?? {}) as Values;
    switch (name) {
      case "PutCommand": {
        const item = input.Item as Item;
        const existing = this.store.get(this.k(item.PK, item.SK));
        if (!holds(input.ConditionExpression as string | undefined, existing, names, values)) {
          throw conditionalFailure();
        }
        this.put(item);
        return {};
      }
      case "GetCommand": {
        const key = input.Key as Item;
        const found = this.store.get(this.k(key.PK, key.SK));
        return { Item: found ? structuredClone(found) : undefined };
      }
      case "DeleteCommand": {
        const key = input.Key as Item;
        const k = this.k(key.PK, key.SK);
        const old = this.store.get(k);
        if (!holds(input.ConditionExpression as string | undefined, old, names, values)) {
          throw conditionalFailure();
        }
        this.store.delete(k);
        return { Attributes: old ? structuredClone(old) : undefined };
      }
      case "UpdateCommand": {
        const key = input.Key as Item;
        const k = this.k(key.PK, key.SK);
        const existing = this.store.get(k);
        if (!holds(input.ConditionExpression as string | undefined, existing, names, values)) {
          throw conditionalFailure();
        }
        const next: Item = existing ? structuredClone(existing) : { PK: key.PK, SK: key.SK };
        applyUpdate(input.UpdateExpression as string, next, names, values);
        this.store.set(k, next);
        return {
          Attributes: structuredClone(input.ReturnValues === "ALL_OLD" ? existing : next),
        };
      }
      case "QueryCommand":
        return this.query(input, values);
      case "ScanCommand":
        return this.scan(input);
      case "TransactWriteCommand":
        return this.transact(input.TransactItems as Record<string, Record<string, unknown>>[]);
      default:
        throw new Error(`MemoryDdb: unhandled command ${name}`);
    }
  }

  private query(input: Record<string, unknown>, values: Values): unknown {
    const index = input.IndexName as string | undefined;
    const pkAttr = index ? `${index}PK` : "PK";
    const skAttr = index ? `${index}SK` : "SK";
    const expr = input.KeyConditionExpression as string;
    const pk = values[":pk"];
    let rows = this.items().filter((i) => i[pkAttr] === pk);
    const begins = /begins_with\((?:GSI\d)?SK, (:\w+)\)/.exec(expr);
    const between = /SK BETWEEN (:\w+) AND (:\w+)/.exec(expr);
    if (begins) {
      const prefix = String(values[begins[1]]);
      rows = rows.filter((i) => String(i[skAttr]).startsWith(prefix));
    } else if (between) {
      const lo = String(values[between[1]]);
      const hi = String(values[between[2]]);
      rows = rows.filter((i) => String(i[skAttr]) >= lo && String(i[skAttr]) <= hi);
    }
    rows.sort((a, b) => String(a[skAttr]).localeCompare(String(b[skAttr])));
    if (input.ScanIndexForward === false) {
      rows.reverse();
    }
    return queryPage(rows, input.Limit as number | undefined);
  }

  /**
   * A scan of the table or of one index, with pages (`Limit`) and a projection of attribute names
   * (aliases resolved). A `FilterExpression` is not interpreted: the caller keeps what it needs.
   */
  private scan(input: Record<string, unknown>): unknown {
    const index = input.IndexName as string | undefined;
    const rows = this.items()
      .filter((i) => !index || i[`${index}PK`] !== undefined)
      .sort((a, b) => `${a.PK}\u0000${a.SK}`.localeCompare(`${b.PK}\u0000${b.SK}`));
    const start = Number((input.ExclusiveStartKey as { offset?: number } | undefined)?.offset ?? 0);
    const limit = typeof input.Limit === "number" ? input.Limit : rows.length;
    const page = rows.slice(start, start + limit);
    const aliases = (input.ExpressionAttributeNames ?? {}) as Names;
    const names =
      typeof input.ProjectionExpression === "string"
        ? input.ProjectionExpression.split(",").map((n) => resolveName(n.trim(), aliases))
        : null;
    return {
      Items: page.map((r) =>
        structuredClone(
          names ? Object.fromEntries(names.filter((n) => n in r).map((n) => [n, r[n]])) : r,
        ),
      ),
      ...(start + limit < rows.length ? { LastEvaluatedKey: { offset: start + limit } } : {}),
    };
  }

  private transact(ops: Record<string, Record<string, unknown>>[]): unknown {
    const reasons: Array<{ Code: string }> = [];
    let failed = false;
    const keyOf = (op: Record<string, Record<string, unknown>>): Item => {
      const body = (op.Put ?? op.Delete ?? op.Update) as Record<string, unknown>;
      return (op.Put ? body.Item : body.Key) as Item;
    };
    for (const op of ops) {
      const body = (op.Put ?? op.Delete ?? op.Update) as Record<string, unknown>;
      const key = keyOf(op);
      const existing = this.store.get(this.k(key.PK, key.SK));
      const ok = holds(
        body.ConditionExpression as string | undefined,
        existing,
        (body.ExpressionAttributeNames ?? {}) as Names,
        (body.ExpressionAttributeValues ?? {}) as Values,
      );
      reasons.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
      failed ||= !ok;
    }
    if (failed) {
      throw Object.assign(new Error("transaction cancelled"), {
        name: "TransactionCanceledException",
        CancellationReasons: reasons,
      });
    }
    for (const op of ops) {
      if (op.Put) {
        this.put(op.Put.Item as Item);
      } else if (op.Update) {
        const key = op.Update.Key as Item;
        const k = this.k(key.PK, key.SK);
        const next: Item = this.store.has(k)
          ? structuredClone(this.store.get(k) as Item)
          : { PK: key.PK, SK: key.SK };
        applyUpdate(
          op.Update.UpdateExpression as string,
          next,
          (op.Update.ExpressionAttributeNames ?? {}) as Names,
          (op.Update.ExpressionAttributeValues ?? {}) as Values,
        );
        this.store.set(k, next);
      } else {
        const key = op.Delete.Key as Item;
        this.store.delete(this.k(key.PK, key.SK));
      }
    }
    return {};
  }
}

/**
 * Wraps any document client (the AWS Emulator's too) so that a test can run something just before a
 * command is sent: another worker's write landing between this worker's read and its write. Like
 * {@link MemoryDdb.interleave}, each hook runs once and is taken off the list before it runs.
 */
export class InterleavingClient {
  /** Every command sent, with its input. */
  readonly log: LoggedCommand[] = [];
  private readonly hooks: Array<{
    when: (name: string, input: Record<string, unknown>) => boolean;
    run: () => void | Promise<void>;
  }> = [];

  private readonly inner: {
    send(cmd: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown>;
  };

  constructor(inner: {
    send(cmd: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown>;
  }) {
    this.inner = inner;
  }

  interleave(
    when: (name: string, input: Record<string, unknown>) => boolean,
    run: () => void | Promise<void>,
  ): void {
    this.hooks.push({ when, run });
  }

  async send(cmd: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }): Promise<unknown> {
    const name = cmd.constructor.name;
    this.log.push({ name, input: cmd.input });
    const at = this.hooks.findIndex((h) => h.when(name, cmd.input));
    if (at >= 0) {
      const [hook] = this.hooks.splice(at, 1);
      await hook?.run();
    }
    return this.inner.send(cmd);
  }
}

export class MemoryS3 {
  readonly objects = new Map<string, string>();

  async send(cmd: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }): Promise<unknown> {
    const key = `${String(cmd.input.Bucket)}/${String(cmd.input.Key)}`;
    switch (cmd.constructor.name) {
      case "PutObjectCommand":
        this.objects.set(key, String(cmd.input.Body));
        return {};
      case "GetObjectCommand": {
        const body = this.objects.get(key);
        return { Body: { transformToString: async () => body } };
      }
      default:
        throw new Error(`MemoryS3: unhandled command ${cmd.constructor.name}`);
    }
  }
}

/** A session META item with sensible defaults, for seeding tests. */
export function sessionItem(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> & { PK: string; SK: "META"; id: string } {
  const ts = "2026-01-01T00:00:00.000Z";
  return {
    PK: `SESSION#${id}`,
    SK: "META",
    id,
    kiroSessionId: "sess_cloud_1",
    title: null,
    repos: ["octo/repo"],
    agent: null,
    mode: null,
    model: null,
    effort: null,
    status: "idle",
    activeTurnId: null,
    eventSeq: 0,
    createdBy: "user-sub-1",
    createdAt: ts,
    updatedAt: ts,
    version: 0,
    GSI1PK: "USER#user-sub-1",
    GSI1SK: ts,
    ...overrides,
  };
}

/** A Repository over fresh in-memory stores. */
export async function memoryRepository(now: () => number = () => Date.now()) {
  const { Repository } = await import("../repo/repository.ts");
  const ddb = new MemoryDdb();
  const s3 = new MemoryS3();
  const repo = new Repository({
    ddb: ddb as never,
    s3: s3 as never,
    tableName: "t",
    bucketName: "b",
    now,
  });
  return { repo, ddb, s3 };
}

/* ------------------------- Holding a call open in a test ------------------------- */

/** A held call: `entered` settles when a call reached the hold, `release` lets it go on. */
export interface Hold {
  entered: Promise<void>;
  release(): void;
}

function newHold(): Hold & { enter(): void; wait: Promise<void> } {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const wait = new Promise<void>((r) => {
    release = r;
  });
  return { entered, wait, enter, release };
}

/**
 * A DynamoDB client that can stop one call at a chosen command, to hold a call open with a promise
 * (an overlap) or to leave it there for good (a function that died: nothing after the hold runs
 * unless the test releases it).
 */
export class HoldableDdb {
  private hold: {
    match: (name: string, input: Record<string, unknown>) => boolean;
    h: ReturnType<typeof newHold>;
  } | null = null;

  readonly inner: MemoryDdb;

  constructor(inner: MemoryDdb) {
    this.inner = inner;
  }

  /** Stop the next command for which `match` is true; later commands pass. */
  holdNext(match: (name: string, input: Record<string, unknown>) => boolean): Hold {
    const h = newHold();
    this.hold = { match, h };
    return { entered: h.entered, release: h.release };
  }

  async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
    const held = this.hold;
    if (held?.match(cmd.constructor.name, cmd.input)) {
      this.hold = null;
      held.h.enter();
      await held.h.wait;
    }
    return this.inner.send(cmd);
  }
}

/**
 * A table whose eventually consistent reads are behind: a Get or Query without
 * `ConsistentRead: true` answers from the state at the last {@link freeze}, every other command
 * goes to the live table. DynamoDB reads without it from any replica, which may not have a write
 * that was acknowledged a moment ago; the in-memory table never shows that, so a read that forgot
 * the flag passes every test unless it is read through this.
 */
export class StaleReadsDdb {
  readonly inner: MemoryDdb;
  private stale = new MemoryDdb();

  constructor(inner: MemoryDdb) {
    this.inner = inner;
  }

  /** What a read without `ConsistentRead` sees from now on: the table as it is now. */
  freeze(): void {
    this.stale = new MemoryDdb();
    for (const item of this.inner.items()) {
      this.stale.put(item);
    }
  }

  async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
    const name = cmd.constructor.name;
    const read = name === "GetCommand" || name === "QueryCommand";
    return (read && cmd.input.ConsistentRead !== true ? this.stale : this.inner).send(cmd);
  }
}

/** True for a command that reads or writes an idempotency item. */
export const touchesIdempotency = (_name: string, input: Record<string, unknown>): boolean =>
  JSON.stringify(input).includes("IDEMP#");

/** The commands the idempotency store does not own: the call's own work. */
export const notIdempotency = (name: string, input: Record<string, unknown>): boolean =>
  !touchesIdempotency(name, input);

/**
 * A command queue that behaves as the FIFO command queue does: a message whose body equals one sent
 * in the last five minutes is accepted and not delivered again (content-based deduplication). `sent`
 * is every call to `enqueue`, `delivered` what the bridge would receive.
 */
export class DedupQueue {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly delivered: Array<Record<string, unknown>> = [];
  private readonly seen = new Map<string, number>();
  private hold: ReturnType<typeof newHold> | null = null;

  private readonly now: () => number;
  private readonly windowMs: number;

  constructor(now: () => number, windowMs = 5 * 60 * 1000) {
    this.now = now;
    this.windowMs = windowMs;
  }

  /** Stop the next `enqueue` before it sends anything. */
  holdNext(): Hold {
    const h = newHold();
    this.hold = h;
    return { entered: h.entered, release: h.release };
  }

  async enqueue(command: object): Promise<void> {
    const held = this.hold;
    if (held) {
      this.hold = null;
      held.enter();
      await held.wait;
    }
    const body = JSON.stringify(command);
    const cmd = command as Record<string, unknown>;
    this.sent.push(cmd);
    const at = this.seen.get(body);
    if (at !== undefined && this.now() - at < this.windowMs) {
      return;
    }
    this.seen.set(body, this.now());
    this.delivered.push(cmd);
  }
}
