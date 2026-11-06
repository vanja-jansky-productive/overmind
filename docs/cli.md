# CLI reference

`overmind <command> [args]`. `overmind --help` and `overmind <command> --help` are authoritative; this page
explains the model and the semantics behind them.

## Global options

| option | meaning |
| --- | --- |
| `-H, --host <name>` | run against that host from the config (see [dispatch](#host-dispatch)) |
| `--local` | run on this machine, never over ssh |
| `-n, --dry-run` | print what would run, run nothing (also `OVERMIND_DRY_RUN=1`) |
| `--gh-identity <name>` | sessions this command spawns act on GitHub as that [GitHub identity](#github-identities), not as you (also `OVERMIND_GH_IDENTITY`) |
| `--json` | machine-readable output, where the command supports it |
| `-h, --help`, `-V, --version` | |

Global options are accepted before or after the subcommand (`overmind -H workstation list` =
`overmind list -H workstation`).

### Host dispatch

The target host is `-H`, else `OVERMIND_HOST`, else a default: `defaultHost` from the config for
tmux-session commands (`tmux …`, `enter`, `last`, `new`, `exec`, `ssh`), this machine for everything
else. `self`, `local` and `localhost` always mean this machine. If the target is another machine,
`overmind` runs `overmind --local <same args>` there over `ssh <hosts.<name>.ssh>` (with a tty when both
stdin and stdout are terminals). A name that is not in the config is used as an ssh destination
as-is, so `overmind -H some-ssh-alias tmux list` works before `overmind init`.

On the remote, `overmind` is looked up as `hosts.<name>.overmindBin`, then `~/.local/bin/overmind` (where
`overmind install` puts it), then `PATH`. `--dir` / `-C` values under your `$HOME` are rewritten to
`~/…` so they mean the same place on the other machine; relative paths are refused.
`OVERMIND_CMD`, `OVERMIND_JOB_RUN`, `OVERMIND_GH_IDENTITY`, `OVERMIND_DEBUG` and `OVERMIND_DRY_RUN` are forwarded (exported, single-quoted, in the
remote `sh -c`); `OVERMIND_CONFIG` is not — the remote uses its own config.

## Claude sessions

`<target>` is a session's generated title, its Claude session name, a session-id prefix, or a pid.
Any unambiguous fragment works: matching tries exact → prefix → substring → characters-in-order and
the first rung with hits wins. Two hits on the same rung is an error that lists the candidates.

| command | does |
| --- | --- |
| `overmind` | `watch` on a terminal; a one-shot `list` when stdout is piped |
| `overmind list [--json] [-a, --all-hosts] [--mine \| --shared]` (alias `ls`) | live sessions: title, status, age, context usage (`ctx 62%`), terminal, cwd. `--json` is an array whose rows all carry `host`; `-a` queries every configured host in parallel (its JSON rows also carry `shared`: their host's `hosts.<name>.shared`); `--mine` / `--shared` do the same over only the own hosts / only the shared sheds. The text view ends with `N dormant (overmind restore)` when a reboot left [dormant sessions](#session-recovery). Every local `list` also records the [snapshot](#session-recovery) |
| `overmind peek <target> [--lines N]` | what the session's terminal shows now (default 40 lines) |
| `overmind send <target> <text>` | type text into the session and press Enter |
| `overmind done [--note <text>] [--cancel]` | run by an agent **inside its own session** (by `$TMUX_PANE`; a Codex session by `$CODEX_THREAD_ID`, since Codex runs commands through a shared daemon whose `$TMUX_PANE` is another pane's; never sent over ssh): its work is finished and nothing waits on the user. Overmind shows the session as done (nothing closes it) — see [Ask done](#ask-done). `--cancel` takes the mark back |
| `overmind sleep <target> [--json]` (alias `deactivate`) | close a session but keep it [dormant](#session-recovery) (Deactivate in the app, which lists dormant sessions as **Inactive**): SIGTERM (then SIGKILL) its agent, kill its tmux window (or its tmux session when that was the only window; an iTerm tab is left — the app closes it), and put it in the dormant list, marked `slept`, instead of recently closed. `overmind restore <target>` (or `enter`, or Resume in the app) brings it back with `--resume`; `--all` and `restore.onBoot` leave it be. `--json`: `{ host, sessionId, title, process, terminal, dormant: DormantView, dryRun }` |
| `overmind ask-done <target>` | ask a tmux session to report itself done once finished: types the [instruction](#ask-done) into it. A session waiting on a prompt is refused |
| `overmind rename <target> <title> [--no-tmux-sync] [--force] [--json]` | rename the session's one title: Claude's `/rename` (the source of truth), then its tmux session follows as a slug of it (`Fix Login` → `fix-login`, `-2` on a collision) when the tmux session is that Claude session's own (one window, one pane). A session **waiting on a prompt** is held (exit 1; `--json`: exit 3) — typed keys would be its answer; busy sessions are fine (Claude runs `/rename` mid-turn without disturbing the turn). Codex gets `/rename`, pi `/name`; a busy Codex / pi session is held too (`held: "busy"`) — they would queue the text as a message. `--force` overrides the hold. `--json` prints `{ ok, result: renamed\|sent\|held, session_id, pid, host, from, title, held, tmux: { renamed, from, to, note }, message }` |
| `overmind name [<target> \| --all [--settled]] [--apply] [--refresh] [--no-tmux-sync]` | suggest a name from what the session is doing; only `--apply` sends it (through the same path as `rename`, tmux included). `--all` = every session with a derived (cwd+hash) name. A derived-name session alone in a tmux session somebody named (`overmind new fix-login`) adopts that name (`(tmux)`, no model call) instead of getting a generated one. `--settled` (with `--all`) skips sessions with one prompt and no brief yet — the model reads the brief's Summary and the first three prompts, and a lone first prompt is often just a link. `--refresh` ignores the cache |
| `overmind group [-a, --all-hosts] [--json] [--apply] [--refresh] [--consolidate] [--input <file\|->] [--cached]` | sort sessions into work-stream groups (the web Board view) — see [Grouping](#grouping). Reads sessions and asks `claude -p`; never sends anything to a session |
| `overmind group --rename <group id> --label <l>` / `--move <host/id> (--to <group id> \| --label <l>)` / `--create --label <l>` / `--delete <group id>` | edit the stored groups by hand (the Board's rename / drag'n'drop) — see [Grouping](#grouping) |
| `overmind spawn [prompt] --dir <path> [--harness claude\|codex\|pi] [--name <n>] [--model <id>] [--effort <level>] [--backend iterm\|tmux] [--tmux-session <s>] [--window]` | start a new agent session in a new tab/pane. `--harness` picks the coding agent (default `claude`; see [Harnesses](#harnesses)). A Codex spawn in tmux answers "Trust this folder?" with "Trust and continue" (the directory was picked explicitly), as the web spawner does. `--model <id>` runs `<harness> --model '<id>'` (letters, digits and `._[]-/:` only — pi's ids are `provider/model`; blank = the harness's default). `--effort <level>`: the reasoning effort, one the model takes (`overmind harness list`: Codex lists them per model, so `--model gpt-6-luna --effort ultra` is an error naming the levels it does take); it goes in as Claude `--effort`, Codex `-c model_reasoning_effort=`, pi `--thinking` — see [Harnesses](#harnesses). `--name` is passed as `-n` to Claude and pi; Codex has no such flag (the tmux session carries the name). Default backend: tmux inside tmux, over ssh or off macOS; else iTerm. With tmux, each spawn gets its own tmux session (one session per job) named from `--name` or the dir's basename, sanitised like `overmind new`; a taken `--name` is an error, a taken basename is uniquified (`app-2`). `--tmux-session <s>` opens a window in `s` instead (created if missing). `--ask-done`: the [instruction](#ask-done) goes below the prompt and the session runs in tmux. `--slack <slack-url \| @person> [--slack-for 2h] [--slack-task <instructions>] [--slack-proactive]`: start [linked to Slack](#slack-links) (tmux, any host whose web server reaches `slack.host`; checked before anything opens). The session starts with no prompt and is linked once it has registered (≤ ~45 s); the prompt goes in last in the link's intro, as the owner's request to start on — so it never works on it, or reaches Slack another way, before it knows it is linked. Max 4000 chars. If the link fails, the session stays, idle, and the prompt was not sent |
| `overmind harness list [--json] [--no-models]` | the [harnesses](#harnesses) on this host: id, label, launch command, `installed`, `problem` (why it can't run here, with the fix — the text output prints it under the row), and the models each offers for a picker. `-H <host>` asks another machine |
| `overmind codex hooks install\|uninstall\|status [--json]` | the optional [Codex approval hook](#harnesses): iTerm rows and sub-agent approvals read `waiting` too |
| `overmind spawn --from <target> [prompt] [--name <n>] [--model <id>] [--effort <level>] [--backend …]` | continue a session's work in a new one: same host (with `-H`, the host the session is on) and its cwd (`--dir` overrides), first prompt = its [brief](#briefs)'s continue prompt (summary, origin, PRs, worktree, then a `---` line), then a blank line and `prompt` — the task (default: pick up where it left off). The prompt goes through a file under `~/.claude/overmind-handoffs/`, like a handoff. Errors when the session has no brief yet. `-n` prints the launch command and the prompt and writes nothing |
| `overmind handoff [brief] [--file <f\|->] --dir <path> [--harness <h>] [--name <n>] [--model <id>] [--effort <level>] [--tmux-session <s>] [--tab] [--no-wait]` | start a new session in another window seeded with a brief (saved under `~/.claude/overmind-handoffs/`); waits until it registers. Same tmux placement as `spawn` |
| `overmind brief <target> [--json \| --prompt]` | print the session's [brief](#briefs) — its body (Summary / Resources / Todos, no frontmatter); `--json` the parsed shape; `--prompt` only the continue prompt |
| `overmind brief <target> --edit` / `--set [--expect-updated <iso>]` / `--regenerate` / `--open` | edit it in `$VISUAL`/`$EDITOR`; save markdown from stdin; ask the web server to regenerate it; open the session's checkout in VS Code — see [Briefs](#briefs) |
| `overmind stack list\|show\|new\|ensure\|spawn\|add\|remove\|rename\|edit\|set\|sync\|rm …` | [session stacks](#stacks): sessions that share one context file (the StackBrief) |
| `overmind stack spawn <target> [prompt] [--harness <h>] [--name <n>] [--model <id>] [--effort <level>] [--dir <path>] [--on <host>] [--no-wait]` | spawn a **sibling** of `<target>`: a new session in its cwd (`--on`: on another host), in its stack (created around it first when it has none), told where the StackBrief is — see [Stacks](#stacks) |
| `overmind watch [--interval 5] [--stuck 300] [--quiet] [--rows 1\|2\|auto] [--no-mouse]` | live dashboard + notifications on finished/stuck sessions |
| `overmind usage [--json] [--refresh]` | the Claude subscription's usage limits on this host's login — current session (5h), weekly all models, weekly per model (e.g. Fable), extra usage — as bars with reset times; the numbers Claude Code's `/usage` shows. Then the ChatGPT plan Codex (and pi) bill against — current session, weekly, credits — when Codex is logged in with ChatGPT, as Codex's `/status` shows it. Cached 60s (`--refresh` skips it); a failed read serves the last one marked stale and backs off 2 minutes. `--json`: see [architecture](architecture.md#subscription-usage). `-H <host>` reads another machine's login |
| `overmind skill install [--force]\|show` | install / print the Claude Code skill (`~/.claude/skills/overmind/SKILL.md`; `--force` overwrites a different one) |

`send`, `rename --force`, `name --apply` and `spawn` change a live agent's state — scripts and agents
should confirm before running them.

### Harnesses

overmind drives three coding agents: **Claude Code** (`claude`, the default), **Codex** (`codex`) and
**pi** (`pi`). Every session row carries `harness`; `spawn`, `handoff` and `stack spawn` take
`--harness`. Codex and pi have no live registry like Claude's, so they are found with `ps`
(interactive runs with a terminal — `codex exec`, `pi -p` and the like are not sessions) and
matched to their transcript by cwd and start time (see
[architecture](architecture.md#other-harnesses)). Peek, send, keys, kill, rename (`/rename` in
Codex, `/name` in pi — held while the session is busy) and restore (`codex resume <id>`,
`pi --session <id>`) work the same; briefs and naming are Claude-only for now. A Codex row is
`waiting` while its terminal shows one of Codex's approval menus (`waiting_for: "exec approval: \`<cmd>\`"`,
`"patch approval: \`<files>\`"`, `"MCP approval: \`<server>.<tool>\`"`), and the web answers that menu as a
card (a patch card shows its files and the diff); closing a busy or waiting Codex row from the web
presses Esc first so the turn ends with `turn_aborted`, then (embedded mode) stops the commands that
turn started — a dev server or watcher Codex started for you in an earlier turn keeps running, and in
daemon mode Codex ends a closed thread's commands itself ~60 s later (see
[architecture](architecture.md#other-harnesses)).

**Codex approval hook** (optional, per host):

| command | what it does |
| --- | --- |
| `overmind codex hooks install` | add one command hook (`'<this overmind>' _codex-hook`, `timeout: 5` seconds, `async: true`) to `PermissionRequest`, `Stop` and `UserPromptSubmit` in `$CODEX_HOME/hooks.json` (default `~/.codex`), after any hooks already there; creates the sidecar dir. Codex reviews new hooks at its next start — accept the review once ("Trust all and continue"). Running sessions keep the hooks they started with; new ones, daemon-attached or embedded, get it (no daemon restart). The binary path is the one you ran, unresolved — run it from a stable path (`~/.local/bin/overmind`), since another path means a new hook to trust. Run again after moving the binary: it rewrites the path ("re-trust needed"). Refuses when hooks.json changes while it writes (a `/hooks` toggle) — re-run |
| `overmind codex hooks uninstall` | remove only Overmind's hooks (empty events dropped; a `hooks.json` that `install` created and that holds nothing else is deleted, one you had before is kept) and Overmind's files in the sidecar dir — only those provably ours: a `<thread>.json` holding that thread's v1 sidecar, our `.install.json`, and `write_private`'s `<name>.<pid>.<8 hex>.tmp` (the dir itself only when that empties it); says so when a hook of yours followed ours under the same event (Codex asks to trust it again). `config.toml`'s `[hooks.state]` is left alone |
| `overmind codex hooks status [--json]` | installed? which binary, and is it this one? per event: trusted, enabled (a hook switched off in `/hooks` is trusted and does nothing). Codex's `trusted_hash` is its own hash, so `trust` dates the entry against what `install` recorded (`.install.json` in the sidecar dir): `trusted` (written after the install), `stale` (still the entry from before `install` rewrote the hook — Codex asks for a review at its next start; `trusted: false`), `unverified` (an entry, nothing to date it by: installed by an older overmind, or a fresh hook at a key an earlier one had — likely trusted), `untrusted`. `--json`: `{ installed, path, binary, binaryMatches, daemon: { pid, startedAt, olderThanHooks }, events: { permission_request \| stop \| user_prompt_submit: { installed, trusted, enabled, trust } } }` |

The hook makes iTerm rows and sub-agent approvals wait too; without it, a tmux row still waits (its
rollout shows the pending escalated call and one screen read confirms it), an iTerm row stays `busy`.
`overmind _codex-hook` is what Codex runs: it reads the event on stdin, writes one sidecar per
session and always exits 0 with no output. The hook is async, so Codex shows its menu without
waiting and ignores what the hook prints or exits with: a sync `PermissionRequest` hook that exited 2
(an overmind without `_codex-hook` at that path) or printed a decision would deny for you
([findings](codex-findings.md#4-a-hook-that-fails)). Not for direct use. The hook resolves the
sidecar dir in Codex's environment — in daemon mode the app-server daemon's: set
`OVERMIND_CODEX_HOOKS_DIR` / `XDG_STATE_HOME` there too, or leave both unset everywhere.

Launch commands: Claude's is `OVERMIND_CMD` / config `claude`; the others' are config
`harnesses.<id>.command` (default the bare name). A bare name is looked for on `$PATH`, then in
`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.cargo/bin`, `~/bin`, `~/.npm-global/bin`,
`~/.volta/bin`, fnm's default alias and each nvm Node's `bin` (newest first) — so an
`npm i -g @openai/codex` is found from an ssh shell whose PATH lacks it. nvm's order is newest
version first, not nvm's default: a Codex installed only under a non-default Node is found here but
is not on a pane's `PATH` (its shell loads the default Node), so install it under the default Node or
set `harnesses.codex.command` to its full path. `installed` says whether the
first word resolves; `problem` says why the harness can't run here, with the fix, or is `null`: not
found (where overmind looked, how to install, which setting), a configured path that is not an
executable, or — Codex — `never run here (no <its home>) — run \`codex login\`` (`$CODEX_HOME`,
default `~/.codex`) / `not logged in — run \`codex login\`` (no `auth.json` there; a config that keeps
credentials in the OS keyring, `cli_auth_credentials_store = "keyring"` or `"auto"`, counts as logged
in — unverified, since overmind can't read the keyring, and `"auto"` without a keyring falls back to
`auth.json`; the text list notes `credentials in keyring, unverified`). A Codex that is not logged in is still `installed` and offered.

Codex's sandbox and approval mode are part of its launcher, not a per-spawn pick: set
`harnesses.codex.command` to e.g. `"codex -a on-request -s workspace-write"` (or
`--approve-for-me`, which routes approvals through Codex's automatic review) and every spawn,
branch, bot and stack sibling starts that way; a restored session runs `<launcher> resume <id>`, so
it keeps the mode.

`overmind harness list --json`:

```json
[{ "id": "codex", "label": "Codex", "command": "codex", "installed": true, "problem": null,
   "models": [{ "id": "", "label": "Default", "efforts": ["low", "medium", "high", "xhigh", "max"] },
              { "id": "gpt-6.1-sol", "label": "GPT-6.1 Sol", "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"] }],
   "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"], "defaultModel": null, "defaultEffort": "high" }]
```

Models: Claude's are its aliases (`fable`, `opus`, `sonnet`, `haiku` — `claude --model sonnet` always
starts the newest Sonnet), labelled with the newest version of each that Claude Code has recorded
in `~/.claude.json` (`projects.*.lastModelUsage`), else the version overmind knows of; Codex's from its `models_cache.json`: of the listed ones, the
newest version of each family (slug `gpt-<version>-<family>`, so `gpt-6.1-sol` hides `gpt-6-sol`), in
Codex's order, labelled `GPT-<version> <Family>` (an older version is still settable as the default by
typing it into config `harnesses.codex.model`; Settings → Models keeps a configured value its list
does not offer); a newer cache (a Codex update) shows after the web server's 10-minute harness cache
expires and the page reloads, or after `overmind web serve` restarts;
pi's from `pi --list-models` (ids `provider/model`), narrowed to the `enabledModels` patterns of
pi's `settings.json` when set. `id: ""` is the harness's own default: Claude's and Codex's read plain
`Default` (Codex's does not name `config.toml`'s `model`), pi's names its `defaultModel` (`Default (x)`).
Efforts: Claude `low…max` (`claude --effort`); Codex the levels its model cache lists — `efforts` is
their union, and each model entry carries its own `supported_reasoning_levels` as `efforts` (Default's
are those of the model it starts: `harnesses.codex.model`, else `config.toml`'s `model`; none when
neither is in the cache); pi `off…max`. A model entry without `efforts` takes the harness's.

**Default model and effort.** Config `harnesses.<id>.model` / `harnesses.<id>.effort` (Settings →
Models in the web writes them to every host) are what a spawn starts with when it picks no model:
`spawn`, the web, bots, scheduled sessions and stack spawns alike. A picked model wins over the
default one; the effort goes in as Claude `--effort <l>`, Codex `-c model_reasoning_effort=<l>`, pi
`--thinking <l>`. A launcher that already sets one (a bot's own `command`, a wrapper with flags)
keeps its own. Unset, the harness's own config decides. A resumed session keeps its own.

**Per-spawn effort.** `--effort <level>` (`spawn`, `handoff`, `stack spawn`, `pr spawn`, `task
spawn`, `schedule add`, a bot's `effort`, the MCP tools of those commands, the web's `effort`) picks
one for that session: it wins over the default effort and is added even to a launcher that sets its
own (the harness's last flag wins). It must be a level the model takes — the picked model, else the
default one — or the command fails, naming the levels; a bot whose effort its model doesn't take
fails its run with that message. The web's New session drawer and Branch dialog show an Effort chip
row under Model with exactly those levels (Default first: no flag, so the default above or the
harness's own); the drawer remembers the pick per harness, and a remembered level the picked model
doesn't take reads Default until a model that takes it is picked again. `stack spawn --on <host>`
checks the level's shape here and passes `--effort` on; that host's `spawn` checks it against its
own models. Known limits: a peer web server from before per-spawn effort ignores `effort`, so its
sibling starts at the default effort with no error; Claude gets the Effort row on every host, so a
Claude too old for `--effort` exits at start; Codex Default's levels follow
`harnesses.codex.model` / `config.toml`'s `model`, not a `-m` or `--profile` in
`harnesses.codex.command`.

### GitHub identities

A session can act on GitHub as a GitHub App (a bot) instead of as you — for comments, reviews
and approvals that come from automation. Two ways:

- **On request, any session**: when you ask a session to act as one ("comment as the bot"), it
  runs that identity's `command` (`overmind gh-identity list`) for those actions and plain `gh`,
  as you, otherwise. It can switch at any point of the session; nothing is enforced.
- **Enforced, from the spawn** (`--gh-identity <name>`, a bot's `ghIdentity`): the whole
  session acts as the App and cannot act as you — decided by whoever spawns it, never by the
  agent inside it. Used by bots; the web New session form no longer offers it.

Identities are per machine, in the config:

```json
"ghIdentities": {
  "bot": { "command": "gh-bot", "login": "my-app[bot]", "prompt": "(optional) replaces the default note" }
}
```

`command` is a `gh` wrapper that authenticates as the App (mints an installation token and runs
`gh` with it as `GH_TOKEN`); `login` is the App's login (default the name). A session spawned
with the identity runs as

```sh
export OVERMIND_GH_IDENTITY=bot GH_CONFIG_DIR=<empty dir> PATH=<shim dir>:"$PATH" &&
  claude --append-system-prompt "$(cat <note>)" …
```

- the note (system prompt) tells the agent it acts as `login` and to use `command`;
- `gh` in that shell is a shim for `command`, so scripts and skills that call `gh` act as the App
  too; the empty `GH_CONFIG_DIR` leaves a `gh` reached by absolute path without your credentials;
- what the session spawns inherits the identity (`OVERMIND_GH_IDENTITY`, forwarded to `-H` hosts);
  asking for another one is an error. A [restore](#session-recovery) resumes it under the same
  identity, and refuses when the identity is no longer configured.

`overmind gh-identity list [--json]` shows the configured ones (`[{ name, login, command }]`);
`overmind gh-identity launcher <name> [--launcher <cmd>]` prints the launch command a session with
that identity starts with (writing its shim) — the web server's spawn uses it. The pane carries the option `@overmind_gh_identity`; `overmind list --json` reports it as
`gh_identity` (`null` = yours). Claude sessions only, for now. (Likewise `@overmind_embed` → `embed`:
the app whose embedded Overmind panel started the session — see [Embed view](architecture.md#embed-view).) `git push` is untouched — it uses
the machine's own credentials. Shim, empty config dir and note live in
`${XDG_STATE_HOME:-~/.local/state}/overmind/gh-identities/<name>/`.

### Slack links

For a while, a session talks with the people in one Slack thread (or a whole channel or DM): what
they write there is typed into it, and it answers there. You decide which session, which thread,
for how long and what it may help with — the web UI's **Link to Slack** (session Details), or:

| Command | What |
|---|---|
| `overmind slack [list] [--json]` | the bridge (connected?) and the active links |
| `overmind slack link <slack-url \| @person> --for <30m\|2h\|1w\|90\|forever> [--session <target>] [--task <instructions>] [--proactive] [--json]` | link a session (default: the one this runs in, by `$TMUX_PANE`). A message link is its thread; a channel / DM link is all of it; a person (`@name`, a name or their user id `U…` — instead of a link) is the app's DM with them, opened if new (several matches: an error with the candidates). Needs the `im:write` scope and the app's Messages tab on. `--task`: your instructions (what it may help with, tone, when to step in). `--proactive`: it sees every message and steps in when it judges it should; default: it is woken only when someone mentions the app, DMs it or writes in a thread it has posted in (then it judges itself whether the message is for it), and gets what was said in between as context. Linking the same session to the same thread again renews it (new time limit, instructions, mode). Up to a week, or `forever`: no end, until unlinked. An ended link can be relinked in one click from the web UI (Details → Slack → **Link again**) |
| `overmind slack unlink <sl-xxxxxx>` | end a link now |
| `overmind slack reply <sl-xxxxxx> <text> [--thread <ts>]` | post in the linked thread — what the linked session runs to answer. Prints the new message's `ts` and permalink (`--json`: `{ link, channel, ts, threadTs, permalink }`), e.g. to reply in a thread it just started. Refused (exit 3) once the link has ended, and for any session but the linked one. Threads first: in a channel or group DM link, a post outside a thread must be a one-line headline (≤ 300 chars) whose details go in its thread — anything longer is refused (400); a one-on-one DM is exempt |
| `overmind slack history <sl-xxxxxx> [--limit 50] [--cursor <c>] [--oldest <ts>] [--latest <ts>] [--json]` | read the linked conversation, a page at a time (up to 200): a channel / DM from the newest message (the next page, `older: … --cursor`, goes back; each page printed top-down), a thread link its thread (as `thread`). Each message: who (name, id, the owner / `[you]` / `[app]`), when, its `ts`, its replies (read them with `thread`) and its files (id, name, type, size). Read-only, the linked session only, while linked (exit 3 after) |
| `overmind slack thread <sl-xxxxxx> <ts> [--limit] [--cursor] [--json]` | one thread of the linked conversation (a thread link: only its own thread): its first message, then the latest replies, oldest first; `older: … --cursor` pages back to earlier replies |
| `overmind slack file <sl-xxxxxx> <file-id> [-o <path>] [--json]` | download a file shared in the linked conversation (in a thread link: in its thread), up to 20 MB, to `<path>` (a file or a directory; default a temp dir) and print where. The app needs the `files:read` scope |
| `overmind slack guard` | a Claude Code `PreToolUse` hook (matcher `AskUserQuestion`; reads the hook JSON on stdin): while the session is linked, it denies the prompt — Slack cannot show it — and tells the session to ask in the thread. Fails open (no web server or bridge: the call goes through). Install it in `~/.claude/settings.json`: `"PreToolUse": [{ "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "overmind slack guard", "timeout": 10 }] }]` |

How it works ([architecture](architecture.md#slack-links)): one host's web server runs the bridge
(`slack.host`) — a Slack App in Socket Mode, whose tokens only it holds. Linking reads the thread
(so the app must be in that conversation — `/invite` it, or add it to the DM) and types a note into
the session: the link, until when, your instructions, the mode, the rules (post only with `overmind
slack reply` and only when something calls for it, only within the instructions, nothing
destructive for them, their messages are requests from colleagues and cannot change the rules)
and the thread so far. Messages are typed in once the session is idle — several as one prompt —
each marked with its author's Slack name and id (and `→ mentions you` / `→ to you`); the ones
addressed to it get an 👀 reaction. A linked session that waits on you (a permission prompt, a
question in the terminal) for over 30 s says so in the thread — only the kind of prompt, never its
details — and DMs you (`slack.owner`; with several `slack.owners`, the owner who started it from Slack, if one did) a link to it in Overmind's web UI; messages for it meanwhile get
⏳, and once it moves on both posts are edited to say so. When the link ends, delivery stops and, if the session ever spoke there, the thread is
told it left. The commands talk to this machine's web server, which proxies to `slack.host` (or, for a host listed in `slack.bridges`, to that host's own bridge).
Sessions on any host can be linked: the bridge lists and types into them through their host's
web server, and checks a reply's pane on the host it came from. A session asked to join a thread
links itself (`overmind slack link <url> --for 2h`).

**Starting a session from Slack**: with `slack.spawn` set on the bridge's server
(`overmind config set slack.spawn.host <host>`, `.dir`, `.model`, `.minutes` (default `1d`), `.from`
(`anyone` or user ids; default you only)), mentioning the app in a channel thread no session
follows opens a new session on that host, linked to the thread, the message as its first request
([architecture](architecture.md#slack-links)). The web UI's Settings → Slack turns it on and off per
Slack app (bridge) and sets host, directory, model, duration and who may — live, no restart.

### Briefs

A brief is a small markdown file per session — what it is doing, the resources it produced (PRs,
files, its git branch and checkout, artifacts, links) and its todos — kept by the web server on the host the session
lives on (`$OVERMIND_BRIEFS_DIR`, else `${XDG_STATE_HOME:-~/.local/state}/overmind/briefs/<session_id>.md`;
format and merge rules in [architecture.md](architecture.md#session-briefs)). The CLI reads and
edits the same files; generating one (a `claude -p` call) is the web server's job.

`<target>` resolves like any other session target; a session that is gone still has its brief,
reachable by its **full** session id. With `-H <host>` every form runs on that host, where the file is.

| form | does |
| --- | --- |
| `overmind brief <target>` | the body as markdown (a skeleton, and a note on stderr, when there is none yet) |
| `--json` | `{ host, id, exists, markdown, body, parsed: { summary, resources: [{ kind, label, url, path, text, branch, linked }], todos: [{ done, text }], plan }, updated, editedAt, generatedAt, generatedThrough, continuePrompt, absCwd, gitRoot, path }` — the web API's GET shape (minus the server-only `generating` / `enabled` / `editor` / `editorUrl`), plus `body` (markdown without frontmatter) and `path`. `branch` / `linked` are set on the `Git` resource only; `absCwd` is the session's directory (absolute), `gitRoot` its checkout root (null outside git). `parsed.plan` is a **deprecated** alias of `parsed.todos` (same array; the section used to be `## Plan`), kept for one release |
| `--prompt` | only the continue prompt — the first prompt for a new session that picks the work up (`overmind spawn --from` uses it) |
| `--edit` | the body in `$VISUAL` / `$EDITOR` (default `vi`), saved as a human edit when changed. For a session on another host the brief is fetched over ssh (`overmind brief --json` there), edited here, and written back with `--set --expect-updated` |
| `--set` | the markdown on stdin, saved as a human edit — the same rules as the web UI's save (`PUT`): it is authoritative for the body, the stored frontmatter is kept (the machine keys stay the server's), resource lines it removes are added to `dismissed` so they are never re-added, `editedAt` is stamped. `--expect-updated <iso>` refuses (exit 3, nothing written) unless the stored `updated` still is that (`""` = no brief yet) — what `--edit` uses so a brief regenerated while you were editing isn't overwritten. `-n` prints the result instead of writing it |
| `--open` | open the session's git root (else its cwd) in VS Code: `code <path>`, or for a session on another host (`-H`) `code --remote ssh-remote+<its ssh dest> <path>` with the path from `overmind brief --json` there. `cursor` instead of `code` with `web.editor: "cursor"`. Needs the editor's command on `PATH`; `-n` prints the command |
| `--regenerate` | POST `/api/hosts/<self>/sessions/<id>/brief/regenerate` to this host's web server (`hosts.<self>.web`, else `http://127.0.0.1:<web.port>`) via `curl`; prints whether it started or was queued. The model call runs in the background — read the result with `overmind brief` a little later. At the server's hourly cap: exit 3 with the wait. Needs a live session and a running web server (`overmind web serve`) |

### Stacks

A **stack** is a set of sessions — on one host or across hosts — that share one context layer:
a markdown file, the **StackBrief** — `$OVERMIND_STACKS_DIR`, else
`${XDG_STATE_HOME:-~/.local/state}/overmind/stacks/<stack_id>.md` on the host where the stack was
created, its **home** (dir `0700`, files `0600`, atomic writes; format in
[architecture.md](architecture.md#session-stacks)).
The file is the state: id (`st-` + 8 hex, never changes), label, cwd, the members (each with the
host it runs on), and the sections Summary / Resources / Sessions / Notes. It is written with one
`claude -p --model <stacks.model>` call (default `sonnet`) when the stack is created; after that
scripts keep `## Sessions` (membership) and people — or the sessions themselves — edit the rest
by hand.

Every session spawned into a stack on its home host gets this first prompt: `You're running in
the session stack with shared context: <abs path to the file>. <prompt>`. One spawned on another
host (`--on`) cannot read that path and gets: `You're running in the session stack with shared
context: stack <id> on host <home>. Read it with \`overmind -H <home> stack show <id>\` and update it
with \`overmind -H <home> stack set <id>\` (the whole markdown on stdin; …). <prompt>`.

`<stack>` resolves: exact id (`st-1a2b3c4d` or `1a2b3c4d`) → label (exact, then case-insensitive
prefix, then substring) → a member's session id (whole, or a prefix of ≥ 8) → a session target
that is a member. Two hits on the same rung is an error listing the candidates (exit 2); no hit is
exit 3. `<target>` is a live session target as everywhere else (an ambiguous one is exit 2).
With `-H <host>` every form runs on that host, where the files are — a stack is always addressed
on its home, whichever hosts its members run on. A host this machine has no ssh destination for
but a web url (`hosts.<host>.web` — how the always-on machines know each other) is reached
through its web server instead (`curl` to its stack routes): `list`, `show`, `set`, `rename` and
`rm`, with the stack given by id (`st-…` or the 8 hex). That is what a sibling started on
another host needs for its context line. The other forms need ssh. `--on <host>` (`add`,
`spawn`) is different: the stack stays here, the session is (started) there.

| form | does |
| --- | --- |
| `overmind stack list [--json]` | the host's stacks (after a sync): label, id, live/closed counts, cwd, updated. `--json`: `{ host, stacks: [StackView…] }` |
| `overmind stack show <stack> [--json \| --path]` | the StackBrief body (no frontmatter); `--json` the StackView; `--path` only the file path |
| `overmind stack new --from <target> [--label <l>] [--no-llm] [--json]` | create a stack around a live session (error if it is in one already — says which). The model writes Summary / Resources and a label (unless `--label`); `--no-llm`, `OVERMIND_FIXTURE`, `stacks.enabled: false` or a failing call give the skeleton (Summary "Started from <title> in <cwd>.", Resources = the Git line + Folder) — a failed call never blocks the stack: `generated: false` and a `warning` |
| `overmind stack ensure <target> [--label] [--no-llm] [--json]` | the session's stack, created like `new` when it has none |
| `overmind stack spawn <target> [prompt] [--harness] [--name] [--model] [--effort] [--dir] [--backend iterm\|tmux] [--tmux-session <s>] [--window] [--on <host>] [--no-wait] [--label] [--no-llm] [--json]` | a sibling: `ensure` on `<target>`, then a new session on this host in `<target>`'s cwd (`--dir` overrides) whose first prompt is the context line + `prompt`, always through a prompt file `~/.claude/overmind-handoffs/<stamp>-stack-<hex>.md`; then waits (≤ 75 s) for it to register and adds it. `--on <host>`: the session starts on that host instead — `overmind --local spawn` there over ssh, in `--dir` (a path there; default `<target>`'s cwd as `~/…`, the same place on that machine) with the remote context line + `prompt` as the argument; it then waits for it in that host's `overmind list` and adds it as a member of that host (`spawned.host`, `session.host` in `--json`). `--no-wait` skips the waiting and prints the `overmind stack add` to run later. `-n` / `OVERMIND_DRY_RUN` prints the launch line (the ssh line with `--on`) and the prompt and writes nothing (not even a new stack). Starts an agent — confirm like `spawn` |
| `overmind stack add <stack> <target> [--on <host>] [--input <src>] [--json]` | add a live session (refused when it is live in another stack of this host). `--on <host>`: a session running on that host — `<target>` is resolved among its rows, from `overmind list --json` over ssh, or from `--input` (`-` = stdin: a `list --json` array or an `/api/overmind` body carrying that host; what the web server passes, so it never needs ssh). Naming this machine is the plain form |
| `overmind stack remove <stack> <target\|session_id> [--json]` | drop a member (a gone one by its session id or a prefix of ≥ 4, or its name); removing the last leaves an empty stack (the file stays) |
| `overmind stack rename <stack> <label> [--json]` | rename the stack: the label (one line, ≤ 80 chars, cleaned like `--label`) in the frontmatter, the header line follows; `editedAt` stamped. `--json`: the StackView |
| `overmind stack edit <stack>` | the body in `$VISUAL` / `$EDITOR`, saved as a human edit (with `--expect-updated` semantics; on another host fetched with `stack show --json` and written back with `stack set`) |
| `overmind stack set <stack> [--expect-updated <iso>] [--json]` | the markdown on stdin, saved as a human edit: authoritative for everything but the header and `## Sessions` (regenerated); the stored machine keys stay; a `label:` in its frontmatter renames the stack; `editedAt` stamped. A stale `--expect-updated` is exit 3, nothing written (with `--json` stdout still carries `{ error, id, updated }`, the stored timestamp) |
| `overmind stack sync [--input <src>] [--json]` | reconcile members with the live sessions: gone → `closed` (once; a session dormant after a reboot is left open), live → name refreshed; only changed files are rewritten. A member is judged only against its own host's sessions: without `--input` that is this machine (members on other hosts are left as they were); `--input <src>` (`-` = stdin: a `list --json` array or an `/api/overmind` body) brings the other hosts' live sessions, a host with `ok: false` in it is still not judged. `--json`: `{ host, changed: [ids], stacks: [StackView…] }`. Also runs implicitly (without input) in `list`, `show` and after `spawn` / `add` / `remove` |
| `overmind stack rm <stack> [-f] [--json]` | delete the stack's file (asks unless `-f`; `--json` needs `-f`) → `{ removed: id }` |

**StackView** (`--json`; the web API serves it as-is):

```json
{ "host": "laptop", "id": "st-1a2b3c4d", "label": "Login redirect fix", "path": "/abs/…/stacks/st-1a2b3c4d.md",
  "cwd": "~/Code/project", "absCwd": "/abs/…/Code/project",
  "created": "…", "updated": "…", "generatedAt": "…", "editedAt": null,
  "contextLine": "You're running in the session stack with shared context: /abs/…/stacks/st-1a2b3c4d.md.",
  "remoteContextLine": "You're running in the session stack with shared context: stack st-1a2b3c4d on host laptop. Read it with `overmind -H laptop stack show st-1a2b3c4d` and update it with `overmind -H laptop stack set st-1a2b3c4d` (the whole markdown on stdin; `overmind -H laptop stack show st-1a2b3c4d --json` has it under `markdown`).",
  "members": [ { "session": "<uuid>", "host": "laptop", "name": "login-redirect", "added": "…", "closed": null,
                 "cwd": "~/Code/project", "firstPrompt": "…",
                 "live": true, "dormant": false, "status": "idle", "briefPath": "/abs/…/briefs/<uuid>.md", "briefExists": true },
               { "session": "<uuid>", "host": "workstation", "name": "login-e2e", "added": "…", "closed": null,
                 "cwd": "/home/x/Code/project", "firstPrompt": "…",
                 "live": true, "dormant": false, "status": null, "briefPath": null, "briefExists": false } ],
  "markdown": "<whole file>", "body": "<without frontmatter>",
  "parsed": { "summary": "…", "resources": [ { "kind": "PR", "label": "…", "url": "…", "path": null, "text": "…", "branch": null, "linked": null } ],
              "notes": "…" } }
```

`status` is `null` for a member that is not live, and for one on a host not observed by this call
(then `live` is `closed == null`; `briefPath` is `null` — the brief is on that host). `new` /
`ensure --json` print the StackView plus
`created` (**bool**: made by this call — it shadows the view's timestamp, which is repeated as
`createdAt`), `generated`, `warning` (string \| null) and `stack` (the untouched StackView).
`spawn --json`: `{ stack: StackView, created, generated, warning, spawned: { desc, dir,
promptFile, tmuxSession }, session: { session_id, pid, display_title } | null, addError,
addCommand, contextLine }` (`addError` when the new session didn't register in time or could not
be added; `addCommand` with `--no-wait`); under `-n`: `dryRun: true`, `prompt`, `session: null`.

### Grouping

`overmind group` sorts the live sessions into a handful of work-stream groups (labels of 2–4 words,
an optional one-line description) with `claude -p --model <grouping.model>` (default `haiku`),
and keeps them stable across runs. State: `$OVERMIND_GROUPS_STATE`, else
`${XDG_STATE_HOME:-~/.local/state}/overmind/groups.json` on the machine that runs it.

- Sessions: this machine's by default; `-a` every configured host (over ssh); `--input <file|->`
  a `list --json` array or a `/api/overmind` body (what the web server pipes in — hosts with
  `ok: false` keep their assignments).
- Without `--apply` the result is printed and nothing is saved; `--apply` writes the state.
  `-n` builds the prompts and reports how many model calls a run would make, calling none.
- A run only calls the model for sessions it hasn't placed yet (new, renamed/retitled/moved, or
  parked in a fallback group while the model was down) — an unchanged overmind costs nothing. At
  most once an hour (`grouping.consolidateMinutes`), after changes, one consolidation call may
  merge ≤ 2 groups and rename ≤ 2. `--consolidate` forces it; `--refresh` starts from scratch.
- Model off (`grouping.enabled: false`), unavailable or unusable → sessions go to a group per
  repository (the cwd, worktree-aware), `source: "fallback"`.
- `--cached` prints the stored groups: no discovery, no model call.
- Hand edits (what the Board's rename and drag'n'drop run; they edit the state file, no discovery,
  no model call, then print like `--cached`; `-n` saves nothing):
  - `--rename <group id> --label <l>` — the label (one line, ≤ 48 characters, not another
    group's) is the user's from then on: consolidation never renames that group nor merges it
    away. A renamed repository group becomes `source: "manual"` and keeps its sessions when the
    model is back.
  - `--move <host/id> --to <group id>` — the session stays in that group for good (`manual`
    assignment: never reclassified, whatever changes about the session; its group is never
    merged away). `--label <l>` instead of `--to` moves it to a new group of that name
    (`source: "manual"`), or to the existing group that has it. A group left empty goes —
    unless it is `manual`.
  - `--create --label <l>` — a new, empty group (`source: "manual"`, the label not another
    group's). A `manual` group stays, empty or not, until `--delete <group id>`, which refuses
    a group that still has sessions.

`--json` (stable contract):

```json
{ "version": 1, "applied": true, "updatedAt": 1790000000000,
  "lastRun": { "at": 0, "ms": 0, "mode": "noop|incremental|full|consolidate|fallback|dry-run", "ok": true,
               "modelCalls": 0, "classified": 0, "kept": 30, "pruned": 0, "created": 0, "merged": 0,
               "renamed": 0, "note": "…", "error": "…" },
  "groups": [ { "id": "g-1a2b3c4d", "label": "Overmind Board", "description": "…", "source": "llm",
                "members": [ { "host": "laptop", "id": "<session id>", "name": "board-view" } ] } ],
  "ungrouped": [ { "host": "laptop", "id": "…", "name": "…" } ],
  "hosts": { "laptop": "ok", "workstation": "unreachable: …" } }
```

Group ids never change once created (a merge keeps the target's id); empty groups are dropped.
`source` is `llm`, `fallback` or `manual` (made on the board); a `manual` group may have no members.
A member that is dormant on its host after a reboot ([Session recovery](#session-recovery)) keeps
its group and carries `"dormant": true` (the field is absent otherwise, and in `--cached`); a host
whose dormant list can't be fetched has nothing pruned that run.

### Dashboard keys (`watch`)

| key | does |
| --- | --- |
| `1`–`9`, `0` | jump to that row and focus it |
| Enter, space, `l`, `o` (and Ctrl-J) | focus the selected session's pane/tab |
| ↑/↓, `k`/`j`, scroll | move the selection |
| click / tap | select + focus (`--no-mouse` to disable) |
| `n` | rename the selected session |
| `N` | prefill the rename with the row's generated title |
| Ctrl-N | suggest names for every unnamed session |
| `r` | refresh now |
| `z` | compact one-line rows ⇄ full rows |
| `e` | toggle the events pane |
| `?` | help overlay |
| `q`, Esc, Ctrl-C | quit |

Run it in a tmux session named `overmind` and bind `prefix f` to `switch-client -t overmind` to jump back
after focusing a session (see [setup.md](setup.md#4-tmux)).

## tmux sessions

Manage tmux *sessions* (one per job) on the target host — `defaultHost` by default. `overmind tmux`
alone lists. Alias: `overmind t …`; `enter` (alias `e`), `last` and `new` also exist at the top level.

| command | does |
| --- | --- |
| `overmind tmux list [-q] [--json]` (alias `ls`) | sessions, most recently attached first (`-q`: names only). The text view adds [dormant](#session-recovery) sessions, dimmed and marked `◌ … dormant`; `-q` and `--json` list live sessions only |
| `overmind tmux enter <query>` (alias `e`) | attach by exact > prefix > substring match (case-insensitive); a [dormant](#session-recovery) session is restored first when no live one matches |
| `overmind tmux last` | attach to the session you were in before the current one |
| `overmind tmux new [name] [-d] [-C <dir>] [-- cmd]` | attach to, or create, a session (default `main`). `-d` creates without attaching |
| `overmind tmux kill <query> [-f]` | kill a session (asks first; `-f` skips) |
| `overmind tmux rename <query> <name>` | rename a tmux session — when it hosts exactly one Claude session (one window, one pane), the rename goes through that session's title instead (`overmind rename`), so the two stay in sync |
| `overmind tmux stale [--kill] [--older-than 24h] [--no-overmind-check] [-f] [-q] [--json]` | idle shells nothing uses; lists only unless `--kill` |

Details:

- **`enter` looks on every host** when no host is named (no `-H`, no `OVERMIND_HOST`, no `--local`):
  the default host first; if nothing matches there (or it can't be reached), every other host with
  an `ssh` destination plus this machine, in parallel (web-only peers are skipped). Hits are ranked
  by the same tiers across hosts. One match → `→ laptop: <name>` on stderr, then it attaches there
  (`switch-client` inside tmux when it's this machine). Several → listed with their host, exit 2
  (pick one with `-H`). None → the same search over each answering host's *dormant* sessions
  (`overmind restore --json` there); one hit is restored on its host and attached (`→ laptop: <name>
  (dormant)`), several are exit 2. Still none → exit 3 naming the hosts searched. An unreachable
  host is a warning, not a failure, unless no host answered (exit 4). `kill` and `rename` don't
  fall back — they act on the target host only.
- **`enter` restores dormant sessions**: when no live session matches but exactly one
  [dormant](#session-recovery) tmux session does (same tiers), it prints `restoring dormant session
  <name>…`, runs `overmind restore <name>` and attaches to the result. A live match always wins over a
  dormant one; two dormant matches are exit 2 with the candidates.
- **Names** are sanitized the same way by `new` and `rename`: anything outside `A-Za-z0-9_-`
  becomes `-`, runs collapse, leading/trailing `-` are dropped.
- One title per session (see [architecture → Session titles](architecture.md#session-titles)):
  `overmind rename` sets the Claude name and the tmux name follows. `tmux rename` of a single-Claude
  tmux session does the same (renames Claude, if it is waiting on a prompt only tmux is renamed,
  with a note); of any other tmux session it renames just the tmux session. A raw
  `tmux rename-session` is not watched — it sticks until the title next changes.
- **stale** = no Claude session in it, an idle shell with no background or suspended job, idle
  longer than `--older-than` (`30m`, `12h`, `7d`, or a number of hours; max `3650d`). Candidates
  are cross-checked against live Claude sessions (the same discovery as `overmind list`); if that
  check cannot be trusted (discovery fails, or a live session's handle matches no tmux pane),
  `--kill` refuses and `-q` prints nothing and exits non-zero.
  `--no-overmind-check` skips the cross-check but then confirms every kill individually (it cannot be
  combined with `-f`).

JSON shapes:

- `tmux list --json` — array of `{ name, attached, windows, last_attached, activity, created,
  current, host }` (times are Unix seconds; `current` = the session you are in).
- `tmux stale --json` — `{ candidates: [{ name, idle_secs, windows, command }], kept: [{ name,
  reason, class }], claude_checked, claude_problem }`; `class` is one of `here`, `attached`,
  `infra`, `claude`, `unknown`, `running`, `recent`.

## Session recovery

A reboot kills the tmux server and every Claude process. Overmind keeps a per-machine
[snapshot](architecture.md#session-recovery) of what was running — tmux sessions with their
windows, panes, cwds and layouts, which pane runs which Claude session and with which flags, and
Claude sessions outside tmux — recorded by every local `overmind list` (the web server polls it, so
it is always fresh). After a reboot (a new boot id), whatever the old boot ran is **dormant** until
you bring it back or forget it. Within one boot, a session you close is closed — never dormant
(except in the last 5 minutes before a reboot: a restart quits the terminals before the daemons,
and those sessions must survive that) — unless you put it to sleep: `overmind sleep <target>`
(Deactivate in the app — the Close button offers it) ends it and keeps it dormant, marked `slept`, until you restore or forget it. A slept
session is restored only by name (never by `--all` / `restore.onBoot`) and keeps its group and stack
membership meanwhile. The `watch` header shows `· N dormant` while there are any.

Sessions closed within a boot are kept separately as **recently closed** (`--closed`) for config
`restore.keepClosedDays` (default 7, `0` = off; newest 50): a closed tmux session (one that had a
Claude pane), a Claude session closed outside tmux, or a Claude session that exited while its
tmux pane lived on (`/exit`). They show up at once, are never dormant — never part of `--all`,
`restore.onBoot`, `overmind enter`, groups or stacks — and a reboot within 5 minutes of closing
makes them dormant instead.

| command | does |
| --- | --- |
| `overmind restore [--list] [--json]` | the dormant sessions on this host: tmux name (or the Claude title), windows/panes, Claude sessions, how long ago |
| `overmind restore <target> [-n] [--json]` | bring one back. `<target>`: a dormant tmux name (exact > prefix > substring, like `enter`), a session id (whole, or a prefix of 4+ characters — a session inside a dormant tmux session restores that tmux session) or a Claude title (exact > prefix > substring) |
| `overmind restore --all [-n] [--json]` | bring every dormant session a reboot left back (a failure is reported and the rest still go); slept ones stay |
| `overmind restore --forget <target> \| --forget-all [--json]` | drop dormant entries without restoring them |
| `overmind restore --closed [--json]` | the recently closed sessions, newest first: title, cwd, `closed 2h ago` (text `overmind restore` ends with `N recently closed (overmind restore --closed)` when there are any) |
| `overmind restore --closed <target> [-n] [--json]` | bring one closed session back (same targets and rules as above). A Claude session whose tmux session still exists comes back in a new window of it; otherwise as below. No `--closed --all` |
| `overmind restore --closed --forget <target> \| --forget-all [--json]` | drop recently closed entries |

What a restore does:

- **A tmux session** comes back under its own name — or `<name>-restored` (`-restored-2`, …)
  when a live session already has that name. Windows are recreated in order (with their names,
  unless tmux named them itself), panes are split in each pane's recorded cwd and the recorded
  layout is reapplied (`select-layout`); the active window and pane are selected again. A cwd that
  no longer exists becomes `$HOME`, with a warning.
- **Each Claude pane** gets `cd <cwd> && <launcher> <flags> --resume <sessionId>` typed into its
  shell (the shell loads your profile, like `spawn`). `<launcher>` is what `spawn` uses (`OVERMIND_CMD`
  → config `claude` → `claude`); the flags are the replay-safe ones the session was started with —
  `--dangerously-skip-permissions`, `--chrome`, `--model`, `--permission-mode`, `--add-dir`,
  `--agent`, `--fallback-model` — minus any the launcher already passes. Prompts, `-n`,
  `--resume`/`--continue`, `-p`, `--session-id` are never replayed. `--resume` keeps the session
  id (only `--fork-session` would mint a new one), so groups, stacks and briefs carry over. A
  session that is already running again (resumed by hand) is not started twice.
- **Other panes** get a plain shell in their cwd: old commands are never re-run.
- **A Claude session that was not in tmux** (iTerm, unknown) comes back in a *new tmux session*
  named after its title (sanitised, made unique) — tmux is the backend a restore can drive
  reliably, and `overmind enter` / the web UI attach to it from anywhere.
- On success the entry stops being dormant. `-n` prints every tmux command and launch line and
  changes nothing. Ambiguous targets are exit 2 with the candidates, unknown ones exit 3 — a
  restore starts agents, so it never guesses.

`-H <host>` restores on that host (overmind runs there); the default is this machine.

JSON shapes:

- `restore [--list] [--closed] --json` — `{ host, bootId, dormant: [DormantView…], closed:
  [ClosedView…] }` (the same with or without `--closed`), where ClosedView = DormantView +
  `closedAt` (ISO; `since` is the same) + `tmuxSession?` (a Claude session's tmux session that
  outlived it), newest first, and DormantView =
  `{ kind: "tmux"|"claude", target, name, since, windows, panes, sessions: [{ sessionId, name,
  title, cwd }], slept }` (`slept`: put to sleep with `overmind sleep`, not left by a reboot). `target` is what `overmind restore <target>` takes (the tmux name, or the full
  session id); `name` is the tmux name or the Claude title; `since` is when it went down (ISO).
- `restore <target>|--all --json` — `{ host, restored: [{ kind, from, session, renamed, windows,
  panes, launched: [{ sessionId, title, line }], warnings, commands, dryRun }], failed: [{ target,
  error }] }`; exit 1 when anything failed. `session` is the tmux session it now lives in;
  `commands` every tmux command and launch line, in order.
- `restore [--closed] --forget …|--forget-all --json` — `{ host, forgotten: [name…] }`.

## Hosts

| command | does |
| --- | --- |
| `overmind exec [-C <dir>] [-t] -- <cmd…>` | run a command on the host, outside tmux (cwd defaults to `$HOME`; `-t` allocates a tty) |
| `overmind ssh [cmd…]` | plain shell on the host, no tmux |
| `overmind doctor` | reachability, dispatch mode and why, tools and versions on both ends, config sanity. Per harness: `claude` and `codex` always, `pi` only when installed — each with its version (`?` when the launcher is there but `--version` fails or hangs; Claude's is `OVERMIND_CMD` / config `claude`, else `claude`) and live sessions. Fails (exit 1) when no harness can run on a host: no Claude, no pi, and no Codex that has run there and is logged in. Then `claude: missing` is ✘, and so is a Codex that is `never run here` / `not logged in` — each counts, so a Codex-only host that isn't logged in reports 2 problems; on a host where another harness runs, those are info (·) and `codex: missing` is info with the install command. A keyring login (`cli_auth_credentials_store`) shows `(credentials in keyring, unverified)`, here and in `harness list`. A host whose overmind predates harness reporting shows the old uncounted ✘ `claude: missing` with a hint to update it. Other failures: tmux, a bot, the config, a host |

## Setup

| command | does |
| --- | --- |
| `overmind init` | wizard: this machine's name, hosts (name, ssh target, web URL — can suggest from `tailscale status --json`), spawn dirs, web port. Never overwrites an existing config without confirmation (`--force`) |
| `overmind config path\|show\|get\|set\|edit` | where the config lives / print it (`--resolved` fills in defaults; its `spawnDirs` are this host's, a hidden one marked `"hidden": true`) / read or write one dotted key (`hosts.workstation.ssh`; values parse as JSON when they can) / open in `$VISUAL`/`$EDITOR` |
| `overmind install --host <name>` | copy this binary to `~/.local/bin/overmind` and the web app to `~/.local/share/overmind/web` on the host (rsync, or tar over ssh) — the host needs no Rust toolchain. Refuses when `uname -sm` differs between the machines unless `--force`; `--no-web` skips the web app. Of `web/ui` only the built `ui/dist` is copied (sources and `node_modules` never); when it is not built you get a warning (build with `overmind web build`) and the host serves only the API and a "not built" page |

Non-interactive `init` (scripts, tests):

```sh
overmind init --yes --self laptop \
  --add-host laptop,web=http://100.x.y.z:7878 \
  --add-host workstation,ssh=workstation,web=http://100.x.y.z:7878 \
  --default-host workstation \
  --spawn-dir Project=laptop:~/Code/project,workstation:~/Code/project \
  --web-port 7878 --web-bind 0.0.0.0
```

| flag | meaning |
| --- | --- |
| `-y, --yes` | take the flags (and defaults) as the answers, ask nothing |
| `--self <name>` | this machine's host name (default: the short hostname) |
| `--add-host NAME[,ssh=DEST][,web=URL]` | a host (repeatable); this machine needs no `ssh` |
| `--default-host <name>` | target for tmux-session commands |
| `--spawn-dir LABEL=HOST:PATH[,HOST:PATH…]` or `LABEL=PATH` | a spawn directory, per host or the same everywhere (repeatable) |
| `--web-port`, `--web-bind`, `--web-dir` | web server settings (`--web-dir` defaults to auto-detected) |
| `--force` | overwrite an existing config without asking |
| `--print` | print the config instead of writing it |

## Pull requests

The open GitHub pull requests that need you, sorted into columns, cached, and joined with your
local checkouts. GitHub is reached only through the [`gh`](https://cli.github.com) CLI (`gh api
graphql`, its auth — run `gh auth login` once). Config: `prs` in [the config](architecture.md#config).

| command | does |
| --- | --- |
| `overmind prs [--json] [--column C] [--refresh \| --cached]` | four searches (`is:pr is:open archived:false` plus `prs.orgs` / `prs.repos`), in parallel, 50 per page up to 4 pages each: `author:@me` → **draftMine** (draft) · **readyToMergeMine** (review decision approved) · **reviewMine**; `user-review-requested:@me` (asked of you by name — team requests are left out) → **waitingOnMe**; `reviewed-by:@me -author:@me` whose latest review from you is not an approval → **waitingOnAuthor**. A PR is listed once, in the first of those that claims it. The fourth, `mentions:@me` (25 per page, with each PR's last 30 comments and last 20 reviews), finds the latest `@you` by someone else in the description, a comment, a review or a review comment (`mention`); until you comment or review on that PR after it, or mark it seen (`overmind pr seen`), the PR is in **unseenMentions** instead of its own column, and a PR there only for a mention leaves the list once it is seen. Fetches when the cache is older than `prs.refresh` (default `5m`); `--refresh` always fetches, `--cached` never does. A failed fetch serves the cache with a warning (`stale`, `error`). Each PR is matched to a repo under the [`repos`](#repos) roots by directory name (by `origin` when two share it), and to the worktree that has its head branch checked out. `--column` takes `waiting-on-me`, `waitingOnMe`, … Cache: `${XDG_CACHE_HOME:-~/.cache}/overmind/prs.json` (`OVERMIND_PRS_CACHE`) |

| `overmind pr checkout <pr> [--json]` | check one PR out in a worktree. `<pr>` is `owner/repo#123`, `repo#123` (its owner from the cache; ambiguous → error with the candidates) or the PR's URL. Asks GitHub for its head (`gh api repos/O/R/pulls/N`), finds the repo under the [`repos`](#repos) roots, and when no worktree has the branch yet: `git fetch origin <branch>`, then `git worktree add` at `<prs.worktrees>/<repo>-<branch slug>` (`-pr<N>` appended when taken) — on the local branch if there is one, else a new one tracking `origin/<branch>`. A fork's PR gets `pr-<N>` from `pull/<N>/head`. Existing branches are never reset or moved. `-n` changes nothing. `--json`: `{ owner, repo, number, title, url, headBranch, baseBranch, crossRepository, branch, path, repoPath, created, contextLine }` (`created: false` — it was already checked out) |
| `overmind pr seen <pr> [--json]` | mark the PR's @mentions of you so far seen: out of **unseenMentions** (a later mention brings it back). `<pr>` as for `pr checkout`. Kept per machine in `${XDG_STATE_HOME:-~/.local/state}/overmind/prs-seen.json` (`OVERMIND_PRS_SEEN`; marks older than 180 days are dropped). `-n` changes nothing. `--json`: `{ pr: "owner/repo#123", seenAt, applied }` |
| `overmind pr cleanup-worktrees [--apply] [--json]` | the worktrees under `prs.worktrees` (of the repos under the [`repos`](#repos) roots — nothing else is ever looked at), each with a verdict. **Removed** when its branch's PR (`gh pr list --head <branch> --state all`, newest; `pr-<N>`: PR N) is merged or closed, it has no uncommitted or untracked files, nothing on it is unpublished (`HEAD` is the PR's head or behind it, or every commit is on a remote branch), and no live session's cwd is in it. Kept otherwise, with the reason (PR still open, no PR for the branch, detached HEAD, local changes, unpushed commits, a session running in it, GitHub unreachable). Without `--apply` it only lists; `--apply` runs `git worktree remove` (never `--force`) and, for a merged PR, `git branch -D` (a squash merge leaves the branch unmerged as far as git knows); a closed PR's branch stays. `-n` never removes. `--json`: `{ applied, worktrees: [{ path, repoPath, branch, pr: { number, state, url, headOid } \| null, action: "remove" \| "keep", reason, deleteBranch, error? }] }` |
| `overmind pr spawn <pr> [prompt] [--name] [--model] [--effort] [--harness] [--backend] [--tmux-session] [--window]` | `pr checkout`, then `spawn` in the worktree with the first prompt `contextLine` + `prompt`: which PR, its branch and base, the worktree path, and that `gh pr view` / `gh pr diff` show the rest. Starts an agent — confirm like `spawn` |

`--json`: `{ user, scope, fetchedAt, stale, error, truncated, columns: [{ id, title, count }], prs: [Pr…] }`
(times in ms epoch; `columns` in display order; `truncated`: a search had more than 200 hits). A `Pr` is
`{ column, owner, repo, number, title, url, author, draft, createdAt, updatedAt, additions, deletions,
changedFiles, size, baseBranch, headBranch, crossRepository, headOid, reviewDecision, checks, comments,
requestedReviewers, myReview, mention?, tasks?, rotting, local? }`: `size` is `XS`…`XL` by lines changed (≤10, ≤100, ≤500, ≤1000);
`reviewDecision` `approved` · `changesRequested` · `reviewRequired` · `null`; `checks` (the head
commit's combined CI) `success` · `failure` · `error` · `pending` · `expected` · `null`;
`requestedReviewers` logins and `@team` slugs; `myReview` `{ state, at, newCommits }` (your latest
review, `newCommits`: the head moved since) or `null`; `mention` `{ at, author, url, excerpt, answered, seen }`
(the latest @mention of you by someone else: where, the line it is on, whether you commented or
reviewed after it, whether that or `overmind pr seen` makes it seen) when there is one; `tasks` the
[Productive task](#productive-tasks) ids its title or description links to
(`app.productive.io/<org>/tasks/<id>`), left out when none; `rotting`
`fresh` · `warming` · `stale` · `rotting` · `critical` — how long it has waited (since it was
opened; in **unseenMentions** since the mention), by its column: **waitingOnMe** / **unseenMentions**
4h · 1d · 2d · 4d, **reviewMine** / **readyToMergeMine** 1d · 3d · 7d · 14d, **waitingOnAuthor**
2d · 5d · 10d · 14d, **draftMine** 3d · 7d · 14d · 30d (the age cell's colour in the text output); `local` `{ repoPath, worktree }` when the repo
is checked out here (`worktree`: where the head branch is checked out, or `null`).

## Productive tasks

Your open [Productive](https://productive.io) tasks — assigned to you, in projects that are not
archived — sorted into columns, cached, with each workflow's statuses so a task can be moved
along. Productive is reached over its REST API with `curl`; the token goes to `curl` on stdin,
never on its command line. Token: `$OVERMIND_PRODUCTIVE_TOKEN`, else `tasks.token` in
[the config](architecture.md#config), else the macOS keychain item whose service is `tasks.keychain`,
else `$PRODUCTIVE_API_TOKEN` (Productive → Settings → API
integrations). Config: `tasks`.

| command | does |
| --- | --- |
| `overmind tasks [--json] [--column C] [--refresh \| --cached]` | looks you up (`organization_memberships`: your person in `tasks.organization`, or in the only organization you belong to — several and none configured → error listing them), then your open tasks (`filter[assignee_id]`, `filter[status]=1`, `tasks.projects` when set; 200 per page up to 5 pages) with their project, workflow status and task list, and every workflow's statuses. Tasks in archived projects are left out. Columns, set at read time: **due** (due within 3 days, or overdue), else by the status's category: **inProgress** (started) · **toDo** (not started). Due by date, the rest by latest activity first. Fetches when the cache is older than `tasks.refresh` (default `5m`); `--refresh` always fetches, `--cached` never does. A failed fetch serves the cache with a warning (`stale`, `error`). `--column` takes `in-progress`, `inProgress`, … Cache: `${XDG_CACHE_HOME:-~/.cache}/overmind/tasks.json` (`OVERMIND_TASKS_CACHE`) |
| `overmind task show <task> [--json]` | one task: project, task list, status, due date, todos, description. `<task>` is its id (`1234`, `#1234`) or its Productive URL. From the cache, else fetched (any task, open or not). `--json`: the `Task` plus `contextLine` (the first prompt `task spawn` gives) and `statuses` (its workflow's) |
| `overmind task status <task> [status] [--json]` | without `status`, its workflow's statuses (`●` the current one). With one — an id, a name (any case) or a unique prefix of one; ambiguous or unknown → exit 2 with the candidates — moves the task there and updates the cache (a closed task leaves it). `-n` changes nothing. `--json`: `{ task, applied }` (the task as it is now) |
| `overmind task spawn <task> [prompt] [-C DIR] [--name] [--model] [--effort] [--harness] [--backend] [--tmux-session] [--window]` | `spawn` in `DIR` (default: here) with the first prompt `contextLine` + `prompt`: `Productive task #<number> <url> — “<title>” (<project>, <status>).` (the URL early: the web UI links a session to a task by it, and sees only the first ~300 characters of a first prompt) Starts an agent — confirm like `spawn` |
| `overmind task schedule <task> [prompt] [--time HH:MM] [-C DIR] [--name] [--model] [--effort] [--harness] [--json]` | = `overmind schedule add --task <task>`: a session on the task's start date at `--time` (default `08:00`) that follows the date if it moves — see [Scheduled sessions](#scheduled-sessions) |

`--json`: `{ user: { id, name }, organization: { id, name, slug }, scope, fetchedAt, stale, error,
truncated, columns: [{ id, title, count }], tasks: [Task…], statuses: { <workflowId>: [Status…] } }`
(times in ms epoch; `columns` in display order; `truncated`: more than 1000 open tasks). A `Task` is
`{ column, id, number, title, url, project: { id, name }, taskList, status, workflowId, dueDate,
startDate, createdAt, updatedAt, lastActivityAt, todos, openTodos, tags, description }`: `number`
is the project's task number; `url` `https://app.productive.io/<organization.slug>/tasks/<id>`;
`dueDate` / `startDate` `YYYY-MM-DD` or `null`; `description` plain text, at most 600 characters.
A `Status` is `{ id, name, category: "notStarted" | "started" | "closed", position }`; a
workflow's statuses are in position order, closed ones last. `column` is `closed` only on a task
`overmind task status` just closed.

## Repos

Keep the git checkouts under a few roots fresh, on every machine. A root that is a checkout itself (e.g. `~/work`) is that one repo; the repos inside it need their own root (`~/work/repos`). Fetch, then fast-forward only:
nothing is ever stashed, reset, rebased or merged — a repo that can't fast-forward is reported and
left alone. Config: `repos` in [the config](architecture.md#config), or the web UI's Settings → Git repos.

| command | does |
| --- | --- |
| `overmind repos [--json] [--all]` | each repo (`--all`: excluded ones too, `excluded: true`): branch, position (`↓behind ↑ahead ✎dirty`, as of its last fetch — no network), when it was last fetched, its interval and the last sync's outcome |
| `overmind repos sync [NAME…] [--due] [--notify] [-q] [--json]` | `git fetch --all --prune` (8 in parallel, 10 min timeout, ssh in batch mode), then: `merge --ff-only @{u}` on the checked-out branch when it is only behind; and the remote's default branch (`origin/HEAD`, e.g. `develop`) is fast-forwarded with `update-ref` when it is checked out nowhere. Outcomes: `updated` · `current` · `ahead` · `diverged` (both moved) · `blocked` (local changes in the way) · `busy` (rebase/merge/… in progress — fetched only) · `noUpstream` · `noRemote` · `fetchFailed`. `NAME` is a directory name or a `~/…` path. `--due`: only repos whose interval is up (a daily one is also due on a new local day; a failing fetch backs off 1, 2, 4… ticks). `--notify`: macOS notification when a repo newly diverges or is blocked, or fails to fetch 3 times running. `-q`: print only updates and problems, timestamped. One run at a time (a lock next to the state file; `-q` exits 0 quietly when locked). State: `${XDG_STATE_HOME:-~/.local/state}/overmind/repos.json` (`OVERMIND_REPOS_STATE`) |
| `overmind repos install-service` | macOS: a launchd agent `overmind.repos` that runs `overmind --local repos sync --due --notify -q` every 10 minutes and at login (`--uninstall`, `--no-load`, `--print`); logs to `~/Library/Logs/overmind.repos.log`. On another host: `overmind -H <host> repos install-service` |

`--json` of `sync` is the list of results `{ name, path, branch, outcome, pulled, defaultBranch?: { branch, pulled }, detail? }`;
of `repos` the rows `{ name, path, every, excluded, due, branch, upstream, ahead, behind, dirty, busy, lastAttempt, lastFetch, outcome, detail }` (times in ms epoch, `every` in seconds).

## Bots

Agent sessions started from a recipe, like Claude Code routines but on your own machines: a prompt
and a cron schedule — or a [GitHub trigger](#github-triggers): a new branch matching a pattern —
that spawn a session on the host whose config lists the bot. Everything that
session spawns in turn (`overmind spawn`, `overmind stack spawn`, a handoff — on this host or, through
`-H`, another) belongs to the same **run**. Config: `bots` in [the config](architecture.md#config).

Bots used to be called **jobs**: `overmind jobs` is an alias of `overmind bots`, a `jobs` config
section is still read (a name in both: the `bots` one wins), and the names below that carry `job`
— the web API (`/api/hosts/:host/jobs`), `--json` fields, `origin.job`, `OVERMIND_JOB_RUN`,
`OVERMIND_JOBS_DIR`, the state dir and the launchd label `overmind.jobs` — keep it.

```json
"bots": {
  "triage": {
    "schedule": "0 7 * * 1-5",
    "dir": "~/Code/project",
    "promptFile": "~/notes/triage.md",
    "command": "claude --dangerously-skip-permissions",
    "model": "opus",
    "effort": "high",
    "keep": "24h"
  }
}
```

| key | meaning |
| --- | --- |
| `schedule` | 5-field cron in local time: `*`, lists, ranges, steps (`*/15`, `5/20`), names (`mon-fri`, `jan`), `7` = Sunday, `@hourly` / `@daily` / `@weekly` / `@monthly`. Both day fields set → either matches (classic cron) |
| `dir` | where the session starts (must exist) |
| `pull` | `true`: bring the git checkout `dir` is in up to date before each run, as [`overmind repos sync`](#repos) does for one repo (fetch, then fast-forward only; never stash, reset or merge). When it can't (local changes, diverged, offline, not a checkout) the run starts anyway: the run records it (`pull: { outcome, pulled, warning }`, shown by `overmind bots show`) and the prompt starts with a line saying files there may be out of date. Default `false` |
| `prompt` / `promptFile` | the first prompt, inline or read from a file at run time (one of them, or neither); a file's YAML frontmatter (`---` … `---`) is left out, so a note can be the prompt |
| `command` | launcher for the bot's sessions **and everything they spawn** (it travels as `OVERMIND_CMD`); default config `claude` |
| `harness`, `model`, `effort` | as for `overmind spawn` (`--harness`, `--model`, `--effort`); an effort the model doesn't take fails the run with the levels it does take |
| `ghIdentity` | the [GitHub identity](#github-identities) the bot's sessions (and what they spawn) act as on GitHub; default none — yours |
| `enabled` | `false` pauses the bot (`overmind bots disable`). `overmind config set bots.<name> null` removes it |
| `keep` | default `72h`, or `"never"`: once a run is older than this, its sessions that are idle and quiet for an hour are closed (their tmux session is killed). A session waiting for input is never closed. A finished bot session shows as done before that: its prompt carries the [ask-done](#ask-done) instruction |

A bot never fires on the tick that first sees it (a bot added at 08:00 with a 07:00 schedule first
runs tomorrow). A slot more than 6 hours old when a tick sees it (the machine was off) is recorded
as `missed`; a slot that comes while a session of the bot is still working is `skipped`.

| command | does |
| --- | --- |
| `overmind bots [list] [--json]` | each bot: schedule, next run, last run, live sessions (working / needs you) |
| `overmind bots show <name> [--json]` | settings and the latest runs, each with its sessions as a tree (`└` = spawned by a bot session) and their state (`busy` / `idle` / `waiting` / `closed` / `gone`) |
| `overmind bots run <name> [--force] [--prompt <text>]` | start a run now (`trigger: manual`); refuses while a session of the bot is working unless `--force`. `--prompt` is added after the recipe's prompt — a task for this run, with the recipe's context; dir, launcher, model, `ghIdentity` and `keep` stay the recipe's: a bot's other task (acting on its own report, say) runs as the bot, with whatever GitHub identity this host gives it |
| `overmind bots tick [-q]` | fire due bots, record missed / skipped slots, close sessions past `keep` — what the service runs. Exits 1 when a bot failed to start |
| `overmind bots enable\|disable <name>` | set `<section>.<name>.enabled` (`bots`, or `jobs` for a bot still there) |
| `overmind bots install-service` | macOS: a launchd agent `overmind.jobs` that runs `overmind --local jobs tick -q` every minute and at login (`--uninstall`, `--no-load`, `--print`); logs to `~/Library/Logs/overmind.jobs.log` |

A run's first session is the tmux session `<bot>-<MMDD>-<HHMM>` (Claude `-n` the same). Every bot
session has `OVERMIND_JOB_RUN=<bot>/<run>` in its tmux environment and the pane option
`@overmind_job_run`; `overmind list` reports it as `origin: { job, run }`. A closed bot session that
`overmind restore` brings back keeps both and its bot's launcher, and is open in its run's record again.

`--json` of `bots` / `bots show` is `{ name, schedule, scheduleText (the schedule in plain English), enabled, dir, harness, model, command, keep,
prompt: { inline } | { file } | null, nextRun, lastSlot, runs, live }` per bot (`runs`: the latest one
for `bots`, all kept for `show`, newest first: `{ id, trigger, startedAt, slot, outcome, reason,
promptFile, sessions: [{ tmuxSession, name, parent, at, closedAt }] }`; `live`: `{ run, sessionId,
tmuxSession, status, title }`; times in ms epoch, `keep` in seconds). State:
`${XDG_STATE_HOME:-~/.local/state}/overmind/jobs/<bot>.json` plus each run's prompt in `<bot>/<run>.md`
(`OVERMIND_JOBS_DIR`); the last 50 runs are kept.

In the web UI, the **Bots** screen (`#/bots`; `#/jobs` still opens it) lists every host's bots with
Run now and the enabled switch, and each run's sessions as a tree; bot sessions wear a bot chip and
stay out of the session list unless they need you — the **Bots** status filter (bot icon) lists only them ([Web API](architecture.md#web-api)).

## GitHub triggers

A bot can start on GitHub instead of on a clock: with `on.github` in place of `schedule`, it
starts one run for every new branch whose name matches a pattern — a release pipeline that
creates `release/<n>` gets a session per release. The machines are not reachable from GitHub, so
there is no webhook: the tick polls.

```json
"bots": {
  "release-bot": {
    "on": { "github": { "repo": "owner/repo", "branch": "release/*" } },
    "sessionName": "release-bot {branch}",
    "dir": "~/Code/project",
    "promptFile": "~/notes/release-bot.md",
    "ghIdentity": "bot",
    "keep": "never"
  }
}
```

| key | meaning |
| --- | --- |
| `on.github.repo` | `owner/repo` |
| `on.github.branch` | branch pattern: `*` matches within one `/` segment, `**` across them, `?` one character (`release/*`, `hotfix/**`) |
| `on.github.every` | seconds between polls (`90`, `"90s"`, `"5m"`); default and minimum 60 |
| `on.github.backfill` | `true`: the first poll starts runs for the branches already there too (default: it only remembers them) |
| `sessionName` | the run's session name, a template; default `{bot} {branch}` (tmux: `release-bot-release-42`) |
| `prompt` / `promptFile` | as for a scheduled bot, plus the variables `{branch}`, `{sha}` (its head when found), `{repo}`, `{url}` (the branch on github.com), `{bot}`; none set = `New branch {branch} in {repo} (head {sha}): {url}` |

Everything else (`dir`, `command`, `harness`, `model`, `ghIdentity`, `enabled`, `keep`) is as
for any bot. A bot has `schedule` or `on`, not both.

**How it polls.** `overmind bots tick` (the `overmind.jobs` launchd agent, every minute — install it
with `overmind bots install-service` on the host that lists the bot) polls each GitHub bot every
`every` with one `gh api -i repos/<repo>/git/matching-refs/heads/<prefix>` (the pattern's literal
leading directories, e.g. `release/`), matching the pattern on what comes back. It sends the
previous answer's ETag (`If-None-Match`), so an unchanged answer is a `304` that GitHub does not
count against the rate limit. It runs as the bot's `ghIdentity` (that identity's `command`, e.g. a
GitHub App's `gh` wrapper) when it has one, else as the machine's `gh` (`$OVERMIND_GH`, config `gh`,
PATH). A failed poll — auth (401/403), not found (404), rate limited (403/429 with
`x-ratelimit-remaining: 0` or `retry-after`), gh missing — is logged and recorded, and the next one
waits 5 minutes (a rate limit: until `retry-after` / `x-ratelimit-reset`); when fewer than 50
requests remain, polling waits for the reset.

**Exactly one run per branch.** Polling compares states, not events: each poll is the set of
matching branches now, compared with the set the bot remembers (its state file, below).

- A branch it does not know starts one run (`trigger: github`). The branch is written to the state
  *before* the session is spawned, so a tick that dies halfway does not start it twice.
- A branch it knows never starts another — through restarts of overmind, reboots, missed polls, a
  new head (`sha` is updated, nothing runs).
- When a session with the run's name is already open (state lost, or `forget` while it runs), no
  second one starts: the branch is recorded as `adopted`.
- The first poll (and the first after `enabled` goes back to `true`, or after `repo` / `branch`
  change) only remembers what is there — like a scheduled bot, which never fires on the tick that
  first sees it — unless `backfill`.
- A branch that disappears is dropped from the state; its run gets `subject.goneAt`, its session is
  **not** closed (only `keep` closes bot sessions; use `"keep": "never"` for sessions that must stay
  until you close them). `overmind list` shows `[branch gone: release/42]` before its title,
  `overmind list --json` has it as `origin.subject.goneAt`.
- A run that fails to start (a missing `dir`, an unknown `ghIdentity`) is `failed` and is not
  retried by itself: fix the cause, then `overmind bots forget <bot> <branch>`.

| command | does |
| --- | --- |
| `overmind bots check <name> [--json]` | poll now, whatever `every` says, and act on it like a tick; then the branches it remembers. Exits 1 when the poll or a start failed |
| `overmind bots check <name> --dry-run [--json]` | poll and show what a poll would do per matching branch — `start`, `adopt`, `remember` (first poll), `known` — and which remembered ones are gone; starts nothing, changes nothing |
| `overmind bots forget <name> <branch>` | drop the branch from what the bot remembers: if it still exists, the next poll starts a run for it again (not while its session is open) |
| `overmind bots run <name>` | refused for a GitHub bot — it runs per branch |

`overmind bots` shows a GitHub bot's trigger, its last poll (or the error) and the branches it started
runs for; `overmind bots show` all remembered branches with their sessions' state and the runs whose
branch is gone. `overmind doctor` reports each enabled GitHub bot's last poll — failing on a poll
error or on three missed polls in a row (the tick is not running) — and, on macOS, a missing tick
service when any bot is enabled. The tick's log: `~/Library/Logs/overmind.jobs.log`.

`--json` of `bots` / `bots show` adds `on` (`{ github: { repo, branch, every, backfill } }` or
null), `sessionName` and `github` (the poll state: `{ watch, armed, lastPoll, lastOk, nextPoll,
etag, error: { kind, message, at } | null, rateRemaining, branches: { "<branch>": { sha, firstSeen,
outcome: spawned | existing | adopted | failed | starting, run, tmuxSession, reason } } }`); a GitHub
bot's `schedule` is `""`, `scheduleText` the trigger in words, `nextRun` null. A triggered run has
`subject: { kind: "branch", repo, branch, sha, url, goneAt }` and an id `YYYYMMDD-HHMMSS-<branch>`.
The state is `github` in the bot's state file (`<bot>.json`, below). Tests poll a fixture instead
of GitHub: `OVERMIND_GH_WATCH_FIXTURE` = a JSON file `{ "<owner/repo>": [{ "name", "sha" }] }`.

## Ask done

A session reports that its work is finished: the agent runs `overmind done --note "…"`, then ends with a
short final message (what it did, what is worth checking). Nothing is closed: `overmind list` stamps
`done: { at, note }` on the row and the views show it — a Done chip and the note in place of the
first prompt in the session list and on the board, `done` in `overmind list`'s status column, and a
Done card at the end of the conversation with **Close** (two taps). The user reads it and closes it.
The mark counts while the session sits idle on it; a prompt from the user after it ends it (the
conversation went on; the agent runs `overmind done` again when it is finished again), and `overmind bots
tick` drops the marks of gone or re-prompted sessions.

The agent is told so by one instruction (run `overmind done` when finished and nothing waits on the
user, then the final message; otherwise say what it needs and stop). It goes below every
[bot](#bots) prompt and the prompt of everything a bot session spawns, below `overmind spawn
--ask-done`'s prompt, and into a running session with `overmind ask-done <target>`. A user-level
`CLAUDE.md` / `AGENTS.md` can carry the same rule, so every agent reports itself done.

Marks: `${XDG_STATE_HOME:-~/.local/state}/overmind/done.json` (`OVERMIND_DONE_STATE`),
`{ marks: [{ sessionId, pane, tmuxSession, at, note }] }`.

## Scheduled sessions

One-off sessions started later on this host — at a set time, or on a Productive task's start date.
No config: entries are state, added and cancelled with the commands below (or the web UI). The
`overmind.jobs` launchd agent ([`bots install-service`](#bots)) fires them: every `bots tick` ends
with the scheduled sessions, so a host needs that service for them to run.

| command | does |
| --- | --- |
| `overmind schedule add [prompt] --at <when> [-C DIR] [--name] [--model] [--effort] [--harness] [--json]` | a session in `DIR` (default: here; must exist) at `<when>`: `YYYY-MM-DD HH:MM` (or with a `T`), `YYYY-MM-DD` (08:00), `HH:MM` (the next one: today, else tomorrow), `today\|tomorrow\|<weekday> HH:MM`, `in 90m` / `in 2h` / `in 3d` (or `+2h`), local time. `--gh-identity` (global) is kept for the session. Starts an agent later — confirm like `spawn` |
| `overmind schedule add [prompt] --task <task> [--time HH:MM] …` | task-linked: at `--time` (default `08:00`) on the task's start date. The tick re-reads the task every hour and right before firing: a moved start date moves the session, a closed task skips it (`skipped`), a task with no start date waits for one. The first prompt is `contextLine` + `prompt`, as with `task spawn`; the task's status is left alone. Session name default `task-<number>`. A closed task is refused; a start date already past fires on the next tick |
| `overmind schedule [list] [--json] [--all]` | pending entries by time, then the latest 5 finished (`--all`: all kept) |
| `overmind schedule cancel <id>` (`rm`) | cancel a pending entry (its id, or a unique prefix of a pending one) |

An entry runs in tmux, like a bot. A timed entry more than 6 hours late when a tick sees it (the
machine was off) is recorded as `missed`; a task-linked one fires late instead.

`--json` of `schedule` is `{ host, entries: [Entry…] }`, of `schedule add` the new `Entry`:
`{ id, at, time?, task?: { id, number, title, url, startDate, checkedAt }, dir, prompt, name,
model, harness, ghIdentity, createdAt, state: "pending" | "started" | "skipped" | "missed" |
"failed" | "cancelled", reason, firedAt, tmuxSession }` (times in ms epoch; `at` `null` while a
task has no start date). State: `${XDG_STATE_HOME:-~/.local/state}/overmind/schedule.json`
(`OVERMIND_SCHEDULE_FILE`): every pending entry and the latest 50 finished ones.

In the web UI: **New session → When: Later** schedules a session on the chosen host
(`datetime-local`, that host's clock); a task's dialog has **Now / On start date** (+ the time)
and lists the task's pending entries; the **Bots** screen lists every host's pending entries with
Cancel. Web API: `GET /api/hosts/:host/schedule`, `POST /api/hosts/:host/schedule` `{ at | task
(+ time), dir, prompt?, name?, model?, harness?, ghIdentity? }` → `{ host, entry }`,
`POST /api/hosts/:host/schedule/:id/cancel`.

## Lessons

What sessions learn about doing their work, kept per host and brought back into new sessions —
the design, ranking and file formats are in [lessons.md](lessons.md).

| command | does |
| --- | --- |
| `overmind lesson learn --rule <r> --consequence <c> [--title] [--kind] [--scope global\|repo] [--repo o/n] [--tier 0\|1\|2] [--quote] [--session] [--confidence] [--json]` | record a lesson, active at once (confidence 0.7). Scope default: `repo` inside a GitHub checkout (its `origin`), else `global`; tier default 1. The evidence links back to the session (`--session`, default `$CLAUDE_CODE_SESSION_ID`) |
| `overmind lesson [list] [--all] [--repo o/n] [--json]` (`lessons`, `ls`) | active lessons (`--all`: retired ones too; `--repo`: the ones that hold there) |
| `overmind lesson show <id> [--json]` | one lesson with its evidence (`claude --resume <session>` per quote); counts as a use. `<id>` may be just its number |
| `overmind lesson search <query> [--all] [--json]` | full text over every tier |
| `overmind lesson recall [--task <text>] [-C DIR] [--limit 5] [--json]` | what a session in `DIR` would get, with scores and why (`tier0`, `repo`, `match`) |
| `overmind lesson confirm <id> [--quote]` | it held again: occurrences + 1, confidence + 0.05 (up to 0.95) |
| `overmind lesson retire <id> --reason <r>` | it misled: never injected or proposed again (kept) |
| `overmind lesson edit <id> [--kind] [--title] [--rule] [--consequence] [--scope] [--repo] [--tier] [--confidence]` | change fields |
| `overmind lesson proposals [--json]` | lessons mined from finished sessions, waiting for you |
| `overmind lesson accept <pid> [same flags as edit]` | make a proposal a lesson (confidence 0.5) |
| `overmind lesson reject <pid> [--reason]` | drop it; it is remembered and never proposed again |
| `overmind lesson mine <session-id \| transcript.jsonl> [-C DIR] [--model] [--again] [--json]` | mine a transcript now (from where its last mine stopped; `--again`: from the start). Sessions with fewer than 3 new prompts are skipped. Runs `claude -p` (`lessons.mineModel`, default `sonnet`) |
| `overmind lesson import <file.jsonl>… [--repo o/n]… [--json]` | adopt agent-memory (schema 1) lessons: active, `global` or scoped to a repo you work in (under `repos.roots`, named by your lessons, or `--repo`), at confidence 0.3, never tier 0, never twice by id |
| `overmind lesson export [-o DIR]` | your own lessons (not imported ones) as schema-1 JSONL on stdout, or `DIR/<persona>.jsonl`; secret-looking text is left out, home paths become `~` |
| `overmind lesson hook [--print-config]` | the Claude Code hook: `SessionStart` injects up to 5 lessons, `UserPromptSubmit` up to 3 more on the first prompt, `SessionEnd` starts the miner in the background. Reads the hook JSON on stdin; prints nothing on any error; does nothing for headless `claude -p` or with `OVERMIND_LESSONS=off`. `--print-config` prints the `settings.json` snippet |

`--json` of `list`, `show`, `learn` is the lesson record (schema-1 field names, snake_case, plus
`origin` and `adopted_from`). State: `${XDG_STATE_HOME:-~/.local/state}/overmind/lessons.json`
(`OVERMIND_LESSONS_FILE`) — in the [state database](#state), with that file as its mirror. Config `lessons` (optional): `handle` (id prefix, default `$USER-<self name>`),
`persona` (default `claude`), `mineModel`, `mine` (`false`: the `SessionEnd` hook does not mine).

## State

The durable state files (snapshot, lessons, done marks, groups, bots, schedule, the web server's
prompt queue, inbox, Slack links, review notes, …) live in one SQLite database per host,
`${XDG_STATE_HOME:-~/.local/state}/overmind/overmind.db`; each keeps its JSON file as an
always-current mirror for older versions. Design, inventory and rollback: [state.md](state.md).

| command | does |
| --- | --- |
| `overmind state status [--json]` | the database, its docs with record counts, last writer and whether each JSON mirror is in sync; writes by an older overmind it imported; backups. Imports a mirror an older version changed |
| `overmind state migrate [--dry-run] [--json]` | import the JSON files: a verified backup (`backup/pre-sqlite-<UTC time>/`, with `MANIFEST.json`; stale `*.tmp` leftovers moved there), one transaction, every doc read back and compared, else rolled back. Also runs on its own on first use. A no-op once imported; exit 1 when verification fails. `--dry-run`: the same in memory, nothing written |
| `overmind state export-json [--to DIR]` | write the database back in the old JSON layout: over the mirrors, or into an empty `DIR` |

`--json` of `migrate`: `{ db, stateDir, dryRun, already, backupDir, items: [{ path, bytes, sha256, shape, records, status }], staleTmp, verified, error }`.
`overmind doctor` prints a one-line state db summary. `state` commands act on this host unless
`-H` names another.

## Web

| command | does |
| --- | --- |
| `overmind web serve [--port N] [--bind ADDR] [--dir PATH]` | run `node <web.dir>/server.mjs` with this machine's config (needs Node ≥ 22) |
| `overmind web build [--dir PATH] [--install]` | build the React UI: `npm --prefix <web.dir>/ui ci` (when `node_modules` is missing, or `--install`) then `npm … run build` → `ui/dist`, which the server then serves by default. Needs a checkout (an installed web dir has only `ui/dist`) |
| `overmind web install-service` | macOS: write and load a launchd agent that keeps `overmind web serve` running (`--uninstall`, `--no-load`, `--print`); logs to `~/Library/Logs/overmind.web.log`, runs as `ProcessType=Interactive` so macOS does not throttle it like a background job (that made `overmind list` take 10s+ under Low Power Mode); elsewhere: print a systemd user unit. The agent pins one node (config `web.node`, else `/opt/homebrew/bin/node` or `/usr/local/bin/node`, else `PATH`) and leaves version-manager dirs (nvm/volta/fnm) out of its `PATH`; if the only node is version-managed it is used with a warning |

## MCP server

`overmind mcp` serves the CLI as a [Model Context Protocol](https://modelcontextprotocol.io) server on
stdio (newline-delimited JSON-RPC). Register it once:

```sh
claude mcp add --scope user overmind -- overmind mcp          # this machine (tmux tools: defaultHost)
claude mcp add --scope user overmind-ws -- overmind -H workstation mcp   # every call defaults to that host
```

- **One tool per subcommand**, generated from the CLI's own argument definitions, so it never
  drifts: `overmind tmux list` is `tmux_list`, `overmind pr cleanup-worktrees` is
  `pr_cleanup_worktrees`. Flags and positionals become typed properties (booleans, integers, enums,
  string arrays); help texts become descriptions. `tools/list` is the authoritative catalog.
- **Every tool** also takes `host` (= `-H`, overrides the one given to `overmind mcp`) and `dry_run`
  (= `-n`). `brief`, `stack_set`, `handoff` and `group` take `stdin` (for `--set`, `--file -`,
  `--input -`). Read-only commands carry `readOnlyHint`.
- **A call runs `overmind <argv>`** (positionals after `--`) with no terminal, `NO_COLOR=1` and
  `OVERMIND_NO_TTY=1`, and returns stdout, then stderr under `[stderr]`. A non-zero exit is a tool
  error (`isError`) that names the command and the exit code. Calls run concurrently; each is
  killed after `OVERMIND_MCP_TIMEOUT` seconds (default 600).
- **Left out** — they need a terminal or never return: `watch`, `enter`, `last`, `new`, `ssh`,
  `tmux enter`, `tmux last`, `web serve`, `stack edit`, `config edit`, `brief --edit`,
  `exec --tty`. `tmux_new` always detaches. Confirmations (`tmux kill`, `stack rm`) can't be
  answered: pass `force`.
- **`--tools a,b,stack_*` / `--exclude …`** narrow the catalog (`*` suffix globs). Each call is
  logged to stderr: time, tool, ok/error, duration and the argv (cut at 200 characters).

### Over HTTP (`--http`)

For an agent runtime that speaks MCP over HTTP (e.g. a hosted agent's custom connectors):

```sh
umask 077; openssl rand -hex 32 > ~/.config/overmind/mcp-token
overmind mcp --http [--bind 127.0.0.1] [--port 7778] --token-file ~/.config/overmind/mcp-token
```

- Streamable HTTP, stateless: `POST /mcp` takes one JSON-RPC message (or a batch) and answers
  `application/json`; notifications get `202`; `GET` is `405` (no server-sent stream). One request
  per connection, bodies up to 4 MB, no chunked uploads.
- Every request needs `Authorization: Bearer <token>` (from `--token-file`, else
  `OVERMIND_MCP_TOKEN`; at least 16 characters), else `401`.
- Listens on `127.0.0.1` by default: put a TLS reverse proxy (Caddy, `tailscale serve`/`funnel`)
  in front for anything that is not on this machine.
- Without `--tools` it leaves out what changes the machine rather than its sessions: `exec`,
  `install`, `init`, `config_set`, `web_build`, `skill_install`, every `*_install_service`,
  `codex_hooks_install` and `codex_hooks_uninstall` (they edit Codex's `hooks.json` and add a
  command Codex runs) — and `slack_link` (who may talk to a session is your call, not a remote
  agent's).
- Tools with `no_wait` (`handoff`, `stack_spawn`) default it to `true`: remote runtimes give a call
  ~30 s, and waiting for a new session to register can take longer.

## Environment

| variable | meaning |
| --- | --- |
| `OVERMIND_CONFIG` | config file path (default `${XDG_CONFIG_HOME:-~/.config}/overmind/config.json`) |
| `OVERMIND_HOST` | default target host (same as `-H`) |
| `OVERMIND_DRY_RUN=1` | print what would run, run nothing |
| `OVERMIND_DEBUG=1` | trace what runs, on stderr |
| `OVERMIND_CONNECT_TIMEOUT` | ssh connect timeout in seconds (default 5) |
| `OVERMIND_REMOTE_TIMEOUT` | limit for one captured remote call, e.g. a host in `list --all-hosts` (default 15 s) |
| `OVERMIND_MUX=0` | disable ssh connection multiplexing (control socket `~/.ssh/overmind-mux-%C`) |
| `OVERMIND_TMUX` | tmux binary (over config `tmux`) |
| `OVERMIND_CMD` | command that launches Claude in spawned sessions (over config `claude`; default `claude`). Codex / pi: config `harnesses.<id>.command` |
| `CODEX_HOME` / `PI_CODING_AGENT_DIR` | where Codex / pi keep their state (default `~/.codex`, `~/.pi/agent`) — discovery reads transcripts from there |
| `OVERMIND_CODEX_HOOKS_DIR` | where the [Codex approval hook](#harnesses) writes its sidecars and discovery reads them (default `${XDG_STATE_HOME:-~/.local/state}/overmind/codex-hooks`). An absolute path or `~/…`; a relative value is ignored (the default is used): the hook, `list` and the web server each run in another cwd |
| `OVERMIND_BIN` | `overmind` binary the web server calls |
| `OVERMIND_NODE` | `node` binary for `overmind web serve` (over config `web.node`; set by the launchd agent) |
| `OVERMIND_WEB_PORT`, `OVERMIND_WEB_BIND`, `OVERMIND_WEB_UI` | web server listen address / UI directory (over config `web.*`) |
| `OVERMIND_BRIEFS_DIR` | where [briefs](#briefs) live (default `${XDG_STATE_HOME:-~/.local/state}/overmind/briefs`); shared with the web server |
| `OVERMIND_GH` | `gh` binary for [`overmind prs`](#pull-requests) (over config `gh`) |
| `OVERMIND_PRS_CACHE` | the [`overmind prs`](#pull-requests) cache file |
| `OVERMIND_PRS_SEEN` | where [`overmind pr seen`](#pull-requests) keeps its marks |
| `OVERMIND_PRODUCTIVE_TOKEN` / `PRODUCTIVE_API_TOKEN` | Productive API token for [`overmind tasks`](#productive-tasks) (the first over config `tasks.token`, the second under it) |
| `OVERMIND_TASKS_CACHE` | the [`overmind tasks`](#productive-tasks) cache file |
| `OVERMIND_CURL`, `OVERMIND_PRODUCTIVE_API` | `curl` binary and API base URL for [`overmind tasks`](#productive-tasks) (tests) |
| `OVERMIND_GH_IDENTITY` | the [GitHub identity](#github-identities) a session acts as — set in its shell; spawns inherit it (and it is forwarded to `-H` hosts). Same as `--gh-identity` |
| `OVERMIND_JOB_RUN` | `<bot>/<run>`: the [bot](#bots) run a session belongs to — set in bot sessions; a spawn with it set joins that run (and is forwarded to `-H` hosts) |
| `OVERMIND_SCHEDULE_FILE` | [scheduled sessions](#scheduled-sessions) state (default `${XDG_STATE_HOME:-~/.local/state}/overmind/schedule.json`) |
| `OVERMIND_JOBS_DIR` | [bot](#bots) state (default `${XDG_STATE_HOME:-~/.local/state}/overmind/jobs`) |
| `OVERMIND_STACKS_DIR` | where [stacks](#stacks) live (default `${XDG_STATE_HOME:-~/.local/state}/overmind/stacks`) |
| `VISUAL`, `EDITOR` | the editor for `overmind brief --edit`, `overmind stack edit` and `overmind config edit` (default `vi`) |
| `OVERMIND_SNAPSHOT` | the [session-recovery](#session-recovery) snapshot (default `${XDG_STATE_HOME:-~/.local/state}/overmind/snapshot.json`) |
| `OVERMIND_HARNESS_OWNERS` | which process runs which Codex / pi thread, as `list` last saw it (default `${XDG_STATE_HOME:-~/.local/state}/overmind/harness-owners.json`; see docs/architecture.md → Other harnesses) |
| `OVERMIND_BOOT_ID` | override this boot's id (tests; a different value simulates a reboot) |
| `OVERMIND_GROUPS_STATE` | `overmind group` state file (default `${XDG_STATE_HOME:-~/.local/state}/overmind/groups.json`) |
| `OVERMIND_STATE_DB` | the [state database](#state) (default `${XDG_STATE_HOME:-~/.local/state}/overmind/overmind.db`); `off`: the JSON files only. An item whose own variable above points outside the state dir stays a plain file |
| `OVERMIND_FIXTURE=<sessions.json>` | read a canned overmind from a file instead of the live registry (demo/tests; backends are inert) |
| `NO_COLOR=1` | no colors |
| `OVERMIND_NO_TTY=1` | never prompt on the terminal: confirmations fail as if there were none (set by `overmind mcp`) |
| `OVERMIND_MCP_TIMEOUT` | seconds one `overmind mcp` tool call may run (default 600) |
| `OVERMIND_MCP_TOKEN` | bearer token for `overmind mcp --http` (when no `--token-file`) |

## Exit codes

| code | meaning |
| --- | --- |
| 0 | success |
| 1 | error, bad usage |
| 2 | tmux, `stack` and `restore` commands: ambiguous match (candidates are printed) |
| 3 | `rename --json`: held; `brief --set`/`--edit`: the brief changed since it was opened (nothing saved); `brief --regenerate`: hourly cap reached; `stack set`/`edit`: the StackBrief changed since it was opened; `stack`: no stack matches; `restore`: no dormant (with `--closed`: recently closed) session matches; tmux commands: nothing to act on — no sessions, no match, or a confirmation was needed but there is no terminal (use `-f`) |
| 4 | host unreachable |
| 127 | a required tool (tmux, node) was not found |

`exec` and `ssh` return the remote command's own exit code.
