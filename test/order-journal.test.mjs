import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderJournal, inverseAnchor, parseMove, validateApplied } from '../src/order-journal.ts';

const token = (n) => String(n).padStart(14, '0');
const dir = 'config';
const initial = () => ({ orderByFolder: { A: ['a', 'b', 'c', 'd'], B: ['x', 'y'] } });
function fixture() {
  const files = new Map();
  const io = {
    list: async () => ({ files: [...files.keys()] }),
    read: async (p) => files.get(p),
    exists: async (p) => files.has(p),
    write: async (p, s) => files.set(p, s),
  };
  return { io, files };
}
function add(files, n, fields = {}) {
  files.set(
    dir + '/yqs-move-' + token(n) + '.json',
    JSON.stringify({
      version: 1,
      device: token(2),
      clock: n,
      id: token(n),
      time: 1000,
      folder: 'A',
      source: 'c',
      target: 'a',
      before: true,
      previous: 'b',
      next: 'd',
      ...fields,
    }),
  );
}
test('concurrent devices, duplicate notifications, late arrival and opposite wall clocks converge', async () => {
  const { io, files } = fixture();
  add(files, 3, { device: token(3), time: 1, clock: 1, source: 'a', target: 'd', before: false });
  const journal = new OrderJournal();
  await journal.scan(io, dir);
  add(files, 2, { device: token(1), clock: 1, time: 99999 });
  add(files, 4, { folder: 'B', source: 'y', target: 'x', previous: 'x', next: null });
  await journal.scan(io, dir);
  await journal.scan(io, dir);
  const peer = new OrderJournal();
  await peer.scan({ ...io, list: async () => ({ files: [...files.keys()].reverse() }) }, dir);
  const result = journal.project(initial());
  assert.deepEqual(result.orderByFolder, { A: ['c', 'b', 'd', 'a'], B: ['y', 'x'] });
  assert.deepEqual(peer.project(initial()), result);
  assert.deepEqual(peer.project(result), result);
  assert.equal(journal.history.length, 3);
  assert.deepEqual(inverseAnchor(journal.history[0], result.orderByFolder.A), { target: 'b', before: false });
  assert.equal(inverseAnchor(journal.history[0], ['a', 'c']), null);
});
test('a missing source or anchor never resurrects a moved or deleted GUID', async () => {
  const { io, files } = fixture();
  add(files, 1);
  const j = new OrderJournal();
  await j.scan(io, dir);
  const base = initial();
  base.orderByFolder.A = ['b', 'a', 'd'];
  const next = j.project(base);
  assert.deepEqual(next.orderByFolder, base.orderByFolder);
  assert.equal(j.skipped.size, 1);
  assert.deepEqual(j.project(initial()).orderByFolder.A, ['c', 'a', 'b', 'd']);
});
test('invalid and partially synced operations block appends and retry without losing accepted records', async () => {
  const { io, files } = fixture();
  add(files, 1);
  add(files, 2);
  const last = Array.from(files.keys())[1],
    good = files.get(last);
  files.set(last, '{');
  const j = new OrderJournal();
  await j.scan(io, dir);
  assert.equal(j.invalid, 1);
  await assert.rejects(j.append(io, dir, token(3), token(4), 'A', ['a', 'b'], 'a', 'b', false, () => {}));
  files.set(last, good);
  await j.scan(io, dir);
  assert.equal(j.invalid, 0);
  files.delete(last);
  await j.scan(io, dir);
  assert.equal(j.invalid, 1);
  assert.equal(j.history.length, 2);
  assert.throws(() => parseMove(good, token(42)));
  assert.throws(() => parseMove(good.replace('"A"', '"__proto__"'), token(2)));
  assert.throws(() => validateApplied(['../file']));
});
test('snapshot invalidates on a late insert and on a changed base', async () => {
  const { io, files } = fixture();
  for (let n = 2; n <= 130; n++) add(files, n);
  const j = new OrderJournal();
  await j.scan(io, dir);
  j.project(initial());
  add(files, 1, { source: 'b', target: 'd', before: false });
  await j.scan(io, dir);
  const fresh = new OrderJournal();
  await fresh.scan(io, dir);
  assert.deepEqual(j.project(initial()), fresh.project(initial()));
  const changed = initial();
  changed.orderByFolder.A.push('e');
  assert.deepEqual(j.project(changed), fresh.project(changed));
});
test('record writes are checked, fail closed, and use immutable names', async () => {
  const { io, files } = fixture();
  const j = new OrderJournal();
  const args = [dir, token(1), token(9), 'A', ['a', 'b'], 'a', 'b', false];
  await assert.rejects(
    j.append(io, ...args, () => {
      throw Error('busy');
    }),
  );
  assert.equal(files.size, 0);
  await j.append(io, ...args, () => {});
  assert.equal(j.history.length, 1);
  await assert.rejects(j.append(io, ...args, () => {}));
  assert.equal(files.size, 1);
  const replay = new OrderJournal();
  await replay.scan(io, dir);
  assert.deepEqual(replay.project(initial()), j.project(initial()));
});

test('restart uses only verified prefixes and ignores invalid local permutations', async () => {
  const { io, files } = fixture();
  for (let n = 1; n <= 65; n++) add(files, n);
  let saved;
  const cache = {
    read: () => saved,
    write: (value) => {
      saved = structuredClone(value);
    },
  };
  const first = new OrderJournal(cache);
  await first.scan(io, dir);
  const expected = first.project(initial());
  assert.equal(saved.ids.length, 64);
  assert.equal(saved.folders.length, 1);
  const second = new OrderJournal(cache);
  await second.scan(io, dir);
  assert.deepEqual(second.project(initial()), expected);
  saved.folders[0].indexes = [0, 0, 0, 0];
  const third = new OrderJournal(cache);
  await third.scan(io, dir);
  assert.deepEqual(third.project(initial()), expected);
  const fourth = new OrderJournal({
    read() {
      throw Error('unavailable');
    },
    write() {
      throw Error('quota');
    },
  });
  await fourth.scan(io, dir);
  assert.deepEqual(fourth.project(initial()), expected);
});
test('snapshot clock is respected even before older journal files arrive', async () => {
  const { io } = fixture();
  const j = new OrderJournal();
  j.project({ ...initial(), moveClock: 500, appliedMoves: [token(30)] });
  const action = await j.append(io, dir, token(501), token(8), 'A', ['a', 'b'], 'b', 'a', true, () => {});
  assert.equal(action.clock, 501);
  assert.throws(() => j.project({ ...initial(), moveClock: -1 }));
});
test('concurrent moves converge across eight delivery permutations and partial batches', async () => {
  const { files } = fixture();
  for (let i = 1; i <= 320; i++)
    add(files, i, {
      clock: Math.ceil(i / 4),
      device: token((i % 4) + 1),
      previous: null,
      next: null,
      source: 'abcd'[i % 4],
      target: 'abcd'[(i + 1) % 4],
      before: i % 3 === 0,
    });
  const views = [];
  for (let shift = 0; shift < 8; shift++) {
    const entries = Array.from(files.entries()).sort(
      ([a], [b]) =>
        ((Number(a.slice(-8, -5)) * 31 + shift * 47) % 323) - ((Number(b.slice(-8, -5)) * 31 + shift * 47) % 323),
    );
    const x = fixture(),
      journal = new OrderJournal();
    for (const [k, v] of entries) {
      x.files.set(k, v);
      if (x.files.size % 40 === 0) {
        await journal.scan(x.io, dir);
        journal.project(initial());
      }
    }
    assert.equal(journal.invalid, 0);
    views.push(journal.project(initial()));
  }
  for (const result of views) {
    assert.deepEqual(result, views[0]);
    assert.deepEqual([...result.orderByFolder.A].sort(), ['a', 'b', 'c', 'd']);
    assert.equal(result.appliedMoves.length, 320);
  }
});
