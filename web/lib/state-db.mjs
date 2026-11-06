// The state database (docs/state.md): the web server's side of crates/overmind/src/core/state.rs.
//
// The durable state files under the state dir (`prompt-queue.json`, `inbox.json`,
// `slack-links.json`, `pr-notes/*.json`, `reviews/*.json`, …: lib/state-items.json) live in
// `<state dir>/overmind.db` once the CLI has imported them (it owns the migration: backup,
// verify, `overmind state migrate`). Until then — and for any other path, or a Node without
// `node:sqlite` (an unsupported Node < 22.13; server.mjs refuses those) — `readText`/`writeText` are plain
// file reads and atomic writes, exactly as before.
//
// Every write also rewrites the item's JSON file (the mirror an older overmind keeps using) inside
// the write transaction and records its inode, size and mtime; a read that finds the file changed
// by someone else imports it. Same protocol, same tables, as the CLI.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const SPEC = JSON.parse(fs.readFileSync(new URL('./state-items.json', import.meta.url), 'utf8'));
const BUSY_TIMEOUT_MS = 5000;

let sqlite = null;
try {
  sqlite = await import('node:sqlite');
} catch {
  sqlite = null; // unsupported Node < 22.13 (server.mjs refuses to start there): files only
}
export const sqliteAvailable = () => sqlite !== null;

function glob(pattern, rel) {
  const star = pattern.indexOf('*');
  if (star < 0) return pattern === rel;
  const pre = pattern.slice(0, star);
  const post = pattern.slice(star + 1);
  return rel.length > pre.length + post.length && rel.startsWith(pre) && rel.endsWith(post) && !rel.slice(pre.length, rel.length - post.length).includes('/');
}

export const isItem = (rel) => !rel.startsWith('.') && SPEC.items.some((p) => glob(p, rel));
const isMap = (rel) => SPEC.map.some((p) => glob(p, rel));

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A doc as its records: { shape, recs: [{ coll, key, ord, body }] } (core/state.rs `split`). */
export function split(rel, doc) {
  const rec = (coll, key, ord, v) => ({ coll, key: String(key), ord, body: JSON.stringify(v) });
  if (isObj(doc) && isMap(rel)) return { shape: 'map', recs: Object.entries(doc).map(([k, v], i) => rec('', k, i, v)) };
  if (isObj(doc)) {
    const meta = {};
    const recs = [];
    for (const [f, v] of Object.entries(doc)) {
      if (f === '') {
        meta[f] = v; // the doc's own record's coll: kept whole
      } else if (Array.isArray(v)) {
        meta[f] = [];
        v.forEach((x, i) => recs.push(rec(f, i, i, x)));
      } else if (isObj(v)) {
        meta[f] = {};
        Object.entries(v).forEach(([k, x], i) => recs.push(rec(f, k, i, x)));
      } else {
        meta[f] = v;
      }
    }
    return { shape: 'object', recs: [rec('', '', 0, meta), ...recs] };
  }
  return { shape: 'value', recs: [rec('', '', 0, doc)] };
}

/** The doc its records make. */
export function join(shape, recs) {
  const sorted = [...recs].sort((a, b) => (a.coll < b.coll ? -1 : a.coll > b.coll ? 1 : Number(a.ord) - Number(b.ord)));
  if (shape === 'map') return Object.fromEntries(sorted.map((r) => [r.key, JSON.parse(r.body)]));
  if (shape === 'value') return sorted.length ? JSON.parse(sorted[0].body) : null;
  const meta = sorted.find((r) => r.coll === '' && r.key === '');
  if (!meta) throw new Error('state db: a doc without its own record');
  const m = JSON.parse(meta.body);
  for (const [f, v] of Object.entries(m)) {
    if (f === '') continue;
    const mine = sorted.filter((r) => r.coll === f);
    if (Array.isArray(v)) for (const r of mine) v.push(JSON.parse(r.body));
    else if (isObj(v)) for (const r of mine) v[r.key] = JSON.parse(r.body);
  }
  return m;
}

const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

function fingerprint(file) {
  try {
    const s = fs.statSync(file, { bigint: true });
    return { ino: s.ino, size: s.size, mtimeNs: s.mtimeNs };
  } catch {
    return null;
  }
}
const sameFp = (a, b) => !!a && !!b && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;

let tmpSeq = 0;
/** Atomic write (unique temp + rename), keeping the file's mode, else `mode`. → the new fingerprint. */
export function writeAtomicSync(file, text, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let m = mode;
  try {
    m = fs.statSync(file).mode & 0o7777;
  } catch {}
  const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', m);
    try {
      fs.writeSync(fd, text);
      fs.fchmodSync(fd, m);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const fp = fingerprint(tmp);
    fs.renameSync(tmp, file);
    return fp;
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

/** Plain files: what every module did before the database (tests, overridden paths). */
export const fileStore = {
  readText: async (file) => fs.promises.readFile(file, 'utf8'),
  readTextSync: (file) => fs.readFileSync(file, 'utf8'),
  writeText: async (file, text, opts) => void writeAtomicSync(file, text, opts),
  writeTextSync: (file, text, opts) => void writeAtomicSync(file, text, opts),
  usesDb: () => false,
};

const notFound = (file) => Object.assign(new Error(`ENOENT: no such state, ${file}`), { code: 'ENOENT' });

/**
 * The store for one state dir. `db` defaults to `<stateDir>/overmind.db`; `off` (env
 * OVERMIND_STATE_DB=off) or no `node:sqlite` → plain files. Never creates the database: the CLI
 * imports the files first.
 */
export function createStateStore({ stateDir, db = null, log = () => {} }) {
  if (db === 'off' || !sqlite) return { ...fileStore, close() {} };
  const dbPath = db || path.join(stateDir, 'overmind.db');
  let conn = null;
  let ready = false;
  let warned = false;
  const warn = (err) => {
    if (!warned) log(`[state] ${err?.message ?? err} — using the JSON files`);
    warned = true;
  };

  const relOf = (file) => {
    const rel = path.relative(stateDir, path.resolve(file));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) && isItem(rel.split(path.sep).join('/')) ? rel.split(path.sep).join('/') : null;
  };

  /** The connection once the database holds the imported state, else null. */
  function open() {
    if (ready) {
      // A newer CLI may have upgraded the schema since: re-check (cheap) before every use.
      const v = Number(Object.values(conn.prepare('PRAGMA user_version').get())[0]);
      if (v === 1) return conn;
      ready = false;
    }
    if (!fs.existsSync(dbPath)) return null;
    if (!conn) {
      conn = new sqlite.DatabaseSync(dbPath);
      conn.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;`);
    }
    const v = conn.prepare('PRAGMA user_version').get();
    const version = Number(Object.values(v)[0]);
    if (version < 1) return null;
    if (version > 1) throw new Error(`state db schema ${version} is newer than this web server (1) — update it`);
    const imported = conn.prepare("SELECT value FROM meta WHERE key = 'imported_at'").get();
    ready = !!imported;
    return ready ? conn : null;
  }

  function tx(c, fn) {
    c.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      c.exec('COMMIT');
      return r;
    } catch (err) {
      try {
        c.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  function docRow(c, rel) {
    const st = c.prepare('SELECT shape, mirror_ino AS ino, mirror_size AS size, mirror_mtime_ns AS mtimeNs FROM docs WHERE path = ?');
    st.setReadBigInts(true);
    const r = st.get(rel);
    if (!r) return null;
    const fp = r.ino == null || r.size == null || r.mtimeNs == null ? null : { ino: r.ino, size: r.size, mtimeNs: r.mtimeNs };
    return { shape: r.shape, fp };
  }

  const records = (c, rel) => c.prepare('SELECT coll, key, ord, body FROM records WHERE path = ? ORDER BY coll, ord').all(rel);

  function loadDoc(c, rel) {
    const d = docRow(c, rel);
    return d ? join(d.shape, records(c, rel)) : undefined;
  }

  function setFp(c, rel, fp) {
    c.prepare('UPDATE docs SET mirror_ino = ?, mirror_size = ?, mirror_mtime_ns = ? WHERE path = ?').run(fp?.ino ?? null, fp?.size ?? null, fp?.mtimeNs ?? null, rel);
  }

  function storeDoc(c, rel, doc, who, fp) {
    const { shape, recs } = split(rel, doc);
    c.prepare(
      `INSERT INTO docs (path, shape, updated_at, writer, mirror_ino, mirror_size, mirror_mtime_ns) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET shape = excluded.shape, updated_at = excluded.updated_at, writer = excluded.writer,
         mirror_ino = excluded.mirror_ino, mirror_size = excluded.mirror_size, mirror_mtime_ns = excluded.mirror_mtime_ns`,
    ).run(rel, shape, nowIso(), who, fp?.ino ?? null, fp?.size ?? null, fp?.mtimeNs ?? null);
    const have = new Map(records(c, rel).map((r) => [`${r.coll}\u0000${r.key}`, r]));
    const up = c.prepare(
      `INSERT INTO records (path, coll, key, ord, body) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(path, coll, key) DO UPDATE SET ord = excluded.ord, body = excluded.body`,
    );
    for (const r of recs) {
      const k = `${r.coll}\u0000${r.key}`;
      const old = have.get(k);
      have.delete(k);
      if (!old || Number(old.ord) !== r.ord || old.body !== r.body) up.run(rel, r.coll, r.key, r.ord, r.body);
    }
    const del = c.prepare('DELETE FROM records WHERE path = ? AND coll = ? AND key = ?');
    for (const old of have.values()) del.run(rel, old.coll, old.key);
  }

  const pretty = (v) => `${JSON.stringify(v, null, 2)}\n`;
  const legacy = (c, rel, detail) => c.prepare('INSERT INTO legacy_writes (path, at, detail) VALUES (?, ?, ?)').run(rel, nowIso(), detail);

  /** The doc's text — first importing its file when someone else wrote it. `null`: no such item. */
  function syncAndLoad(c, rel, file) {
    const now = fingerprint(file);
    const d = docRow(c, rel);
    if (d && now && sameFp(d.fp, now)) return pretty(join(d.shape, records(c, rel)));
    if (!d && !now) return null;
    return tx(c, () => {
      const doc = loadDoc(c, rel);
      const before = fingerprint(file);
      let bytes = null;
      try {
        bytes = fs.readFileSync(file);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if (bytes == null) {
        if (doc === undefined) return null;
        const text = pretty(doc); // a mirror that is gone is written again
        setFp(c, rel, writeAtomicSync(file, text));
        return text;
      }
      const text = bytes.toString('utf8');
      let fv;
      try {
        fv = JSON.parse(text);
      } catch {
        if (doc === undefined) return text; // not JSON, nothing here yet: the module reads it as before
        const stamp = new Date().toISOString().replace(/[-:]/g, '');
        const keep = path.join(stateDir, 'backup', `foreign-${stamp}`, rel);
        fs.mkdirSync(path.dirname(keep), { recursive: true, mode: 0o700 });
        fs.writeFileSync(keep, bytes, { mode: 0o600 });
        const out = pretty(doc);
        setFp(c, rel, writeAtomicSync(file, out));
        legacy(c, rel, `file did not parse: kept in ${keep}, rewritten`);
        return out;
      }
      if (doc !== undefined && isDeepStrictEqual(fv, doc)) {
        setFp(c, rel, before);
        return text;
      }
      storeDoc(c, rel, fv, 'legacy', before);
      if (doc !== undefined) legacy(c, rel, `file changed outside the database (${bytes.length} bytes): imported`);
      return text;
    });
  }

  function readTextSync(file) {
    const rel = relOf(file);
    if (rel) {
      try {
        const c = open();
        if (c) {
          const t = syncAndLoad(c, rel, file);
          if (t == null) throw notFound(file);
          return t;
        }
      } catch (err) {
        if (err?.code === 'ENOENT') throw err;
        warn(err);
      }
    }
    return fs.readFileSync(file, 'utf8');
  }

  function writeTextSync(file, text, opts = {}) {
    const rel = relOf(file);
    let doc;
    try {
      doc = rel ? JSON.parse(text) : undefined;
    } catch {
      doc = undefined;
    }
    if (rel && doc !== undefined) {
      try {
        const c = open();
        if (c) {
          tx(c, () => {
            storeDoc(c, rel, doc, 'node', null);
            setFp(c, rel, writeAtomicSync(file, text, opts));
          });
          return;
        }
      } catch (err) {
        warn(err);
      }
    }
    writeAtomicSync(file, text, opts);
  }

  return {
    readTextSync,
    writeTextSync,
    readText: async (file) => readTextSync(file),
    writeText: async (file, text, opts) => writeTextSync(file, text, opts),
    usesDb: () => {
      try {
        return !!open();
      } catch {
        return false;
      }
    },
    close() {
      try {
        conn?.close();
      } catch {}
      conn = null;
      ready = false;
    },
  };
}
