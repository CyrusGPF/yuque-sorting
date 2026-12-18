import { auditIndex, validId } from "./structure-log.ts";
import type { Index, Stamp } from "./structure-log.ts";

export type State = Index & { appliedMoves?: string[]; moveClock?: number };
type IO = {
  list(dir: string): Promise<{ files: string[] }>;
  read(p: string): Promise<string>;
  write(p: string, s: string): Promise<unknown>;
  exists(p: string): Promise<boolean>;
  remove?(p: string): Promise<unknown>;
};
type Device = { id: string; time: number; pack: string | null };
type Packed<T> = { version: 2; state: State; segment: T[]; devices: string[]; time: number };
type Pack<T> = Packed<T> & { id: string };
const DAY = 86400000;
const hashPattern = /^[0-9a-f]{64}$/;
const validTime = (v: number) => Number.isSafeInteger(v) && v > 0 && v <= 8640000000000000;
async function digest(raw: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
}
function projectState(s: State): State {
  return {
    orderByFolder: s.orderByFolder,
    folderGuids: s.folderGuids || {},
    fileGuids: s.fileGuids || {},
    tombstones: s.tombstones || {},
    generations: s.generations || {},
    appliedMoves: (s.appliedMoves || []).slice().sort(),
    moveClock: s.moveClock || 0,
  };
}
// Preserve key order for immutable record comparisons. Repeated property names,
// device IDs and GUIDs are stored once per segment, even on older mobile engines.
function encodePack<T extends Stamp>(pack: Packed<T>): string {
  const plain = JSON.stringify(pack);
  const dictionary: string[] = [],
    lookup = new Map<string, number>();
  const ref = (s: string) => {
    if (!lookup.has(s)) {
      lookup.set(s, dictionary.length);
      dictionary.push(s);
    }
    return lookup.get(s)!;
  };
  const rows = pack.segment.map((op) => {
    const row: unknown[] = [];
    for (const [key, value] of Object.entries(op)) {
      row.push(ref(key), typeof value === "string" ? [ref(value)] : value);
    }
    return row;
  });
  const compact = JSON.stringify({ ...pack, segment: rows, dictionary });
  return compact.length < plain.length ? compact : plain;
}

function decodePack<T extends Stamp>(raw: string): Packed<T> {
  const pack = JSON.parse(raw);
  if (pack.dictionary !== undefined) {
    const dict = pack.dictionary;
    if (!Array.isArray(dict) || dict.some((v) => typeof v !== "string")) throw Error("无效归档字典");
    const get = (index: number) => {
      if (!Number.isInteger(index) || index < 0 || index >= dict.length) throw Error("归档索引越界");
      return dict[index];
    };
    pack.segment = pack.segment.map((row: any[]) => {
      if (!Array.isArray(row) || row.length % 2) throw Error("日志行不完整");
      const op: Record<string, unknown> = Object.create(null);
      for (let i = 0; i < row.length; i += 2) {
        const k = get(row[i]),
          v = row[i + 1];
        if (k in op || k === "__proto__") throw Error("无效归档字段");
        op[k] = Array.isArray(v) && v.length === 1 && typeof v[0] === "number" ? get(v[0]) : v;
      }
      return op;
    });
    delete pack.dictionary;
  }
  return pack;
}

export class Archive<T extends Stamp> {
  packs: Pack<T>[] = [];
  devices = new Map<string, Device>();
  retired = new Set<string>();
  invalid = 0;
  private observed = new Set<string>();
  private cache = new Map<string, Pack<T>>();
  private async decode(raw: string, id: string, parse: (raw: string, id: string) => T): Promise<Pack<T>> {
    if ((await digest(raw)) !== id) throw Error("快照校验失败");
    const pack = decodePack<T>(raw),
      state = pack.state;
    if (
      pack.version !== 2 ||
      !validTime(pack.time) ||
      !Array.isArray(pack.devices) ||
      !pack.devices.every(validId) ||
      !Array.isArray(pack.segment) ||
      !Array.isArray(state.appliedMoves) ||
      !state.appliedMoves.every(validId) ||
      !Number.isSafeInteger(state.moveClock) ||
      state.moveClock! < 0 ||
      state.moveClock! >= Number.MAX_SAFE_INTEGER
    )
      throw Error("快照格式错误");
    auditIndex(state);
    const covered = new Set(state.appliedMoves);
    if (covered.size !== state.appliedMoves.length) throw Error("重复操作编号");
    for (const op of pack.segment) {
      parse(JSON.stringify(op), op.id);
      if (!covered.delete(op.id) || op.clock > state.moveClock!) throw Error("日志段与快照不匹配");
    }
    return { ...pack, id };
  }
  async scan(
    io: IO,
    dir: string,
    files: string[],
    parse: (raw: string, id: string) => T,
    verify = false,
  ): Promise<void> {
    const cache = new Map<string, Pack<T>>(),
      devices = new Map<string, Device>(),
      retired = new Set<string>();
    let invalid = 0;
    for (const path of files) {
      if (!path.startsWith(dir + "/")) continue;
      const name = path.slice(dir.length + 1);
      if (!/^yqs-(pack|device|retired)-.*\.json$/.test(name)) continue;
      try {
        const match = /^yqs-(pack|device|retired)-([a-zA-Z0-9]+)\.json$/.exec(name);
        if (!match || !validId(match[2])) throw Error();
        const [, type, id] = match;
        if (type === "pack") {
          if (!hashPattern.test(id)) throw Error();
          const known = !verify && this.cache.get(id);
          cache.set(id, known || (await this.decode(await io.read(path), id, parse)));
        } else {
          const d = JSON.parse(await io.read(path));
          if (d.id !== id || !validTime(d.time)) throw Error();
          if (type === "retired") {
            if (d.retired !== true) throw Error();
            retired.add(id);
          } else {
            if (d.pack !== null && !hashPattern.test(d.pack)) throw Error();
            devices.set(id, d);
          }
        }
      } catch {
        invalid++;
      }
    }
    this.cache = cache;
    this.packs = [...cache.values()].sort(
      (a, b) => b.state.appliedMoves!.length - a.state.appliedMoves!.length || (a.id < b.id ? 1 : -1),
    );
    for (const id of devices.keys()) this.observed.add(id);
    this.devices = devices;
    this.retired = retired;
    this.invalid = invalid;
  }
  known(ops: readonly T[]): Set<string> {
    const ids = new Set([...this.observed, ...this.devices.keys()]);
    for (const op of ops) ids.add(op.device);
    for (const pack of this.packs) for (const id of pack.devices) ids.add(id);
    for (const id of this.retired) ids.delete(id);
    return ids;
  }
  eligible(state: State): Pack<T> | undefined {
    const known = new Set(state.appliedMoves);
    return this.packs.find((p) => p.state.appliedMoves!.every((id) => known.has(id)));
  }
  pending(ops: readonly T[]): T[] {
    const packed = new Set<string>();
    for (const p of this.packs) for (const id of p.state.appliedMoves!) packed.add(id);
    return ops.filter((op) => !packed.has(op.id));
  }
  due(ops: readonly T[], now = Date.now()): boolean {
    const head = new Set(this.packs[0]?.state.appliedMoves);
    if (this.packs.some((p) => p.state.appliedMoves!.some((id) => !head.has(id)))) return true;
    const pending = this.pending(ops);
    return (
      pending.length > 0 &&
      (pending.length >= 500 ||
        pending.some((op) => now - op.time >= 7 * DAY) ||
        new TextEncoder().encode(JSON.stringify(pending)).length >= 2 * 1024 * 1024)
    );
  }
  private async store(io: IO, path: string, value: string, idle: () => void): Promise<void> {
    idle();
    await io.write(path, value);
    if ((await io.read(path)) !== value) throw Error("归档写入校验失败");
  }
  async create(
    io: IO,
    dir: string,
    device: string,
    state: State,
    ops: readonly T[],
    idle: () => void,
  ): Promise<string> {
    auditIndex(state);
    const ids = new Set(state.appliedMoves);
    if (
      !validId(device) ||
      this.invalid ||
      ops.some((op) => !ids.has(op.id)) ||
      this.packs.some((p) => p.state.appliedMoves!.some((id) => !ids.has(id)))
    )
      throw Error("还有未确认操作");
    const devices = this.known(ops);
    devices.add(device);
    const segment = this.pending(ops);
    const previous = this.eligible(state);
    if (!segment.length && previous && JSON.stringify(projectState(state)) === JSON.stringify(previous.state))
      return previous.id;
    const raw = encodePack({
      version: 2,
      state: projectState(state),
      segment,
      devices: [...devices].sort(),
      time: Date.now(),
    });
    const id = await digest(raw),
      path = dir + "/yqs-pack-" + id + ".json";
    if (!(await io.exists(path))) await this.store(io, path, raw, idle);
    if ((await digest(await io.read(path))) !== id) throw Error("快照回读失败");
    return id;
  }
  async acknowledge(io: IO, dir: string, id: string, state: State, idle: () => void): Promise<void> {
    if (!validId(id) || this.retired.has(id) || this.invalid) throw Error("设备登记或快照无效");
    const pack = this.eligible(state)?.id || null;
    const old = this.devices.get(id);
    if (old && old.pack === pack) return;
    const d = { id, pack, time: Date.now() };
    await this.store(io, dir + "/yqs-device-" + id + ".json", JSON.stringify(d), idle);
    this.devices.set(id, d);
  }
  async retire(io: IO, dir: string, id: string, idle: () => void): Promise<void> {
    if (!validId(id)) throw Error("设备编号无效");
    const path = dir + "/yqs-retired-" + id + ".json";
    if (!(await io.exists(path)))
      await this.store(io, path, JSON.stringify({ id, time: Date.now(), retired: true }), idle);
  }
  async collect(
    io: IO,
    dir: string,
    state: State,
    ops: readonly T[],
    idle: () => void,
    now = Date.now(),
  ): Promise<number> {
    const head = this.eligible(state);
    if (!io.remove || this.invalid || !head || head !== this.packs[0]) return 0;
    const peers = this.known(ops);
    if (!peers.size) return 0;
    for (const id of peers) {
      const ack = this.devices.get(id);
      if (ack?.pack !== head.id || now - ack.time < DAY) return 0;
    }
    const covered = new Set(head.state.appliedMoves);
    const candidates = new Map<string, string>();
    const listed = new Set((await io.list(dir)).files);
    for (const pack of this.packs) {
      for (const op of pack.segment)
        if (covered.has(op.id)) candidates.set(dir + "/yqs-move-" + op.id + ".json", JSON.stringify(op));
    }
    // Never purge a divergent branch, or the last three verified recovery points.
    for (const p of this.packs.slice(3))
      if (p.state.appliedMoves!.every((id) => covered.has(id)))
        candidates.set(dir + "/yqs-pack-" + p.id + ".json", p.id);
    const safe = async () => {
      const entries = (await io.list(dir)).files;
      for (const path of entries) {
        if (!path.startsWith(dir + "/")) continue;
        const name = path.slice(dir.length + 1);
        const match = /^yqs-device-([a-zA-Z0-9]+)\.json$/.exec(name);
        if (match && !peers.has(match[1]) && !this.retired.has(match[1])) throw Error("有新设备加入，请等待确认");
        if (/^yqs-pack-/.test(name) && !listed.has(path)) throw Error("出现新快照，请重新检查");
      }
      if ((await digest(await io.read(dir + "/yqs-pack-" + head.id + ".json"))) !== head.id)
        throw Error("快照已变化");
      for (const id of peers) {
        const d = JSON.parse(await io.read(dir + "/yqs-device-" + id + ".json"));
        if (d.id !== id || d.pack !== head.id || d.time !== this.devices.get(id)?.time)
          throw Error("设备确认已变化");
      }
    };
    let count = 0;
    for (const [path, expected] of candidates) {
      if (!listed.has(path)) continue;
      if (!(await io.exists(path))) continue;
      const raw = await io.read(path);
      if ((hashPattern.test(expected) ? await digest(raw) : JSON.stringify(JSON.parse(raw))) !== expected)
        throw Error("日志内容已变化");
      if (count % 32 === 0) await safe();
      idle();
      await io.remove(path);
      count++;
    }
    return count;
  }
}
