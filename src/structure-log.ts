// Atomic changes to the sorting index. Never resolve these paths against the filesystem.
export type Index = {
  orderByFolder: Record<string, string[]>;
  folderGuids?: Record<string, string>;
  fileGuids?: Record<string, string>;
  tombstones?: Record<string, string>;
  generations?: Record<string, string>;
};
export type Change = {
  guid: string;
  kind: "CREATE" | "MOVE" | "RENAME" | "DELETE" | "RESTORE";
  map: "folderGuids" | "fileGuids" | null;
  oldPath: string | null;
  path: string | null;
  from: string | null;
  to: string | null;
  left: string | null;
  right: string | null;
  deletedBy?: string;
  generation?: string;
};
export type Rename = { guid: string; oldPath: string; path: string };
export type Stamp = { id: string; device: string; clock: number; time: number };
export type Structure = Stamp & { version: 2; kind: "STRUCTURE"; changes: Change[] };
export type Revert = Stamp & { version: 2; kind: "REVERT"; orders: Record<string, string[]>; snapshot: string };

export const validId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9]{12,64}$/.test(v);
const key = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 256 &&
  !/[\u0000-\u001f/\\]/.test(v) &&
  !Object.prototype.hasOwnProperty.call(Object.prototype, v);
const pathKey = (v: unknown) =>
  typeof v === "string" &&
  v.split("/").every((s) => s && s !== "." && s !== ".." && !/[\u0000-\u001f\\]/.test(s)) &&
  !Object.prototype.hasOwnProperty.call(Object.prototype, v);
const maps = ["folderGuids", "fileGuids"] as const;
export function validateTombstones(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.entries(value).some(([k, v]) => !key(k) || !validId(v))
  )
    throw Error("删除标记无效");
  return value as Record<string, string>;
}
export function checkOrders(orders: Record<string, string[]>): void {
  if (
    !orders ||
    typeof orders !== "object" ||
    Array.isArray(orders) ||
    Object.entries(orders).some(
      ([folder, items]) =>
        !key(folder) || !Array.isArray(items) || !items.every(key) || new Set(items).size !== items.length,
    )
  )
    throw Error("排序列表无效");
}
export function validateBatch(op: Structure | Revert): void {
  if (op.kind === "REVERT") {
    if (!validId(op.snapshot)) throw Error("快照编号无效");
    return checkOrders(op.orders);
  }
  if (op.kind !== "STRUCTURE" || !Array.isArray(op.changes) || !op.changes.length) throw Error("结构记录无效");
  const seen = new Set<string>();
  for (const c of op.changes) {
    if (
      !c ||
      !key(c.guid) ||
      c.guid === "__root__" ||
      (c.generation !== undefined && !validId(c.generation)) ||
      seen.has(c.guid) ||
      ![null, ...maps].includes(c.map) ||
      ![c.from, c.to, c.left, c.right].every((v) => v === null || (key(v) && v !== c.guid)) ||
      ![c.oldPath, c.path].every((v) => v === null || pathKey(v)) ||
      !["CREATE", "MOVE", "RENAME", "DELETE", "RESTORE"].includes(c.kind) ||
      (c.kind === "DELETE" ? c.to !== null || c.path !== null : !c.to && !c.path) ||
      (c.kind === "RESTORE" && !validId(c.deletedBy))
    )
      throw Error("结构变更无效");
    seen.add(c.guid);
  }
}

type Location = { map: Change["map"]; path: string | null; parent: string | null; index: number };
function locations(s: Index): Map<string, Location> {
  const result = new Map<string, Location>();
  for (const m of maps)
    for (const [path, guid] of Object.entries(s[m] || {})) {
      if (result.has(guid)) throw Error("路径映射存在重复 GUID");
      result.set(guid, { map: m, path, parent: null, index: -1 });
    }
  for (const [parent, items] of Object.entries(s.orderByFolder))
    items.forEach((guid, index) => {
      const loc = result.get(guid) || { map: null, path: null, parent: null, index: -1 };
      if (loc.parent !== null) throw Error("顺序中存在重复 GUID");
      result.set(guid, { ...loc, parent, index });
    });
  return result;
}
export function auditIndex(s: Index): void {
  checkOrders(s.orderByFolder);
  validateTombstones(s.tombstones);
  validateTombstones(s.generations);
  for (const m of maps) {
    const map = s[m];
    if (
      map !== undefined &&
      (!map ||
        Array.isArray(map) ||
        typeof map !== "object" ||
        Object.entries(map).some(([p, g]) => (!pathKey(p) && !(m === "folderGuids" && p === "/")) || !key(g)))
    )
      throw Error("快照路径无效");
  }
  const live = locations(s);
  if (Object.keys(s.tombstones || {}).some((id) => live.has(id))) throw Error("删除标记与有效项目冲突");
}
// Derive ordinary RESTORE records even when an older snapshot already
// contains the item. Callers must independently verify the live identities.
export function pendingRestores(s: Index): Change[] {
  const deleted = Object.keys(s.tombstones || {});
  if (!deleted.length) return [];
  const live = locations(s);
  if (!deleted.some(id => live.has(id))) return [];
  return diffIndex({ orderByFolder: {}, tombstones: s.tombstones, generations: s.generations }, s)
    .filter(c => c.kind === "RESTORE");
}

export function diffIndex(before: Index, after: Index, hints: Rename[] = []): Change[] {
  const a = locations(before),
    b = locations(after);
  const renamed = new Map<string, Rename>();
  for (const h of hints) renamed.set(h.guid, { ...h, oldPath: renamed.get(h.guid)?.oldPath || h.oldPath });
  const result: Change[] = [];
  for (const guid of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(guid),
      y = b.get(guid),
      h = renamed.get(guid);
    const from = x?.parent ?? null,
      to = y?.parent ?? null;
    const oldPath = x?.path ?? (x && h ? h.oldPath : null),
      path = y?.path ?? (y && h ? h.path : null);
    if (x && y && from === to && oldPath === path) continue;
    const deletedBy = before.tombstones?.[guid],
      generation = before.generations?.[guid];
    const kind = !y ? "DELETE" : !x ? (deletedBy ? "RESTORE" : "CREATE") : from !== to ? "MOVE" : "RENAME";
    const order = to ? after.orderByFolder[to] : [],
      i = y?.index ?? -1;
    result.push({
      guid,
      kind,
      map: y?.map || x?.map || null,
      oldPath,
      path,
      from,
      to,
      left: order[i - 1] ?? null,
      right: order[i + 1] ?? null,
      ...(deletedBy ? { deletedBy } : {}),
      ...(generation ? { generation } : {}),
    });
  }
  // Install neighbours from left to right, including a run of newly inserted items.
  return result.sort((l, r) => (b.get(l.guid)?.index ?? -1) - (b.get(r.guid)?.index ?? -1));
}

// A conflict rejects the whole batch. Never replace a different owner of a path.
export function applyBatch<T extends Index>(base: T, op: Structure | Revert): T | null {
  const orders = { ...base.orderByFolder };
  if (op.kind === "REVERT") {
    for (const [k, wanted] of Object.entries(op.orders)) {
      const current = orders[k];
      if (!current) continue;
      const live = new Set(current),
        shared = wanted.filter((g) => live.has(g)),
        set = new Set(shared);
      let i = 0;
      orders[k] = current.map((g) => (set.has(g) ? shared[i++] : g));
    }
    return { ...base, orderByFolder: orders };
  }
  const next = {
    ...base,
    orderByFolder: orders,
    folderGuids: { ...base.folderGuids },
    fileGuids: { ...base.fileGuids },
    tombstones: { ...base.tombstones },
  };
  const active = locations(base);
  const changed = new Set<string>();
  for (const c of op.changes) {
    const loc = active.get(c.guid),
      deleted = next.tombstones[c.guid];
    // A restore starts a new generation of the same GUID. Delayed deletes
    // and moves from before that restore cannot mutate its new incarnation.
    if (base.generations?.[c.guid] !== c.generation) {
      if (base.generations?.[c.guid] && !c.generation) continue;
      return null;
    }
    if (c.kind === "RESTORE" && deleted !== c.deletedBy) return null;
    if (c.kind === "RESTORE") {
      if (!deleted) return null;
      next.generations = { ...next.generations, [c.guid]: op.id };
      // A legacy snapshot may already contain the exact restored placement.
      // Keep its sibling order. A different live location is a real conflict.
      if (loc) {
        if (loc.parent !== c.to || loc.map !== c.map || loc.path !== c.path) return null;
        delete next.tombstones[c.guid];
        continue;
      }
    }
    if (deleted && c.kind !== "RESTORE") {
      if (c.kind === "DELETE" || c.kind === "MOVE" || c.kind === "RENAME") continue;
      return null;
    }
    if (c.kind === "CREATE" && loc) {
      if (loc.parent === c.to && loc.path === c.path) continue;
      return null;
    }
    if (!loc && (c.kind === "MOVE" || c.kind === "RENAME")) return null;
    if (c.kind !== "DELETE" && loc && (loc.parent !== c.from || (c.map && loc.path !== c.oldPath))) return null;
    if (loc?.map && loc.path) delete next[loc.map][loc.path];
    if (loc?.parent && (c.from !== c.to || c.kind === "DELETE")) {
      orders[loc.parent] = orders[loc.parent].filter((id) => id !== c.guid);
    }
    if (c.kind === "DELETE") next.tombstones[c.guid] = op.id;
    else delete next.tombstones[c.guid];
    changed.add(c.guid);
  }
  for (const c of op.changes) {
    if (!changed.has(c.guid)) continue;
    if (c.kind === "DELETE") {
      if (orders[c.guid]?.length) return null;
      delete orders[c.guid];
      continue;
    }
    if (c.map && c.path) {
      if (next.fileGuids[c.path] || next.folderGuids[c.path]) return null;
      next[c.map][c.path] = c.guid;
    }
    if (c.to && c.to !== c.from) {
      if (next.tombstones[c.to]) return null;
      const items = (orders[c.to] || []).slice();
      const left = c.left ? items.indexOf(c.left) : -1,
        right = c.right ? items.indexOf(c.right) : -1;
      const i = left >= 0 ? left + 1 : right >= 0 ? right : c.left ? items.length : 0;
      items.splice(i, 0, c.guid);
      orders[c.to] = items;
    }
  }
  return next;
}
