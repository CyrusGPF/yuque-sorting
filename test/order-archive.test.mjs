import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderJournal, parseOperation } from '../src/order-journal.ts';
import { applyBatch, diffIndex, auditIndex, pendingRestores } from '../src/structure-log.ts';

const id = (n) => String(n).padStart(15, '0'),
  dir = 'plugins',
  day = 86400000;
const base = () => ({
  orderByFolder: { root: ['a', 'b', 'c'], d: ['x', 'y'] },
  folderGuids: { D: 'd' },
  fileGuids: { 'b.gif': 'b' },
});
const body = (a, b) => ({
  version: 2,
  id: id(22),
  device: id(8),
  clock: 1,
  time: 1234,
  kind: 'STRUCTURE',
  changes: diffIndex(a, b),
});
function fixture() {
  const files = new Map(),
    j = new OrderJournal();
  const io = {
    list: async () => ({ files: [...files.keys()] }),
    read: async (k) => files.get(k),
    exists: async (k) => files.has(k),
    write: async (k, v) => files.set(k, v),
    remove: async (k) => files.delete(k),
  };
  return { io, files, j, arc: j.archive };
}
const idle = () => {};
async function write(f, n, device = 1) {
  const { j, io } = f,
    order = j.project(base()).orderByFolder.root;
  await j.append(io, dir, id(n), id(device), 'root', order, 'b', 'a', n % 2 === 1, idle);
}
async function pack(f) {
  const { j, io, arc } = f;
  const state = j.project(base());
  const hash = await arc.create(io, dir, id(1), state, j.history, idle);
  await j.scan(io, dir, true);
  assert.equal(j.invalid, 0);
  return hash;
}
async function ack(f, n) {
  await f.arc.acknowledge(f.io, dir, id(n), f.j.project(base()), idle);
}
const clean = (f, time = Date.now() + 2 * day, check = idle) =>
  f.arc.collect(f.io, dir, f.j.project(base()), f.j.history, check, time);
test('structural patches keep exact anchor and preserve unrelated concurrent changes', () => {
  const a = base(),
    b = base();
  b.orderByFolder = { root: ['a', 'c'], d: ['x', 'b', 'y'] };
  b.fileGuids = { 'D/b.gif': 'b' };
  const op = body(a, b);
  assert.equal(op.changes[0].kind, 'MOVE');
  const changed = base();
  changed.orderByFolder.root.unshift('first');
  changed.orderByFolder.d.push('last');
  const view = applyBatch(changed, op);
  assert.deepEqual(view.orderByFolder, { root: ['first', 'a', 'c'], d: ['x', 'b', 'y', 'last'] });
  assert.deepEqual(view.fileGuids, b.fileGuids);
  const collision = base();
  collision.fileGuids['D/b.gif'] = 'other';
  assert.equal(applyBatch(collision, op), null);
  assert.equal(collision.fileGuids['b.gif'], 'b');
  assert.throws(() => auditIndex({ ...view, fileGuids: { A: 'u', B: 'u' } }));
  op.changes[0].path = '../unsafe';
  assert.throws(() => parseOperation(JSON.stringify(op), op.id));
});
test('deletion wins over stale rename or create and requires the matching restore token', () => {
  const a = base(),
    b = base();
  b.orderByFolder.root = ['a', 'c'];
  b.fileGuids = {};
  const deleted = applyBatch(a, body(a, b));
  assert.ok(deleted.tombstones.b);
  const rename = base();
  rename.fileGuids = { other: 'b' };
  assert.deepEqual(applyBatch(deleted, body(a, rename)), deleted);
  assert.equal(applyBatch(deleted, body(b, a)), null);
  const restore = body(deleted, a);
  assert.equal(applyBatch(deleted, restore).fileGuids['b.gif'], 'b');
  restore.changes[0].deletedBy = id(33);
  assert.equal(applyBatch(deleted, restore), null);
});
test('batch creation preserves top placement with consecutive insertions', () => {
  const a = base(),
    b = base();
  b.orderByFolder.root.unshift('u', 'v');
  assert.deepEqual(applyBatch(a, body(a, b)).orderByFolder, b.orderByFolder);
});
test('offline device and grace period prevent collection, late operations survive cleanup and restart', async () => {
  const f = fixture(),
    { j, files, io, arc } = f;
  await ack(f, 3);
  await write(f, 1);
  await write(f, 2, 2);
  await pack(f);
  await ack(f, 1);
  assert.equal(await clean(f), 0);
  await ack(f, 2);
  assert.equal(await clean(f), 0);
  await ack(f, 3);
  assert.equal(await clean(f, Date.now()), 0);
  await write(f, 3);
  assert.equal(await clean(f), 2);
  assert.equal([...files.keys()].filter((k) => k.includes('yqs-move-')).length, 1);
  const fresh = new OrderJournal();
  await fresh.scan(io, dir);
  assert.equal(fresh.history.length, 3);
  assert.deepEqual(fresh.project(base()), j.project(base()));
  assert.equal(arc.packs.length, 1);
});
test('cleanup never deletes a changed file or continues through a sync start', async () => {
  const f = fixture();
  await write(f, 1);
  await pack(f);
  await ack(f, 1);
  await assert.rejects(
    clean(f, Date.now() + 2 * day, () => {
      throw Error('sync');
    }),
    /sync/,
  );
  const path = [...f.files.keys()].find((k) => k.includes('yqs-move-'));
  f.files.set(path, '{}');
  await assert.rejects(clean(f), /变化/);
  assert.equal(f.files.get(path), '{}');
});
test('retired device no longer blocks collection but retains its records', async () => {
  const f = fixture();
  await write(f, 1, 2);
  await pack(f);
  await ack(f, 1);
  assert.equal(await clean(f), 0);
  await f.arc.retire(f.io, dir, id(2), idle);
  await f.j.scan(f.io, dir, true);
  assert.equal(await clean(f), 1);
  await f.j.scan(f.io, dir, true);
  assert.equal(f.j.history[0].device, id(2));
  await assert.rejects(ack(f, 2));
});
test('five generations retain three verified recovery points and reconstruct an old peer with unsent changes', async () => {
  const f = fixture();
  for (let i = 1; i <= 5; i++) {
    await write(f, i);
    await pack(f);
    await ack(f, 1);
    await clean(f);
    await f.j.scan(f.io, dir, true);
    assert.equal(f.j.invalid, 0);
  }
  assert.equal(f.arc.packs.length, 3);
  const expected = f.j.project(base());
  assert.equal(expected.appliedMoves.length, 5);
  const stale = fixture();
  await write(stale, 100, 7);
  for (const [k, v] of f.files) stale.files.set(k, v);
  await stale.j.scan(stale.io, dir);
  const merged = stale.j.project(base());
  assert.equal(merged.appliedMoves.length, 6);
  assert.deepEqual(merged.orderByFolder.root, ['a', 'b', 'c']);
});
test('automatic archiving honours age, count and bytes and skips already packed records', async () => {
  const f = fixture();
  await write(f, 1);
  assert.equal(f.arc.due(f.j.history), false);
  assert.equal(f.arc.due(f.j.history, Date.now() + 8 * day), true);
  assert.equal(f.arc.due(Array(500).fill(f.j.history[0])), true);
  assert.equal(f.arc.due([{ ...f.j.history[0], padding: '测'.repeat(800000) }]), true);
  await pack(f);
  assert.equal(f.arc.due(f.j.history, Date.now() + 8 * day), false);
});

test('compressed segment is smaller, round-trips and fails closed on a damaged archive', async () => {
  const f = fixture();
  for (let i = 1; i <= 85; i++) await write(f, i);
  const expected = JSON.stringify(f.j.history);
  await pack(f);
  const key = [...f.files.keys()].find((k) => k.includes('yqs-pack-'));
  const raw = f.files.get(key);
  assert.ok(JSON.parse(raw).dictionary);
  assert.ok(raw.length < expected.length);
  for (const k of [...f.files.keys()]) if (k.includes('yqs-move-')) f.files.delete(k);
  const fresh = new OrderJournal();
  await fresh.scan(f.io, dir, true);
  assert.equal(JSON.stringify(fresh.history), expected);
  f.files.set(key, raw + ' ');
  await fresh.scan(f.io, dir, true);
  assert.ok(fresh.invalid > 0);
  assert.equal(
    await f.arc.collect(
      { ...f.io, remove: async () => assert.fail() },
      dir,
      f.j.project(base()),
      f.j.history,
      idle,
    ),
    0,
  );
});

test('new device registration during cleanup stops removals until it confirms', async () => {
  const f = fixture();
  await write(f, 1);
  await pack(f);
  await ack(f, 1);
  f.files.set(dir + '/yqs-device-' + id(2) + '.json', JSON.stringify({ id: id(2), time: Date.now(), pack: null }));
  await assert.rejects(clean(f), /新设备/);
  assert.ok([...f.files.keys()].some((k) => k.includes('yqs-move-')));
  await f.j.scan(f.io, dir, true);
  assert.equal(await clean(f), 0);
  await ack(f, 2);
  assert.equal(await clean(f), 1);
});
test('independent offline archives coalesce without losing either branch', async () => {
  const a = fixture(),
    b = fixture();
  await write(a, 1);
  await pack(a);
  await write(b, 2, 2);
  await pack(b);
  for (const [k, v] of b.files) a.files.set(k, v);
  await a.j.scan(a.io, dir, true);
  assert.equal(a.arc.due(a.j.history), true);
  await pack(a);
  assert.equal(a.arc.due(a.j.history), false);
  assert.equal(a.arc.packs[0].state.appliedMoves.length, 2);
  assert.equal(a.j.project(base()).appliedMoves.length, 2);
});
test('a delete sent before restoration cannot delete a later generation of a GUID', () => {
  const live = base(),
    gone = base();
  delete gone.fileGuids['b.gif'];
  gone.orderByFolder.root = ['a', 'c'];
  const deletion = body(live, gone);
  const deleted = applyBatch(live, deletion);
  const restored = applyBatch(deleted, { ...body(deleted, live), id: id(29) });
  const stale = applyBatch(restored, { ...deletion, id: id(31) });
  assert.deepEqual(stale, restored);
  const actual = applyBatch(stale, { ...body(stale, gone), id: id(32) });
  assert.equal(actual.tombstones.b, id(32));
});

test('legacy restore replays on a deleted peer, rejects mismatches and fences late deletes', () => {
  const a = base(), b = base();
  b.orderByFolder.root = ['a', 'c'];
  b.fileGuids = {};
  const deletion = body(a, b);
  const deleted = applyBatch(a, deletion);
  const legacy = { ...a, tombstones: deleted.tombstones };
  const repair = { ...deletion, id: id(23), changes: pendingRestores(legacy) };
  for (const snapshot of [deleted, legacy]) {
    const restored = applyBatch(snapshot, repair);
    auditIndex(restored);
    assert.deepEqual(restored.orderByFolder, a.orderByFolder);
    assert.deepEqual(restored.fileGuids, a.fileGuids);
    assert.deepEqual(applyBatch(restored, deletion), restored);
    assert.deepEqual(pendingRestores(restored), []);
  }
  assert.equal(applyBatch({ ...legacy, fileGuids: { 'else.gif': 'b' } }, repair), null);
  assert.equal(applyBatch({ ...legacy, tombstones: { b: id(99) } }, repair), null);
});
