// The state database, web side (lib/state-db.mjs): the same records, mirror and import-on-change
// protocol as the CLI's core/state.rs. The CLI owns the migration; these tests make the schema
// themselves (crates/overmind/tests/state.rs checks both runtimes on one database).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createPromptQueue } from '../lib/queue.mjs';
import { createStateStore, fileStore, isItem, join, split, sqliteAvailable } from '../lib/state-db.mjs';

const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));

// Schema v1 as crates/overmind/src/core/state.rs MIGRATIONS writes it.
const SCHEMA = `
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE docs (path TEXT PRIMARY KEY, shape TEXT NOT NULL CHECK (shape IN ('object', 'map', 'value')), updated_at TEXT NOT NULL,
  writer TEXT NOT NULL, mirror_ino INTEGER, mirror_size INTEGER, mirror_mtime_ns INTEGER);
CREATE TABLE records (path TEXT NOT NULL REFERENCES docs(path) ON DELETE CASCADE, coll TEXT NOT NULL, key TEXT NOT NULL,
  ord INTEGER NOT NULL, body TEXT NOT NULL CHECK (json_valid(body)), PRIMARY KEY (path, coll, key)) WITHOUT ROWID;
CREATE TABLE legacy_writes (id INTEGER PRIMARY KEY, path TEXT NOT NULL, at TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE migration_runs (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, backup_dir TEXT, report TEXT NOT NULL);
PRAGMA user_version = 1;`;

function stateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overmind-statedb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function imported(dir) {
  const db = new DatabaseSync(path.join(dir, 'overmind.db'));
  db.exec(SCHEMA);
  db.prepare("INSERT INTO meta (key, value) VALUES ('imported_at', '2026-01-01T00:00:00Z')").run();
  return db;
}

const LESSONS = { version: 1, next: 3, lessons: [{ id: 'a#1', 'x-unknown': { keep: true } }, { id: 'a#2' }], proposals: [], mined: { s1: 4 }, extra: null };

test('items and the record split match the CLI', () => {
  assert.ok(isItem('prompt-queue.json') && isItem('reviews/abc.json') && isItem('pr-notes/o__r__1.json'));
  assert.ok(!isItem('reviews/a/b.json') && !isItem('briefs/x.md') && !isItem('web-restored-boot'));
  for (const [rel, doc] of [
    ['lessons.json', LESSONS],
    ['prompt-queue.json', { s1: { items: [{ id: 'q-aaaaaa' }], paused: false }, s2: { items: [] } }],
    ['prompt-queue.json', {}],
    ['inbox.json', null],
    ['done.json', [1, 2]],
    ['groups.json', { '': [1, 2], x: { '': { a: 1 } }, y: [] }],
  ]) {
    const { shape, recs } = split(rel, doc);
    const back = join(shape, recs);
    assert.deepEqual(back, doc, rel);
    assert.equal(JSON.stringify(back), JSON.stringify(doc), `${rel}: field order`);
  }
  const { shape, recs } = split('lessons.json', LESSONS);
  assert.equal(shape, 'object');
  assert.equal(recs.length, 4); // meta + 2 lessons + 1 mined
  assert.equal(split('prompt-queue.json', { a: 1, b: 2 }).shape, 'map');
});

test('before the CLI imported anything: plain files, no database made', { skip: !sqliteAvailable() }, async (t) => {
  const dir = stateDir(t);
  const store = createStateStore({ stateDir: dir });
  const file = path.join(dir, 'prompt-queue.json');
  await store.writeText(file, '{"s":{"items":[]}}\n');
  assert.equal(await store.readText(file), '{"s":{"items":[]}}\n');
  assert.equal(fs.existsSync(path.join(dir, 'overmind.db')), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await assert.rejects(store.readText(path.join(dir, 'inbox.json')), { code: 'ENOENT' });
});

test('once imported: writes go to the database and the mirror; an older writer is imported', { skip: !sqliteAvailable() }, async (t) => {
  const dir = stateDir(t);
  const db = imported(dir);
  t.after(() => db.close());
  const logs = [];
  const store = createStateStore({ stateDir: dir, log: (l) => logs.push(l) });
  t.after(() => store.close());
  const file = path.join(dir, 'slack-links.json');

  await assert.rejects(store.readText(file), { code: 'ENOENT' });
  await store.writeText(file, JSON.stringify({ links: [{ id: 'sl-1' }], ended: [] }, null, 2), { mode: 0o600 });
  assert.ok(store.usesDb());
  const rows = db.prepare("SELECT coll, key, body FROM records WHERE path = 'slack-links.json' ORDER BY coll, ord").all();
  assert.deepEqual(rows.map((r) => `${r.coll}/${r.key}`), ['/', 'links/0']);
  assert.equal(db.prepare("SELECT writer FROM docs WHERE path = 'slack-links.json'").get().writer, 'node');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { links: [{ id: 'sl-1' }], ended: [] });
  assert.deepEqual(JSON.parse(await store.readText(file)), { links: [{ id: 'sl-1' }], ended: [] });

  // An older web server rewrites the file (temp + rename: a new inode).
  fs.writeFileSync(`${file}.old`, JSON.stringify({ links: [{ id: 'sl-1' }, { id: 'sl-2' }], ended: [] }));
  fs.renameSync(`${file}.old`, file);
  assert.equal(JSON.parse(await store.readText(file)).links.length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM records WHERE path = 'slack-links.json'").get().n, 3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM legacy_writes').get().n, 1);
  await store.readText(file);
  assert.equal(db.prepare('SELECT count(*) AS n FROM legacy_writes').get().n, 1, 'in sync: nothing more');

  // Gone: written again from the database.
  fs.unlinkSync(file);
  assert.equal(JSON.parse(await store.readText(file)).links.length, 2);
  assert.ok(fs.existsSync(file));

  // Garbage: kept in backup/foreign-*, rewritten.
  fs.writeFileSync(file, '{garbage');
  assert.equal(JSON.parse(await store.readText(file)).links.length, 2);
  const foreign = fs.readdirSync(path.join(dir, 'backup')).filter((n) => n.startsWith('foreign-'));
  assert.equal(foreign.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'backup', foreign[0], 'slack-links.json'), 'utf8'), '{garbage');

  // Not an item: a plain file.
  const marker = path.join(dir, 'web-restored-boot');
  await store.writeText(marker, 'boot\n');
  assert.equal(await store.readText(marker), 'boot\n');
  assert.equal(db.prepare("SELECT count(*) AS n FROM docs WHERE path = 'web-restored-boot'").get().n, 0);
  assert.deepEqual(logs, []);
});

test('a schema upgraded under a running server is noticed: files from then on', { skip: !sqliteAvailable() }, async (t) => {
  const dir = stateDir(t);
  const db = imported(dir);
  t.after(() => db.close());
  const logs = [];
  const store = createStateStore({ stateDir: dir, log: (l) => logs.push(l) });
  t.after(() => store.close());
  const file = path.join(dir, 'inbox.json');
  await store.writeText(file, '{"a":1}');
  assert.ok(store.usesDb());
  db.exec('PRAGMA user_version = 2');
  await store.writeText(file, '{"a":2}');
  assert.equal(db.prepare("SELECT body FROM records WHERE path = 'inbox.json'").get().body, '{"a":1}', 'no v1 write into a v2 database');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}');
  assert.match(logs[0], /newer than this web server/);
});

test('a newer schema is refused: files, said once', { skip: !sqliteAvailable() }, async (t) => {
  const dir = stateDir(t);
  const db = imported(dir);
  db.exec('PRAGMA user_version = 9');
  db.close();
  const logs = [];
  const store = createStateStore({ stateDir: dir, log: (l) => logs.push(l) });
  t.after(() => store.close());
  const file = path.join(dir, 'inbox.json');
  await store.writeText(file, '{"a":1}');
  await store.writeText(file, '{"a":2}');
  assert.equal(await store.readText(file), '{"a":2}');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /newer than this web server/);
});

test('the prompt queue keeps its state in the database', { skip: !sqliteAvailable() }, async (t) => {
  const dir = stateDir(t);
  const db = imported(dir);
  t.after(() => db.close());
  const store = createStateStore({ stateDir: dir });
  t.after(() => store.close());
  const session = { session_id: 'aaaaaaaa-0000-0000-0000-000000000001', status: 'busy', updated_at: 1, backend: 'tmux' };
  const make = () => createPromptQueue({ file: path.join(dir, 'prompt-queue.json'), store, listSessions: async () => [session], send: async () => {} });
  await make().add(session, { text: 'later' });
  const row = db.prepare("SELECT key, body FROM records WHERE path = 'prompt-queue.json'").get();
  assert.equal(row.key, session.session_id);
  assert.equal(JSON.parse(row.body).items[0].text, 'later');
  // A restart reads it back.
  assert.equal((await make().get(session)).items[0].text, 'later');
});

test('fileStore is the old behaviour', async (t) => {
  const dir = stateDir(t);
  const file = path.join(dir, 'x', 'prompt-queue.json');
  await fileStore.writeText(file, '{}');
  assert.equal(await fileStore.readText(file), '{}');
  assert.equal(fs.statSync(path.join(dir, 'x')).mode & 0o777, 0o700);
});
