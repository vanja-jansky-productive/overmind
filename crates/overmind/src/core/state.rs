//! Overmind's per-host state in SQLite (`docs/state.md`).
//!
//! The durable state files under the state dir (`snapshot.json`, `lessons.json`, `done.json`, …:
//! [`ITEMS_JSON`]) live in `<state dir>/overmind.db` (`$OVERMIND_STATE_DB`; `off` disables it).
//! Modules keep their file paths and call [`read_text`] / [`write_text`] instead of `std::fs`:
//! for an item the database holds, those go through it; for anything else — an overridden path,
//! fixture mode, a database that cannot open — they are the plain file read and atomic write.
//!
//! **Mirror.** Every write also rewrites the item's JSON file (temp + rename) inside the write
//! transaction and records its inode, size and mtime, so an older overmind or web server keeps
//! working on current files. A read that finds the file changed by someone else imports it.
//!
//! **Migration** ([`migrate`]): backup with verified hashes → one transaction that imports and
//! reads everything back → commit, or roll back and leave the JSON as the source of truth. It runs
//! on the first state access of a process, or by `overmind state migrate`.

use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};

/// The items and their split, shared with the web server.
pub const ITEMS_JSON: &str = include_str!("../../../../web/lib/state-items.json");
pub const DB_FILE: &str = "overmind.db";
/// A temp file untouched this long is a crashed writer's leftover, not one in flight.
const STALE_TMP_SECS: u64 = 600;
/// An automatic migration that failed is not retried for this long (`state migrate` always is).
const AUTO_RETRY_SECS: i64 = 3600;
const BUSY_TIMEOUT_MS: u64 = 5000;

/// Schema steps: `(user_version, name, sql)`, applied in order, each in its own transaction.
pub const MIGRATIONS: &[(i64, &str, &str)] = &[(
    1,
    "docs and records",
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
     CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
     CREATE TABLE docs (
       path TEXT PRIMARY KEY,
       shape TEXT NOT NULL CHECK (shape IN ('object', 'map', 'value')),
       updated_at TEXT NOT NULL,
       writer TEXT NOT NULL,
       mirror_ino INTEGER, mirror_size INTEGER, mirror_mtime_ns INTEGER
     );
     CREATE TABLE records (
       path TEXT NOT NULL REFERENCES docs(path) ON DELETE CASCADE,
       coll TEXT NOT NULL,
       key TEXT NOT NULL,
       ord INTEGER NOT NULL,
       body TEXT NOT NULL CHECK (json_valid(body)),
       PRIMARY KEY (path, coll, key)
     ) WITHOUT ROWID;
     CREATE TABLE legacy_writes (id INTEGER PRIMARY KEY, path TEXT NOT NULL, at TEXT NOT NULL, detail TEXT NOT NULL);
     CREATE TABLE migration_runs (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, backup_dir TEXT, report TEXT NOT NULL);",
)];

pub fn schema_version() -> i64 {
    MIGRATIONS.last().map_or(0, |m| m.0)
}

fn db_err(e: rusqlite::Error) -> Error {
    Error::Other(format!("state db: {e}"))
}

fn now_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn writer() -> String {
    format!("rust {}", env!("CARGO_PKG_VERSION"))
}

// ------------------------------------------------------------------ items

struct Spec {
    items: Vec<String>,
    map: Vec<String>,
}

fn spec() -> &'static Spec {
    static SPEC: OnceLock<Spec> = OnceLock::new();
    SPEC.get_or_init(|| {
        let v: Value = serde_json::from_str(ITEMS_JSON).expect("state-items.json parses");
        let list = |k: &str| -> Vec<String> {
            v[k].as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|s| s.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default()
        };
        Spec {
            items: list("items"),
            map: list("map"),
        }
    })
}

/// `pattern` with `*` matching one path segment's run of characters (no `/`).
fn glob(pattern: &str, rel: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == rel,
        Some((pre, post)) => {
            rel.len() > pre.len() + post.len()
                && rel.starts_with(pre)
                && rel.ends_with(post)
                && !rel[pre.len()..rel.len() - post.len()].contains('/')
        }
    }
}

/// Whether the state file at `rel` (relative to the state dir) belongs in the database.
pub fn is_item(rel: &str) -> bool {
    !rel.starts_with('.') && spec().items.iter().any(|p| glob(p, rel))
}

fn is_map(rel: &str) -> bool {
    spec().map.iter().any(|p| glob(p, rel))
}

// ------------------------------------------------------------------ records

/// Parse JSON the web server may have written: Node's `JSON.stringify` escapes a lone UTF-16
/// surrogate (half an emoji cut by a `slice`) as `\udXXX`, which serde rejects. Those become
/// U+FFFD; anything else that does not parse is still an error.
pub fn parse_json(text: &str) -> serde_json::Result<Value> {
    match serde_json::from_str(text) {
        Ok(v) => Ok(v),
        Err(e) if text.contains("\\ud") || text.contains("\\uD") => {
            serde_json::from_str(&lone_surrogates_replaced(text)).map_err(|_| e)
        }
        Err(e) => Err(e),
    }
}

fn lone_surrogates_replaced(text: &str) -> String {
    let b = text.as_bytes();
    let hex = |i: usize| -> Option<u16> {
        let h = text.get(i..i + 4)?;
        u16::from_str_radix(h, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut last = 0;
    while i + 1 < b.len() {
        if b[i] == b'\\' {
            if b[i + 1] == b'u'
                && let Some(u) = hex(i + 2)
                && (0xD800..=0xDFFF).contains(&u)
            {
                let paired = (0xD800..0xDC00).contains(&u)
                    && b.get(i + 6) == Some(&b'\\')
                    && b.get(i + 7) == Some(&b'u')
                    && hex(i + 8).is_some_and(|l| (0xDC00..=0xDFFF).contains(&l));
                if paired {
                    i += 12;
                    continue;
                }
                out.push_str(&text[last..i]);
                out.push_str("\\ufffd");
                i += 6;
                last = i;
                continue;
            }
            i += 2; // any other escape, including an escaped backslash
            continue;
        }
        i += 1;
    }
    out.push_str(&text[last..]);
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rec {
    pub coll: String,
    pub key: String,
    pub ord: i64,
    pub body: String,
}

fn rec(coll: &str, key: &str, ord: usize, v: &Value) -> Rec {
    Rec {
        coll: coll.into(),
        key: key.into(),
        ord: ord as i64,
        body: serde_json::to_string(v).expect("a Value serializes"),
    }
}

/// A doc as its records (docs/state.md → "Records, not one blob").
pub fn split(rel: &str, doc: &Value) -> (&'static str, Vec<Rec>) {
    match doc {
        Value::Object(m) if is_map(rel) => (
            "map",
            m.iter()
                .enumerate()
                .map(|(i, (k, v))| rec("", k, i, v))
                .collect(),
        ),
        Value::Object(m) => {
            let mut meta = Map::new();
            let mut out = Vec::new();
            for (f, v) in m {
                match v {
                    // An empty field name is the doc's own record's coll: kept whole.
                    _ if f.is_empty() => {
                        meta.insert(f.clone(), v.clone());
                    }
                    Value::Array(a) => {
                        meta.insert(f.clone(), Value::Array(vec![]));
                        out.extend(
                            a.iter()
                                .enumerate()
                                .map(|(i, x)| rec(f, &i.to_string(), i, x)),
                        );
                    }
                    Value::Object(o) => {
                        meta.insert(f.clone(), Value::Object(Map::new()));
                        out.extend(o.iter().enumerate().map(|(i, (k, x))| rec(f, k, i, x)));
                    }
                    _ => {
                        meta.insert(f.clone(), v.clone());
                    }
                }
            }
            out.insert(0, rec("", "", 0, &Value::Object(meta)));
            ("object", out)
        }
        _ => ("value", vec![rec("", "", 0, doc)]),
    }
}

/// The doc its records make (`recs` in any order).
pub fn join(shape: &str, recs: &[Rec]) -> Result<Value> {
    let mut recs: Vec<&Rec> = recs.iter().collect();
    recs.sort_by(|a, b| (&a.coll, a.ord).cmp(&(&b.coll, b.ord)));
    let parse = |r: &Rec| -> Result<Value> { Ok(parse_json(&r.body)?) };
    match shape {
        "map" => {
            let mut m = Map::new();
            for r in recs {
                m.insert(r.key.clone(), parse(r)?);
            }
            Ok(Value::Object(m))
        }
        "value" => recs.first().map(|r| parse(r)).unwrap_or(Ok(Value::Null)),
        _ => {
            let meta = recs
                .iter()
                .find(|r| r.coll.is_empty() && r.key.is_empty())
                .ok_or_else(|| Error::Other("state db: a doc without its own record".into()))?;
            let Value::Object(mut m) = parse(meta)? else {
                return Err(Error::Other(
                    "state db: a doc record that is not an object".into(),
                ));
            };
            for (f, v) in m.iter_mut().filter(|(f, _)| !f.is_empty()) {
                let mine = recs.iter().filter(|r| &r.coll == f);
                match v {
                    Value::Array(a) => {
                        for r in mine {
                            a.push(parse(r)?);
                        }
                    }
                    Value::Object(o) => {
                        for r in mine {
                            o.insert(r.key.clone(), parse(r)?);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Value::Object(m))
        }
    }
}

// ------------------------------------------------------------------ where

/// Where the state dir and its database are.
#[derive(Debug, Clone)]
pub struct Ctx {
    pub state_dir: PathBuf,
    pub db: PathBuf,
}

impl Ctx {
    pub fn new(state_dir: impl Into<PathBuf>) -> Ctx {
        let state_dir = state_dir.into();
        let db = state_dir.join(DB_FILE);
        Ctx { state_dir, db }
    }

    /// From the environment; `None` when the database is off (`OVERMIND_STATE_DB=off`, fixture
    /// mode — and in unit tests, which pass a [`Ctx`] of their own).
    pub fn from_env() -> Option<Ctx> {
        if cfg!(test) || crate::core::discovery::is_fixture() {
            return None;
        }
        Ctx::from_env_always()
    }

    /// From the environment even in fixture mode (the `state` commands).
    pub fn from_env_always() -> Option<Ctx> {
        let state_dir = crate::core::tools::state_dir();
        match std::env::var("OVERMIND_STATE_DB")
            .ok()
            .filter(|v| !v.is_empty())
        {
            Some(v) if v == "off" => None,
            Some(v) => Some(Ctx {
                state_dir,
                db: PathBuf::from(crate::core::tools::expand_tilde(&v)),
            }),
            None => Some(Ctx::new(state_dir)),
        }
    }

    /// `path` relative to the state dir, when it is an item the database holds.
    pub fn rel(&self, path: &Path) -> Option<String> {
        let rel = path.strip_prefix(&self.state_dir).ok()?;
        let rel = rel.to_str()?.to_string();
        is_item(&rel).then_some(rel)
    }

    pub fn backup_root(&self) -> PathBuf {
        self.state_dir.join("backup")
    }

    fn failed_marker(&self) -> PathBuf {
        let mut s = self.db.as_os_str().to_owned();
        s.push(".migrate-failed");
        PathBuf::from(s)
    }

    fn migrate_lock(&self) -> PathBuf {
        let mut s = self.db.as_os_str().to_owned();
        s.push(".migrate.lock");
        PathBuf::from(s)
    }
}

// ------------------------------------------------------------------ files

/// A file as we last saw it: inode, size, mtime (ns).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fp {
    pub ino: i64,
    pub size: i64,
    pub mtime_ns: i64,
}

fn fp_of(m: &std::fs::Metadata) -> Fp {
    Fp {
        ino: m.ino() as i64,
        size: m.size() as i64,
        mtime_ns: m.mtime() * 1_000_000_000 + m.mtime_nsec(),
    }
}

pub fn fingerprint(path: &Path) -> Option<Fp> {
    std::fs::metadata(path).ok().map(|m| fp_of(&m))
}

/// `dir` and its missing parents, `0700` (backups hold private state).
fn mkdir_private(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Write `text` to `path` atomically (a unique temp + rename), keeping the file's mode, else
/// 0600. Returns the new file's fingerprint (taken from the temp: a rename keeps it).
pub fn write_atomic(path: &Path, text: &str) -> std::io::Result<Fp> {
    if let Some(d) = path.parent() {
        mkdir_private(d)?;
    }
    let mode = std::fs::metadata(path).map_or(0o600, |m| m.permissions().mode() & 0o7777);
    let mut name = path.as_os_str().to_owned();
    name.push(format!(
        ".{}.{}.tmp",
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let tmp = PathBuf::from(name);
    let res = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.set_permissions(std::fs::Permissions::from_mode(mode))?;
        f.sync_all()?;
        let fp = fp_of(&f.metadata()?);
        std::fs::rename(&tmp, path)?;
        Ok(fp)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

// ------------------------------------------------------------------ database

/// Open `db` with WAL and a busy timeout, and bring its schema up to date — copying an existing
/// database into `backup_root` (`VACUUM INTO`) before a schema step changes it.
pub fn open(db: &Path, backup_root: &Path) -> Result<Connection> {
    open_with(db, backup_root, MIGRATIONS)
}

pub fn open_with(db: &Path, backup_root: &Path, steps: &[(i64, &str, &str)]) -> Result<Connection> {
    if let Some(d) = db.parent() {
        std::fs::create_dir_all(d)?;
    }
    let fresh = !db.exists();
    let conn = Connection::open(db).map_err(db_err)?;
    if fresh {
        let _ = std::fs::set_permissions(db, std::fs::Permissions::from_mode(0o600));
    }
    conn.busy_timeout(std::time::Duration::from_millis(BUSY_TIMEOUT_MS))
        .map_err(db_err)?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(db_err)?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(db_err)?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(db_err)?;
    upgrade(&conn, backup_root, steps)?;
    Ok(conn)
}

fn user_version(conn: &Connection) -> Result<i64> {
    conn.pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(db_err)
}

fn upgrade(conn: &Connection, backup_root: &Path, steps: &[(i64, &str, &str)]) -> Result<()> {
    let have = user_version(conn)?;
    let target = steps.last().map_or(0, |s| s.0);
    if have > target {
        return Err(Error::Other(format!(
            "state db schema {have} is newer than this overmind ({target}) — update it"
        )));
    }
    if have == target {
        return Ok(());
    }
    if have > 0 {
        mkdir_private(backup_root)?;
        let to = backup_root.join(format!(
            "db-v{have}-{}.sqlite",
            chrono::Utc::now().format("%Y%m%dT%H%M%SZ")
        ));
        conn.execute("VACUUM INTO ?1", params![to.to_string_lossy()])
            .map_err(db_err)?;
    }
    for (v, name, sql) in steps.iter().filter(|s| s.0 > have) {
        let tx = immediate(conn)?;
        // Another process may have applied it while we waited for the write lock.
        if user_version(&tx)? >= *v {
            continue;
        }
        tx.execute_batch(sql).map_err(db_err)?;
        tx.execute(
            "INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
            params![v, name, now_iso()],
        )
        .map_err(db_err)?;
        tx.pragma_update(None, "user_version", v).map_err(db_err)?;
        tx.commit().map_err(db_err)?;
    }
    Ok(())
}

fn imported_at(conn: &Connection) -> Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM meta WHERE key = 'imported_at'",
        [],
        |r| r.get(0),
    )
    .optional()
    .map_err(db_err)
}

struct Doc {
    shape: String,
    fp: Option<Fp>,
}

fn doc_row(conn: &Connection, rel: &str) -> Result<Option<Doc>> {
    conn.query_row(
        "SELECT shape, mirror_ino, mirror_size, mirror_mtime_ns FROM docs WHERE path = ?1",
        params![rel],
        |r| {
            let fp = match (
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<i64>>(3)?,
            ) {
                (Some(ino), Some(size), Some(mtime_ns)) => Some(Fp {
                    ino,
                    size,
                    mtime_ns,
                }),
                _ => None,
            };
            Ok(Doc {
                shape: r.get(0)?,
                fp,
            })
        },
    )
    .optional()
    .map_err(db_err)
}

fn records(conn: &Connection, rel: &str) -> Result<Vec<Rec>> {
    let mut st = conn
        .prepare_cached(
            "SELECT coll, key, ord, body FROM records WHERE path = ?1 ORDER BY coll, ord",
        )
        .map_err(db_err)?;
    let rows = st
        .query_map(params![rel], |r| {
            Ok(Rec {
                coll: r.get(0)?,
                key: r.get(1)?,
                ord: r.get(2)?,
                body: r.get(3)?,
            })
        })
        .map_err(db_err)?;
    rows.collect::<std::result::Result<Vec<_>, _>>()
        .map_err(db_err)
}

/// The doc at `rel`, rebuilt from its records.
pub fn load_doc(conn: &Connection, rel: &str) -> Result<Option<Value>> {
    let Some(d) = doc_row(conn, rel)? else {
        return Ok(None);
    };
    Ok(Some(join(&d.shape, &records(conn, rel)?)?))
}

/// Store `doc` at `rel`, touching only the records that changed. Call inside a transaction.
fn store_doc(conn: &Connection, rel: &str, doc: &Value, who: &str, fp: Option<Fp>) -> Result<()> {
    let (shape, recs) = split(rel, doc);
    conn.execute(
        "INSERT INTO docs (path, shape, updated_at, writer, mirror_ino, mirror_size, mirror_mtime_ns)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(path) DO UPDATE SET shape = ?2, updated_at = ?3, writer = ?4,
           mirror_ino = ?5, mirror_size = ?6, mirror_mtime_ns = ?7",
        params![
            rel,
            shape,
            now_iso(),
            who,
            fp.map(|f| f.ino),
            fp.map(|f| f.size),
            fp.map(|f| f.mtime_ns)
        ],
    )
    .map_err(db_err)?;
    let mut have: HashMap<(String, String), (i64, String)> = records(conn, rel)?
        .into_iter()
        .map(|r| ((r.coll, r.key), (r.ord, r.body)))
        .collect();
    let mut up = conn
        .prepare_cached(
            "INSERT INTO records (path, coll, key, ord, body) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(path, coll, key) DO UPDATE SET ord = ?4, body = ?5",
        )
        .map_err(db_err)?;
    for r in &recs {
        let same = have
            .remove(&(r.coll.clone(), r.key.clone()))
            .is_some_and(|(o, b)| o == r.ord && b == r.body);
        if !same {
            up.execute(params![rel, r.coll, r.key, r.ord, r.body])
                .map_err(db_err)?;
        }
    }
    let mut del = conn
        .prepare_cached("DELETE FROM records WHERE path = ?1 AND coll = ?2 AND key = ?3")
        .map_err(db_err)?;
    for (coll, key) in have.into_keys() {
        del.execute(params![rel, coll, key]).map_err(db_err)?;
    }
    Ok(())
}

fn set_fp(conn: &Connection, rel: &str, fp: Option<Fp>) -> Result<()> {
    conn.execute(
        "UPDATE docs SET mirror_ino = ?2, mirror_size = ?3, mirror_mtime_ns = ?4 WHERE path = ?1",
        params![
            rel,
            fp.map(|f| f.ino),
            fp.map(|f| f.size),
            fp.map(|f| f.mtime_ns)
        ],
    )
    .map_err(db_err)?;
    Ok(())
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).expect("a Value serializes") + "\n"
}

// ------------------------------------------------------------------ read / write

/// Open connections, by database path (one per process and database).
fn conns() -> &'static Mutex<HashMap<PathBuf, Connection>> {
    static C: OnceLock<Mutex<HashMap<PathBuf, Connection>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Databases this process already tried to migrate automatically.
fn auto_tried() -> &'static Mutex<std::collections::HashSet<PathBuf>> {
    static T: OnceLock<Mutex<std::collections::HashSet<PathBuf>>> = OnceLock::new();
    T.get_or_init(Default::default)
}
static WARNED: AtomicBool = AtomicBool::new(false);

fn warn_once(msg: &str) {
    if !WARNED.swap(true, Ordering::Relaxed) {
        eprintln!("overmind: state db: {msg} — using the JSON files");
    }
}

/// Run `f` on this database's connection, once it holds the imported state — migrating first
/// when it does not yet (automatic migration). `None`: use the files.
fn with_db<T>(ctx: &Ctx, f: impl FnOnce(&Connection) -> Result<T>) -> Option<Result<T>> {
    let mut map = conns().lock().unwrap_or_else(|e| e.into_inner());
    if !map.contains_key(&ctx.db) {
        let usable = |c: &Connection| imported_at(c).ok().flatten().is_some();
        let existing = if ctx.db.exists() {
            match open(&ctx.db, &ctx.backup_root()) {
                Ok(c) => Some(c),
                Err(e) => {
                    warn_once(&e.to_string());
                    return None;
                }
            }
        } else {
            None
        };
        let conn = match existing {
            Some(c) if usable(&c) => c,
            _ => {
                let first = auto_tried()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(ctx.db.clone());
                if !first || !auto_due(ctx) {
                    return None;
                }
                let r = migrate(ctx, &MigrateOpts::auto());
                match r {
                    Ok(rep) if rep.ok() => {}
                    Ok(rep) => {
                        note_failed(ctx, rep.error.as_deref().unwrap_or("verification failed"));
                        return None;
                    }
                    Err(e) => {
                        note_failed(ctx, &e.to_string());
                        return None;
                    }
                }
                match open(&ctx.db, &ctx.backup_root()) {
                    Ok(c) if usable(&c) => c,
                    _ => return None,
                }
            }
        };
        map.insert(ctx.db.clone(), conn);
    }
    let conn = map.get(&ctx.db)?;
    // A newer overmind may have upgraded the schema since this process opened it.
    match user_version(conn) {
        Ok(v) if v == schema_version() => {}
        Ok(v) => {
            warn_once(&format!(
                "schema {v} is not this overmind's ({}) — update it",
                schema_version()
            ));
            map.remove(&ctx.db);
            return None;
        }
        Err(e) => {
            warn_once(&e.to_string());
            return None;
        }
    }
    Some(f(conn))
}

fn auto_due(ctx: &Ctx) -> bool {
    let Ok(t) = std::fs::read_to_string(ctx.failed_marker()) else {
        return true;
    };
    let at = serde_json::from_str::<Value>(&t)
        .ok()
        .and_then(|v| v["at"].as_str().map(String::from))
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(&s).ok());
    at.is_none_or(|at| {
        (chrono::Utc::now() - at.with_timezone(&chrono::Utc)).num_seconds() > AUTO_RETRY_SECS
    })
}

fn note_failed(ctx: &Ctx, err: &str) {
    eprintln!(
        "overmind: state db: automatic migration failed ({err}) — still using the JSON files; see `overmind state migrate --dry-run`"
    );
    let _ = write_atomic(
        &ctx.failed_marker(),
        &(json!({ "at": now_iso(), "error": err }).to_string() + "\n"),
    );
}

/// The text of the state file at `path`: from the database when it holds it, else the file.
/// A missing item is `NotFound`, as `std::fs::read_to_string` says.
pub fn read_text(path: &Path) -> std::io::Result<String> {
    match Ctx::from_env() {
        Some(ctx) => read_text_in(&ctx, path),
        None => std::fs::read_to_string(path),
    }
}

/// Write the state file at `path`: to the database and its mirror when it holds it, else an
/// atomic file write.
pub fn write_text(path: &Path, text: &str) -> Result<()> {
    match Ctx::from_env() {
        Some(ctx) => write_text_in(&ctx, path, text),
        None => write_atomic(path, text).map(|_| ()).map_err(Into::into),
    }
}

pub fn read_text_in(ctx: &Ctx, path: &Path) -> std::io::Result<String> {
    let Some(rel) = ctx.rel(path) else {
        return std::fs::read_to_string(path);
    };
    match with_db(ctx, |c| sync_and_load(ctx, c, &rel, path)) {
        Some(Ok(Some(t))) => Ok(t),
        Some(Ok(None)) => Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "no such state",
        )),
        Some(Err(e)) => {
            warn_once(&e.to_string());
            std::fs::read_to_string(path)
        }
        None => std::fs::read_to_string(path),
    }
}

pub fn write_text_in(ctx: &Ctx, path: &Path, text: &str) -> Result<()> {
    let plain = || write_atomic(path, text).map(|_| ()).map_err(Error::from);
    let Some(rel) = ctx.rel(path) else {
        return plain();
    };
    let Ok(doc) = parse_json(text) else {
        return plain();
    };
    match with_db(ctx, |c| {
        let tx = immediate(c)?;
        store_doc(&tx, &rel, &doc, &writer(), None)?;
        let fp = write_atomic(path, text)?;
        set_fp(&tx, &rel, Some(fp))?;
        tx.commit().map_err(db_err)
    }) {
        Some(Ok(())) => Ok(()),
        Some(Err(e)) => {
            warn_once(&e.to_string());
            plain()
        }
        None => plain(),
    }
}

fn immediate(c: &Connection) -> Result<rusqlite::Transaction<'_>> {
    rusqlite::Transaction::new_unchecked(c, TransactionBehavior::Immediate).map_err(db_err)
}

/// The doc at `rel` — first importing its file when someone else wrote it since we did.
fn sync_and_load(ctx: &Ctx, c: &Connection, rel: &str, path: &Path) -> Result<Option<String>> {
    let now = fingerprint(path);
    match doc_row(c, rel)? {
        Some(d) if now.is_some() && d.fp == now => {
            return Ok(Some(pretty(&join(&d.shape, &records(c, rel)?)?)));
        }
        None if now.is_none() => return Ok(None),
        _ => {}
    }
    // Slow path, under the write lock: the mirror is missing, new, or someone else wrote it.
    let tx = immediate(c)?;
    let doc = load_doc(&tx, rel)?;
    let before = fingerprint(path);
    let file = match std::fs::read(path) {
        Ok(b) => Some(b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let out = match (doc, file) {
        (None, None) => None,
        // A mirror that is gone is written again: a deletion is not imported.
        (Some(v), None) => {
            let text = pretty(&v);
            let fp = write_atomic(path, &text)?;
            set_fp(&tx, rel, Some(fp))?;
            Some(text)
        }
        (doc, Some(bytes)) => {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            match (parse_json(&text), doc) {
                (Ok(fv), Some(v)) if fv == v => {
                    set_fp(&tx, rel, before)?;
                    Some(text)
                }
                (Ok(fv), had) => {
                    store_doc(&tx, rel, &fv, "legacy", before)?;
                    if had.is_some() {
                        tx.execute(
                            "INSERT INTO legacy_writes (path, at, detail) VALUES (?1, ?2, ?3)",
                            params![
                                rel,
                                now_iso(),
                                format!(
                                    "file changed outside the database ({} bytes): imported",
                                    bytes.len()
                                )
                            ],
                        )
                        .map_err(db_err)?;
                    }
                    Some(text)
                }
                // Not JSON, and nothing here yet: the module reads it as before.
                (Err(_), None) => Some(text),
                (Err(_), Some(v)) => {
                    let keep = ctx
                        .backup_root()
                        .join(format!(
                            "foreign-{}",
                            chrono::Utc::now().format("%Y%m%dT%H%M%S%.3fZ")
                        ))
                        .join(rel);
                    if let Some(d) = keep.parent() {
                        mkdir_private(d)?;
                    }
                    std::fs::write(&keep, &bytes)?;
                    let text = pretty(&v);
                    let fp = write_atomic(path, &text)?;
                    set_fp(&tx, rel, Some(fp))?;
                    tx.execute(
                        "INSERT INTO legacy_writes (path, at, detail) VALUES (?1, ?2, ?3)",
                        params![
                            rel,
                            now_iso(),
                            format!("file did not parse: kept in {}, rewritten", keep.display())
                        ],
                    )
                    .map_err(db_err)?;
                    Some(text)
                }
            }
        }
    };
    tx.commit().map_err(db_err)?;
    Ok(out)
}

// ------------------------------------------------------------------ migration

#[derive(Debug, Clone, Default)]
pub struct MigrateOpts {
    pub dry_run: bool,
    /// Started on first use, not by `state migrate`.
    pub auto: bool,
}

impl MigrateOpts {
    fn auto() -> Self {
        MigrateOpts {
            dry_run: false,
            auto: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ItemReport {
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
    pub shape: String,
    pub records: usize,
    /// `imported`, `would import`, `skipped: not JSON`, or what failed verification.
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub db: String,
    pub state_dir: String,
    pub dry_run: bool,
    /// Already imported: nothing was done.
    pub already: bool,
    pub backup_dir: Option<String>,
    pub items: Vec<ItemReport>,
    /// Stale temp files moved into the backup (relative paths).
    pub stale_tmp: Vec<String>,
    pub verified: bool,
    pub error: Option<String>,
}

impl Report {
    pub fn ok(&self) -> bool {
        self.error.is_none() && (self.already || self.verified)
    }
}

fn sha256_hex(b: &[u8]) -> String {
    Sha256::digest(b)
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect()
}

struct Source {
    rel: String,
    bytes: Vec<u8>,
    meta: std::fs::Metadata,
    /// Taken before the bytes were read: a write after it shows as a change.
    fp: Fp,
    sha: String,
}

/// The item files in the state dir, read once.
fn inventory(ctx: &Ctx) -> Result<Vec<Source>> {
    let mut rels = Vec::new();
    for p in &spec().items {
        match p.rsplit_once('/') {
            Some((dir, _)) => {
                let Ok(rd) = std::fs::read_dir(ctx.state_dir.join(dir)) else {
                    continue;
                };
                for e in rd.flatten() {
                    if let Some(n) = e.file_name().to_str() {
                        let rel = format!("{dir}/{n}");
                        if glob(p, &rel)
                            && !n.starts_with('.')
                            && e.file_type().is_ok_and(|t| t.is_file())
                        {
                            rels.push(rel);
                        }
                    }
                }
            }
            None => {
                if ctx.state_dir.join(p).is_file() {
                    rels.push(p.clone());
                }
            }
        }
    }
    rels.sort();
    rels.dedup();
    let mut out = Vec::new();
    for rel in rels {
        let path = ctx.state_dir.join(&rel);
        let Some(fp) = fingerprint(&path) else {
            continue;
        };
        let bytes = std::fs::read(&path)?;
        let meta = std::fs::metadata(&path)?;
        let sha = sha256_hex(&bytes);
        out.push(Source {
            rel,
            bytes,
            meta,
            fp,
            sha,
        });
    }
    Ok(out)
}

/// Temp files a crashed writer left next to an item (`<item>.<…>.tmp`, `<item>.tmp.<pid>`),
/// untouched for [`STALE_TMP_SECS`].
fn stale_tmps(ctx: &Ctx) -> Vec<String> {
    let mut dirs = vec![String::new()];
    for p in &spec().items {
        if let Some((d, _)) = p.rsplit_once('/') {
            dirs.push(format!("{d}/"));
        }
    }
    dirs.dedup();
    let mut out = Vec::new();
    for d in dirs {
        let Ok(rd) = std::fs::read_dir(ctx.state_dir.join(&d)) else {
            continue;
        };
        for e in rd.flatten() {
            let Some(n) = e.file_name().to_str().map(String::from) else {
                continue;
            };
            let is_tmp = n.ends_with(".tmp") || n.contains(".tmp.");
            let Some(json_at) = n.find(".json.") else {
                continue;
            };
            let base = format!("{d}{}", &n[..json_at + 5]);
            if !is_tmp || !is_item(&base) || !e.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let old = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age.as_secs() >= STALE_TMP_SECS);
            if old {
                out.push(format!("{d}{n}"));
            }
        }
    }
    out.sort();
    out
}

fn copy_verified(src: &Source, to: &Path) -> Result<()> {
    if let Some(d) = to.parent() {
        std::fs::create_dir_all(d)?;
    }
    let mode = src.meta.permissions().mode() & 0o7777;
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(to)?;
        f.write_all(&src.bytes)?;
        f.set_permissions(std::fs::Permissions::from_mode(mode))?;
        if let Ok(m) = src.meta.modified() {
            f.set_modified(m)?;
        }
        f.sync_all()?;
    }
    let back = std::fs::read(to)?;
    if sha256_hex(&back) != src.sha {
        return Err(Error::Other(format!(
            "backup of {} does not match its source",
            src.rel
        )));
    }
    Ok(())
}

fn new_backup_dir(ctx: &Ctx) -> PathBuf {
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    let mut dir = ctx.backup_root().join(format!("pre-sqlite-{stamp}"));
    let mut n = 1;
    while dir.exists() {
        n += 1;
        dir = ctx.backup_root().join(format!("pre-sqlite-{stamp}-{n}"));
    }
    dir
}

/// Import `sources` in `tx` and read each back (filling `rep.items`); the docs that differ.
fn import_and_verify(
    tx: &Connection,
    sources: &[Source],
    dry_run: bool,
    rep: &mut Report,
) -> Result<Vec<String>> {
    let mut parsed = Vec::new();
    for s in sources {
        let text = String::from_utf8_lossy(&s.bytes);
        let mut item = ItemReport {
            path: s.rel.clone(),
            bytes: s.bytes.len() as u64,
            sha256: s.sha.clone(),
            shape: String::new(),
            records: 0,
            status: String::new(),
        };
        match parse_json(&text) {
            Ok(v) => {
                let (shape, recs) = split(&s.rel, &v);
                item.shape = shape.into();
                item.records = recs.len();
                store_doc(tx, &s.rel, &v, "import", Some(s.fp))?;
                parsed.push((s.rel.clone(), v, recs));
            }
            Err(e) => item.status = format!("skipped: not JSON ({e})"),
        }
        rep.items.push(item);
    }

    // Verify: everything read back equals its source.
    let mut bad = Vec::new();
    for (rel, v, recs) in &parsed {
        let status = verify_doc(tx, rel, v, recs)?;
        let item = rep
            .items
            .iter_mut()
            .find(|i| &i.path == rel)
            .expect("reported");
        if status.is_empty() {
            item.status = if dry_run { "would import" } else { "imported" }.into();
        } else {
            item.status = status.clone();
            bad.push(format!("{rel}: {status}"));
        }
    }
    Ok(bad)
}

/// What differs between the doc at `rel` read back from the database and its source (`v`, split
/// into `recs`); empty when nothing does.
pub fn verify_doc(c: &Connection, rel: &str, v: &Value, recs: &[Rec]) -> Result<String> {
    let mut got = records(c, rel)?;
    let mut want = recs.to_vec();
    got.sort_by(|a, b| (&a.coll, &a.key).cmp(&(&b.coll, &b.key)));
    want.sort_by(|a, b| (&a.coll, &a.key).cmp(&(&b.coll, &b.key)));
    Ok(if got.len() != want.len() {
        format!(
            "mismatch: {} records, {} in the file",
            got.len(),
            want.len()
        )
    } else if let Some((_, w)) = got.iter().zip(&want).find(|(g, w)| g != w) {
        format!("mismatch: record {}/{} differs", w.coll, w.key)
    } else if load_doc(c, rel)?.as_ref() != Some(v) {
        "mismatch: the rebuilt doc differs".to_string()
    } else {
        String::new()
    })
}

/// Import the state files (docs/state.md → "Migration"). `Ok(report)` with `report.error` set is
/// a migration that stopped safely: nothing was changed but the backup.
pub fn migrate(ctx: &Ctx, opts: &MigrateOpts) -> Result<Report> {
    let mut rep = Report {
        db: ctx.db.display().to_string(),
        state_dir: ctx.state_dir.display().to_string(),
        dry_run: opts.dry_run,
        ..Report::default()
    };
    if !opts.dry_run {
        std::fs::create_dir_all(&ctx.state_dir)?;
    }
    // One migration at a time, across processes.
    let _lock = if opts.dry_run {
        None
    } else {
        let f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(ctx.migrate_lock())?;
        f.lock()?;
        Some(f)
    };
    let conn = if opts.dry_run {
        let c = Connection::open_in_memory().map_err(db_err)?;
        upgrade(&c, &ctx.backup_root(), MIGRATIONS)?;
        if ctx.db.exists() {
            let real =
                Connection::open_with_flags(&ctx.db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(db_err)?;
            if user_version(&real)? > 0 && imported_at(&real)?.is_some() {
                rep.already = true;
                return Ok(rep);
            }
        }
        c
    } else {
        let c = open(&ctx.db, &ctx.backup_root())?;
        if imported_at(&c)?.is_some() {
            rep.already = true;
            return Ok(rep);
        }
        c
    };

    let sources = inventory(ctx)?;
    let tmps = stale_tmps(ctx);
    rep.stale_tmp = tmps.clone();

    // A doc that would not survive the import stops here, before a backup is made: a failure
    // that repeats (automatic runs retry hourly) must not pile up backups.
    if !opts.dry_run {
        let mem = Connection::open_in_memory().map_err(db_err)?;
        upgrade(&mem, &ctx.backup_root(), MIGRATIONS)?;
        let t = immediate(&mem)?;
        let mut probe = Report::default();
        let bad = import_and_verify(&t, &sources, true, &mut probe)?;
        if !bad.is_empty() {
            rep.items = probe.items;
            rep.error = Some(format!(
                "verification failed — nothing imported, no backup made: {}",
                bad.join("; ")
            ));
            return Ok(rep);
        }
    }

    // Backup, verified, before anything else changes.
    if !opts.dry_run && (!sources.is_empty() || !tmps.is_empty()) {
        let dir = new_backup_dir(ctx);
        mkdir_private(&dir)?;
        let mut manifest = Vec::new();
        for s in &sources {
            copy_verified(s, &dir.join(&s.rel))?;
            manifest.push(json!({
                "path": s.rel, "size": s.bytes.len(), "mode": format!("{:o}", s.meta.permissions().mode() & 0o7777),
                "sha256": s.sha,
            }));
        }
        let mut moved = Vec::new();
        for t in &tmps {
            let to = dir.join("stale-tmp").join(t);
            if let Some(d) = to.parent() {
                std::fs::create_dir_all(d)?;
            }
            std::fs::rename(ctx.state_dir.join(t), &to)?;
            moved.push(json!(t));
        }
        std::fs::write(
            dir.join("MANIFEST.json"),
            serde_json::to_string_pretty(&json!({
                "at": now_iso(), "by": writer(), "stateDir": ctx.state_dir.display().to_string(),
                "files": manifest, "staleTmpMoved": moved,
            }))? + "\n",
        )?;
        rep.backup_dir = Some(dir.display().to_string());
    }

    let tx = immediate(&conn)?;
    let bad = import_and_verify(&tx, &sources, opts.dry_run, &mut rep)?;
    if !bad.is_empty() {
        drop(tx); // rolls back
        rep.error = Some(format!(
            "verification failed — nothing imported: {}",
            bad.join("; ")
        ));
        return Ok(rep);
    }
    rep.verified = true;
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('imported_at', ?1)",
        params![now_iso()],
    )
    .map_err(db_err)?;
    tx.execute(
        "INSERT INTO migration_runs (at, kind, backup_dir, report) VALUES (?1, ?2, ?3, ?4)",
        params![
            now_iso(),
            if opts.auto { "auto" } else { "manual" },
            rep.backup_dir,
            serde_json::to_string(&rep)?
        ],
    )
    .map_err(db_err)?;
    if opts.dry_run {
        drop(tx);
    } else {
        tx.commit().map_err(db_err)?;
        let _ = std::fs::remove_file(ctx.failed_marker());
    }
    Ok(rep)
}

// ------------------------------------------------------------------ status / export

/// Everything `state status` shows.
pub fn status(ctx: &Ctx) -> Result<Value> {
    let mut out = json!({
        "db": ctx.db.display().to_string(),
        "stateDir": ctx.state_dir.display().to_string(),
        "exists": ctx.db.exists(),
        "schema": schema_version(),
    });
    let backups: Vec<String> = std::fs::read_dir(ctx.backup_root())
        .map(|rd| {
            let mut v: Vec<String> = rd
                .flatten()
                .filter_map(|e| e.file_name().to_str().map(String::from))
                .collect();
            v.sort();
            v
        })
        .unwrap_or_default();
    out["backups"] = json!(backups);
    out["migrateFailed"] = std::fs::read_to_string(ctx.failed_marker())
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    if !ctx.db.exists() {
        out["imported"] = json!(false);
        out["pending"] = json!(
            inventory(ctx)?
                .iter()
                .map(|s| s.rel.clone())
                .collect::<Vec<_>>()
        );
        return Ok(out);
    }
    let c = Connection::open_with_flags(&ctx.db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(db_err)?;
    c.busy_timeout(std::time::Duration::from_millis(BUSY_TIMEOUT_MS))
        .map_err(db_err)?;
    let version = user_version(&c)?;
    out["userVersion"] = json!(version);
    out["sizeBytes"] = json!(
        std::fs::metadata(&ctx.db).map_or(0, |m| m.len())
            + std::fs::metadata(ctx.db.with_extension("db-wal")).map_or(0, |m| m.len())
    );
    let imported = if version == 0 { None } else { imported_at(&c)? };
    if imported.is_none() {
        out["imported"] = json!(false);
        out["pending"] = json!(
            inventory(ctx)?
                .iter()
                .map(|s| s.rel.clone())
                .collect::<Vec<_>>()
        );
        return Ok(out);
    }
    out["imported"] = json!(true);
    out["importedAt"] = json!(imported);
    let mut st = c
        .prepare(
            "SELECT d.path, d.shape, d.updated_at, d.writer, d.mirror_ino, d.mirror_size, d.mirror_mtime_ns,
                    (SELECT count(*) FROM records r WHERE r.path = d.path)
             FROM docs d ORDER BY d.path",
        )
        .map_err(db_err)?;
    let docs: Vec<Value> = st
        .query_map([], |r| {
            let path: String = r.get(0)?;
            let fp = match (
                r.get::<_, Option<i64>>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, Option<i64>>(6)?,
            ) {
                (Some(ino), Some(size), Some(mtime_ns)) => Some(Fp {
                    ino,
                    size,
                    mtime_ns,
                }),
                _ => None,
            };
            let now = fingerprint(&ctx.state_dir.join(&path));
            let mirror = match (fp, now) {
                (_, None) => "missing",
                (Some(a), Some(b)) if a == b => "in sync",
                _ => "changed (imported on next read)",
            };
            Ok(json!({
                "path": path, "shape": r.get::<_, String>(1)?, "updatedAt": r.get::<_, String>(2)?,
                "writer": r.get::<_, String>(3)?, "records": r.get::<_, i64>(7)?, "mirror": mirror,
            }))
        })
        .map_err(db_err)?
        .collect::<std::result::Result<_, _>>()
        .map_err(db_err)?;
    out["docs"] = json!(docs);
    let legacy: Vec<Value> = c
        .prepare("SELECT path, at, detail FROM legacy_writes ORDER BY id DESC LIMIT 20")
        .map_err(db_err)?
        .query_map([], |r| {
            Ok(json!({ "path": r.get::<_, String>(0)?, "at": r.get::<_, String>(1)?, "detail": r.get::<_, String>(2)? }))
        })
        .map_err(db_err)?
        .collect::<std::result::Result<_, _>>()
        .map_err(db_err)?;
    out["legacyWrites"] = json!(legacy);
    let runs: Vec<Value> = c
        .prepare("SELECT at, kind, backup_dir FROM migration_runs ORDER BY id")
        .map_err(db_err)?
        .query_map([], |r| {
            Ok(json!({ "at": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "backupDir": r.get::<_, Option<String>>(2)? }))
        })
        .map_err(db_err)?
        .collect::<std::result::Result<_, _>>()
        .map_err(db_err)?;
    out["migrations"] = json!(runs);
    Ok(out)
}

/// Write every doc back in the old JSON layout: over the mirrors in the state dir (`to: None`),
/// or under `to`. Returns the paths written, and the docs skipped with why (one that cannot be
/// rebuilt does not stop the others).
pub fn export_json(ctx: &Ctx, to: Option<&Path>) -> Result<(Vec<String>, Vec<String>)> {
    if !ctx.db.exists() {
        return Err(Error::Other(format!(
            "no state database at {}",
            ctx.db.display()
        )));
    }
    let c = open(&ctx.db, &ctx.backup_root())?;
    let tx = immediate(&c)?;
    let rels: Vec<String> = tx
        .prepare("SELECT path FROM docs ORDER BY path")
        .map_err(db_err)?
        .query_map([], |r| r.get(0))
        .map_err(db_err)?
        .collect::<std::result::Result<_, _>>()
        .map_err(db_err)?;
    let mut out = Vec::new();
    let mut skipped = Vec::new();
    for rel in rels {
        let v = match load_doc(&tx, &rel) {
            Ok(Some(v)) => v,
            Ok(None) => continue,
            Err(e) => {
                skipped.push(format!("{rel}: {e}"));
                continue;
            }
        };
        let text = pretty(&v);
        match to {
            Some(dir) => {
                let p = dir.join(&rel);
                write_atomic(&p, &text)?;
                out.push(p.display().to_string());
            }
            None => {
                let p = ctx.state_dir.join(&rel);
                // A mirror someone else changed is imported first, not overwritten.
                if let Some(d) = doc_row(&tx, &rel)?
                    && fingerprint(&p).is_some()
                    && d.fp != fingerprint(&p)
                {
                    return Err(Error::Other(format!(
                        "{rel} changed outside the database since the last write — run `overmind state status`, which imports it, then export again"
                    )));
                }
                let fp = write_atomic(&p, &text)?;
                set_fp(&tx, &rel, Some(fp))?;
                out.push(p.display().to_string());
            }
        }
    }
    tx.commit().map_err(db_err)?;
    Ok((out, skipped))
}

/// One line for `overmind doctor`.
pub fn doctor_line() -> String {
    let Some(ctx) = Ctx::from_env_always() else {
        return "state db: off (OVERMIND_STATE_DB=off) — JSON files".into();
    };
    match status(&ctx) {
        Ok(s) if s["imported"] == json!(true) => {
            let docs = s["docs"].as_array().map_or(0, Vec::len);
            let off = s["docs"]
                .as_array()
                .map_or(0, |d| d.iter().filter(|x| x["mirror"] != "in sync").count());
            let legacy = s["legacyWrites"].as_array().map_or(0, Vec::len);
            format!(
                "state db: {} ({docs} docs, schema {}{}{})",
                crate::core::tools::tildify(&ctx.db.display().to_string()),
                s["userVersion"],
                if off > 0 {
                    format!(", {off} mirror(s) not in sync")
                } else {
                    String::new()
                },
                if legacy > 0 {
                    format!(", {legacy} write(s) by an older overmind imported")
                } else {
                    String::new()
                },
            )
        }
        Ok(s) if !s["migrateFailed"].is_null() => format!(
            "state db: not imported — the last automatic migration failed: {} (`overmind state migrate --dry-run`)",
            s["migrateFailed"]["error"].as_str().unwrap_or("?")
        ),
        Ok(_) => "state db: not imported yet — JSON files (`overmind state migrate`)".into(),
        Err(e) => format!("state db: {e}"),
    }
}

#[cfg(test)]
mod tests;
