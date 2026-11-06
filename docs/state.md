# State: SQLite

Overmind's per-host state used to be one JSON file per kind of state under
`${XDG_STATE_HOME:-~/.local/state}/overmind/`. The durable records now live in one SQLite
database there, `overmind.db`; the files that are better as files stay files. This note is the
inventory, the schema, and how the move is made safe: backup, verification, rollback, and hosts
or runtimes still on an older overmind.

## Inventory

Owner: **R** the Rust CLI (`overmind`, its hooks, bots tick, TUI), **N** the Node web server.

| Item | Owner (writes / reads) | Where now | Why |
| --- | --- | --- | --- |
| `snapshot.json` (session recovery) | R / R | **DB** | Durable: the only record of what to bring back after a reboot. |
| `lessons.json` (#29) | R / R | **DB** | Durable, grows; the shape Lapidary keeps in SQLite. |
| `done.json` (done marks) | R / R, N watches it | **DB** (+ mirror) | Durable per session. The web server's file watcher keys on the mirror's writes (`lib/watch.mjs`). |
| `groups.json` (board groups) | R / R | **DB** | Durable: costs model calls to rebuild. |
| `repos.json` (repo sync outcomes) | R / R | **DB** | Durable history of the last sync per repo. |
| `schedule.json` (scheduled prompts) | R / R | **DB** | Durable: pending entries are commitments. |
| `jobs/<job>.json` (bot runs) | R / R | **DB** | Durable run history and GitHub poll state. |
| `prs-seen.json` | R / R | **DB** | Durable "already seen" marks (180 days). |
| `harness-owners.json` | R / R | **DB** | Durable session → owner matches. |
| `prompt-queue.json` | N / N | **DB** | Durable: typed prompts waiting to be delivered. |
| `inbox.json` | N / N | **DB** | Durable: scanned comms items, first-seen times, the brief. |
| `slack-links.json` | N / N | **DB** | Durable: links and undelivered messages. |
| `pr-notes/<owner>__<repo>__<n>.json` | N / N | **DB** | Durable review notes, one doc per PR. |
| `reviews/<session>.json` | N / N | **DB** | Durable review threads with copied replies. |
| `briefs/<uuid>.md` | R, N / agents by path | file | Markdown an agent and an editor open by path. |
| `stacks/<id>.md` | R, N / agents by path | file | Same: the stack's shared context file, synced by content. |
| `jobs/<job>/<run>.md` | R / the run's session by path | file | The prompt a run started with, read by path. |
| `codex-hooks/<thread>.json` | the Codex hook / R | file | Written by a hook under *Codex's* environment, possibly another state dir; ephemeral (pruned); its writes are the web watcher's signal. |
| `operator/` | N / the operator session | file | A Claude workspace (CLAUDE.md, `.claude/settings.json`). |
| `gh-identities/<name>/` | R / `gh` | file | A `GH_CONFIG_DIR` for `gh`; credentials stay where `gh` keeps them. |
| `web-restored-boot` | N / N | file | One boot id; losing it costs one idempotent restore. |
| `*.lock` | R | file | Cross-process locks old binaries also take — they stay. |
| `snapshot.json.<pid>.<rand>.tmp` leftovers | crashed writers | moved to backup | Never deleted: moved into the migration's backup dir (older than 10 min only). |
| `~/.cache/overmind/{prs,tasks}.json` | R / R, N via CLI | file | Caches rebuilt every poll (`XDG_CACHE_HOME`). |
| `~/.claude/overmind-names.json` | R / R, N | file | Name cache shared with the web watcher's signal; outside the state dir. |
| `~/.claude/overmind-{usage,watch-state}.json`, `overmind-prompts/`, `overmind-handoffs/` | R | file | Caches, TUI transitions, prompt/handoff files handed to `claude` by path. |
| `~/.local/share/overmind/{uploads,memos,voice-failed}` | N | file | Blobs and markdown meant as files. |
| `~/.config/overmind/config.json` | user, R / N | file | User-edited config. |
| Overmind.app window state | Tauri | file | Tauri's own plugin store. |

A path override (`OVERMIND_LESSONS_FILE`, `OVERMIND_SNAPSHOT`, `OVERMIND_DONE_STATE`,
`OVERMIND_GROUPS_STATE`, `OVERMIND_REPOS_STATE`, `OVERMIND_SCHEDULE_FILE`, `OVERMIND_PRS_SEEN`,
`OVERMIND_HARNESS_OWNERS`, `OVERMIND_JOBS_DIR`) points that item at a file outside the state dir:
it stays a plain file. Fixture mode (`OVERMIND_FIXTURE`) and `OVERMIND_STATE_DB=off` never touch
the database.

## Libraries

- Rust: `rusqlite` with `bundled` (SQLite compiled in; no system library on any host).
- Node: the built-in `node:sqlite` — no npm dependency. It is unflagged from Node 22.13 (and
  23.4); on 22.5–22.12 it needs `--experimental-sqlite`, before that it does not exist. The web
  server keeps `engines: >=22`: where `node:sqlite` cannot load it keeps using the JSON files,
  which stay current (see the mirror below), and the CLI imports what it writes. Node 22.13+ is
  recommended.

## Schema

`PRAGMA journal_mode=WAL`, `busy_timeout=5000`, `foreign_keys=ON`, `synchronous=NORMAL`.
`PRAGMA user_version` is the schema version; `schema_migrations` records each step.

```sql
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);   -- 'imported_at', 'mirror'
-- One row per former state file, by its path relative to the state dir.
CREATE TABLE docs (
  path TEXT PRIMARY KEY,                -- 'lessons.json', 'jobs/nightly.json'
  shape TEXT NOT NULL,                  -- 'object' | 'map' | 'value' (how records rebuild it)
  updated_at TEXT NOT NULL,
  writer TEXT NOT NULL,                 -- 'rust 0.1.0', 'node', 'import', 'legacy'
  mirror_ino INTEGER, mirror_size INTEGER, mirror_mtime_ns INTEGER   -- the mirror as we last wrote it
);
-- The doc's records: a top-level array or object field is one record per element.
CREATE TABLE records (
  path TEXT NOT NULL REFERENCES docs(path) ON DELETE CASCADE,
  coll TEXT NOT NULL,                   -- '' = the doc's own fields; else the field it came from
  key TEXT NOT NULL,                    -- the object key, or the array index
  ord INTEGER NOT NULL,                 -- order within coll
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (path, coll, key)
) WITHOUT ROWID;
CREATE TABLE legacy_writes (id INTEGER PRIMARY KEY, path TEXT NOT NULL, at TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE migration_runs (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, backup_dir TEXT, report TEXT NOT NULL);
```

**Records, not one blob.** A doc's top-level object keeps its scalar fields in its `''` record
(with each array/object field replaced by an empty one of the same kind, so field order and
"empty vs absent" survive); every element of a top-level array or object field is its own record
(`lessons.json` → one record per lesson, proposal, rejection, adoption, mined session). A `map`
doc (`prompt-queue.json`, `prs-seen.json`: the whole object is keyed by id) has one record per
key. Bodies are the JSON as written — unknown fields survive, as the file contracts require — and
are queryable with `json_extract`. A write diffs records and touches only the ones that changed.
The split is data, shared by both runtimes: `web/lib/state-items.json` (the Rust side includes
the same file).

**Room for #18.** The event log is a migration that adds its own typed tables to the same
database — `events (id INTEGER PRIMARY KEY AUTOINCREMENT, at, type, source, host, subject,
payload JSON)` and `event_cursors (handler PRIMARY KEY, last_id)` — next to `docs`/`records`,
with no change to them. "One database across hosts later" is a sync of `events`, not of this
per-host state.

## Mixed versions: the JSON mirror

The CLI, the web server (its own checkout, deployed separately), hooks and launchd agents run
side by side, and other hosts may run an older overmind for a while. So after the import the
JSON files **stay where they are, as mirrors**: every write commits to the database and then
rewrites the item's JSON file (temp + rename, as before) inside the same write transaction, and
records the file's inode, size and mtime.

- An **older binary or web server** keeps reading and writing the JSON files, which are always
  current.
- **Detection**: every read of an item first stats its file. When the inode, size or mtime is not
  what the database recorded, someone else wrote it. Its content is compared with the database;
  when it differs, the file is imported over the item (records replaced, logged in
  `legacy_writes`, shown by `state status`). That is the old last-writer-wins semantics: the
  older writer read the current mirror, changed it, wrote it.
- A **mirror that is missing** is rewritten from the database (a deletion is not imported — so
  `rm`-ing a state file to reset it no longer works: the next read brings it back; reset through
  the command that owns it, e.g. `restore --forget-all`); one that **does not parse** is copied
  into `backup/foreign-<ts>/` and rewritten.
- **Limit**: the stat check compares inode, size and mtime. On Linux (ext4 reuses inodes, mtime
  ticks are a few ms) two quick same-size rewrites by an older binary could come back to the
  recorded triple and go unnoticed; on macOS (APFS never reuses inode numbers) they cannot.
- **Schema**: every use re-checks `user_version`; a process that finds a schema newer than its
  own (a newer overmind upgraded the database under it) goes back to the files — an older writer.
- **Crash safety**: the database commits after the mirror is written. A crash in between leaves
  a mirror the database did not record — the next read imports it, which is the write that was
  being made. A crash before that leaves the old mirror and the old records.
- A web server without `node:sqlite` is just another older writer.

Retiring the mirrors (moving the JSON files away, so the database is the only copy) is a later
step, once every host and the web server run this version — the web watcher would then need to
watch the database instead of `done.json`. Until then the JSON files are both the compatibility
layer and an always-current rollback.

## Migration

`overmind state migrate [--dry-run] [--json]`, and automatically on the first state read or
write of any process (`overmind list` runs it within seconds of an upgrade). One migration at a
time: an exclusive lock on `overmind.db.migrate.lock`, re-checked once held. Steps:

0. **Probe**: the whole import and verification (steps 4–5) first runs in an in-memory
   database. A doc that would not survive stops the migration *before* a backup is made, so a
   failure that repeats does not pile up backups.
1. **Inventory**: every item above that exists, and every stale `*.json.*.tmp` next to one
   (untouched in the last 10 minutes, so a writer's in-flight temp is never taken).
2. **Backup** to `backup/pre-sqlite-<UTC yyyymmddThhmmssZ>/`: each item's bytes are read once,
   copied (same relative path, mode and mtime), and the copy is read back and compared with the
   SHA-256 of the bytes read; `MANIFEST.json` lists path, size, mode and hash. Any mismatch stops
   here. The import uses those same bytes, so backup and import are one consistent view. The
   backup is never deleted by overmind.
3. Stale temp files are **moved** (never deleted) into `backup/…/stale-tmp/`.
4. **Import**, one `BEGIN IMMEDIATE` transaction: create or upgrade the schema, insert every doc
   and its records, record the mirror stat taken before the bytes were read.
5. **Verify**, inside the same transaction: read every doc back from the records and compare it
   with the source (JSON equality of the whole doc, record count, and each record's body). Any
   mismatch rolls the transaction back, the JSON files stay the source of truth, and the report
   says which item and record differed.
6. Commit; `meta.imported_at` is set and the run is logged in `migration_runs`.

A file that is not valid JSON is not imported (the report says so); it stays a file the modules
read as before, and the next read retries the import. Rerunning `migrate` once imported is a
no-op. If an automatic migration fails, it is not retried for an hour
(`overmind.db.migrate-failed` holds the time and the error); `state migrate` always tries.

**Schema upgrades** (a later `user_version`): before applying one to an existing database, the
database is copied with `VACUUM INTO backup/db-v<old>-<ts>.sqlite`.

`--dry-run` does steps 1, 4 and 5 against an in-memory database and writes nothing: it prints
what would be backed up, moved and imported, with record counts and the verification result.

## Status and rollback

- `overmind state status [--json]`: database path and size, schema version, when imported,
  each doc with its record count, last writer and whether its mirror is in sync, legacy writes
  detected, backups. `overmind doctor` reports the same in one line.
- `overmind state export-json [--to <dir>]`: writes every doc back in the old JSON layout — by
  default over the mirrors in the state dir, or into `<dir>` (a fresh dir: nothing in the state
  dir is touched). A doc that cannot be rebuilt is skipped and named (exit 1), not fatal.

Node's `JSON.stringify` writes a lone UTF-16 surrogate (half an emoji cut by a `slice`) as
`\udXXX`, which SQLite accepts and serde does not: the CLI reads such a string with U+FFFD in its
place.

**Rolling back to an older overmind**: run `overmind state export-json` (the mirrors are current
anyway), install the older version, and move `overmind.db*` aside (`mv overmind.db
overmind.db.off`, with `-wal` and `-shm`). The older version reads the JSON files. A newer
version later re-imports them.

**Manual rollback from the backup** (if the database or the mirrors are ever wrong): stop the
web server (`overmind web install-service --uninstall` or the launchd agent), move
`overmind.db*` aside, then `cp -a backup/pre-sqlite-<ts>/. ~/.local/state/overmind/` (without
`MANIFEST.json` and `stale-tmp/`), and start it again. Compare against `MANIFEST.json`
(`shasum -a 256`).

## Concurrency

WAL lets readers run beside one writer; `busy_timeout` makes a second writer wait instead of
failing. Writes are `BEGIN IMMEDIATE`. The `.lock` files the modules took for read-modify-write
(`snapshot.json.lock`, `lessons.lock`, `harness-owners.json.lock`, `repos.json.lock`) are kept:
older binaries take them too. Items that had no lock (done, schedule, groups) keep their
last-writer-wins behaviour; making those transactional is a follow-up.
