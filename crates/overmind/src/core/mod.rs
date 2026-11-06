//! The reusable core. Nothing in here prints to stdout on its own (dry-run
//! output aside) — rendering belongs to the UIs.

pub mod backend;
pub mod background;
pub mod brief;
pub mod codex_hooks;
pub mod config;
pub mod context;
pub mod discovery;
pub mod done;
pub mod gh_identity;
pub mod gh_watch;
pub mod git;
pub mod grouping;
pub mod harness;
pub mod hosts;
pub mod jobs;
pub mod lessons;
pub mod lessons_mine;
pub mod naming;
pub mod prompted;
pub mod prs;
pub mod repos;
pub mod schedule;
pub mod sleep;
pub mod snapshot;
pub mod stack;
pub mod state;
pub mod tasks;
pub mod title;
pub mod tmux;
pub mod tools;
pub mod usage;
