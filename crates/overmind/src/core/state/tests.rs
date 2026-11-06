use super::*;

fn tmp() -> (tempfile::TempDir, Ctx) {
    let d = tempfile::tempdir().unwrap();
    let ctx = Ctx::new(d.path().join("overmind"));
    std::fs::create_dir_all(&ctx.state_dir).unwrap();
    (d, ctx)
}

fn put(ctx: &Ctx, rel: &str, text: &str) -> PathBuf {
    let p = ctx.state_dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, text).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600)).unwrap();
    p
}

fn age(p: &Path, secs: u64) {
    let f = std::fs::File::options().write(true).open(p).unwrap();
    f.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(secs))
        .unwrap();
}

fn parse(t: &str) -> Value {
    serde_json::from_str(t).unwrap()
}

const LESSONS: &str = r#"{
  "version": 1, "next": 3,
  "lessons": [{"id": "me/claude#1", "rule": "r1", "x-unknown": {"keep": true}}, {"id": "me/claude#2", "rule": "r2"}],
  "proposals": [], "rejected": [{"title": "t", "reason": "no"}], "adopted": ["a/b#1"],
  "mined": {"s1": 120, "s2": 4}, "extra": null
}"#;

#[test]
fn items_match_by_pattern() {
    assert!(is_item("lessons.json"));
    assert!(is_item("jobs/nightly.json"));
    assert!(is_item("reviews/abc-123.json"));
    assert!(!is_item("jobs/nightly/run.md"));
    assert!(!is_item("jobs/a/b.json"));
    assert!(!is_item("jobs/.json"));
    assert!(!is_item("briefs/x.md"));
    assert!(!is_item("snapshot.json.lock"));
    assert!(!is_item("config.json"));
}

#[test]
fn split_and_join_round_trip_every_shape() {
    for (rel, text) in [
        ("lessons.json", LESSONS),
        (
            "prompt-queue.json",
            r#"{"s1": {"items": [{"id": "q-aaaaaa"}], "paused": false}, "s2": {"items": []}}"#,
        ),
        ("prompt-queue.json", "{}"),
        ("done.json", r#"{"marks": []}"#),
        ("groups.json", r#"[1, 2]"#),
        ("inbox.json", "null"),
        (
            "snapshot.json",
            r#"{"version": 1, "tmux": [], "dormant": {"tmux": [{"name": "a"}], "iterm": []}, "closed": {}}"#,
        ),
    ] {
        let v = parse(text);
        let (shape, recs) = split(rel, &v);
        let back = join(shape, &recs).unwrap();
        assert_eq!(back, v, "{rel}");
        // Field order survives too (the mirror is what older readers see).
        assert_eq!(
            serde_json::to_string(&back).unwrap(),
            serde_json::to_string(&v).unwrap(),
            "{rel}"
        );
    }
    let (shape, recs) = split("lessons.json", &parse(LESSONS));
    assert_eq!(shape, "object");
    // meta + 2 lessons + 1 rejected + 1 adopted + 2 mined
    assert_eq!(recs.len(), 7);
    assert!(
        recs.iter()
            .any(|r| r.coll == "lessons" && r.key == "0" && r.body.contains("x-unknown"))
    );
    let (shape, recs) = split("prompt-queue.json", &parse(r#"{"s1": {}, "s2": {}}"#));
    assert_eq!((shape, recs.len()), ("map", 2));
}

#[test]
fn migrate_backs_up_imports_verifies_and_is_idempotent() {
    let (_d, ctx) = tmp();
    let lessons = put(&ctx, "lessons.json", LESSONS);
    put(&ctx, "prompt-queue.json", "{}\n");
    put(
        &ctx,
        "jobs/nightly.json",
        r#"{"version":1,"runs":[{"id":"r1"}]}"#,
    );
    put(&ctx, "jobs/nightly/r1.md", "prompt");
    put(&ctx, "briefs/x.md", "brief");
    put(&ctx, "groups.json", "{not json");
    let stale = put(&ctx, "snapshot.json.123.abcd.tmp", "{}");
    age(&stale, 3600);
    let fresh_tmp = put(&ctx, "snapshot.json.124.abcd.tmp", "{}");
    let lessons_tmp = put(&ctx, "lessons.json.tmp.99", "{}");
    age(&lessons_tmp, 3600);

    let rep = migrate(&ctx, &MigrateOpts::default()).unwrap();
    assert!(rep.ok(), "{rep:?}");
    assert!(rep.verified && !rep.already);
    let by: HashMap<_, _> = rep.items.iter().map(|i| (i.path.as_str(), i)).collect();
    assert_eq!(by["lessons.json"].status, "imported");
    assert_eq!(by["lessons.json"].records, 7);
    assert_eq!(by["jobs/nightly.json"].status, "imported");
    assert!(by["groups.json"].status.starts_with("skipped: not JSON"));
    assert!(!by.contains_key("briefs/x.md") && !by.contains_key("jobs/nightly/r1.md"));
    assert_eq!(
        rep.stale_tmp,
        vec!["lessons.json.tmp.99", "snapshot.json.123.abcd.tmp"]
    );

    // The backup: every source, same bytes and mode, a manifest; stale temps moved, fresh kept.
    let bdir = PathBuf::from(rep.backup_dir.clone().unwrap());
    assert!(bdir.starts_with(ctx.state_dir.join("backup")));
    assert_eq!(
        std::fs::read_to_string(bdir.join("lessons.json")).unwrap(),
        LESSONS
    );
    assert_eq!(
        std::fs::metadata(bdir.join("lessons.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::read_to_string(bdir.join("groups.json")).unwrap(),
        "{not json"
    );
    let manifest = parse(&std::fs::read_to_string(bdir.join("MANIFEST.json")).unwrap());
    assert_eq!(manifest["files"].as_array().unwrap().len(), 4);
    assert!(bdir.join("stale-tmp/snapshot.json.123.abcd.tmp").is_file());
    assert!(!stale.exists());
    assert!(fresh_tmp.exists());

    // The originals stay, as mirrors; the database holds the same docs.
    assert_eq!(std::fs::read_to_string(&lessons).unwrap(), LESSONS);
    let c = open(&ctx.db, &ctx.backup_root()).unwrap();
    assert_eq!(load_doc(&c, "lessons.json").unwrap(), Some(parse(LESSONS)));
    assert_eq!(load_doc(&c, "groups.json").unwrap(), None);

    // Again: nothing to do, no new backup.
    let again = migrate(&ctx, &MigrateOpts::default()).unwrap();
    assert!(again.already && again.ok());
    assert_eq!(std::fs::read_dir(ctx.backup_root()).unwrap().count(), 1);
}

#[test]
fn dry_run_writes_nothing() {
    let (_d, ctx) = tmp();
    put(&ctx, "lessons.json", LESSONS);
    let stale = put(&ctx, "snapshot.json.1.a.tmp", "{}");
    age(&stale, 3600);
    let rep = migrate(
        &ctx,
        &MigrateOpts {
            dry_run: true,
            auto: false,
        },
    )
    .unwrap();
    assert!(rep.ok() && rep.dry_run);
    assert_eq!(rep.items[0].status, "would import");
    assert_eq!(rep.stale_tmp.len(), 1);
    assert!(rep.backup_dir.is_none());
    assert!(!ctx.db.exists());
    assert!(!ctx.backup_root().exists());
    assert!(stale.exists());
}

#[test]
fn verification_catches_a_record_that_differs() {
    let (_d, ctx) = tmp();
    let c = open(&ctx.db, &ctx.backup_root()).unwrap();
    let v = parse(LESSONS);
    let (_, recs) = split("lessons.json", &v);
    store_doc(&c, "lessons.json", &v, "test", None).unwrap();
    assert_eq!(verify_doc(&c, "lessons.json", &v, &recs).unwrap(), "");
    c.execute(
        "UPDATE records SET body = '{\"id\":\"me/claude#1\"}' WHERE path = 'lessons.json' AND coll = 'lessons' AND key = '0'",
        [],
    )
    .unwrap();
    assert!(
        verify_doc(&c, "lessons.json", &v, &recs)
            .unwrap()
            .contains("record lessons/0")
    );
    c.execute("DELETE FROM records WHERE coll = 'mined'", [])
        .unwrap();
    assert!(
        verify_doc(&c, "lessons.json", &v, &recs)
            .unwrap()
            .contains("records")
    );
}

#[test]
fn reads_and_writes_go_through_the_database_and_its_mirror() {
    let (_d, ctx) = tmp();
    let p = put(&ctx, "done.json", r#"{"marks":[]}"#);
    // The first access migrates.
    assert_eq!(
        parse(&read_text_in(&ctx, &p).unwrap()),
        parse(r#"{"marks":[]}"#)
    );
    assert!(ctx.db.exists());
    write_text_in(&ctx, &p, r#"{"marks":[{"sessionId":"s1","at":1}]}"#).unwrap();
    let c = open(&ctx.db, &ctx.backup_root()).unwrap();
    assert_eq!(
        load_doc(&c, "done.json").unwrap().unwrap()["marks"][0]["sessionId"],
        "s1"
    );
    // The mirror is the text written, and in sync.
    assert_eq!(
        std::fs::read_to_string(&p).unwrap(),
        r#"{"marks":[{"sessionId":"s1","at":1}]}"#
    );
    let st = status(&ctx).unwrap();
    let doc = st["docs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["path"] == "done.json")
        .unwrap()
        .clone();
    assert_eq!(doc["mirror"], "in sync");
    assert_eq!(doc["records"], 2);

    // A new item is born in the database.
    let g = ctx.state_dir.join("groups.json");
    assert_eq!(
        read_text_in(&ctx, &g).unwrap_err().kind(),
        std::io::ErrorKind::NotFound
    );
    write_text_in(&ctx, &g, r#"{"groups":[]}"#).unwrap();
    assert!(load_doc(&c, "groups.json").unwrap().is_some());

    // Not an item, or outside the state dir: plain files.
    let other = ctx.state_dir.join("web-restored-boot");
    write_text_in(&ctx, &other, "boot\n").unwrap();
    assert_eq!(read_text_in(&ctx, &other).unwrap(), "boot\n");
    assert_eq!(load_doc(&c, "web-restored-boot").unwrap(), None);
}

#[test]
fn an_older_writer_is_imported_a_missing_mirror_rewritten_a_broken_one_kept() {
    let (_d, ctx) = tmp();
    let p = put(
        &ctx,
        "schedule.json",
        r#"{"version":1,"entries":[{"id":"a"}]}"#,
    );
    read_text_in(&ctx, &p).unwrap();
    let c = open(&ctx.db, &ctx.backup_root()).unwrap();

    // An older overmind rewrites the file (its own temp + rename: a new inode).
    let tmp = ctx.state_dir.join("schedule.json.old.tmp");
    std::fs::write(&tmp, r#"{"version":1,"entries":[{"id":"a"},{"id":"b"}]}"#).unwrap();
    std::fs::rename(&tmp, &p).unwrap();
    let got = parse(&read_text_in(&ctx, &p).unwrap());
    assert_eq!(got["entries"][1]["id"], "b");
    assert_eq!(load_doc(&c, "schedule.json").unwrap().unwrap(), got);
    let n: i64 = c
        .query_row("SELECT count(*) FROM legacy_writes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);
    // Read again: in sync, nothing more imported.
    read_text_in(&ctx, &p).unwrap();
    let n: i64 = c
        .query_row("SELECT count(*) FROM legacy_writes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);

    // Gone: written again from the database, not deleted from it.
    std::fs::remove_file(&p).unwrap();
    assert_eq!(parse(&read_text_in(&ctx, &p).unwrap()), got);
    assert_eq!(parse(&std::fs::read_to_string(&p).unwrap()), got);

    // Garbage: kept aside in the backup dir, the mirror rewritten, the database untouched.
    std::fs::write(&p, "{garbage").unwrap();
    assert_eq!(parse(&read_text_in(&ctx, &p).unwrap()), got);
    assert_eq!(parse(&std::fs::read_to_string(&p).unwrap()), got);
    let foreign: Vec<_> = std::fs::read_dir(ctx.backup_root())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("foreign-"))
        .collect();
    assert_eq!(foreign.len(), 1);
    assert_eq!(
        std::fs::read_to_string(foreign[0].path().join("schedule.json")).unwrap(),
        "{garbage"
    );
}

#[test]
fn a_crash_between_mirror_and_commit_keeps_the_write() {
    let (_d, ctx) = tmp();
    let p = put(&ctx, "repos.json", r#"{"version":1,"repos":{}}"#);
    read_text_in(&ctx, &p).unwrap();
    // The mirror was renamed in, the transaction never committed: what a crash leaves.
    let c = open(&ctx.db, &ctx.backup_root()).unwrap();
    {
        let tx = immediate(&c).unwrap();
        store_doc(
            &tx,
            "repos.json",
            &parse(r#"{"version":1,"repos":{"/x":{}}}"#),
            "t",
            None,
        )
        .unwrap();
        write_atomic(&p, r#"{"version":1,"repos":{"/x":{}}}"#).unwrap();
        // dropped: rolled back
    }
    assert_eq!(
        load_doc(&c, "repos.json").unwrap().unwrap()["repos"],
        json!({})
    );
    let got = parse(&read_text_in(&ctx, &p).unwrap());
    assert_eq!(got["repos"], json!({"/x": {}}));
    assert_eq!(load_doc(&c, "repos.json").unwrap().unwrap(), got);
}

#[test]
fn export_json_writes_the_old_layout() {
    let (_d, ctx) = tmp();
    put(&ctx, "lessons.json", LESSONS);
    put(&ctx, "pr-notes/o__r__1.json", r#"{"notes":[{"id":"n1"}]}"#);
    migrate(&ctx, &MigrateOpts::default()).unwrap();
    let out = tempfile::tempdir().unwrap();
    let (written, skipped) = export_json(&ctx, Some(out.path())).unwrap();
    assert!(skipped.is_empty());
    assert_eq!(written.len(), 2);
    assert_eq!(
        parse(&std::fs::read_to_string(out.path().join("lessons.json")).unwrap()),
        parse(LESSONS)
    );
    assert_eq!(
        parse(&std::fs::read_to_string(out.path().join("pr-notes/o__r__1.json")).unwrap()),
        parse(r#"{"notes":[{"id":"n1"}]}"#)
    );
    // Over the mirrors: refused when one changed outside the database.
    export_json(&ctx, None).unwrap();
    let p = ctx.state_dir.join("lessons.json");
    std::fs::write(&p, LESSONS.replace("r2", "r3")).unwrap();
    assert!(export_json(&ctx, None).is_err());
}

#[test]
fn a_schema_step_backs_up_the_database_first() {
    let (_d, ctx) = tmp();
    put(&ctx, "lessons.json", LESSONS);
    migrate(&ctx, &MigrateOpts::default()).unwrap();
    let mut steps = MIGRATIONS.to_vec();
    steps.push((2, "events", "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL, payload TEXT);"));
    let c = open_with(&ctx.db, &ctx.backup_root(), &steps).unwrap();
    assert_eq!(user_version(&c).unwrap(), 2);
    let copy = std::fs::read_dir(ctx.backup_root())
        .unwrap()
        .flatten()
        .find(|e| e.file_name().to_string_lossy().starts_with("db-v1-"))
        .expect("a copy of the v1 database");
    let old = Connection::open(copy.path()).unwrap();
    assert_eq!(user_version(&old).unwrap(), 1);
    assert_eq!(
        load_doc(&old, "lessons.json").unwrap(),
        Some(parse(LESSONS))
    );
    // An older binary refuses a newer schema instead of guessing.
    assert!(open(&ctx.db, &ctx.backup_root()).is_err());
}

#[test]
fn concurrent_writers_wait_instead_of_failing() {
    let (_d, ctx) = tmp();
    migrate(&ctx, &MigrateOpts::default()).unwrap();
    let handles: Vec<_> = (0..8)
        .map(|t| {
            let ctx = ctx.clone();
            std::thread::spawn(move || {
                let c = open(&ctx.db, &ctx.backup_root()).unwrap();
                for i in 0..25 {
                    let tx = immediate(&c).unwrap();
                    let rel = "prs-seen.json";
                    let mut v = load_doc(&tx, rel).unwrap().unwrap_or(json!({}));
                    v[format!("t{t}-{i}")] = json!(i);
                    store_doc(&tx, rel, &v, "t", None).unwrap();
                    tx.commit().unwrap();
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    let c = open(&ctx.db, &ctx.backup_root()).unwrap();
    let v = load_doc(&c, "prs-seen.json").unwrap().unwrap();
    assert_eq!(v.as_object().unwrap().len(), 200);
}

#[test]
fn lone_surrogates_from_node_parse_as_replacement_chars() {
    // JSON.stringify("x\uD83D") — half an emoji, as a `slice` can leave it.
    let node = r#"{"a":"x\ud83d","b":"\ud83d\ude00","c":"\\ud83d","d":"\udc00y"}"#;
    assert!(serde_json::from_str::<Value>(node).is_err());
    let v = parse_json(node).unwrap();
    assert_eq!(v["a"], "x\u{fffd}");
    assert_eq!(v["b"], "\u{1f600}");
    assert_eq!(v["c"], "\\ud83d");
    assert_eq!(v["d"], "\u{fffd}y");
    assert!(parse_json("{nope").is_err());
}

#[test]
fn an_empty_field_name_stays_in_the_doc_record() {
    let v = parse(r#"{"": [1, 2], "x": {"": {"a": 1}}, "y": []}"#);
    let (shape, recs) = split("groups.json", &v);
    assert_eq!(join(shape, &recs).unwrap(), v);
}

#[test]
fn two_processes_migrating_at_once_import_once() {
    let (_d, ctx) = tmp();
    put(&ctx, "lessons.json", LESSONS);
    let reps: Vec<Report> = (0..4)
        .map(|_| {
            let ctx = ctx.clone();
            std::thread::spawn(move || migrate(&ctx, &MigrateOpts::default()).unwrap())
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect();
    assert_eq!(reps.iter().filter(|r| r.verified).count(), 1);
    assert_eq!(reps.iter().filter(|r| r.already).count(), 3);
    assert_eq!(std::fs::read_dir(ctx.backup_root()).unwrap().count(), 1);
}

#[test]
fn a_failed_automatic_migration_waits_an_hour() {
    let (_d, ctx) = tmp();
    assert!(auto_due(&ctx));
    std::fs::write(
        ctx.failed_marker(),
        json!({"at": now_iso(), "error": "x"}).to_string(),
    )
    .unwrap();
    assert!(!auto_due(&ctx));
    let old = (chrono::Utc::now() - chrono::Duration::hours(2))
        .format("%Y-%m-%dT%H:%M:%SZ")
        .to_string();
    std::fs::write(
        ctx.failed_marker(),
        json!({"at": old, "error": "x"}).to_string(),
    )
    .unwrap();
    assert!(auto_due(&ctx));
    // A successful migration clears it.
    migrate(&ctx, &MigrateOpts::default()).unwrap();
    assert!(!ctx.failed_marker().exists());
}
