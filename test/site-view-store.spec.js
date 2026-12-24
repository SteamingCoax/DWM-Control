'use strict';
// lib/core/site-view-store.js: workspaces and the data logger, with untrusted ids and names.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SiteViewStore, isValidWorkspaceId, sanitizeLogName } = require('../lib/core/site-view-store');

let tmp;
let store;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-sv-'));
  store = new SiteViewStore({ userDataDir: path.join(tmp, 'data'), documentsDir: path.join(tmp, 'docs') });
});
afterEach(() => {
  store.closeAllLogs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const filesUnder = (dir) => {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full); else out.push(path.relative(tmp, full));
    }
  };
  walk(dir);
  return out.sort();
};

describe('isValidWorkspaceId', () => {
  const table = [
    ['ws-1700000000000-ab12', true], ['My Workspace (2)', true], ['ok.name', true],
    ['../x', false], ['..', false], ['a/b', false], ['a\\b', false], ['.hidden', false],
    ['C:evil', false], ['x'.repeat(129), false], ['', false], ['trailing.', false], ['trailing ', false],
    ['nul\u0000byte', false], [null, false], [42, false], [{}, false],
  ];
  for (const [id, ok] of table) it(`${JSON.stringify(id).slice(0, 30)} -> ${ok}`, () => assert.equal(isValidWorkspaceId(id), ok));
});

describe('sanitizeLogName', () => {
  const table = [
    ['../../etc/passwd', 'passwd'], ['log 1 (a).csv', 'log 1 (a)'], ['..', ''], ['C:\\x\\y.csv', 'y'],
    ['a/b/c', 'c'], ['weird*name?', 'weird_name_'], ['.hidden', 'hidden'], ['', ''], [undefined, ''],
    ['x'.repeat(300), 'x'.repeat(120)],
  ];
  for (const [input, expected] of table) it(`${String(JSON.stringify(input)).slice(0, 30)}`, () => assert.equal(sanitizeLogName(input), expected));
});

describe('workspaces', () => {
  it('saves, lists, loads, renames, duplicates and deletes', () => {
    const saved = store.saveWorkspace({ name: 'Site A', schematic: { nodes: [1] }, thumbnail: null, componentCount: 1 });
    assert.equal(saved.success, true);
    assert.ok(isValidWorkspaceId(saved.id));
    assert.deepEqual(store.loadWorkspace({ id: saved.id }), { success: true, id: saved.id, name: 'Site A', schematic: { nodes: [1] } });

    const listed = store.listWorkspaces();
    assert.equal(listed.workspacesDir, path.join(tmp, 'docs', 'DWM-Control', 'Workspaces'));
    assert.deepEqual(listed.workspaces.map((w) => [w.id, w.name, w.componentCount]), [[saved.id, 'Site A', 1]]);

    assert.deepEqual(store.renameWorkspace({ id: saved.id, name: 'Site B' }), { success: true });
    const copy = store.duplicateWorkspace({ id: saved.id });
    assert.equal(copy.success, true);
    assert.equal(store.loadWorkspace({ id: copy.id }).name, 'Site B (Copy)');
    assert.equal(store.listWorkspaces().workspaces.length, 2);

    assert.deepEqual(store.deleteWorkspace({ id: saved.id }), { success: true });
    assert.equal(store.loadWorkspace({ id: saved.id }).success, false);
  });

  it('keeps createdAt when a workspace is saved again', () => {
    const { id } = store.saveWorkspace({ name: 'x', schematic: {} });
    const file = path.join(store.getWorkspacesDir(), `${id}.svws`);
    const before = JSON.parse(fs.readFileSync(file, 'utf8'));
    before.createdAt = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(file, JSON.stringify(before));
    store.saveWorkspace({ id, name: 'y', schematic: {} });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).createdAt, '2020-01-01T00:00:00.000Z');
  });

  it('never touches a file outside the workspace folder', () => {
    const outside = path.join(tmp, 'secret.svws');
    fs.writeFileSync(outside, JSON.stringify({ version: 1, name: 'secret', schematic: {} }));
    const dir = store.getWorkspacesDir();
    const evil = path.relative(dir, outside).replace(/\.svws$/, ''); // ../../../secret

    assert.throws(() => store.saveWorkspace({ id: evil, name: 'x', schematic: {} }), /Invalid workspace id/);
    assert.equal(store.loadWorkspace({ id: evil }).success, false);
    assert.equal(store.deleteWorkspace({ id: evil }).success, false);
    assert.equal(store.renameWorkspace({ id: evil, name: 'pwned' }).success, false);
    assert.equal(store.duplicateWorkspace({ id: evil }).success, false);
    assert.throws(() => store.readWorkspaceDocument({ id: evil }), /Invalid workspace id/);
    assert.equal(JSON.parse(fs.readFileSync(outside, 'utf8')).name, 'secret');
    assert.deepEqual(filesUnder(tmp), ['secret.svws']);
  });

  it('opens workspace files a user named by hand', () => {
    const dir = store.getWorkspacesDir();
    fs.writeFileSync(path.join(dir, 'Tower site (north).svws'), JSON.stringify({ version: 1, name: 'North', schematic: { a: 1 } }));
    const [ws] = store.listWorkspaces().workspaces;
    assert.equal(ws.id, 'Tower site (north)');
    assert.equal(store.loadWorkspace({ id: ws.id }).name, 'North');
  });

  it('imports an exported workspace and rejects anything else', () => {
    const { id } = store.saveWorkspace({ name: 'Orig', schematic: { n: 2 }, componentCount: 2 });
    const text = JSON.stringify(store.readWorkspaceDocument({ id }));
    const imported = store.importWorkspaceText(text);
    assert.equal(imported.success, true);
    assert.equal(imported.name, 'Orig');
    assert.notEqual(imported.id, id);
    assert.deepEqual(store.loadWorkspace({ id: imported.id }).schematic, { n: 2 });

    assert.equal(store.importWorkspaceText('not json').success, false);
    assert.equal(store.importWorkspaceText(JSON.stringify({ version: 2 })).success, false);
    assert.equal(store.importWorkspaceText(null).success, false);
    assert.equal(store.importWorkspaceText(JSON.stringify({ version: 1, pad: 'x'.repeat(9 * 1024 * 1024) })).success, false);
  });

  it('refuses a workspace that is too large', () => {
    assert.throws(() => store.saveWorkspace({ name: 'big', schematic: 'x'.repeat(9 * 1024 * 1024) }), /too large/);
  });
});

describe('folders', () => {
  it('remembers a changed workspace and log folder', () => {
    const ws = path.join(tmp, 'elsewhere');
    store.setWorkspacesDir(ws);
    assert.equal(store.getWorkspacesDir(), ws);
    assert.equal(store.getLogsDir(), path.join(ws, 'Logs'));
    store.setLogsDir(path.join(tmp, 'logs'));
    const again = new SiteViewStore({ userDataDir: path.join(tmp, 'data'), documentsDir: path.join(tmp, 'docs') });
    assert.equal(again.getWorkspacesDir(), ws);
    assert.equal(again.getLogsDir(), path.join(tmp, 'logs'));
  });
});

describe('recent files', () => {
  it('keeps the ten most recent, newest first, and reports changes', () => {
    const seen = [];
    store.onRecentChanged = (list) => seen.push(list.length);
    for (let i = 0; i < 12; i++) store.addRecent(`/f/${i}`);
    store.addRecent('/f/5');
    assert.equal(store.getRecent().length, 10);
    assert.equal(store.getRecent()[0], '/f/5');
    assert.equal(seen.length, 13);
    const again = new SiteViewStore({ userDataDir: path.join(tmp, 'data'), documentsDir: path.join(tmp, 'docs') });
    assert.deepEqual(again.getRecent(), store.getRecent());
  });
});

describe('data logger', () => {
  const read = (file) => fs.readFileSync(file, 'utf8');

  it('writes a header and rows, one log per client', async () => {
    const a = store.openLog('a', { header: 'h-a', filename: 'run-a' });
    const b = store.openLog('b', { header: 'h-b', filename: 'run-b' });
    assert.equal(a.success, true);
    assert.equal(path.dirname(a.filePath), store.getLogsDir());
    assert.equal(path.basename(a.filePath), 'run-a.csv');
    assert.deepEqual(store.writeLogRow('a', { row: '1,2' }), { success: true });
    assert.deepEqual(store.writeLogRow('b', { row: '3,4' }), { success: true });
    assert.deepEqual(await store.closeLog('a'), { success: true, filePath: a.filePath });
    await store.closeLog('b');
    assert.equal(read(a.filePath), '\uFEFFh-a\r\n1,2\r\n');
    assert.equal(read(b.filePath), '\uFEFFh-b\r\n3,4\r\n');
  });

  it('keeps a requested name inside the log folder', async () => {
    const result = store.openLog('a', { header: 'h', filename: '../../../../outside' });
    assert.equal(path.dirname(result.filePath), store.getLogsDir());
    assert.equal(path.basename(result.filePath), 'outside.csv');
    await store.closeLog('a');
    assert.ok(filesUnder(tmp).every((f) => f.startsWith('docs') || f.startsWith('data')));
  });

  it('falls back to a timestamped name', async () => {
    const result = store.openLog('a', { header: 'h', filename: '..' });
    assert.match(path.basename(result.filePath), /^log-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.csv$/);
    await store.closeLog('a');
  });

  it('reports rows for a log that is not open, and bad rows', async () => {
    assert.equal(store.writeLogRow('a', { row: 'x' }).success, false);
    assert.equal((await store.closeLog('a')).success, false);
    store.openLog('a', { header: 'h', filename: 'r' });
    assert.equal(store.writeLogRow('a', { row: 42 }).success, false);
    assert.equal(store.writeLogRow('a', { row: 'x'.repeat(70 * 1024) }).success, false);
    assert.equal(store.writeLogRow('a').success, false);
    await store.closeLog('a');
  });

  it('finishes a log when its client goes away', async () => {
    const { filePath } = store.openLog('a', { header: 'h', filename: 'gone' });
    store.writeLogRow('a', { row: 'last' });
    store.releaseClient('a');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(read(filePath), '\uFEFFh\r\nlast\r\n');
    assert.equal(store.writeLogRow('a', { row: 'x' }).success, false);
  });
});
