//! `overmind state`: the state database (docs/state.md) — status, migrate, export-json.

use std::path::PathBuf;

use clap::Subcommand;
use serde_json::Value;

use crate::core::state::{self, Ctx, MigrateOpts};
use crate::error::{Error, Result};

#[derive(Subcommand, Debug, Clone)]
pub enum StateCmd {
    /// The database, what it holds, whether each JSON mirror is in sync, backups
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Import the JSON state files: backup (verified), one transaction, read back and compare.
    /// Runs on its own on first use; a no-op once imported
    Migrate {
        /// Show what would be backed up, moved and imported, and verify it in memory; write nothing
        #[arg(long)]
        dry_run: bool,
        #[arg(long)]
        json: bool,
    },
    /// Write the database back in the old JSON layout: over the mirrors in the state dir, or
    /// into a fresh `--to` dir
    ExportJson {
        #[arg(long, value_name = "DIR")]
        to: Option<PathBuf>,
    },
}

fn ctx() -> Result<Ctx> {
    Ctx::from_env_always()
        .ok_or_else(|| Error::Other("the state database is off (OVERMIND_STATE_DB=off)".into()))
}

pub fn run(cmd: StateCmd) -> Result<i32> {
    let ctx = ctx()?;
    match cmd {
        StateCmd::Status { json } => {
            // Reading through the layer first imports mirrors an older overmind changed.
            sync_mirrors(&ctx);
            let s = state::status(&ctx)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&s)?);
            } else {
                print_status(&s);
            }
            Ok(0)
        }
        StateCmd::Migrate { dry_run, json } => {
            let rep = state::migrate(
                &ctx,
                &MigrateOpts {
                    dry_run,
                    auto: false,
                },
            )?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rep)?);
            } else {
                print_report(&rep);
            }
            Ok(if rep.ok() { 0 } else { 1 })
        }
        StateCmd::ExportJson { to } => {
            if let Some(d) = &to
                && d.exists()
                && std::fs::read_dir(d)?.next().is_some()
            {
                return Err(Error::Other(format!(
                    "{} is not empty — export into a fresh directory",
                    d.display()
                )));
            }
            let (written, skipped) = state::export_json(&ctx, to.as_deref())?;
            for w in &written {
                println!("{}", crate::core::tools::tildify(w));
            }
            eprintln!("{} file(s) written", written.len());
            for s in &skipped {
                eprintln!("skipped {s} — its mirror (or the backup) still has it");
            }
            Ok(if skipped.is_empty() { 0 } else { 1 })
        }
    }
}

/// Read every doc once through the state layer: a mirror an older overmind rewrote is imported.
fn sync_mirrors(ctx: &Ctx) {
    let Ok(s) = state::status(ctx) else { return };
    for d in s["docs"].as_array().into_iter().flatten() {
        if d["mirror"] != "in sync"
            && let Some(p) = d["path"].as_str()
        {
            let _ = state::read_text_in(ctx, &ctx.state_dir.join(p));
        }
    }
}

fn print_status(s: &Value) {
    let t = |v: &Value| crate::core::tools::tildify(v.as_str().unwrap_or(""));
    println!("database:  {}", t(&s["db"]));
    if s["imported"] != Value::Bool(true) {
        println!("imported:  no — the JSON files are the state (`overmind state migrate`)");
        if !s["migrateFailed"].is_null() {
            println!(
                "last automatic migration failed at {}: {}",
                s["migrateFailed"]["at"].as_str().unwrap_or("?"),
                s["migrateFailed"]["error"].as_str().unwrap_or("?")
            );
        }
        if let Some(p) = s["pending"].as_array() {
            println!("would import: {}", join(p));
        }
        return;
    }
    println!(
        "imported:  {}   schema {}   {} KiB",
        s["importedAt"].as_str().unwrap_or("?"),
        s["userVersion"],
        s["sizeBytes"].as_u64().unwrap_or(0) / 1024
    );
    println!();
    for d in s["docs"].as_array().into_iter().flatten() {
        println!(
            "  {:<34} {:>5} records  {:<8} {}  {}",
            d["path"].as_str().unwrap_or(""),
            d["records"],
            d["writer"].as_str().unwrap_or(""),
            d["updatedAt"].as_str().unwrap_or(""),
            d["mirror"].as_str().unwrap_or("")
        );
    }
    if let Some(l) = s["legacyWrites"].as_array().filter(|l| !l.is_empty()) {
        println!("\nwrites by an older overmind (imported):");
        for w in l {
            println!(
                "  {} {} — {}",
                w["at"].as_str().unwrap_or(""),
                w["path"].as_str().unwrap_or(""),
                w["detail"].as_str().unwrap_or("")
            );
        }
    }
    if let Some(b) = s["backups"].as_array().filter(|b| !b.is_empty()) {
        println!("\nbackups in {}/backup: {}", t(&s["stateDir"]), join(b));
    }
}

fn join(v: &[Value]) -> String {
    v.iter()
        .filter_map(|x| x.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

fn print_report(r: &state::Report) {
    let t = crate::core::tools::tildify;
    if r.already {
        println!("already imported into {} — nothing to do", t(&r.db));
        return;
    }
    println!(
        "{} {} → {}",
        if r.dry_run { "dry run:" } else { "migrate:" },
        t(&r.state_dir),
        t(&r.db)
    );
    for i in &r.items {
        println!(
            "  {:<34} {:>7} bytes  {:<6} {:>5} records  {}",
            i.path, i.bytes, i.shape, i.records, i.status
        );
    }
    if r.items.is_empty() {
        println!("  (no state files)");
    }
    if !r.stale_tmp.is_empty() {
        println!(
            "stale temp files {} the backup: {}",
            if r.dry_run {
                "to move into"
            } else {
                "moved into"
            },
            r.stale_tmp.join(", ")
        );
    }
    match (&r.backup_dir, r.dry_run) {
        (Some(b), _) => println!("backup: {}", t(b)),
        (None, true) => println!(
            "backup: would be {}/backup/pre-sqlite-<UTC time>/",
            t(&r.state_dir)
        ),
        _ => {}
    }
    match &r.error {
        Some(e) => println!("FAILED: {e}"),
        None if r.verified => println!(
            "verified: every doc read back equals its file{}",
            if r.dry_run {
                " (in memory; nothing written)"
            } else {
                ""
            }
        ),
        None => {}
    }
}
