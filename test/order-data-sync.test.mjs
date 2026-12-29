import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { build } from 'esbuild';
import { mergeOrderData, validateStoredOrderData } from '../src/order-data-sync.ts';

const data = (orders = {}) => ({
  version: 2,
  settings: { newItemPlacement: 'bottom', fallbackSort: 'name-last', persistOrderOnCreateDelete: true,
    enableDrag: true, guidBits: 64, scanDuplicateGuidsOnStartup: false, mergePairedFolderNotes: false },
  orderByFolder: orders, folderGuids: {}, fileGuids: {}, detachedFolderNotes: {},
  consumedManifestIds: [], guidBackups: [], folderNoteMergeOverrides: {}, transferReceipts: {},
});

test('three-way merge keeps independent folder edits and stops overlapping edits', () => {
  const base = data({ A: ['a', 'b'], B: ['c', 'd'] });
  const local = data({ A: ['b', 'a'], B: ['c', 'd'] });
  const disk = data({ A: ['a', 'b'], B: ['d', 'c'] });
  const merged = mergeOrderData(base, local, disk);
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(merged.data.orderByFolder, { A: ['b', 'a'], B: ['d', 'c'] });
  disk.orderByFolder.A = ['a'];
  const conflict = mergeOrderData(base, local, disk);
  assert.equal(conflict.data, null);
  assert.deepEqual(conflict.conflicts, ['orderByFolder.A']);
  const duplicate = mergeOrderData(data(), data(), data());
  assert.ok(duplicate.data);
  const localIdentity = data(); localIdentity.folderGuids.A = 'd-same';
  const diskIdentity = data(); diskIdentity.folderGuids.B = 'd-same';
  assert.deepEqual(mergeOrderData(data(), localIdentity, diskIdentity).conflicts, ['duplicateGuid.d-same']);
});

test('synced data validation rejects partial JSON and malformed mappings without discarding legacy data', () => {
  assert.throws(() => validateStoredOrderData('{'), SyntaxError);
  assert.throws(() => validateStoredOrderData('{}'), /缺少目录顺序/);
  assert.throws(() => validateStoredOrderData('{"version":3}'), /版本/);
  assert.throws(() => validateStoredOrderData('{"orderByFolder":{"x":"wrong"}}'), /目录顺序/);
  assert.throws(() => validateStoredOrderData('{"orderByFolder":{},"fileGuids":{"x":5}}'), /fileGuids/);
  assert.deepEqual(validateStoredOrderData('{"orderByFolder":{"__root__":["f-old"]}}').orderByFolder.__root__, ['f-old']);
  assert.deepEqual(validateStoredOrderData('\uFEFF{"orderByFolder":{}}').orderByFolder, {});
});

const compiled = await build({ entryPoints: ['main.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['obsidian'] });
class TFolder {}
class TFile {}
class Plugin {
  registerEvent() {}
  registerDomEvent() {}
  addCommand() {}
  addSettingTab() {}
  registerInterval(id) { clearInterval(id); }
}
const Platform = { isDesktopApp: false, isMobile: true };
const hostWindow = { setTimeout, clearTimeout, setInterval, clearInterval };
class Setting {
  constructor(container) { this.container = container; }
  setName(name) { this.container.names.push(name); return this; }
  setHeading() { this.container.headings.push(this.container.names.at(-1)); return this; }
  setDesc() { return this; }
  addToggle() { return this; }
  addDropdown() { return this; }
  addButton() { return this; }
  addExtraButton() { return this; }
}
const module = { exports: {} };
vm.runInNewContext(compiled.outputFiles[0].text, {
  module, exports: module.exports, console, setTimeout, clearTimeout, crypto, btoa,
  TextEncoder, TextDecoder, document: { visibilityState: 'visible' },
  window: hostWindow,
  HTMLElement: class {},
  MutationObserver: class {
    constructor(callback) { this.callback = callback; }
    observe() {}
    disconnect() {}
  },
  require: () => ({ Platform, Setting, Plugin, TFolder, TFile, Modal: class {}, PluginSettingTab: class {},
    Notice: class {}, normalizePath: value => value, parseYaml: () => ({}), stringifyYaml: () => '' }),
});
const PluginClass = module.exports.default;

function fixture(initial) {
  const dataPath = '.obsidian/plugins/yuque-sorting/data.json';
  const files = new Map(initial === null ? [] : [[dataPath, initial]]);
  let writes = 0;
  const adapter = {
    exists: async path => files.has(path),
    read: async path => files.get(path),
    write: async (path, value) => { files.set(path, value); writes++; },
    process: async (path, callback) => { const next = callback(files.get(path)); files.set(path, next); writes++; return next; },
  };
  const plugin = new PluginClass();
  plugin.manifest = { id: 'yuque-sorting' };
  plugin.app = { vault: { configDir: '.obsidian', adapter, getAllLoadedFiles: () => [Object.assign(new TFolder(), { path: '', children: [] })] } };
  plugin.setupExplorer = () => {};
  plugin.refreshExplorer = () => {};
  plugin.clearUndoHistory = () => {};
  plugin.showStorageConflict = () => {};
  return { plugin, files, get raw() { return files.get(dataPath) ?? null; },
    set raw(value) { if (value === null) files.delete(dataPath); else files.set(dataPath, value); },
    get writes() { return writes; } };
}

test('first startup without data waits; a synced file is adopted without an empty local write', async () => {
  const state = fixture(null);
  await state.plugin.loadInitialOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'waiting');
  await state.plugin.reconcileVault(false);
  assert.equal(state.writes, 0);
  state.raw = JSON.stringify(data({ __root__: ['remote-first', 'remote-second'] }));
  await state.plugin.checkExternalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'ready');
  assert.deepEqual(Array.from(state.plugin.data.orderByFolder.__root__), ['remote-first', 'remote-second']);
  assert.equal(state.writes, 0);
});

test('full plugin startup with no data does not create a competing file', async () => {
  const state = fixture(null);
  state.plugin.app.vault.on = () => ({});
  state.plugin.app.workspace = { layoutReady: true, on: () => ({}), onLayoutReady: callback => callback() };
  await state.plugin.onload();
  assert.equal(state.plugin.getOrderDataStatus(), 'waiting');
  assert.equal(state.writes, 0);
});

test('full plugin startup with existing synced data adopts it without replacing it', async () => {
  const original = JSON.stringify(data({ __root__: ['remote-first'] }));
  const state = fixture(original);
  state.plugin.app.vault.on = () => ({});
  state.plugin.app.workspace = { layoutReady: true, on: () => ({}), onLayoutReady: callback => callback() };
  await state.plugin.onload();
  assert.equal(state.plugin.getOrderDataStatus(), 'ready');
  assert.deepEqual(Array.from(state.plugin.data.orderByFolder.__root__), ['remote-first']);
  assert.equal(state.raw, original);
  assert.equal(state.writes, 0);
});

test('explicit local initialization writes only after user action', async () => {
  const state = fixture(null);
  await state.plugin.loadInitialOrderData();
  await state.plugin.initializeLocalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'ready');
  assert.equal(state.writes, 1);
  assert.equal(JSON.parse(state.raw).version, 2);
});

test('external change and a different local folder change merge before saving', async () => {
  const state = fixture(JSON.stringify(data({ A: ['a', 'b'], B: ['c', 'd'] })));
  await state.plugin.loadInitialOrderData();
  state.plugin.data.orderByFolder.A = ['b', 'a'];
  state.raw = JSON.stringify(data({ A: ['a', 'b'], B: ['d', 'c'] }));
  await state.plugin.persistOrderData();
  assert.deepEqual(JSON.parse(state.raw).orderByFolder, { A: ['b', 'a'], B: ['d', 'c'] });
  assert.equal(state.writes, 1);
  if (state.plugin.saveTimer !== null) clearTimeout(state.plugin.saveTimer);
});

test('an external update between read and atomic write is never overwritten', async () => {
  const state = fixture(JSON.stringify(data({ A: ['a', 'b'] })));
  await state.plugin.loadInitialOrderData();
  state.plugin.data.orderByFolder.A = ['b', 'a'];
  const cloud = JSON.stringify(data({ A: ['a'] }));
  state.plugin.app.vault.adapter.process = async (path, callback) => {
    state.raw = cloud;
    callback(state.raw);
  };
  await assert.rejects(state.plugin.persistOrderData(), /保存时排序数据又被外部更新/);
  assert.equal(state.raw, cloud);
  assert.equal(state.writes, 0);
  await state.plugin.checkExternalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'blocked');
});

test('same-folder conflict, missing file and invalid JSON never overwrite disk', async () => {
  const initial = JSON.stringify(data({ A: ['a', 'b'] }));
  const conflict = fixture(initial);
  await conflict.plugin.loadInitialOrderData();
  conflict.plugin.data.orderByFolder.A = ['b', 'a'];
  conflict.raw = JSON.stringify(data({ A: ['a'] }));
  await assert.rejects(conflict.plugin.persistOrderData(), /冲突/);
  assert.equal(conflict.plugin.getOrderDataStatus(), 'blocked');
  assert.equal(conflict.writes, 0);

  for (const replacement of [null, '{']) {
    const state = fixture(initial);
    await state.plugin.loadInitialOrderData();
    state.raw = replacement;
    await assert.rejects(state.plugin.persistOrderData(), /冲突/);
    assert.equal(state.plugin.getOrderDataStatus(), 'blocked');
    assert.equal(state.writes, 0);
    assert.equal(state.raw, replacement);
  }
});

test('a partial sync write is ignored until the file becomes valid and stable', async () => {
  const state = fixture(null);
  await state.plugin.loadInitialOrderData();
  state.raw = '{';
  setTimeout(() => { state.raw = JSON.stringify(data({ __root__: ['from-cloud'] })); }, 100);
  await state.plugin.checkExternalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'waiting');
  await state.plugin.checkExternalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'ready');
  assert.equal(state.writes, 0);
});

test('invalid external JSON pauses writes and a later valid version resumes', async () => {
  const state = fixture(JSON.stringify(data({ __root__: ['old'] })));
  await state.plugin.loadInitialOrderData();
  state.raw = '{';
  await state.plugin.checkExternalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'blocked');
  assert.equal(state.writes, 0);
  state.raw = JSON.stringify(data({ __root__: ['new'] }));
  await state.plugin.checkExternalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'ready');
  assert.deepEqual(Array.from(state.plugin.data.orderByFolder.__root__), ['new']);
});

test('file deletion during a sync pause is replayed after valid data returns', async () => {
  const original = data({ __root__: ['f-old', 'f-keep'] });
  original.fileGuids['old.pdf'] = 'f-old';
  const state = fixture(JSON.stringify(original));
  state.plugin.app.workspace = { layoutReady: true };
  state.plugin.app.vault.getAbstractFileByPath = () => null;
  await state.plugin.loadInitialOrderData();
  state.raw = '{';
  await state.plugin.checkExternalOrderData();
  const deletedFile = Object.assign(new TFile(), { path: 'old.pdf', extension: 'pdf' });
  await state.plugin.handleDelete(deletedFile);
  state.raw = JSON.stringify(original);
  await state.plugin.checkExternalOrderData();
  assert.equal(state.plugin.getOrderDataStatus(), 'ready');
  assert.deepEqual(Array.from(state.plugin.data.orderByFolder.__root__), ['f-keep']);
  assert.equal(state.plugin.data.fileGuids['old.pdf'], undefined);
  if (state.plugin.saveTimer !== null) clearTimeout(state.plugin.saveTimer);
});

test('drag is rejected before touching files while initial sync is pending', async () => {
  const state = fixture(null);
  await state.plugin.loadInitialOrderData();
  let drops = 0;
  state.plugin.executeDrop = async () => { drops++; };
  await state.plugin.handleDrop('a.md', 'b.md', 'before');
  assert.equal(drops, 0);
  assert.equal(state.writes, 0);
});

test('both explicit conflict choices back up the discarded version first', async () => {
  for (const choice of ['disk', 'local']) {
    const state = fixture(JSON.stringify(data({ A: ['a', 'b'] })));
    await state.plugin.loadInitialOrderData();
    state.plugin.data.orderByFolder.A = ['b', 'a'];
    const cloud = JSON.stringify(data({ A: ['a'] }));
    state.raw = cloud;
    await assert.rejects(state.plugin.persistOrderData(), /冲突/);
    await state.plugin.resolveStorageConflict(choice);
    const backups = [...state.files].filter(([path]) => path.includes('data-recovery-'));
    assert.equal(backups.length, 1);
    assert.equal(state.plugin.getOrderDataStatus(), 'ready');
    assert.deepEqual(JSON.parse(state.raw).orderByFolder.A, choice === 'disk' ? ['a'] : ['b', 'a']);
    assert.deepEqual(JSON.parse(backups[0][1]).orderByFolder.A, choice === 'disk' ? ['b', 'a'] : ['a']);
  }
});

for (const [device, desktop, local] of [
  ['mobile', false, false], ['desktop', true, true], ['desktop without local filesystem', true, false],
]) {
  test(device + ' exposes only supported features while keeping shared explorer updates', async t => {
    t.after(() => {
      Platform.isDesktopApp = false;
      Platform.isMobile = true;
      delete hostWindow.require;
    });
    Platform.isDesktopApp = desktop;
    Platform.isMobile = !desktop;
    if (desktop) hostWindow.require = () => assert.fail('unexpected native module load');
    else Object.defineProperty(hostWindow, 'require', {
      configurable: true, get() { assert.fail('mobile accessed window.require'); },
    });
    const state = fixture(JSON.stringify(data({ __root__: ['second', 'first'] })));
    const { plugin } = state;
    const commands = [], events = [], vaultEvents = [];
    let tab, renders = 0, sorts = 0, scans = 0;
    const containerEl = { querySelectorAll() { scans++; return []; } };
    if (local) plugin.app.vault.adapter.getBasePath = () => '/vault';
    plugin.app.vault.on = name => vaultEvents.push(name);
    plugin.app.workspace = { on() {}, onLayoutReady() {}, getLeavesOfType: () => [{ view: { containerEl } }] };
    plugin.addCommand = command => commands.push(command.id);
    plugin.addSettingTab = value => { tab = value; };
    plugin.registerDomEvent = (_, name) => events.push(name);
    delete plugin.setupExplorer;
    plugin.patchFileExplorer = () => {};
    plugin.scheduleFolderNoteRender = () => renders++;
    plugin.scheduleDomOrder = () => sorts++;
    await plugin.onload();
    plugin.setupExplorer();
    plugin.explorerObserver.callback([{ addedNodes: [] }]);
    assert.equal(sorts, 2);
    assert.equal(renders, 2);
    assert.equal(scans, desktop ? 1 : 0);
    assert.ok(events.includes('click'));
    for (const name of ['create', 'rename', 'delete']) assert.ok(vaultEvents.includes(name));
    assert.equal(vaultEvents.includes('modify'), local);
    for (const name of ['dragstart', 'dragover', 'drop', 'dragend']) assert.equal(events.includes(name), desktop);
    assert.ok(commands.includes('reload-synced-order-data'));
    assert.ok(commands.includes('restore-yuque-order-manifest'));
    assert.equal(commands.includes('undo-last-yuque-drag'), desktop);
    for (const id of ['cross-vault-transfer', 'copy-from-local-vault', 'cancel-local-vault-copy']) {
      assert.equal(commands.includes(id), local);
    }
    tab.containerEl = { empty() {}, names: [], headings: [] };
    tab.display();
    const { names, headings } = tab.containerEl;
    assert.deepEqual(headings, ['排序规则', '文件树交互', '语雀清单', 'GUID 管理', local ? '旧库接管与跨库迁移' : '旧库接管']);
    plugin.getOrderDataStatus = () => 'waiting';
    tab.containerEl = { empty() {}, names: [], headings: [] };
    tab.display();
    assert.deepEqual(tab.containerEl.headings, ['同步数据状态']);
    delete plugin.getOrderDataStatus;
    assert.equal(names.includes('启用文件树拖拽'), desktop);
    assert.equal(names.includes('跨Vault合并（自动复制）'), local);
    assert.ok(names.includes('合并展示配对文件夹笔记'));
    assert.ok(names.includes('接管历史 Obsidian Vault'));
    if (!local) {
      plugin.checkExternalOrderData = () => assert.fail('unsupported copy entered preflight');
      plugin.openLocalCopy();
      await plugin.copyLocalDirectory('source', '');
    }
    assert.equal(plugin.data.settings.enableDrag, true);
    assert.deepEqual([...plugin.data.orderByFolder.__root__], ['second', 'first']);
    assert.equal(state.writes, 0);
  });
}

function sharedFixture() {
  const initial = data({ __root__: ['d-a', 'f-late', 'f-b', 'd-c'] });
  initial.folderGuids = { A: 'd-a', C: 'd-c' };
  initial.fileGuids = { 'b.png': 'f-b' };
  const state = fixture(JSON.stringify(initial));
  const { plugin } = state;
  const sync = { settings: { syncEnabled: true, configSyncEnabled: true }, isSyncing: false,
    ignoredFiles: new Set(), isIgnoredFile(path) { return this.ignoredFiles.has(path); } };
  plugin.app.plugins = { plugins: { 'fast-note-sync': sync } };
  plugin.app.workspace = { layoutReady: true };
  const root = Object.assign(new TFolder(), { path: '/', children: [] });
  const folder = name => Object.assign(new TFolder(), { path: name, name, parent: root, children: [] });
  const image = Object.assign(new TFile(), { path: 'b.png', name: 'b.png', extension: 'png', parent: root });
  root.children = [folder('A'), image, folder('C')];
  plugin.app.vault.getRoot = () => root;
  plugin.app.vault.getAbstractFileByPath = path => root.children.find(item => item.path === path);
  plugin.app.vault.getAllLoadedFiles = () => [root, ...root.children, folder('old')];
  return Object.assign(state, { root, sync, image });
}

test('three peers adopt manual order without publishing partial trees or echoing sync events', async t => {
  const peers = [sharedFixture(), sharedFixture(), sharedFixture()];
  t.after(() => {
    Platform.isMobile = true; Platform.isDesktopApp = false;
    for (const { plugin } of peers) clearTimeout(plugin.inboundTimer);
  });
  for (const [index, state] of peers.entries()) {
    Platform.isMobile = index === 2; Platform.isDesktopApp = !Platform.isMobile;
    const { plugin, sync, image } = state;
    await plugin.loadInitialOrderData();
    await plugin.boot();
    assert.equal(plugin.data.folderGuids.old, undefined);
    sync.isSyncing = true;
    await plugin.handleDelete(image);
    await plugin.handleRename(image, 'old.png');
    await plugin.handleCreate(image);
    await plugin.moveOneStep(image, 1);
    await plugin.reconcileVault(true);
    assert.equal(state.writes, 0);
    assert.equal(plugin.saveDirty, false);
    assert.equal(plugin.data.fileGuids['b.png'], 'f-b');
    sync.isSyncing = false;
    sync.ignoredFiles.add('old/arriving.png');
    await plugin.handleCreate(Object.assign(new TFolder(), { path: 'old' }));
    assert.equal(plugin.data.folderGuids.old, undefined);
    assert.equal(plugin.deferredVaultEvents.length, 0);
    sync.ignoredFiles.clear();
  }
  for (const [index, peer] of peers.entries()) {
    Platform.isMobile = index === 2; Platform.isDesktopApp = !Platform.isMobile;
    await peer.plugin.moveOneStep(peer.image, index === 1 ? 1 : -1);
    assert.equal(peer.writes, 1);
    const order = JSON.parse(peer.raw).orderByFolder.__root__;
    assert.deepEqual(order, index === 1 ? ['d-a','f-b','f-late','d-c'] : ['f-b','d-a','f-late','d-c']);
    for (const other of peers.filter(s => s !== peer)) {
      const before = other.writes;
      other.raw = peer.raw;
      await other.plugin.acceptExternalOrderData(peer.raw);
      assert.equal(other.writes, before);
      assert.equal(other.plugin.data.folderGuids.old, undefined);
      assert.deepEqual(Array.from(other.plugin.data.orderByFolder.__root__), order);
    }
  }
});

test('shared order waits for idle and batches a local burst into one save', async t => {
  const state = sharedFixture();
  const { plugin, sync } = state;
  await plugin.loadInitialOrderData();
  const timers = new Map();
  const original = { ...hostWindow };
  t.after(() => Object.assign(hostWindow, original));
  hostWindow.setTimeout = fn => { timers.set(fn, fn); return fn; };
  hostWindow.clearTimeout = id => timers.delete(id);
  function tick() {
    assert.equal(timers.size, 1);
    const [fn] = timers.keys();
    timers.delete(fn);
    fn();
  }
  for (let i = 0; i < 100; i++) {
    await plugin.handleCreate(Object.assign(new TFolder(), { path: 'folder' + i, parent: state.root }));
  }
  sync.isSyncRequesting = true;
  tick();
  await plugin.savePromise;
  assert.equal(state.writes, 0);
  sync.isSyncRequesting = false;
  tick();
  await plugin.savePromise;
  assert.equal(state.writes, 1);
  assert.equal(Object.keys(JSON.parse(state.raw).folderGuids).length, 102);
});

test('shared mode tolerates plugin load order, and disabled config sync retains ordinary local behavior', async () => {
  const state = sharedFixture();
  const { plugin, sync } = state;
  plugin.app.plugins = { enabledPlugins: new Set(['fast-note-sync']), plugins: {} };
  await plugin.loadInitialOrderData();
  await plugin.boot();
  assert.equal(state.writes, 0);
  plugin.app.plugins.plugins['fast-note-sync'] = sync;
  sync.settings.configSyncEnabled = false;
  await plugin.boot();
  assert.equal(state.writes, 1);
  assert.ok(plugin.data.folderGuids.old);
});

test('an edit during a slow write is compared against the actual disk snapshot', async () => {
  const state = sharedFixture();
  const { plugin } = state;
  await plugin.loadInitialOrderData();
  plugin.data.orderByFolder.A = ['one'];
  const process = plugin.app.vault.adapter.process;
  plugin.app.vault.adapter.process = async (...args) => {
    await process(...args);
    plugin.data.orderByFolder.B = ['two'];
  };
  await plugin.persistOrderData();
  assert.equal(plugin.storageBaseline.orderByFolder.B, undefined);
  await plugin.persistOrderData();
  assert.equal(state.writes, 2);
});

async function journalPeer(id) {
  const state = sharedFixture();
  const { plugin, files } = state;
  plugin.app.vault.adapter.list = async () => ({ files: [...files.keys()] });
  plugin.app.loadLocalStorage = () => id.repeat(16);
  await plugin.loadInitialOrderData();
  return state;
}
function replicate(source, target) {
  for (const [k, v] of source.files) if (k.includes('yqs-move-')) target.files.set(k, v);
}
test('offline moves across three peers sync only operations, retain history and survive restart', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B'),
    c = await journalPeer('C');
  const raw = a.raw;
  await a.plugin.moveOneStep(a.image, -1);
  await b.plugin.moveOneStep(b.image, 1);
  assert.equal(a.raw, raw);
  assert.equal(b.raw, raw);
  assert.equal(a.files.size, 2);
  assert.equal(b.files.size, 2);
  replicate(a, b);
  replicate(b, a);
  replicate(b, c);
  await Promise.all([a, b, c].map((p) => p.plugin.checkExternalOrderData()));
  for (const peer of [a, b, c]) {
    assert.deepEqual(Array.from(peer.plugin.data.orderByFolder.__root__), ['d-a', 'f-late', 'd-c', 'f-b']);
    assert.equal(peer.raw, raw);
  }
  assert.equal(c.writes, 0);
  await c.plugin.reverseMove(c.plugin.journal.history[1]);
  assert.equal(c.files.size, 4);
  assert.equal(c.plugin.journal.history[2].inverseOf, b.plugin.journal.history[1].id);
  assert.equal(c.raw, raw);
  const restart = await journalPeer('A');
  replicate(c, restart);
  await restart.plugin.loadInitialOrderData();
  assert.deepEqual(restart.plugin.data.orderByFolder, c.plugin.data.orderByFolder);
  assert.equal(restart.writes, 0);
  restart.plugin.data.settings.newItemPlacement = 'top';
  await restart.plugin.saveSettings();
  assert.equal(JSON.parse(restart.raw).appliedMoves.length, 3);
  await restart.plugin.loadInitialOrderData();
  assert.deepEqual(restart.plugin.data.orderByFolder, c.plugin.data.orderByFolder);
});
test('sync of an operation never writes a partially present tree back to disk', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B');
  await a.plugin.moveOneStep(a.image, -1);
  replicate(a, b);
  b.sync.isSyncing = true;
  await b.plugin.checkExternalOrderData();
  assert.equal(b.plugin.journal.history.length, 0);
  clearTimeout(b.plugin.inboundTimer);
  b.sync.isSyncing = false;
  await b.plugin.checkExternalOrderData();
  assert.equal(b.plugin.journal.history.length, 1);
  assert.equal(b.plugin.data.folderGuids.old, undefined);
  assert.equal(b.writes, 0);
});
test('failed operation creation does not change the visible or stored order', async () => {
  const a = await journalPeer('A');
  a.plugin.app.vault.adapter.write = async () => {
    throw Error('disk full');
  };
  await a.plugin.moveOneStep(a.image, -1);
  assert.equal(a.plugin.journal.history.length, 0);
  assert.deepEqual(Array.from(a.plugin.data.orderByFolder.__root__), JSON.parse(a.raw).orderByFolder.__root__);
});

test('shared same-folder drag and undo produce two records without touching files or base snapshot', async () => {
  const a = await journalPeer('A');
  const before = a.raw;
  const { plugin } = a;
  plugin.app.vault.getAbstractFileByPath = (path) => a.root.children.find((f) => f.path === path);
  await plugin.handleDrop('b.png', 'A', 'before');
  assert.deepEqual(Array.from(plugin.data.orderByFolder.__root__), ['f-b', 'd-a', 'f-late', 'd-c']);
  assert.equal(plugin.journal.history.length, 1);
  await plugin.undoLastDrag();
  assert.equal(plugin.journal.history.length, 2);
  assert.deepEqual(Array.from(plugin.data.orderByFolder.__root__), JSON.parse(before).orderByFolder.__root__);
  assert.equal(a.raw, before);
  assert.equal(a.image.path, 'b.png');
});
test('a newly arrived record cannot be skipped by a stale manual change', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B');
  await b.plugin.moveOneStep(b.image, 1);
  replicate(b, a);
  await assert.rejects(a.plugin.commitMove('__root__', 'f-b', 'd-a', true), /目录已变化/);
  assert.equal(a.writes, 0);
  await a.plugin.checkExternalOrderData();
  assert.deepEqual(a.plugin.data.orderByFolder, b.plugin.data.orderByFolder);
});
test('records arriving before their directory use the next snapshot without writing anything back', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B');
  await a.plugin.moveOneStep(a.image, 1);
  replicate(a, b);
  const initial = b.raw;
  b.raw = JSON.stringify(data({ __root__: ['d-a'] }));
  await b.plugin.checkExternalOrderData();
  assert.equal(b.plugin.journal.skipped.size, 1);
  b.raw = initial;
  await b.plugin.checkExternalOrderData();
  assert.equal(b.plugin.journal.skipped.size, 0);
  assert.deepEqual(a.plugin.data.orderByFolder, b.plugin.data.orderByFolder);
  assert.equal(b.writes, 0);
});

test('explicit compatibility snapshot keeps a backup and does not double-apply older operations', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B');
  const original = a.raw;
  await a.plugin.moveOneStep(a.image, -1);
  await a.plugin.saveCompatibilitySnapshot();
  assert.equal(JSON.parse(a.raw).appliedMoves.length, 1);
  const backup = Array.from(a.files).find(([path]) => path.includes('data-recovery-'));
  assert.equal(backup[1], original);
  const n = a.writes;
  await a.plugin.saveCompatibilitySnapshot();
  assert.equal(a.writes, n);
  b.raw = a.raw;
  await b.plugin.checkExternalOrderData();
  await b.plugin.moveOneStep(b.image, 1);
  assert.equal(b.plugin.journal.history[0].clock, 2);
  replicate(a, b);
  replicate(b, a);
  await Promise.all([a.plugin.checkExternalOrderData(), b.plugin.checkExternalOrderData()]);
  assert.deepEqual(a.plugin.data.orderByFolder, b.plugin.data.orderByFolder);
});
test('snapshot does not overwrite an unexpected disk replacement', async () => {
  const a = await journalPeer('A');
  await a.plugin.moveOneStep(a.image, -1);
  const incoming = JSON.stringify(data({ __root__: ['new'] }));
  a.plugin.app.vault.adapter.process = async (path, fn) => {
    a.raw = incoming;
    fn(incoming);
  };
  await assert.rejects(a.plugin.saveCompatibilitySnapshot(), /变化/);
  assert.equal(a.raw, incoming);
});

test('tree mutations write deltas, preserve root rename position and update a peer without file writes', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B'),
    raw = a.raw;
  const { plugin, image, root } = a;
  image.path = 'new.png';
  await plugin.handleRename(image, 'b.png');
  await plugin.flushSave();
  assert.equal(plugin.journal.history[0].changes[0].kind, 'RENAME');
  assert.equal(a.raw, raw);
  assert.deepEqual(Array.from(plugin.data.orderByFolder.__root__), JSON.parse(raw).orderByFolder.__root__);
  image.path = 'A/new.png';
  image.parent = root.children[0];
  await plugin.handleRename(image, 'new.png');
  await plugin.flushSave();
  assert.equal(plugin.journal.history[1].changes[0].kind, 'MOVE');
  const f = Object.assign(new TFile(), { path: 'A/second.gif', parent: image.parent, extension: 'gif' });
  await plugin.handleCreate(f);
  await plugin.flushSave();
  const id = plugin.data.fileGuids[f.path];
  assert.equal(plugin.journal.history[2].changes[0].kind, 'CREATE');
  assert.equal(a.raw, raw);
  replicate(a, b);
  await b.plugin.checkExternalOrderData();
  assert.deepEqual(Array.from(b.plugin.data.orderByFolder['d-a']), ['f-b', id]);
  assert.equal(b.plugin.data.fileGuids['A/new.png'], 'f-b');
  assert.equal(b.image.path, 'b.png');
  assert.equal(b.writes, 0);
  const folder = image.parent;
  folder.path = 'Docs';
  await plugin.handleRename(folder, 'A');
  await plugin.flushSave();
  assert.equal(plugin.data.fileGuids['Docs/new.png'], 'f-b');
  await plugin.handleDelete(folder);
  await plugin.flushSave();
  replicate(a, b);
  await b.plugin.checkExternalOrderData();
  assert.deepEqual(Object.keys(b.plugin.data.fileGuids), []);
  assert.equal(Object.keys(b.plugin.data.tombstones).length, 3);
  assert.equal(b.plugin.data.orderByFolder['d-a'], undefined);
  assert.equal(a.raw, raw);
  assert.equal(b.writes, 0);
});

test('frontmatter rename is recorded even with unchanged order and restored GUID uses a deletion token', async () => {
  const a = await journalPeer('A'),
    { plugin, root } = a;
  const file = Object.assign(new TFile(), { path: 'next.md', extension: 'md', parent: root });
  plugin.guidByPath.set('old.md', 'f-late');
  await plugin.handleRename(file, 'old.md');
  await plugin.flushSave();
  assert.equal(plugin.journal.history[0].changes[0].kind, 'RENAME');
  await plugin.handleDelete(file);
  await plugin.flushSave();
  const token = plugin.data.tombstones['f-late'];
  assert.ok(token);
  plugin.guidByPath.set('next.md', 'f-late');
  await plugin.handleCreate(file);
  await plugin.flushSave();
  assert.equal(plugin.journal.history[2].changes[0].kind, 'RESTORE');
  assert.equal(plugin.journal.history[2].changes[0].deletedBy, token);
  assert.equal(plugin.data.tombstones['f-late'], undefined);
});

test('archive UI commands register, verify, restore order and refuse a corrupt segment', async () => {
  const a = await journalPeer('A'),
    { plugin, image, files } = a;
  await plugin.moveOneStep(image, -1);
  const before = JSON.stringify(plugin.data.orderByFolder);
  await plugin.maintainHistory('create');
  const pack = plugin.journal.archive.packs[0];
  assert.equal(plugin.journal.archive.devices.get('A'.repeat(16)).pack, pack.id);
  await plugin.moveOneStep(image, 1);
  await plugin.maintainHistory('restore', pack.id);
  assert.equal(JSON.stringify(plugin.data.orderByFolder), before);
  assert.equal(plugin.journal.history.at(-1).kind, 'REVERT');
  await plugin.maintainHistory('verify');
  const key = [...files.keys()].find((k) => k.includes('yqs-pack-'));
  files.set(key, '{}');
  await assert.rejects(plugin.maintainHistory('verify'));
  await assert.rejects(plugin.maintainHistory('collect'));
  assert.ok(files.has(key));
});

test('explicitly resolving a missing anchor persists on all peers when it arrives later', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B');
  await a.plugin.moveOneStep(a.image, -1);
  replicate(a, b);
  const raw = b.raw;
  b.raw = JSON.stringify(data({ __root__: ['d-a'] }));
  await b.plugin.checkExternalOrderData();
  const op = b.plugin.journal.history[0];
  assert.ok(b.plugin.journal.skipped.has(op.id));
  await b.plugin.maintainHistory('resolve', op.id);
  b.raw = raw;
  replicate(b, a);
  await Promise.all([a.plugin.checkExternalOrderData(), b.plugin.checkExternalOrderData()]);
  for (const peer of [a, b]) {
    assert.equal(peer.plugin.journal.skipped.size, 0);
    assert.deepEqual(Array.from(peer.plugin.data.orderByFolder.__root__), JSON.parse(raw).orderByFolder.__root__);
  }
});
test('two offline renames keep the same visible order, conflict is explicit and resolvable', async () => {
  const a = await journalPeer('A'),
    b = await journalPeer('B');
  for (const [peer, path] of [
    [a, 'a.png'],
    [b, 'c.png'],
  ]) {
    peer.image.path = path;
    await peer.plugin.handleRename(peer.image, 'b.png');
    await peer.plugin.flushSave();
  }
  replicate(a, b);
  replicate(b, a);
  await Promise.all([a, b].map((p) => p.plugin.checkExternalOrderData()));
  assert.deepEqual(a.plugin.data, b.plugin.data);
  assert.equal(a.plugin.journal.skipped.size, 1);
  await assert.rejects(a.plugin.maintainHistory('create'));
  await a.plugin.maintainHistory('resolve', [...a.plugin.journal.skipped][0]);
  await a.plugin.maintainHistory('create');
  assert.equal(a.plugin.journal.skipped.size, 0);
  assert.equal(a.plugin.journal.archive.packs.length, 1);
});

test('a fresh device missing data.json waits, rejects empty seeding, then rebuilds from validated archive plus later changes', async () => {
  const a = await journalPeer('A');
  await a.plugin.moveOneStep(a.image, -1);
  await a.plugin.maintainHistory('create');
  await a.plugin.moveOneStep(a.image, 1);
  const b = sharedFixture();
  b.raw = null;
  b.plugin.app.vault.adapter.list = async () => ({ files: [...b.files.keys()] });
  for (const [path, value] of a.files) if (path.includes('yqs-')) b.files.set(path, value);
  await b.plugin.loadInitialOrderData();
  assert.equal(b.plugin.getOrderDataStatus(), 'waiting');
  await b.plugin.initializeLocalOrderData();
  assert.equal(b.raw, null);
  const id = b.plugin.journal.archive.packs[0].id;
  await b.plugin.rebuildFromArchive(id);
  assert.equal(b.plugin.getOrderDataStatus(), 'ready');
  assert.deepEqual(JSON.parse(b.raw).orderByFolder, JSON.parse(JSON.stringify(a.plugin.data.orderByFolder)));
  assert.equal(JSON.parse(b.raw).appliedMoves.length, 2);
  await assert.rejects(b.plugin.rebuildFromArchive(id));
});

test('cross-folder drop, root drop and undo preserve anchors and do not overwrite data.json', async () => {
  const p = await journalPeer('A'),
    { plugin, root, image } = p;
  const raw = p.raw;
  const folder = root.children[0];
  const item = Object.assign(new TFile(), {
    path: 'A/target.gif',
    name: 'target.gif',
    parent: folder,
    extension: 'gif',
  });
  folder.children.push(item);
  plugin.app.vault.getAbstractFileByPath = (path) =>
    [folder, item, image, ...root.children].find((i) => i.path === path);
  plugin.app.fileManager = {
    renameFile: async (file, path) => {
      assert.ok(!path.startsWith('/'));
      file.parent.children = file.parent.children.filter((f) => f !== file);
      file.parent = path.includes('/') ? folder : root;
      file.parent.children.push(file);
      file.path = path;
    },
  };
  await plugin.handleCreate(item);
  await plugin.flushSave();
  const target = plugin.data.fileGuids[item.path];
  await plugin.handleDrop('b.png', 'A/target.gif', 'before');
  assert.equal(image.path, 'A/b.png');
  assert.deepEqual(Array.from(plugin.data.orderByFolder['d-a']), ['f-b', target]);
  await plugin.handleDrop('A/b.png', 'C', 'after');
  assert.equal(image.path, 'b.png');
  assert.deepEqual(Array.from(plugin.data.orderByFolder.__root__), ['d-a', 'f-late', 'd-c', 'f-b']);
  await plugin.undoLastDrag();
  assert.equal(image.path, 'A/b.png');
  assert.deepEqual(Array.from(plugin.data.orderByFolder['d-a']), ['f-b', target]);
  assert.equal(p.raw, raw);
  assert.equal(plugin.journal.history.length, 4);
});
test('automatic maintenance keeps quiet while syncing and does not rewrite confirmations on every check', async () => {
  const a = await journalPeer('A'),
    { plugin, sync } = a;
  sync.isSyncing = true;
  await assert.rejects(plugin.maintainHistory('auto'));
  clearTimeout(plugin.inboundTimer);
  plugin.inboundTimer = null;
  assert.equal(a.writes, 0);
  sync.isSyncing = false;
  await plugin.maintainHistory('auto');
  await plugin.maintainHistory('auto');
  assert.equal(a.writes, 1);
  assert.equal(plugin.journal.archive.devices.size, 1);
});

test('a forced scan restoring a deleted note journals RESTORE before persisting any snapshot', async () => {
  const a = await journalPeer('A'), { plugin, root } = a;
  const note = Object.assign(new TFile(), { path: 'note.md', name: 'note.md', extension: 'md', parent: root });
  plugin.guidByPath.set(note.path, 'f-late');
  await plugin.handleDelete(note);
  await plugin.flushSave();
  const token = plugin.data.tombstones['f-late'];
  root.children.push(note);
  plugin.app.vault.getAllLoadedFiles = () => [root, ...root.children];
  plugin.app.metadataCache = { getFileCache: () => ({ frontmatter: { guid: 'f-late' } }) };
  await plugin.reconcileVault(true);
  assert.equal(plugin.data.tombstones['f-late'], undefined);
  const op = plugin.journal.history.at(-1);
  assert.equal(op.changes.find(c => c.guid === 'f-late').deletedBy, token);
  assert.equal(plugin.data.generations['f-late'], op.id);
  await plugin.loadInitialOrderData();
  assert.deepEqual(Array.from(plugin.data.orderByFolder.__root__), ['d-a', 'f-b', 'd-c', 'f-late']);
  await plugin.maintainHistory('verify');
});

test('verified legacy repair preserves order and unrelated deletions across peers and restart', async () => {
  const a = await journalPeer('A'), b = await journalPeer('B');
  const d = JSON.parse(a.raw);
  d.tombstones = { 'f-b': 'X'.repeat(16), 'd-a': 'X'.repeat(16), gone: 'Y'.repeat(16) };
  a.raw = b.raw = JSON.stringify(d);
  await a.plugin.loadInitialOrderData();
  await b.plugin.loadInitialOrderData();
  await assert.rejects(a.plugin.maintainHistory('verify'), /删除标记/);
  await a.plugin.maintainHistory('repair');
  const op = a.plugin.journal.history[0];
  assert.equal(op.changes.length, 2);
  assert.ok(op.changes.every(c => c.kind === 'RESTORE' && c.deletedBy === d.tombstones[c.guid]));
  replicate(a, b);
  await b.plugin.checkExternalOrderData();
  await a.plugin.loadInitialOrderData();
  for (const { plugin } of [a, b]) {
    await plugin.maintainHistory('verify');
    await plugin.maintainHistory('repair');
    assert.equal(plugin.journal.history.length, 1);
    assert.equal(plugin.journal.skipped.size, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(plugin.data.orderByFolder)), d.orderByFolder);
    assert.deepEqual({ ...plugin.data.tombstones }, { gone: d.tombstones.gone });
    assert.equal(plugin.data.generations['f-b'], op.id);
  }
  await a.plugin.saveCompatibilitySnapshot();
  assert.equal(JSON.parse(a.raw).generations['d-a'], op.id);
  await a.plugin.maintainHistory('create');
});

test('repair refuses unverified, duplicate and misplaced live identities', async () => {
  const a = await journalPeer('A'), { plugin, root, image } = a;
  const d = JSON.parse(a.raw);
  d.tombstones = { 'f-b': 'X'.repeat(16) };
  const raw = a.raw = JSON.stringify(d);
  await plugin.loadInitialOrderData();
  for (const items of [[], [image, image], [Object.assign(new TFile(), image, { parent: root.children[0] })]]) {
    plugin.app.vault.getAllLoadedFiles = () => items;
    await assert.rejects(plugin.maintainHistory('repair'), /恢复项目/);
    assert.equal(a.raw, raw);
    assert.equal(plugin.journal.history.length, 0);
  }
});
