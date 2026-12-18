import { Archive } from "./order-archive.ts";
import type { State } from "./order-archive.ts";
import { applyBatch, validateBatch } from "./structure-log.ts";
import type { Revert, Structure } from "./structure-log.ts";
type Resolve = Pick<Move, "device" | "id" | "clock" | "time"> & { version: 2; kind: "RESOLVE"; ignored: string };
export type Operation = Move | Structure | Revert | Resolve;
// Each move has its own immutable transport file. Nothing depends on the
// order in which a sync client enumerates files or on the wall clock.
export type Move = {
  version: 1;
  id: string;
  device: string;
  clock: number;
  time: number;
  folder: string;
  source: string;
  target: string;
  before: boolean;
  previous: string | null;
  next: string | null;
  inverseOf?: string;
};

export type Snapshot = State;
export type LocalCheckpoint = {
  ids: string[];
  // Only changed folders, with a permutation rather than a second set of GUIDs.
  folders: Array<{ key: string; base: string[]; indexes: number[] }>;
};
export type JournalIO = {
  list(path: string): Promise<{ files: string[] }>;
  read(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  write(path: string, raw: string): Promise<unknown>;
};

const token = /^[a-zA-Z0-9]{12,40}$/;
const namePattern = /^yqs-move-([a-zA-Z0-9]{12,40})\.json$/;
const identity = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 256 &&
  v.trim() === v &&
  !/[\u0000-\u001f/\\]/.test(v) &&
  !Object.prototype.hasOwnProperty.call(Object.prototype, v);
const validToken = (v: unknown): v is string => typeof v === "string" && token.test(v);

export function parseMove(raw: string, id: string): Move {
  const a = JSON.parse(raw);
  if (
    !a ||
    a.version !== 1 ||
    a.id !== id ||
    !validToken(id) ||
    !validToken(a.device) ||
    !Number.isSafeInteger(a.clock) ||
    a.clock < 1 ||
    a.clock >= Number.MAX_SAFE_INTEGER ||
    !Number.isSafeInteger(a.time) ||
    a.time < 0 ||
    a.time > 8640000000000000 ||
    !identity(a.folder) ||
    !identity(a.source) ||
    !identity(a.target) ||
    a.source === a.target ||
    typeof a.before !== "boolean" ||
    (a.inverseOf !== undefined && !validToken(a.inverseOf)) ||
    ![a.previous, a.next].every((v) => v === null || (identity(v) && v !== a.source))
  ) {
    throw new Error("无效的排序操作");
  }
  return a;
}

export function validateApplied(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.every(validToken)) throw new Error("无效的排序快照索引");
  return [...new Set<string>(value)];
}

export function parseOperation(raw: string, id: string): Operation {
  const op = JSON.parse(raw);
  if (op?.version === 1) return parseMove(raw, id);
  if (
    !op ||
    op.version !== 2 ||
    !validToken(id) ||
    op.id !== id ||
    !validToken(op.device) ||
    !Number.isSafeInteger(op.clock) ||
    op.clock < 1 ||
    op.clock >= Number.MAX_SAFE_INTEGER ||
    !Number.isSafeInteger(op.time) ||
    op.time < 0 ||
    op.time > 8640000000000000
  )
    throw Error("无效操作");
  if (op.kind === "RESOLVE") {
    if (!validToken(op.ignored) || op.ignored === op.id) throw Error("无效的冲突处理记录");
  } else validateBatch(op);
  return op;
}

export function compareMoves(a: Operation, b: Operation): number {
  if (a.clock !== b.clock) return a.clock - b.clock;
  if (a.device !== b.device) return a.device < b.device ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

export function inverseAnchor(op: Move, current: string[]): { target: string; before: boolean } | null {
  if (!current.includes(op.source)) return null;
  if (op.previous && current.includes(op.previous)) return { target: op.previous, before: false };
  if (op.next && current.includes(op.next)) return { target: op.next, before: true };
  return null;
}

export class OrderJournal {
  private records = new Map<string, Operation>();
  private ordered: Operation[] = [];
  get history(): readonly Operation[] {
    return this.ordered;
  }
  readonly archive = new Archive<Operation>();
  invalid = 0;
  skipped = new Set<string>();
  revision = 0;
  private prefix: LocalCheckpoint | null = null;
  private clock = 0;
  private readonly cache?: { read(): unknown; write(snapshot: LocalCheckpoint): void };
  constructor(cache?: { read(): unknown; write(snapshot: LocalCheckpoint): void }) {
    this.cache = cache;
    try {
      const candidate = cache?.read() as LocalCheckpoint;
      if (Array.isArray(candidate?.ids) && candidate.ids.length && Array.isArray(candidate.folders))
        this.prefix = candidate;
    } catch {
      /* A missing or unavailable local cache never blocks sync. */
    }
  }

  private checkpoint(ops: Move[], base: Snapshot, orders: Record<string, string[]>): void {
    const folders: LocalCheckpoint["folders"] = [];
    for (const key of new Set(ops.map((op) => op.folder))) {
      const initial = base.orderByFolder[key];
      const rank = new Map(initial.map((id, i) => [id, i]));
      if (rank.size !== initial.length) return;
      folders.push({ key, base: initial.slice(), indexes: orders[key].map((id) => rank.get(id)!) });
    }
    this.prefix = { ids: ops.map((op) => op.id), folders };
    try {
      this.cache?.write(this.prefix);
    } catch {
      /* Rebuild from the immutable log next time. */
    }
  }

  private restorePrefix(ops: Move[], orders: Record<string, string[]>): number {
    const prefix = this.prefix;
    if (!prefix || prefix.ids.length > ops.length || !prefix.ids.every((id, i) => ops[i].id === id)) return 0;
    const expected = new Set(ops.slice(0, prefix.ids.length).map((op) => op.folder));
    const patch = new Map<string, string[]>();
    for (const part of prefix.folders) {
      if (!part || !expected.delete(part.key)) return 0;
      const initial = orders[part.key];
      const ix = part.indexes;
      if (
        !initial ||
        !Array.isArray(ix) ||
        ix.length !== initial.length ||
        JSON.stringify(initial) !== JSON.stringify(part.base) ||
        new Set(ix).size !== ix.length ||
        !ix.every((i) => Number.isInteger(i) && i >= 0 && i < initial.length)
      )
        return 0;
      patch.set(
        part.key,
        ix.map((i) => initial[i]),
      );
    }
    if (expected.size) return 0;
    for (const [key, values] of patch) orders[key] = values;
    return prefix.ids.length;
  }

  private update(records: Map<string, Operation>): void {
    this.records = records;
    this.ordered = Array.from(records.values()).sort(compareMoves);
    this.clock = Math.max(this.clock, this.ordered[this.ordered.length - 1]?.clock || 0);
    this.revision++;
  }

  async scan(io: JournalIO, dir: string, verify = false): Promise<void> {
    const { files } = await io.list(dir);
    const next = new Map<string, Operation>();
    verify = verify || this.invalid > 0;
    const previousHead = this.archive.packs[0]?.id;
    await this.archive.scan(io, dir, files, parseOperation, verify);
    if (previousHead !== this.archive.packs[0]?.id) this.revision++;
    let invalid = this.archive.invalid;
    const include = (op: Operation) => {
      const previous = next.get(op.id) || this.records.get(op.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(op)) {
        invalid++;
        return;
      }
      next.set(op.id, op);
    };
    for (const pack of this.archive.packs) for (const op of pack.segment) include(op);
    for (const path of files) {
      const name = path.slice(dir.length + 1);
      if (path !== dir + "/" + name || !name.startsWith("yqs-move-") || !name.endsWith(".json")) continue;
      const id = namePattern.exec(name)?.[1];
      if (!id) {
        invalid++;
        continue;
      }
      const known = this.records.get(id);
      if (known && !verify) {
        include(known);
        continue;
      }
      try {
        include(parseOperation(await io.read(path), id));
      } catch {
        invalid++;
      } // Partial writes are retried on the next scan.
    }
    this.invalid = invalid;
    // A transient directory listing must never roll the displayed order back.
    const removed = [...this.records.keys()].filter((id) => !next.has(id));
    const archived = new Set(this.archive.packs[0]?.state.appliedMoves);
    if (removed.some((id) => !archived.has(id))) {
      this.invalid++;
      return;
    }
    if (removed.length || next.size !== this.records.size) this.update(next);
  }

  async batch(
    io: JournalIO,
    dir: string,
    id: string,
    device: string,
    body:
      | Pick<Structure, "kind" | "changes">
      | Pick<Revert, "kind" | "snapshot" | "orders">
      | Pick<Resolve, "kind" | "ignored">,
    idle: () => void,
  ): Promise<Operation> {
    if (this.invalid) throw Error("日志不完整");
    const raw = JSON.stringify({ version: 2, id, device, time: Date.now(), clock: this.clock + 1, ...body });
    const op = parseOperation(raw, id);
    const path = dir + "/yqs-move-" + id + ".json";
    if (this.records.has(id) || (await io.exists(path))) throw Error("操作编号冲突");
    idle();
    await io.write(path, raw);
    if ((await io.read(path)) !== raw) throw Error("日志写入校验失败");
    this.update(new Map(this.records).set(id, op));
    return op;
  }

  async append(
    io: JournalIO,
    dir: string,
    id: string,
    device: string,
    folder: string,
    order: string[],
    source: string,
    target: string,
    before: boolean,
    idle: () => void,
    inverseOf?: string,
  ): Promise<Move> {
    const i = order.indexOf(source);
    if (this.invalid || i < 0 || !order.includes(target) || new Set(order).size !== order.length)
      throw new Error("排序记录不完整或项目已移动，请检查同步状态");
    const raw = JSON.stringify({
      version: 1,
      id,
      device,
      time: Date.now(),
      clock: this.clock + 1,
      folder,
      source,
      target,
      before,
      previous: order[i - 1] ?? null,
      next: order[i + 1] ?? null,
      inverseOf,
    });
    const op = parseMove(raw, id);
    const path = dir + "/yqs-move-" + id + ".json";
    if (this.records.has(id) || (await io.exists(path))) throw new Error("排序操作编号冲突");
    idle();
    await io.write(path, raw);
    if ((await io.read(path)) !== raw) throw new Error("排序操作回读不一致，请重新检查同步");
    this.update(new Map(this.records).set(id, op));
    return op;
  }

  // Checkpoints are acceleration only: a late offline record inserted anywhere
  // in the prefix invalidates the checkpoint. No history is deleted.
  project<T extends Snapshot>(snapshot: T): T {
    this.skipped.clear();
    if (snapshot.moveClock !== undefined) {
      if (
        !Number.isSafeInteger(snapshot.moveClock) ||
        snapshot.moveClock < 0 ||
        snapshot.moveClock >= Number.MAX_SAFE_INTEGER
      )
        throw new Error("无效的排序逻辑时钟");
      this.clock = Math.max(this.clock, snapshot.moveClock);
    }
    // A retired peer may have an older data.json after log collection.
    const head = this.archive.packs[0]?.state;
    const have = new Set(snapshot.appliedMoves);
    if (head && head.appliedMoves!.some((id) => !have.has(id) && !this.records.has(id))) {
      const included = new Set(head.appliedMoves);
      if ([...have].some((id) => !included.has(id))) throw Error("快照分支不一致，等待完整同步");
      snapshot = { ...snapshot, ...JSON.parse(JSON.stringify(head)) };
      this.clock = Math.max(this.clock, head.moveClock || 0);
    }
    const covered = new Set(snapshot.appliedMoves || []);
    const ops = this.ordered.filter((op) => !covered.has(op.id));
    if (!ops.length) return snapshot;
    const ignored = new Set<string>();
    for (const op of ops)
      if (op.version === 2 && op.kind === "RESOLVE") {
        const previous = this.records.get(op.ignored);
        if (previous && !(previous.version === 2 && previous.kind === "RESOLVE") && previous.clock < op.clock)
          ignored.add(op.ignored);
      }
    let orders = { ...snapshot.orderByFolder };
    const simple = ops.every((op) => op.version === 1);
    const start = simple ? this.restorePrefix(ops as Move[], orders) : 0;
    for (let i = 0; i < start; i++) covered.add(ops[i].id);
    const boundary = ops.length - (ops.length % 64);
    for (let i = start; i < ops.length; i++) {
      const op = ops[i];
      if (ignored.has(op.id)) {
        covered.add(op.id);
        continue;
      }
      if (op.version === 2 && op.kind === "RESOLVE") {
        if (!covered.has(op.ignored)) this.skipped.add(op.id);
        else covered.add(op.id);
        continue;
      }
      if (op.version === 2) {
        const result = applyBatch({ ...snapshot, orderByFolder: orders }, op);
        if (!result) {
          this.skipped.add(op.id);
          continue;
        }
        snapshot = result;
        orders = result.orderByFolder;
        covered.add(op.id);
        continue;
      }
      const order = orders[op.folder];
      if (
        !order?.includes(op.source) ||
        !order.includes(op.target) ||
        order.indexOf(op.source) !== order.lastIndexOf(op.source) ||
        order.indexOf(op.target) !== order.lastIndexOf(op.target)
      ) {
        this.skipped.add(op.id);
        continue;
      }
      const next = order.filter((g) => g !== op.source);
      next.splice(next.indexOf(op.target) + (op.before ? 0 : 1), 0, op.source);
      orders[op.folder] = next;
      covered.add(op.id);
      if (simple && i + 1 === boundary && !this.skipped.size)
        this.checkpoint(ops.slice(0, boundary) as Move[], snapshot, orders);
    }
    return { ...snapshot, orderByFolder: orders, moveClock: this.clock, appliedMoves: Array.from(covered).sort() };
  }
}
