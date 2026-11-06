//! `overmind state …` end to end, and both runtimes on one database: the CLI migrates, the web
//! server's `lib/state-db.mjs` (run with `node`, when there is one) reads and writes the same docs.
//! A temp state dir only (`XDG_STATE_HOME`), never the user's.

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use common::{Env, stdout};
use serde_json::{Value, json};

const STATE_DB_MJS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../web/lib/state-db.mjs");

fn state(env: &Env) -> PathBuf {
    env.path("state/overmind")
}

fn put(env: &Env, rel: &str, text: &str) -> PathBuf {
    let p = state(env).join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, text).unwrap();
    p
}

fn run_json(env: &Env, args: &[&str]) -> Value {
    let o = env.cmd().args(args).output().unwrap();
    assert!(
        o.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&o.stderr)
    );
    serde_json::from_str(&stdout(&o)).unwrap()
}

/// Node ≥ 22.13 (`node:sqlite` unflagged), else `None`: the cross-runtime checks are skipped.
fn node() -> Option<String> {
    let bin = std::env::var("OVERMIND_NODE").unwrap_or_else(|_| "node".into());
    let o = Command::new(&bin)
        .args([
            "-e",
            "import('node:sqlite').then(() => process.exit(0), () => process.exit(1))",
        ])
        .output()
        .ok()?;
    o.status.success().then_some(bin)
}

fn node_script(node: &str, state_dir: &Path, body: &str) -> String {
    let script = format!(
        "import {{ createStateStore }} from {lib};\nconst store = createStateStore({{ stateDir: {dir} }});\n{body}\nstore.close();\n",
        lib = json!(format!("file://{STATE_DB_MJS}")),
        dir = json!(state_dir.display().to_string()),
    );
    let o = Command::new(node)
        .args(["--input-type=module", "-e", &script])
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "node: {}",
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8_lossy(&o.stdout).into_owned()
}

#[test]
fn migrate_status_export_and_both_runtimes() {
    let env = Env::new();
    put(
        &env,
        "prompt-queue.json",
        r#"{"s1":{"items":[{"id":"q-aaaaaa","text":"hi"}],"paused":false}}"#,
    );
    put(
        &env,
        "done.json",
        r#"{"marks":[{"sessionId":"s1","at":5}]}"#,
    );
    let stale = put(&env, "done.json.123.tmp", "{}");
    std::fs::File::options()
        .write(true)
        .open(&stale)
        .unwrap()
        .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600))
        .unwrap();

    // Before: nothing imported, a dry run writes nothing.
    let s = run_json(&env, &["state", "status", "--json"]);
    assert_eq!(s["imported"], false);
    assert_eq!(s["pending"], json!(["done.json", "prompt-queue.json"]));
    let dry = run_json(&env, &["state", "migrate", "--dry-run", "--json"]);
    assert_eq!(dry["verified"], true);
    assert_eq!(dry["staleTmp"], json!(["done.json.123.tmp"]));
    assert!(!state(&env).join("overmind.db").exists());
    assert!(stale.exists());

    // Migrate.
    let rep = run_json(&env, &["state", "migrate", "--json"]);
    assert_eq!(rep["verified"], true);
    assert_eq!(rep["items"].as_array().unwrap().len(), 2);
    let backup = PathBuf::from(rep["backupDir"].as_str().unwrap());
    assert!(backup.join("MANIFEST.json").is_file());
    assert!(backup.join("stale-tmp/done.json.123.tmp").is_file());
    assert!(!stale.exists());
    let again = run_json(&env, &["state", "migrate", "--json"]);
    assert_eq!(again["already"], true);

    let s = run_json(&env, &["state", "status", "--json"]);
    assert_eq!(s["imported"], true);
    let docs: Vec<&str> = s["docs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["path"].as_str().unwrap())
        .collect();
    assert_eq!(docs, ["done.json", "prompt-queue.json"]);
    assert!(
        s["docs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|d| d["mirror"] == "in sync")
    );

    // The doctor says so.
    let o = env.cmd().args(["doctor"]).output().unwrap();
    assert!(stdout(&o).contains("state db: "), "{}", stdout(&o));

    // The web server's side, on the same database.
    if let Some(node) = node() {
        let dir = state(&env);
        let out = node_script(
            &node,
            &dir,
            &format!(
                "const f = {q};\nconst q = JSON.parse(await store.readText(f));\nq.s2 = {{ items: [], paused: true }};\nawait store.writeText(f, JSON.stringify(q, null, 2));\nconsole.log(store.usesDb(), Object.keys(JSON.parse(await store.readText(f))).join(','));",
                q = json!(dir.join("prompt-queue.json").display().to_string())
            ),
        );
        assert_eq!(out.trim(), "true s1,s2");
        let s = run_json(&env, &["state", "status", "--json"]);
        let q = s["docs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["path"] == "prompt-queue.json")
            .unwrap()
            .clone();
        assert_eq!(q["writer"], "node");
        assert_eq!(q["records"], 2);
        assert_eq!(q["mirror"], "in sync");
    }

    // Export: the old layout, equal to what was imported plus the web's write.
    let out = env.path("export");
    let o = env
        .cmd()
        .args(["state", "export-json", "--to"])
        .arg(&out)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let done: Value =
        serde_json::from_str(&std::fs::read_to_string(out.join("done.json")).unwrap()).unwrap();
    assert_eq!(done, json!({"marks":[{"sessionId":"s1","at":5}]}));
    // Into a dir that is not empty: refused.
    let o = env
        .cmd()
        .args(["state", "export-json", "--to"])
        .arg(&out)
        .output()
        .unwrap();
    assert!(!o.status.success());
}

#[test]
fn first_use_migrates_and_lessons_go_through_the_database() {
    let env = Env::new();
    env.write_config(&json!({ "lessons": { "handle": "me" } }));
    let o = env
        .cmd()
        .env_remove("CLAUDE_CODE_SESSION_ID")
        .args([
            "lesson",
            "learn",
            "--rule",
            "When the state moves, keep a backup",
            "--consequence",
            "data is lost",
            "--title",
            "backup",
        ])
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let s = run_json(&env, &["state", "status", "--json"]);
    assert_eq!(s["imported"], true, "{s}");
    let l = s["docs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["path"] == "lessons.json")
        .unwrap()
        .clone();
    assert_eq!(l["records"], 2);
    // The mirror an older overmind reads.
    let mirror: Value =
        serde_json::from_str(&std::fs::read_to_string(state(&env).join("lessons.json")).unwrap())
            .unwrap();
    assert_eq!(mirror["lessons"][0]["id"], "me/claude#1");

    // An older overmind adds a lesson to the file: the next command sees it.
    let mut v = mirror.clone();
    v["lessons"].as_array_mut().unwrap().push(
        json!({"id": "me/claude#2", "title": "from the old one", "rule": "r", "consequence": "c"}),
    );
    v["next"] = json!(3);
    let tmp = state(&env).join("lessons.json.old");
    std::fs::write(&tmp, serde_json::to_string_pretty(&v).unwrap()).unwrap();
    std::fs::rename(&tmp, state(&env).join("lessons.json")).unwrap();
    let list = stdout(
        &env.cmd()
            .args(["lesson", "list", "--all"])
            .output()
            .unwrap(),
    );
    assert!(list.contains("from the old one"), "{list}");
    let s = run_json(&env, &["state", "status", "--json"]);
    assert_eq!(s["legacyWrites"].as_array().unwrap().len(), 1);
}

#[test]
fn off_and_overridden_paths_stay_files() {
    let env = Env::new();
    let o = env
        .cmd()
        .env("OVERMIND_STATE_DB", "off")
        .env_remove("CLAUDE_CODE_SESSION_ID")
        .args([
            "lesson",
            "learn",
            "--rule",
            "When off, the files are the state",
            "--consequence",
            "x",
        ])
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(state(&env).join("lessons.json").is_file());
    assert!(!state(&env).join("overmind.db").exists());

    let file = env.path("elsewhere/lessons.json");
    let o = env
        .cmd()
        .env("OVERMIND_LESSONS_FILE", &file)
        .env_remove("CLAUDE_CODE_SESSION_ID")
        .args([
            "lesson",
            "learn",
            "--rule",
            "When overridden, the file is the state",
            "--consequence",
            "x",
        ])
        .output()
        .unwrap();
    assert!(o.status.success());
    assert!(file.is_file());
}
